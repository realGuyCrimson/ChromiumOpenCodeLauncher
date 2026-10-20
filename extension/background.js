import { NATIVE_HOST, decideLaunch, describeNativeError, isAddressBarSearchForTrigger, isSafeTargetUrl } from './lib/policy.js';

const LAUNCH_PAGE = chrome.runtime.getURL('launch.html');
// The host sends a heartbeat every few seconds; silence this long means it hung.
const IDLE_TIMEOUT_MS = 20000;
// Hard cap on a whole launch, independent of heartbeats.
const TOTAL_TIMEOUT_MS = 180000;
// How long the launcher page waits for the navigation record of its own tab.
const NAV_WAIT_MS = 2000;

// --- How did this tab reach launch.html? ------------------------------------
// Bookmark / URL trigger: the declarativeNetRequest rule redirects
// http(s)://open.code/ to launch.html; the committed navigation still carries
// the original transition (typed, auto_bookmark, link, ...), which tells us
// whether a person or a web page started it.
const navByTab = new Map();
const navWaiters = new Map();
// Address-bar trigger: we move the tab to launch.html ourselves, so that
// navigation's own transition is "link"; remember the user-initiated search
// transition it replaces instead.
const handoffs = new Map();

chrome.webNavigation.onCommitted.addListener(
  (d) => {
    if (d.frameId !== 0 || !isAddressBarSearchForTrigger(d)) return;
    handoffs.set(d.tabId, { transitionType: d.transitionType, transitionQualifiers: d.transitionQualifiers, at: Date.now() });
    chrome.tabs.update(d.tabId, { url: LAUNCH_PAGE }).catch(() => handoffs.delete(d.tabId));
  },
  // Only wake the worker for URLs that could possibly match.
  { url: [{ queryContains: 'open.code' }] },
);

chrome.webNavigation.onCommitted.addListener(
  (d) => {
    if (d.frameId !== 0) return;
    let info = { transitionType: d.transitionType, transitionQualifiers: d.transitionQualifiers, at: Date.now() };
    const handoff = handoffs.get(d.tabId);
    handoffs.delete(d.tabId);
    if (handoff && Date.now() - handoff.at < 10000) info = { ...handoff, at: Date.now() };
    const waiter = navWaiters.get(d.tabId);
    if (waiter) {
      navWaiters.delete(d.tabId);
      waiter(info);
    } else {
      navByTab.set(d.tabId, info);
    }
  },
  { url: [{ urlPrefix: LAUNCH_PAGE }] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  navByTab.delete(tabId);
  handoffs.delete(tabId);
});

function takeNavigation(tabId) {
  const info = navByTab.get(tabId);
  navByTab.delete(tabId);
  if (info && Date.now() - info.at < 30000) return Promise.resolve(info);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      navWaiters.delete(tabId);
      resolve(null);
    }, NAV_WAIT_MS);
    navWaiters.set(tabId, (i) => {
      clearTimeout(timer);
      resolve(i);
    });
  });
}

// --- Native host call --------------------------------------------------------
// One launch at a time: concurrent requests (two tabs, double click) share it.
let inflight = null;

function launchViaNativeHost(onProgress) {
  if (!inflight) {
    const listeners = new Set();
    inflight = { listeners, promise: runNativeLaunch(listeners).finally(() => (inflight = null)) };
  }
  inflight.listeners.add(onProgress);
  return inflight.promise.finally(() => inflight?.listeners.delete(onProgress));
}

function runNativeLaunch(listeners) {
  return new Promise((resolve) => {
    let port = null;
    let done = false;
    let idleTimer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      try {
        port?.disconnect();
      } catch {}
      resolve(result);
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => finish({ ok: false, error: { code: 'HOST_TIMEOUT', message: `The native host stopped responding for ${IDLE_TIMEOUT_MS / 1000} s.`, hint: 'See logs\\host.log inside the launcher folder.' } }),
        IDLE_TIMEOUT_MS,
      );
    };
    const totalTimer = setTimeout(
      () => finish({ ok: false, error: { code: 'HOST_TIMEOUT', message: `No result from the native host after ${TOTAL_TIMEOUT_MS / 1000} s.` } }),
      TOTAL_TIMEOUT_MS,
    );

    try {
      port = chrome.runtime.connectNative(NATIVE_HOST);
    } catch (err) {
      finish({ ok: false, error: describeNativeError(err && err.message) });
      return;
    }
    port.onMessage.addListener((msg) => {
      armIdle();
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') {
        for (const l of listeners) l({ type: 'progress', phase: String(msg.phase || ''), message: String(msg.message || '') });
      } else if (msg.type === 'result') {
        if (msg.ok && !isSafeTargetUrl(msg.url)) {
          finish({ ok: false, error: { code: 'UNSAFE_URL', message: 'The native host returned a URL that is not a local address; refusing to open it.' } });
        } else {
          finish(msg);
        }
      }
    });
    port.onDisconnect.addListener(() => finish({ ok: false, error: describeNativeError(chrome.runtime.lastError?.message) }));
    armIdle();
    port.postMessage({ type: 'launch', id: crypto.randomUUID().replaceAll('-', '') });
  });
}

// --- Launcher page connection -------------------------------------------------
chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender || {};
  if (port.name !== 'launcher' || sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(LAUNCH_PAGE) || sender.tab?.id == null) {
    port.disconnect();
    return;
  }
  const tabId = sender.tab.id;
  let connected = true;
  let authorized = false;
  port.onDisconnect.addListener(() => (connected = false));
  const post = (m) => {
    if (!connected) return;
    try {
      port.postMessage(m);
    } catch {
      connected = false;
    }
  };

  const start = async () => {
    authorized = true;
    post({ type: 'progress', phase: 'connecting', message: 'Contacting the native host' });
    const result = await launchViaNativeHost(post);
    if (result.ok) post({ type: 'navigate', url: result.url, started: !!result.started });
    else post({ type: 'error', error: result.error || { code: 'UNKNOWN', message: 'Launch failed.' } });
  };

  port.onMessage.addListener(async (msg) => {
    const type = msg && msg.type;
    if (type === 'hello') {
      const decision = decideLaunch(await takeNavigation(tabId));
      if (decision.auto) start();
      else post({ type: 'blocked', reason: decision.reason });
    } else if (type === 'retry' && authorized) {
      // Retry is only offered after an address-bar or bookmark launch failed.
      start();
    }
  });
});
