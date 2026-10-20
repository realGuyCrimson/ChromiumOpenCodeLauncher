// Native messaging host for the Opera "open.code" launcher.
//
// Started by the browser as:  host.cmd chrome-extension://<id>/ --parent-window=<n>
// Speaks length-prefixed JSON on stdin/stdout. stdout is reserved for the
// protocol: nothing else may ever be written to it.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { withLock } from './lock.js';
import { createLogger, redact } from './log.js';
import { HostError, createOpenCode, launch, locateOpenCode } from './opencode.js';
import { MessageDecoder, encodeMessage } from './protocol.js';
import { validateRequest } from './validate.js';

export const HOST_NAME = 'local.chromium_opencode_launcher';
export const HOST_VERSION = '1.0.0';

export function resolveHome() {
  // <launcher folder>/native-host/src/host.js -> the launcher folder, which also
  // holds the generated host manifest, config.json, logs/ and state/.
  return process.env.OPERA_OPENCODE_LAUNCHER_HOME || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

// The browser already enforces allowed_origins; we re-check against the same
// installed host manifest so a manual or mis-registered start is refused too.
export function readAllowedOrigins(home) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(home, HOST_NAME + '.json'), 'utf8'));
    return Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins.filter((o) => typeof o === 'string') : [];
  } catch {
    return [];
  }
}

function errorPayload(err, log) {
  if (err instanceof HostError) return { ...err.toJSON(), log_file: log.file || undefined };
  if (err && err.code === 'LOCK_TIMEOUT') {
    return { code: 'BUSY', message: 'Another OpenCode launch is still running; try again in a moment.', log_file: log.file || undefined };
  }
  return { code: 'INTERNAL_ERROR', message: redact(err && err.message ? err.message : String(err)), log_file: log.file || undefined };
}

// Wire a host session to an input/output stream pair. Resolves once the input
// ends and any in-flight request has been answered.
export function runSession({ input, output, origin, allowedOrigins, config, log, makeOpenCode, launchFn = launch, lockFile, lockWaitMs }) {
  const send = (msg) => new Promise((resolve) => output.write(encodeMessage(msg), () => resolve()));
  const decoder = new MessageDecoder();
  const originAllowed = typeof origin === 'string' && allowedOrigins.includes(origin);
  if (!originAllowed) log.warn(`refusing caller origin ${JSON.stringify(origin)}`);

  let queue = Promise.resolve();
  let fatal = false;

  const handle = async (frame) => {
    if (!originAllowed) {
      await send({ type: 'result', ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'This native host only serves the OpenCode launcher extension.' } });
      return;
    }
    if (frame.error) {
      await send({ type: 'result', ok: false, error: { code: 'INVALID_REQUEST', message: frame.error } });
      return;
    }
    const v = validateRequest(frame.value);
    if (!v.ok) {
      log.warn(`rejected request: ${v.message}`);
      await send({ type: 'result', ok: false, error: { code: v.code, message: v.message } });
      return;
    }
    const { type, id } = v.request;
    if (type === 'ping') {
      await send({ type: 'pong', id, host_version: HOST_VERSION, node_version: process.version });
      return;
    }

    // type === 'launch'
    let phase = 'checking';
    let phaseMessage = 'Checking the OpenCode service';
    const progress = (p, m) => {
      phase = p;
      phaseMessage = m;
      send({ type: 'progress', id, phase, message: m });
    };
    const heartbeat = setInterval(() => send({ type: 'progress', id, phase, message: phaseMessage, heartbeat: true }), config.heartbeat_interval_ms);
    const t0 = Date.now();
    let reply;
    try {
      log.info('launch requested');
      const result = await withLock(lockFile, { waitMs: lockWaitMs, staleMs: lockWaitMs + 30000 }, async () => {
        const opencode = makeOpenCode();
        log.info(`using ${opencode.exe}`);
        return launchFn({ opencode, config, log, progress });
      });
      log.info(`launch ok in ${Date.now() - t0} ms (started=${result.started})`);
      reply = { type: 'result', id, ok: true, ...result };
    } catch (err) {
      const payload = errorPayload(err, log);
      log.error(`launch failed: ${payload.code}: ${payload.message}${payload.diagnostics ? '\n' + payload.diagnostics : ''}`);
      reply = { type: 'result', id, ok: false, error: payload };
    }
    clearInterval(heartbeat);
    await send(reply);
  };

  return new Promise((resolve) => {
    input.on('data', (chunk) => {
      if (fatal) return;
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        fatal = true;
        log.error(`protocol error: ${err.message}`);
        queue = queue.then(() => send({ type: 'result', ok: false, error: { code: err.code || 'PROTOCOL_ERROR', message: err.message } }));
        input.destroy();
        queue.then(resolve);
        return;
      }
      for (const frame of frames) queue = queue.then(() => handle(frame));
    });
    input.on('end', () => queue.then(resolve));
    input.on('close', () => queue.then(resolve));
    input.on('error', () => queue.then(resolve));
  });
}

function makeOpenCodeFactory(config) {
  return () => {
    const found = locateOpenCode({ configuredPath: config.opencode_path });
    return createOpenCode({ exe: found.path, config });
  };
}

function totalBudgetMs(config) {
  return config.command_timeout_ms * 2 + config.service_start_timeout_ms + config.readiness_timeout_ms;
}

// `node host.js --diagnose`: read-only self check used by the installer. Never
// reachable through native messaging (the browser passes the origin first).
async function diagnose(home) {
  const warnings = [];
  const config = loadConfig(path.join(home, 'config.json'), { warn: (w) => warnings.push(w) });
  const report = { host_version: HOST_VERSION, node: process.execPath, node_version: process.version, home, config, warnings };
  report.allowed_origins = readAllowedOrigins(home);
  try {
    const found = locateOpenCode({ configuredPath: config.opencode_path });
    report.opencode = found;
    const oc = createOpenCode({ exe: found.path, config });
    report.service = await oc.status();
  } catch (err) {
    report.error = err instanceof HostError ? err.toJSON() : { code: 'INTERNAL_ERROR', message: String(err.message || err) };
  }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

async function main() {
  const home = resolveHome();
  if (process.argv[2] === '--diagnose') {
    await diagnose(home);
    return;
  }
  const log = createLogger(path.join(home, 'logs', 'host.log'));
  const config = loadConfig(path.join(home, 'config.json'), { warn: log.warn });
  process.on('uncaughtException', (err) => {
    log.error(`uncaught: ${err.stack || err}`);
    process.exit(1);
  });
  await runSession({
    input: process.stdin,
    output: process.stdout,
    origin: process.argv[2],
    allowedOrigins: readAllowedOrigins(home),
    config,
    log,
    makeOpenCode: makeOpenCodeFactory(config),
    lockFile: path.join(home, 'state', 'launch.lock'),
    lockWaitMs: totalBudgetMs(config),
  });
  // stdout writes have been acknowledged by the time the session resolves;
  // exit explicitly so stray handles can't keep the host alive.
  process.exit(0);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
