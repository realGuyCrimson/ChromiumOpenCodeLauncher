import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DEFAULTS } from '../native-host/src/config.js';
import { HOST_NAME, runSession } from '../native-host/src/host.js';
import { HostError } from '../native-host/src/opencode.js';
import { MessageDecoder, encodeMessage } from '../native-host/src/protocol.js';
import { ROOT, quietLog, tempDir } from './helpers.mjs';

const ORIGIN = 'chrome-extension://gbcbaeookeochkfbglkclhclgcachemi/';

// Drive runSession in-process: write framed requests, collect framed replies.
async function session(t, requests, { origin = ORIGIN, launchFn, config = {}, raw } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const decoder = new MessageDecoder({ maxBytes: 2 * 1024 * 1024 });
  const replies = [];
  output.on('data', (c) => replies.push(...decoder.push(c).map((f) => f.value)));
  const done = runSession({
    input,
    output,
    origin,
    allowedOrigins: [ORIGIN],
    config: { ...DEFAULTS, ...config },
    log: { ...quietLog, file: 'C:\\logs\\host.log' },
    makeOpenCode: () => ({ exe: 'fake' }),
    launchFn,
    lockFile: path.join(tempDir(t), 'launch.lock'),
    lockWaitMs: 2000,
  });
  if (raw) input.write(raw);
  for (const r of requests) input.write(encodeMessage(r));
  input.end();
  await done;
  return replies;
}

test('session: ping -> pong with versions', async (t) => {
  const [r] = await session(t, [{ type: 'ping', id: 'p1' }]);
  assert.equal(r.type, 'pong');
  assert.equal(r.id, 'p1');
  assert.match(r.host_version, /^\d+\.\d+\.\d+$/);
});

test('session: invalid and unsupported requests get structured errors and no launch', async (t) => {
  let launched = false;
  const replies = await session(t, [{ type: 'exec', cmd: 'calc' }, { type: 'launch', path: 'x' }, ['launch']], {
    launchFn: () => {
      launched = true;
    },
  });
  assert.equal(launched, false);
  assert.deepEqual(replies.map((r) => [r.type, r.ok, r.error.code]), [
    ['result', false, 'INVALID_REQUEST'],
    ['result', false, 'INVALID_REQUEST'],
    ['result', false, 'INVALID_REQUEST'],
  ]);
});

test('session: malformed JSON frame is answered, later frames still work', async (t) => {
  const bad = Buffer.from('{oops');
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32LE(bad.length);
  const replies = await session(t, [{ type: 'ping' }], { raw: Buffer.concat([hdr, bad]) });
  assert.equal(replies[0].error.code, 'INVALID_REQUEST');
  assert.equal(replies[1].type, 'pong');
});

test('session: a caller origin outside allowed_origins is refused', async (t) => {
  let launched = false;
  const replies = await session(t, [{ type: 'launch' }], {
    origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
    launchFn: () => {
      launched = true;
    },
  });
  assert.equal(launched, false);
  assert.equal(replies[0].error.code, 'ORIGIN_NOT_ALLOWED');
});

test('session: launch streams progress, heartbeats, then the result', async (t) => {
  const replies = await session(t, [{ type: 'launch', id: 'L1' }], {
    config: { heartbeat_interval_ms: 500 },
    launchFn: async ({ progress }) => {
      progress('starting', 'Starting');
      await new Promise((r) => setTimeout(r, 1200));
      return { url: 'http://127.0.0.1:1/auth/connect/AbCdEf0123456789xyzQW', service_url: 'http://127.0.0.1:1/', started: true, paired: true };
    },
  });
  const last = replies.at(-1);
  assert.equal(last.type, 'result');
  assert.equal(last.ok, true);
  assert.equal(last.id, 'L1');
  assert.equal(last.started, true);
  assert.ok(replies.some((r) => r.type === 'progress' && r.phase === 'starting' && !r.heartbeat));
  assert.ok(replies.filter((r) => r.heartbeat).length >= 1, 'expected heartbeats');
  assert.ok(replies.slice(0, -1).every((r) => r.type === 'progress'), 'nothing after the result');
});

test('session: launch failures carry code, hint, diagnostics and log path', async (t) => {
  const [r] = await session(t, [{ type: 'launch' }], {
    launchFn: async () => {
      throw new HostError('SERVICE_START_FAILED', 'nope', { hint: 'try x', diagnostics: 'stderr...' });
    },
  });
  assert.deepEqual(r.error, { code: 'SERVICE_START_FAILED', message: 'nope', hint: 'try x', diagnostics: 'stderr...', log_file: 'C:\\logs\\host.log' });
});

test('session: unexpected exceptions become INTERNAL_ERROR with secrets redacted', async (t) => {
  const [r] = await session(t, [{ type: 'launch' }], {
    launchFn: async () => {
      throw new Error('boom password=Hunter2Hunter2');
    },
  });
  assert.equal(r.error.code, 'INTERNAL_ERROR');
  assert.doesNotMatch(r.error.message, /Hunter2/);
});

// --- the real host process, as the browser starts it ----------------------------------

function installFixture(t, config) {
  const home = tempDir(t);
  fs.writeFileSync(path.join(home, HOST_NAME + '.json'), JSON.stringify({ name: HOST_NAME, path: 'x', type: 'stdio', allowed_origins: [ORIGIN] }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  return home;
}

function runHostProcess(home, origin, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'native-host', 'src', 'host.js'), origin, '--parent-window=0'], {
      env: { ...process.env, OPERA_OPENCODE_LAUNCHER_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const decoder = new MessageDecoder({ maxBytes: 2 * 1024 * 1024 });
    const replies = [];
    let stderr = '';
    child.stdout.on('data', (c) => replies.push(...decoder.push(c).map((f) => f.value)));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, replies, stderr, leftover: decoder.pendingBytes }));
    for (const r of requests) child.stdin.write(encodeMessage(r));
    child.stdin.end();
  });
}

test('process: ping, then launch with OpenCode missing -> OPENCODE_NOT_FOUND; clean stdout and exit 0', async (t) => {
  const home = installFixture(t, { opencode_path: 'C:\\does\\not\\exist\\opencode.exe' });
  const r = await runHostProcess(home, ORIGIN, [{ type: 'ping' }, { type: 'launch' }]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.leftover, 0, 'stdout must contain only complete frames');
  assert.equal(r.replies[0].type, 'pong');
  assert.equal(r.replies.at(-1).error.code, 'OPENCODE_NOT_FOUND');
  const log = fs.readFileSync(path.join(home, 'logs', 'host.log'), 'utf8');
  assert.match(log, /launch failed: OPENCODE_NOT_FOUND/);
});

test('process: wrong caller origin is refused', async (t) => {
  const home = installFixture(t, {});
  const r = await runHostProcess(home, 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/', [{ type: 'ping' }]);
  assert.equal(r.replies[0].error.code, 'ORIGIN_NOT_ALLOWED');
});

test('process: oversized frame is rejected and the host exits instead of buffering', async (t) => {
  const home = installFixture(t, {});
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'native-host', 'src', 'host.js'), ORIGIN], {
      env: { ...process.env, OPERA_OPENCODE_LAUNCHER_HOME: home },
    });
    const decoder = new MessageDecoder();
    const replies = [];
    child.stdout.on('data', (c) => replies.push(...decoder.push(c).map((f) => f.value)));
    child.on('exit', (code) => resolve({ code, replies }));
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32LE(50 * 1024 * 1024);
    child.stdin.write(hdr);
  });
  assert.equal(r.replies[0].error.code, 'MESSAGE_TOO_LARGE');
});
