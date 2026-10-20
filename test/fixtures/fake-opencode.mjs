// Stand-in for opencode.exe in tests. Behaviour comes from the JSON file named
// by FAKE_OC_STATE; every invocation is appended to FAKE_OC_CALLS.
//
// State keys (all optional):
//   status:        "stopped" | "running" | any other string printed verbatim
//   url:           service URL printed by status/start (default http://127.0.0.1:1)
//   startExit:     exit code for `service start` (default 0)
//   startOutput:   stdout for `service start` (default: url)
//   startStderr:   stderr for `service start`
//   startDelayMs:  delay before `service start` exits
//   becomeRunning: after a successful start, write status "running" back
//   pairOutput:    stdout for `pair` (default: a link for url)
//   pairExit:      exit code for `pair`
//   spawnGrandchild: start a detached process that inherits our stdio and
//                    outlives us (models a service forking off)
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const statePath = process.env.FAKE_OC_STATE;
const state = statePath ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
const args = process.argv.slice(2);
if (process.env.FAKE_OC_CALLS) fs.appendFileSync(process.env.FAKE_OC_CALLS, JSON.stringify(args) + '\n');

const url = state.url || 'http://127.0.0.1:1';
const cmd = args.join(' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (state.spawnGrandchild) {
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit', detached: true }).unref();
}

if (cmd === 'service status') {
  if (state.status === 'stopped' || !state.status) console.log('stopped');
  else if (state.status === 'running') console.log(url);
  else console.log(state.status);
} else if (cmd === 'service start') {
  if (state.startDelayMs) await sleep(state.startDelayMs);
  if (state.startStderr) process.stderr.write(state.startStderr + '\n');
  const code = state.startExit ?? 0;
  process.stdout.write((state.startOutput ?? url) + '\n');
  if (code === 0 && state.becomeRunning && statePath) {
    fs.writeFileSync(statePath, JSON.stringify({ ...state, status: 'running' }));
  }
  process.exitCode = code;
} else if (cmd === 'pair') {
  const out = state.pairOutput ?? `\n  Open a link to connect. Links work once and expire in 5 minutes.\n\n  ${url}/auth/connect/AbCdEf0123456789xyzQW\n`;
  process.stdout.write(out);
  process.exitCode = state.pairExit ?? 0;
} else {
  console.error('fake opencode: unknown command ' + cmd);
  process.exitCode = 2;
}
