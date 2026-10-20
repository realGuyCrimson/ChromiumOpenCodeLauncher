import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULTS, loadConfig, normalizeConfig } from '../native-host/src/config.js';
import { withLock } from '../native-host/src/lock.js';
import { createLogger, redact } from '../native-host/src/log.js';
import { tempDir } from './helpers.mjs';

test('config: missing file gives defaults', (t) => {
  assert.deepEqual(loadConfig(path.join(tempDir(t), 'nope.json')), { ...DEFAULTS });
});

test('config: valid overrides apply, invalid ones are reported and ignored', () => {
  const warnings = [];
  const cfg = normalizeConfig(
    {
      _comment: 'ignored',
      readiness_timeout_ms: 5000,
      command_timeout_ms: 5,
      use_pair_link: 'yes',
      opencode_path: 'opencode.exe',
      extra: 1,
    },
    (w) => warnings.push(w),
  );
  assert.equal(cfg.readiness_timeout_ms, 5000);
  assert.equal(cfg.command_timeout_ms, DEFAULTS.command_timeout_ms);
  assert.equal(cfg.use_pair_link, true);
  assert.equal(cfg.opencode_path, null);
  assert.equal(warnings.length, 4);
});

test('config: opencode_path accepts only an absolute .exe', () => {
  assert.equal(normalizeConfig({ opencode_path: 'C:\\Tools\\opencode.exe' }).opencode_path, 'C:\\Tools\\opencode.exe');
  assert.equal(normalizeConfig({ opencode_path: 'C:\\Tools\\opencode.bat' }).opencode_path, null);
});

test('config: unreadable JSON falls back to defaults with a warning', (t) => {
  const file = path.join(tempDir(t), 'config.json');
  fs.writeFileSync(file, '{ not json');
  const warnings = [];
  assert.deepEqual(loadConfig(file, { warn: (w) => warnings.push(w) }), { ...DEFAULTS });
  assert.equal(warnings.length, 1);
});

test('redact: removes pairing codes, passwords, tokens and auth headers', () => {
  const text = [
    'link http://127.0.0.1:45278/auth/connect/AbC-12_xyz789QWert ok',
    'password=efmtYwhZsecretvalue123',
    '"password": "efmtYwhZ"',
    'Authorization: Basic b3BlbmNvZGU6c2VjcmV0',
    'cookie=opencode_session_45278=abc',
    'token 1795050220.Q2xhdWRlUmFuZG9tVG9rZW4xMjM0NTY3OA',
  ].join('\n');
  const out = redact(text);
  assert.doesNotMatch(out, /AbC-12_xyz789QWert|efmtYwhZ|b3BlbmNvZGU6c2VjcmV0|Q2xhdWRlUmFuZG9tVG9rZW4xMjM0NTY3OA/);
  assert.match(out, /\/auth\/connect\/\[redacted\]/);
});

test('redact: keeps ordinary paths and messages readable', () => {
  const p = 'C:\\Users\\name\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe';
  assert.equal(redact(p), p);
  assert.equal(redact('service already running at http://127.0.0.1:45278'), 'service already running at http://127.0.0.1:45278');
});

test('logger: writes redacted lines and rotates large files', (t) => {
  const file = path.join(tempDir(t), 'logs', 'host.log');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
  const log = createLogger(file);
  log.info('opened http://127.0.0.1:1/auth/connect/AbCdEf0123456789xyzQW');
  assert.ok(fs.existsSync(file + '.1'));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /INFO .*\/auth\/connect\/\[redacted\]/);
  assert.doesNotMatch(text, /AbCdEf0123456789xyzQW/);
});

test('lock: serialises concurrent holders', async (t) => {
  const file = path.join(tempDir(t), 'launch.lock');
  const order = [];
  const job = (name, ms) =>
    withLock(file, { waitMs: 5000, staleMs: 60000, pollMs: 10 }, async () => {
      order.push(name + ':start');
      await new Promise((r) => setTimeout(r, ms));
      order.push(name + ':end');
    });
  await Promise.all([job('a', 100), job('b', 10)]);
  assert.deepEqual(order.slice(0, 2), [order[0], order[0].replace('start', 'end')]);
  assert.equal(fs.existsSync(file), false);
});

test('lock: times out with LOCK_TIMEOUT while held, and breaks stale locks', async (t) => {
  const file = path.join(tempDir(t), 'launch.lock');
  fs.writeFileSync(file, '999999');
  await assert.rejects(withLock(file, { waitMs: 100, staleMs: 60000, pollMs: 10 }, async () => {}), (e) => e.code === 'LOCK_TIMEOUT');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  assert.equal(await withLock(file, { waitMs: 100, staleMs: 60000, pollMs: 10 }, async () => 'ran'), 'ran');
});
