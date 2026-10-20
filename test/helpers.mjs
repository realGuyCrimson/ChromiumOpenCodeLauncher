import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../native-host/src/config.js';
import { createOpenCode } from '../native-host/src/opencode.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FAKE_OPENCODE = path.join(ROOT, 'test', 'fixtures', 'fake-opencode.mjs');

export function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ool-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A fake opencode driven by a state file, plus a record of every call.
export function fakeOpenCode(t, state, configOverrides = {}) {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'state.json');
  const callsPath = path.join(dir, 'calls.log');
  fs.writeFileSync(statePath, JSON.stringify(state));
  const config = { ...DEFAULTS, command_timeout_ms: 10000, service_start_timeout_ms: 10000, readiness_timeout_ms: 3000, ...configOverrides };
  const env = { ...process.env, FAKE_OC_STATE: statePath, FAKE_OC_CALLS: callsPath };
  const opencode = createOpenCode({ exe: process.execPath, prefixArgs: [FAKE_OPENCODE], env, config });
  return {
    opencode,
    config,
    setState: (s) => fs.writeFileSync(statePath, JSON.stringify(s)),
    calls: () => (fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

// Minimal stand-in for the OpenCode HTTP server. `api` and `root` are
// arrays of statuses served in order (the last one repeats).
export async function fakeServer(t, { api = [401], root = [200], rootType = 'text/html; charset=utf-8' } = {}) {
  const hits = { api: 0, root: 0 };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/info') {
      const status = api[Math.min(hits.api++, api.length - 1)];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    } else {
      const status = root[Math.min(hits.root++, root.length - 1)];
      res.writeHead(status, { 'content-type': rootType });
      res.end('<!doctype html>');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return { origin: `http://127.0.0.1:${server.address().port}`, hits };
}

export const quietLog = { file: null, info() {}, warn() {}, error() {} };
