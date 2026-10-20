// Smoke test for an installed native host, resolved the same way the browser
// does it: registry key -> host manifest -> "path" -> run through cmd.exe.
//
//   node scripts/smoke.mjs                 ping only (no side effects)
//   node scripts/smoke.mjs --launch        also run a real launch (starts the
//                                          OpenCode service if it is stopped)
//   node scripts/smoke.mjs --origin chrome-extension://<id>/   override caller
//
// The one-time sign-in link in a launch result is redacted before printing.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encodeMessage, MessageDecoder } from '../native-host/src/protocol.js';
import { redact } from '../native-host/src/log.js';

const HOST_NAME = 'local.chromium_opencode_launcher';

const args = process.argv.slice(2);
// Opera, Vivaldi and most Chromium browsers read Chrome's key; --registry-base
// exists so the installer can be tested without touching the real one.
const registryBase = args.includes('--registry-base') ? args[args.indexOf('--registry-base') + 1] : 'HKCU\\Software';
const REGISTRY_KEYS = [`${registryBase}\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`];
const wantLaunch = args.includes('--launch');
const originArg = args.includes('--origin') ? args[args.indexOf('--origin') + 1] : null;

function fail(msg) {
  console.error('FAIL ' + msg);
  process.exit(1);
}

function readRegistryDefault(key) {
  try {
    const out = execFileSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /REG_SZ\s+(.+)$/m.exec(out);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

let manifestPath = null;
for (const key of REGISTRY_KEYS) {
  manifestPath = readRegistryDefault(key);
  if (manifestPath) {
    console.log(`registry   ${key}\n        -> ${manifestPath}`);
    break;
  }
}
if (!manifestPath) fail('native host is not registered (run scripts\\install.ps1)');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.name !== HOST_NAME) fail(`manifest name is ${manifest.name}`);
if (manifest.type !== 'stdio') fail('manifest type must be stdio');
// "path" may be relative to the manifest's own directory, as Chromium allows on Windows.
const hostPath = path.resolve(path.dirname(manifestPath), manifest.path);
if (!fs.existsSync(hostPath)) fail(`manifest path does not exist: ${hostPath}`);
const origin = originArg || manifest.allowed_origins?.[0];
if (!origin) fail('manifest has no allowed_origins');
console.log(`host       ${hostPath}\norigin     ${origin}`);

// Chromium on Windows runs: cmd.exe /d /s /c ""<path>" <origin> --parent-window=<hwnd>"
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${hostPath}" ${origin} --parent-window=0"`], {
  windowsVerbatimArguments: true,
  windowsHide: true,
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => (stderr += d));

const decoder = new MessageDecoder({ maxBytes: 1024 * 1024 });
const pending = [];
child.stdout.on('data', (chunk) => {
  for (const frame of decoder.push(chunk)) {
    const value = frame.value ?? { decodeError: frame.error };
    if (value.type === 'progress') {
      if (!value.heartbeat) console.log(`progress   ${value.phase}: ${value.message}`);
      continue;
    }
    pending.shift()?.(value);
  }
});
const request = (msg) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for reply to ${msg.type}`)), wantLaunch ? 180000 : 15000);
    pending.push((v) => {
      clearTimeout(t);
      resolve(v);
    });
    child.stdin.write(encodeMessage(msg));
  });

try {
  const pong = await request({ type: 'ping' });
  if (pong.type !== 'pong') fail('unexpected ping reply: ' + JSON.stringify(pong));
  console.log(`ping       ok (host ${pong.host_version}, node ${pong.node_version})`);

  const bad = await request({ type: 'exec', cmd: 'calc.exe' });
  if (bad.ok !== false || !['INVALID_REQUEST', 'UNSUPPORTED_REQUEST'].includes(bad.error?.code)) {
    fail('host did not reject an unsupported request: ' + JSON.stringify(bad));
  }
  console.log(`reject     ok (forged request refused: ${bad.error.code})`);

  if (wantLaunch) {
    const t0 = Date.now();
    const res = await request({ type: 'launch' });
    if (!res.ok) fail('launch failed: ' + JSON.stringify(res.error, null, 2));
    console.log(`launch     ok in ${Date.now() - t0} ms: ${redact(res.url)} (service ${res.service_url}, started=${res.started})`);
  }
} catch (err) {
  fail(err.message + (stderr ? '\nhost stderr:\n' + stderr : ''));
} finally {
  child.stdin.end();
}
child.on('exit', (code) => {
  if (stderr.trim()) console.log('host stderr:\n' + stderr.trim());
  console.log(`exit       ${code}`);
  process.exit(code === 0 ? 0 : 1);
});
