import fs from 'node:fs';
import path from 'node:path';

// Host configuration lives in <install dir>\config.json and is only ever read
// from disk; nothing in it can be supplied by the extension.
export const DEFAULTS = Object.freeze({
  // Absolute path to opencode.exe. null = auto-detect (PATH, npm shim, common
  // package-manager locations).
  opencode_path: null,
  // `opencode service start` must exit within this time.
  service_start_timeout_ms: 30000,
  // After the service reports its URL, how long to wait for HTTP readiness.
  readiness_timeout_ms: 30000,
  // Timeout for the quick commands: `service status`, `pair`.
  command_timeout_ms: 15000,
  // true: navigate to a fresh one-time `opencode pair` link, which signs the
  // browser in and redirects to the UI. false: navigate to the bare service
  // URL (only useful if the browser already holds a session cookie).
  use_pair_link: true,
  // How often to send progress heartbeats so the extension knows we're alive.
  heartbeat_interval_ms: 5000,
});

const BOUNDS = {
  service_start_timeout_ms: [1000, 300000],
  readiness_timeout_ms: [1000, 300000],
  command_timeout_ms: [1000, 120000],
  heartbeat_interval_ms: [500, 15000],
};

export function loadConfig(file, { warn = () => {} } = {}) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`ignoring unreadable config ${file}: ${err.message}`);
    return { ...DEFAULTS };
  }
  return normalizeConfig(raw, warn);
}

export function normalizeConfig(raw, warn = () => {}) {
  const cfg = { ...DEFAULTS };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warn('config must be a JSON object; using defaults');
    return cfg;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith('$') || key.startsWith('_')) continue; // comments / schema
    if (!(key in DEFAULTS)) {
      warn(`unknown config key "${key}" ignored`);
      continue;
    }
    if (key in BOUNDS) {
      const [min, max] = BOUNDS[key];
      if (!Number.isInteger(value) || value < min || value > max) {
        warn(`config ${key} must be an integer in [${min}, ${max}]; using ${DEFAULTS[key]}`);
        continue;
      }
      cfg[key] = value;
    } else if (key === 'use_pair_link') {
      if (typeof value !== 'boolean') {
        warn('config use_pair_link must be true or false');
        continue;
      }
      cfg[key] = value;
    } else if (key === 'opencode_path') {
      if (value === null) continue;
      if (typeof value !== 'string' || !path.isAbsolute(value) || !/\.exe$/i.test(value)) {
        warn('config opencode_path must be null or an absolute path to an .exe');
        continue;
      }
      cfg[key] = value;
    }
  }
  return cfg;
}
