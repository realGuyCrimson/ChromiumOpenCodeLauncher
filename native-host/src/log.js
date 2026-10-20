import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 1024 * 1024;

// Pairing codes are bearer credentials for five minutes; service passwords
// and session tokens are long random strings. Strip all of them from anything
// that is logged or echoed back as diagnostics.
export function redact(text) {
  return String(text)
    .replace(/(\/auth\/connect\/)[^\s"'<>]+/g, '$1[redacted]')
    // Before the key=value rule, which would otherwise take the scheme word
    // ("Basic") for the secret and leave the credentials behind it.
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1 [redacted]')
    .replace(/((?:password|passwd|token|secret|session|authorization|cookie)\S*?\s*[:=]\s*)("?)(?!(?:Basic|Bearer) \[redacted\])[^\s"]+\2/gi, '$1$2[redacted]$2')
    .replace(/[A-Za-z0-9+/_-]{24,}={0,2}/g, (m) => (looksRandom(m) ? '[redacted]' : m));
}

// Random tokens mix upper case, lower case and digits; long path segments and
// identifiers like "c--Users-name-project" usually don't.
function looksRandom(s) {
  return /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);
}

export function createLogger(file) {
  let ready = false;
  const write = (level, message) => {
    if (!file) return;
    try {
      if (!ready) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
          if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, file + '.1');
        } catch {}
        ready = true;
      }
      fs.appendFileSync(file, `${new Date().toISOString()} ${level} [${process.pid}] ${redact(message)}\n`);
    } catch {
      // Logging must never break the host; stdout is reserved for the protocol.
    }
  };
  return {
    file,
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
  };
}

export const nullLogger = { file: null, info() {}, warn() {}, error() {} };
