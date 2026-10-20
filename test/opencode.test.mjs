import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULTS } from '../native-host/src/config.js';
import {
  HostError,
  checkReady,
  launch,
  locateOpenCode,
  parsePairOutput,
  parseServiceStart,
  parseServiceStatus,
  resolveCmdShim,
  runCommand,
  waitForReady,
} from '../native-host/src/opencode.js';
import { fakeOpenCode, fakeServer, quietLog, tempDir } from './helpers.mjs';

// npm's generated shim for @opencode/cli, verbatim.
const NPM_SHIM = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n`;

function touch(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// --- locating the executable ---------------------------------------------------

test('locate: finds opencode.exe directly on PATH', (t) => {
  const dir = tempDir(t);
  touch(path.join(dir, 'bin', 'opencode.exe'));
  const r = locateOpenCode({ env: { PATH: `C:\\nowhere;${path.join(dir, 'bin')}` } });
  assert.deepEqual(r, { path: path.join(dir, 'bin', 'opencode.exe'), source: 'PATH' });
});

test('locate: resolves an npm .cmd shim on PATH to the real exe (path with spaces)', (t) => {
  const npmDir = path.join(tempDir(t), 'Roaming Folder', 'npm');
  touch(path.join(npmDir, 'opencode.cmd'), NPM_SHIM);
  touch(path.join(npmDir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  const r = locateOpenCode({ env: { Path: npmDir } });
  assert.equal(r.path, path.join(npmDir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'));
  assert.equal(r.source, 'PATH (npm shim)');
});

test('locate: never runs .bat wrappers such as an old launcher script', (t) => {
  const dir = tempDir(t);
  touch(path.join(dir, 'opencode.bat'), 'start "" /min cmd.exe /c "opencode web"');
  assert.throws(() => locateOpenCode({ env: { PATH: dir } }), (e) => e.code === 'OPENCODE_NOT_FOUND');
});

test('locate: ignores relative PATH entries', (t) => {
  const cwd = process.cwd();
  const dir = tempDir(t);
  touch(path.join(dir, 'opencode.exe'));
  process.chdir(dir);
  try {
    assert.throws(() => locateOpenCode({ env: { PATH: '.' } }), (e) => e.code === 'OPENCODE_NOT_FOUND');
  } finally {
    process.chdir(cwd);
  }
});

test('locate: falls back to the npm global location under APPDATA', (t) => {
  const appData = tempDir(t);
  const exe = path.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  touch(exe);
  assert.deepEqual(locateOpenCode({ env: { PATH: '', APPDATA: appData } }), { path: exe, source: 'known location' });
});

test('locate: configured path wins, and a missing one is a clear error', (t) => {
  const exe = path.join(tempDir(t), 'custom', 'opencode.exe');
  touch(exe);
  assert.equal(locateOpenCode({ configuredPath: exe, env: {} }).source, 'config');
  assert.throws(() => locateOpenCode({ configuredPath: exe + '.missing.exe', env: {} }), (e) => e.code === 'OPENCODE_NOT_FOUND' && /config/.test(e.message));
});

test('locate: not installed -> OPENCODE_NOT_FOUND listing where it looked', () => {
  const err = (() => {
    try {
      locateOpenCode({ env: { PATH: 'C:\\a;C:\\b', APPDATA: 'C:\\appdata' }, exists: () => false });
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err instanceof HostError);
  assert.equal(err.code, 'OPENCODE_NOT_FOUND');
  assert.match(err.diagnostics, /C:\\a\\opencode\.exe/);
  assert.match(err.hint, /npm i -g @opencode\/cli|opencode_path/);
});

test('resolveCmdShim: refuses shims that point outside their directory', () => {
  const read = () => '"%dp0%\\..\\..\\Windows\\System32\\calc.exe" %*';
  assert.equal(resolveCmdShim('C:\\npm\\opencode.cmd', read), null);
  assert.equal(resolveCmdShim('C:\\npm\\opencode.cmd', () => 'echo hi'), null);
});

// --- output parsing ----------------------------------------------------------------

test('parse: service status / start / pair output', () => {
  assert.deepEqual(parseServiceStatus('stopped\n'), { running: false });
  assert.deepEqual(parseServiceStatus('http://127.0.0.1:45278\r\n'), { running: true, url: 'http://127.0.0.1:45278' });
  assert.equal(parseServiceStatus('error: unknown command "service"'), null);
  assert.equal(parseServiceStatus(''), null);
  assert.equal(parseServiceStart('some log line\nhttp://127.0.0.1:45278\n'), 'http://127.0.0.1:45278');
  assert.equal(parseServiceStart('started'), null);

  const pair = `\n  Open a link to connect. Links work once and expire in 5 minutes.\n\n  http://127.0.0.1:45278/auth/connect/AbCdEf0123456789xyzQW\n\n  Over SSH? Forward the port, then open the link on your machine:\n  ssh -L 45278:127.0.0.1:45278 <host>\n`;
  assert.equal(parsePairOutput(pair, 'http://127.0.0.1:45278'), 'http://127.0.0.1:45278/auth/connect/AbCdEf0123456789xyzQW');
  assert.equal(parsePairOutput(pair, 'http://127.0.0.1:9999'), null);
  assert.equal(parsePairOutput('http://192.168.1.5:45278/auth/connect/AbCdEf0123456789xyzQW', 'http://127.0.0.1:45278'), null);
  assert.equal(parsePairOutput('garbage', 'http://127.0.0.1:45278'), null);
});

// --- running commands ------------------------------------------------------------------

test('runCommand: captures stdout, stderr and exit code without a shell', async () => {
  const r = await runCommand(process.execPath, ['-e', 'console.log("out & <stuff>"); console.error("err"); process.exit(3)'], { timeoutMs: 10000 });
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), 'out & <stuff>');
  assert.equal(r.stderr.trim(), 'err');
  assert.equal(r.timedOut, false);
});

test('runCommand: passes arguments with spaces and metacharacters literally', async () => {
  const arg = 'a b & echo pwned | "q"';
  const r = await runCommand(process.execPath, ['-e', 'console.log(process.argv[1])', arg], { timeoutMs: 10000 });
  assert.equal(r.stdout.trim(), arg);
});

test('runCommand: kills the child on timeout', async () => {
  const t0 = Date.now();
  const r = await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 5000);
});

test('runCommand: a missing executable is OPENCODE_NOT_FOUND, not a crash', async () => {
  await assert.rejects(runCommand('C:\\definitely\\missing\\opencode.exe', ['--version'], { timeoutMs: 2000 }), (e) => e.code === 'OPENCODE_NOT_FOUND');
});

test('runCommand: does not hang when a detached grandchild keeps the pipes open', async (t) => {
  const { opencode } = fakeOpenCode(t, { status: 'running', url: 'http://127.0.0.1:1', spawnGrandchild: true });
  const t0 = Date.now();
  assert.deepEqual(await opencode.status(), { running: true, url: 'http://127.0.0.1:1' });
  assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
});

// --- service commands --------------------------------------------------------------------

test('status: unexpected output becomes UNEXPECTED_OUTPUT with diagnostics', async (t) => {
  const { opencode } = fakeOpenCode(t, { status: 'Error: unknown subcommand' });
  await assert.rejects(opencode.status(), (e) => e.code === 'UNEXPECTED_OUTPUT' && /unknown subcommand/.test(e.diagnostics));
});

test('start: non-zero exit is SERVICE_START_FAILED and keeps (redacted) output', async (t) => {
  const { opencode } = fakeOpenCode(t, { startExit: 1, startOutput: '', startStderr: 'bind failed; password=SuperSecret123' });
  await assert.rejects(opencode.start(), (e) => {
    assert.equal(e.code, 'SERVICE_START_FAILED');
    assert.match(e.diagnostics, /bind failed/);
    assert.doesNotMatch(e.diagnostics, /SuperSecret123/);
    return true;
  });
});

test('start: exit 0 without a URL is still a failure (malformed output)', async (t) => {
  const { opencode } = fakeOpenCode(t, { startOutput: 'started maybe' });
  await assert.rejects(opencode.start(), (e) => e.code === 'SERVICE_START_FAILED');
});

test('start: hangs past service_start_timeout_ms -> SERVICE_START_TIMEOUT', async (t) => {
  const { opencode } = fakeOpenCode(t, { startDelayMs: 5000 }, { service_start_timeout_ms: 1000 });
  await assert.rejects(opencode.start(), (e) => e.code === 'SERVICE_START_TIMEOUT');
});

test('pair: failure and missing link are reported distinctly', async (t) => {
  const a = fakeOpenCode(t, { pairExit: 1, pairOutput: 'not paired' });
  await assert.rejects(a.opencode.pair('http://127.0.0.1:1'), (e) => e.code === 'PAIR_FAILED');
  const b = fakeOpenCode(t, { pairOutput: 'To connect from other devices, run ...' });
  await assert.rejects(b.opencode.pair('http://127.0.0.1:1'), (e) => e.code === 'PAIR_LINK_NOT_FOUND');
});

// --- readiness -------------------------------------------------------------------------------

test('readiness: waits through 503 and connection errors, then succeeds on 401', async (t) => {
  const srv = await fakeServer(t, { api: [503, 503, 401] });
  const r = await waitForReady(srv.origin, { timeoutMs: 5000, intervalMs: 20 });
  assert.ok(r.elapsedMs >= 0);
  assert.equal(srv.hits.api, 3);
});

test('readiness: an API that answers but a UI that does not serve HTML is not ready', async (t) => {
  const srv = await fakeServer(t, { rootType: 'application/json' });
  assert.deepEqual(await checkReady(srv.origin), { ready: false, detail: 'GET / returned HTTP 200 (application/json)' });
});

test('readiness: times out with SERVER_NOT_READY and the last check', async (t) => {
  const srv = await fakeServer(t, { api: [503] });
  await assert.rejects(waitForReady(srv.origin, { timeoutMs: 300, intervalMs: 20 }), (e) => e.code === 'SERVER_NOT_READY' && /503/.test(e.diagnostics));
});

test('readiness: nothing listening -> SERVER_NOT_READY', async () => {
  await assert.rejects(waitForReady('http://127.0.0.1:9', { timeoutMs: 300, intervalMs: 20 }), (e) => e.code === 'SERVER_NOT_READY' && /ECONNREFUSED|ETIMEDOUT/.test(e.diagnostics));
});

// --- full launch --------------------------------------------------------------------------------

test('launch: stopped service is started, awaited, and paired', async (t) => {
  const srv = await fakeServer(t, { api: [503, 401] });
  const fake = fakeOpenCode(t, { status: 'stopped', url: srv.origin, becomeRunning: true });
  const phases = [];
  const r = await launch({ ...fake, log: quietLog, progress: (p) => phases.push(p), readyIntervalMs: 20 });
  assert.deepEqual(r, {
    url: `${srv.origin}/auth/connect/AbCdEf0123456789xyzQW`,
    service_url: `${srv.origin}/`,
    started: true,
    paired: true,
  });
  assert.deepEqual(phases, ['checking', 'starting', 'waiting', 'pairing']);
  assert.deepEqual(fake.calls(), [['service', 'status'], ['service', 'start'], ['pair']]);
});

test('launch: a running service is reused and never restarted (repeated launches)', async (t) => {
  const srv = await fakeServer(t);
  const fake = fakeOpenCode(t, { status: 'stopped', url: srv.origin, becomeRunning: true });
  const first = await launch({ ...fake, log: quietLog });
  const second = await launch({ ...fake, log: quietLog });
  const third = await launch({ ...fake, log: quietLog });
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(third.started, false);
  const starts = fake.calls().filter((c) => c.join(' ') === 'service start');
  assert.equal(starts.length, 1);
  assert.ok(!fake.calls().some((c) => c.includes('stop') || c.includes('restart')));
});

test('launch: use_pair_link=false navigates to the service root', async (t) => {
  const srv = await fakeServer(t);
  const fake = fakeOpenCode(t, { status: 'running', url: srv.origin }, { use_pair_link: false });
  const r = await launch({ ...fake, log: quietLog });
  assert.equal(r.url, `${srv.origin}/`);
  assert.ok(!fake.calls().some((c) => c[0] === 'pair'));
});

test('launch: refuses a service that listens on a non-loopback address', async (t) => {
  const fake = fakeOpenCode(t, { status: 'running', url: 'http://192.168.1.20:4096' });
  await assert.rejects(launch({ ...fake, log: quietLog }), (e) => e.code === 'UNSAFE_SERVICE_URL');
});

test('launch: started but never ready -> SERVER_NOT_READY, service left running', async (t) => {
  const srv = await fakeServer(t, { api: [503] });
  const fake = fakeOpenCode(t, { status: 'stopped', url: srv.origin }, { readiness_timeout_ms: 1000 });
  await assert.rejects(launch({ ...fake, log: quietLog, readyIntervalMs: 20 }), (e) => e.code === 'SERVER_NOT_READY');
  assert.ok(!fake.calls().some((c) => c.includes('stop')));
});

test('defaults are sane', () => {
  assert.equal(DEFAULTS.use_pair_link, true);
  assert.ok(DEFAULTS.readiness_timeout_ms >= 10000);
});
