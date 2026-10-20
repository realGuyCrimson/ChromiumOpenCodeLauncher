import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Cross-process mutex built on exclusive file creation. Each browser launch
// request runs in its own host process, so two quick launches (two tabs, a
// double click) would otherwise both run `opencode service start`.
// A lock older than staleMs is assumed to belong to a crashed host.
export async function withLock(file, { waitMs, staleMs, pollMs = 100 }, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > staleMs) {
          fs.rmSync(file, { force: true });
          continue;
        }
      } catch {
        continue; // removed between our open and stat; retry immediately
      }
      if (Date.now() >= deadline) {
        const e = new Error('another launch is still in progress');
        e.code = 'LOCK_TIMEOUT';
        throw e;
      }
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}
