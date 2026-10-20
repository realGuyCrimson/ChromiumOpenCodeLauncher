// Validation for everything that crosses the browser <-> host boundary and for
// URLs we hand back to the browser. The extension is treated as untrusted
// input: it can only choose an operation from a fixed list.

export const REQUEST_TYPES = Object.freeze(['ping', 'launch']);
const ALLOWED_KEYS = new Set(['type', 'id']);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function validateRequest(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'request must be a JSON object' };
  }
  for (const key of Object.keys(msg)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_REQUEST', message: `unexpected field "${key}"` };
    }
  }
  if (typeof msg.type !== 'string' || !REQUEST_TYPES.includes(msg.type)) {
    return { ok: false, code: 'UNSUPPORTED_REQUEST', message: 'type must be one of: ' + REQUEST_TYPES.join(', ') };
  }
  if (msg.id !== undefined && (typeof msg.id !== 'string' || !ID_PATTERN.test(msg.id))) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'id must match ' + ID_PATTERN };
  }
  return { ok: true, request: { type: msg.type, id: msg.id } };
}

export function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  // WHATWG URL normalises IPv4 literals, so a dotted quad check is enough.
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

function parseHttpUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url;
}

// The service URL printed by `opencode service status|start`, e.g.
// http://127.0.0.1:45278. Must be a bare loopback origin.
export function validateServiceUrl(value) {
  const url = parseHttpUrl(value);
  if (!url) return { ok: false, reason: 'not an http(s) URL without credentials' };
  if (!isLoopbackHostname(url.hostname)) {
    return { ok: false, reason: `host "${url.hostname}" is not a loopback address` };
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    return { ok: false, reason: 'service URL must not contain a path, query or fragment' };
  }
  return { ok: true, origin: url.origin };
}

// A one-time pairing link printed by `opencode pair`, e.g.
// http://127.0.0.1:45278/auth/connect/<code>. It must point at the same
// origin as the running service so we never send the browser elsewhere.
const PAIR_PATH = /^\/auth\/connect\/[A-Za-z0-9_-]{8,256}$/;

export function validatePairUrl(value, serviceOrigin) {
  const url = parseHttpUrl(value);
  if (!url) return { ok: false, reason: 'not an http(s) URL without credentials' };
  if (url.origin !== serviceOrigin) return { ok: false, reason: 'pairing link origin differs from the service origin' };
  if (!PAIR_PATH.test(url.pathname) || url.search || url.hash) {
    return { ok: false, reason: 'pairing link path is not /auth/connect/<code>' };
  }
  return { ok: true, url: url.href };
}
