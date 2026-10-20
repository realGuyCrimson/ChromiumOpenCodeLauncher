import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { redact } from './log.js';
import { validatePairUrl, validateServiceUrl } from './validate.js';

const winPath = path.win32;

export class HostError extends Error {
  constructor(code, message, { hint, diagnostics } = {}) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.diagnostics = diagnostics;
  }

  toJSON() {
    const out = { code: this.code, message: this.message };
    if (this.hint) out.hint = this.hint;
    if (this.diagnostics) out.diagnostics = this.diagnostics;
    return out;
  }
}

function getEnv(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// npm's cmd-shim writes:  "%dp0%\node_modules\@opencode\cli\bin\opencode.exe"   %*
// (older versions use %~dp0). Resolve that target so we can spawn the real
// executable directly; spawning .cmd files requires a shell, which we avoid.
export function resolveCmdShim(shimPath, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  let text;
  try {
    text = readFile(shimPath);
  } catch {
    return null;
  }
  const m = /"%~?dp0%?\\([^"%]+?\.exe)"/i.exec(text);
  if (!m) return null;
  const target = winPath.resolve(winPath.dirname(shimPath), m[1]);
  // The shim must not point outside its own directory tree.
  const rel = winPath.relative(winPath.dirname(shimPath), target);
  if (rel.startsWith('..') || winPath.isAbsolute(rel)) return null;
  return target;
}

// Locate opencode.exe. Only .exe files are accepted: .bat/.cmd/.ps1 wrappers
// (including any old personal launcher scripts on PATH) are never executed.
export function locateOpenCode({
  configuredPath = null,
  env = process.env,
  exists = isFile,
  readFile,
} = {}) {
  const tried = [];
  const attempt = (p, source) => {
    tried.push(p);
    return exists(p) ? { path: p, source } : null;
  };

  if (configuredPath) {
    const hit = attempt(configuredPath, 'config');
    if (hit) return hit;
    throw new HostError('OPENCODE_NOT_FOUND', `opencode_path from config.json does not exist: ${configuredPath}`, {
      hint: 'Fix or remove "opencode_path" in config.json.',
    });
  }

  const pathDirs = (getEnv(env, 'PATH') || '')
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && winPath.isAbsolute(d)); // ignore relative entries such as "."

  for (const dir of pathDirs) {
    const exe = attempt(winPath.join(dir, 'opencode.exe'), 'PATH');
    if (exe) return exe;
    const shim = winPath.join(dir, 'opencode.cmd');
    if (exists(shim)) {
      const target = resolveCmdShim(shim, readFile);
      if (target) {
        const hit = attempt(target, 'PATH (npm shim)');
        if (hit) return hit;
      }
    }
  }

  const appData = getEnv(env, 'APPDATA');
  const localAppData = getEnv(env, 'LOCALAPPDATA');
  const home = getEnv(env, 'USERPROFILE');
  const programData = getEnv(env, 'ProgramData');
  const known = [
    appData && winPath.join(appData, 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
    appData && winPath.join(appData, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    home && winPath.join(home, '.opencode', 'bin', 'opencode.exe'),
    home && winPath.join(home, '.bun', 'bin', 'opencode.exe'),
    home && winPath.join(home, 'scoop', 'shims', 'opencode.exe'),
    localAppData && winPath.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'opencode.exe'),
    programData && winPath.join(programData, 'chocolatey', 'bin', 'opencode.exe'),
  ].filter(Boolean);
  for (const p of known) {
    const hit = attempt(p, 'known location');
    if (hit) return hit;
  }

  throw new HostError('OPENCODE_NOT_FOUND', 'Could not find opencode.exe.', {
    hint: 'Install OpenCode (npm i -g @opencode/cli) or set "opencode_path" in config.json.',
    diagnostics: 'Looked in:\n' + tried.join('\n'),
  });
}

function tail(text, max = 4000) {
  const t = redact(String(text || '').trim());
  return t.length > max ? '…' + t.slice(-max) : t;
}

function describeRun(args, r) {
  const parts = [`$ opencode ${args.join(' ')}`];
  if (r.timedOut) parts.push('(timed out)');
  else parts.push(`(exit code ${r.code})`);
  if (r.stdout.trim()) parts.push('stdout:\n' + tail(r.stdout));
  if (r.stderr.trim()) parts.push('stderr:\n' + tail(r.stderr));
  return parts.join('\n');
}

// Run a command without a shell. Resolves on exit; if a detached grandchild
// keeps the pipes open we stop waiting for them one second after exit.
export function runCommand(exe, args, { timeoutMs, prefixArgs = [], env = process.env, maxOutput = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(exe, [...prefixArgs, ...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      reject(spawnFailure(err, exe));
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { if (stdout.length < maxOutput) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < maxOutput) stderr += d; });

    let settled = false;
    let exitCode = null;
    let graceTimer = null;
    const timer = setTimeout(() => {
      child.kill(); // only the process we spawned, by handle
      finish(null, true);
    }, timeoutMs);
    const finish = (code, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, timedOut, stdout, stderr });
    };
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      reject(spawnFailure(err, exe));
    });
    child.on('exit', (code) => {
      exitCode = code;
      graceTimer = setTimeout(() => finish(exitCode, false), 1000);
    });
    child.on('close', (code) => finish(exitCode ?? code, false));
  });
}

function spawnFailure(err, exe) {
  if (err.code === 'ENOENT') {
    return new HostError('OPENCODE_NOT_FOUND', `opencode executable disappeared: ${exe}`, {
      hint: 'Reinstall OpenCode or update "opencode_path" in config.json.',
    });
  }
  return new HostError('SPAWN_FAILED', `Could not start ${exe}: ${err.code || err.message}`, {
    hint: 'Check that the file is a working opencode.exe and is not blocked by antivirus.',
  });
}

const URL_LINE = /^https?:\/\/\S+$/;

// `opencode service status` prints "stopped" or the service URL.
export function parseServiceStatus(stdout) {
  const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => l.toLowerCase() === 'stopped')) return { running: false };
  const url = lines.find((l) => URL_LINE.test(l));
  return url ? { running: true, url } : null;
}

// `opencode service start` prints the service URL once it is listening.
export function parseServiceStart(stdout) {
  const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => URL_LINE.test(l)) || null;
}

// Pick the pairing link for our service out of `opencode pair` output.
export function parsePairOutput(stdout, serviceOrigin) {
  const candidates = String(stdout).match(/https?:\/\/[^\s"'<>]+/g) || [];
  for (const c of candidates) {
    const v = validatePairUrl(c.replace(/[.,;)]+$/, ''), serviceOrigin);
    if (v.ok) return v.url;
  }
  return null;
}

const NEEDS_V2_HINT =
  'This launcher drives the OpenCode 2.x background service (`opencode service ...`). ' +
  'Check `opencode --version` and upgrade with `opencode upgrade` if it is older.';

export function createOpenCode({ exe, prefixArgs = [], env = process.env, config }) {
  const run = (args, timeoutMs) => runCommand(exe, args, { timeoutMs, prefixArgs, env });

  return {
    exe,

    async status() {
      const args = ['service', 'status'];
      const r = await run(args, config.command_timeout_ms);
      if (r.timedOut) {
        throw new HostError('COMMAND_TIMEOUT', '`opencode service status` did not finish in time.', {
          diagnostics: describeRun(args, r),
        });
      }
      const parsed = r.code === 0 ? parseServiceStatus(r.stdout) : null;
      if (!parsed) {
        throw new HostError('UNEXPECTED_OUTPUT', 'Could not read the OpenCode service status.', {
          hint: NEEDS_V2_HINT,
          diagnostics: describeRun(args, r),
        });
      }
      return parsed;
    },

    async start() {
      const args = ['service', 'start'];
      const r = await run(args, config.service_start_timeout_ms);
      if (r.timedOut) {
        throw new HostError('SERVICE_START_TIMEOUT', `\`opencode service start\` did not finish within ${config.service_start_timeout_ms} ms.`, {
          hint: 'Run `opencode service start` in a terminal to see what it is waiting for, or raise service_start_timeout_ms.',
          diagnostics: describeRun(args, r),
        });
      }
      const url = r.code === 0 ? parseServiceStart(r.stdout) : null;
      if (!url) {
        throw new HostError('SERVICE_START_FAILED', 'OpenCode failed to start its background service.', {
          hint: 'Run `opencode service start` in a terminal for details. ' + NEEDS_V2_HINT,
          diagnostics: describeRun(args, r),
        });
      }
      return { url };
    },

    async pair(serviceOrigin) {
      const args = ['pair'];
      const r = await run(args, config.command_timeout_ms);
      if (r.timedOut || r.code !== 0) {
        throw new HostError('PAIR_FAILED', 'Could not create a one-time sign-in link with `opencode pair`.', {
          hint: 'Run `opencode pair` in a terminal for details.',
          diagnostics: describeRun(args, r),
        });
      }
      const link = parsePairOutput(r.stdout, serviceOrigin);
      if (!link) {
        throw new HostError('PAIR_LINK_NOT_FOUND', `\`opencode pair\` did not print a sign-in link for ${serviceOrigin}.`, {
          hint: 'Only loopback links for the running service are accepted.',
          diagnostics: describeRun(args, r),
        });
      }
      return link;
    },
  };
}

// One HTTP probe without credentials. 401 from /api/info means "up, needs
// auth", which is exactly what an unauthenticated readiness check expects.
export function httpProbe(url, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { agent: false, timeout: timeoutMs, headers: { accept: '*/*' } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, contentType: String(res.headers['content-type'] || '') });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (err) => resolve({ error: err.code || err.message }));
  });
}

export async function checkReady(origin, probe = httpProbe) {
  const api = await probe(origin + '/api/info');
  if (api.error) return { ready: false, detail: `GET /api/info: ${api.error}` };
  if (api.status !== 200 && api.status !== 401) return { ready: false, detail: `GET /api/info returned HTTP ${api.status}` };
  const ui = await probe(origin + '/');
  if (ui.error) return { ready: false, detail: `GET /: ${ui.error}` };
  if (ui.status !== 200 || !/text\/html/i.test(ui.contentType)) {
    return { ready: false, detail: `GET / returned HTTP ${ui.status} (${ui.contentType || 'no content type'})` };
  }
  return { ready: true };
}

export async function waitForReady(origin, { timeoutMs, intervalMs = 250, probe = httpProbe } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let last;
  for (;;) {
    last = await checkReady(origin, probe);
    if (last.ready) return { elapsedMs: Date.now() - started };
    if (Date.now() >= deadline) break;
    await sleep(intervalMs);
  }
  throw new HostError('SERVER_NOT_READY', `OpenCode at ${origin} did not become ready within ${timeoutMs} ms.`, {
    hint: 'Check `opencode service status`; if it is stuck, `opencode service restart` (this launcher never restarts or stops it for you).',
    diagnostics: 'Last check: ' + last.detail,
  });
}

// Start-or-reuse the service, wait for readiness, and return the URL the tab
// should open.
export async function launch({ opencode, config, log, progress = () => {}, probe = httpProbe, readyIntervalMs }) {
  progress('checking', 'Checking the OpenCode service');
  const status = await opencode.status();
  let rawUrl;
  let started = false;
  if (status.running) {
    rawUrl = status.url;
    log.info(`service already running at ${rawUrl}; reusing it`);
  } else {
    progress('starting', 'Starting the OpenCode background service');
    log.info('service stopped; running `opencode service start`');
    rawUrl = (await opencode.start()).url;
    started = true;
    log.info(`service started at ${rawUrl}`);
  }

  const svc = validateServiceUrl(rawUrl);
  if (!svc.ok) {
    throw new HostError('UNSAFE_SERVICE_URL', `Refusing to open OpenCode service URL ${rawUrl}: ${svc.reason}.`, {
      hint: 'This launcher only opens OpenCode on 127.0.0.1/localhost. Check `opencode service get hostname`.',
    });
  }

  progress('waiting', `Waiting for ${svc.origin} to respond`);
  const ready = await waitForReady(svc.origin, { timeoutMs: config.readiness_timeout_ms, probe, intervalMs: readyIntervalMs });
  log.info(`service ready after ${ready.elapsedMs} ms`);

  let url = svc.origin + '/';
  if (config.use_pair_link) {
    progress('pairing', 'Creating a one-time sign-in link');
    url = await opencode.pair(svc.origin);
  }
  return { url, service_url: svc.origin + '/', started, paired: config.use_pair_link };
}
