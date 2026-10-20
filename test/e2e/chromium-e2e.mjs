// Optional browser end-to-end test. Drives an already running Opera instance
// over the DevTools protocol; it never touches your normal profile unless you
// point it at one. Start a throwaway instance first, for example:
//
//   "%LOCALAPPDATA%\Programs\Opera\opera.exe" --user-data-dir=%TEMP%\ool-e2e ^
//     --remote-debugging-port=9333 --no-first-run ^
//     --load-extension=<launcher folder>\extension about:blank
//
//   node test/e2e/chromium-e2e.mjs [--port 9333] [--only name,name]
//
// Each scenario navigates a fresh tab with an explicit transition type (the
// same value the browser records for a typed URL, bookmark click, omnibox
// search, or link) and checks where the tab ends up.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const port = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 9333;
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const EXTENSION_ID = 'gbcbaeookeochkfbglkclhclgcachemi';
const LAUNCH_PAGE = `chrome-extension://${EXTENSION_ID}/launch.html`;

const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

async function newTab() {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  return { targetId, sessionId };
}

async function tabUrl(targetId) {
  const { targetInfos } = await send('Target.getTargets');
  return targetInfos.find((t) => t.targetId === targetId)?.url;
}

async function evaluate(sessionId, expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
  return r.result?.value;
}

// Wait until the tab's URL satisfies pred, or time out.
async function waitForUrl(targetId, pred, timeoutMs = 60000, sessionId = null) {
  const deadline = Date.now() + timeoutMs;
  let url;
  while (Date.now() < deadline) {
    url = await tabUrl(targetId);
    if (url && pred(url)) return url;
    await sleep(200);
  }
  let detail = '';
  if (sessionId && url && url.startsWith(LAUNCH_PAGE)) {
    detail = ' ' + JSON.stringify(await evaluate(sessionId, `({ state: document.querySelector('section:not([hidden])')?.id,
      text: document.querySelector('section:not([hidden])')?.innerText.slice(0, 300) })`));
  }
  throw new Error(`timed out; tab is at ${url}${detail}`);
}

const isOpenCodeUi = (u) => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(u);

async function launcherState(sessionId) {
  return evaluate(
    sessionId,
    `(() => { const vis = (id) => { const e = document.getElementById(id); return !!e && !e.hidden; };
      return { working: vis('working'), blocked: vis('blocked'), error: vis('error'),
               hasLaunchButton: [...document.querySelectorAll('button')].some((b) => !b.closest('[hidden]') && /launch/i.test(b.textContent)),
               errorCode: document.getElementById('error-code')?.textContent || '' }; })()`,
  );
}

// Number of launches the installed native host has logged so far.
function hostLaunchCount() {
  const log = fileURLToPath(new URL('../../logs/host.log', import.meta.url));
  if (!fs.existsSync(log)) return 0;
  return fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('launch requested')).length;
}

async function historyUrls(sessionId) {
  const h = await send('Page.getNavigationHistory', {}, sessionId);
  return h.entries.map((e) => e.url);
}

const scenarios = {
  async bookmark() {
    const t = await newTab();
    await send('Page.navigate', { url: 'http://open.code/', transitionType: 'auto_bookmark' }, t.sessionId);
    const url = await waitForUrl(t.targetId, isOpenCodeUi);
    const hist = await historyUrls(t.sessionId);
    if (hist.some((u) => u.startsWith(LAUNCH_PAGE))) throw new Error('launch.html left in history: ' + hist.join(', '));
    return `bookmark -> ${url}; history: ${hist.join(' , ')}`;
  },
  async typedUrl() {
    const t = await newTab();
    await send('Page.navigate', { url: 'http://open.code/', transitionType: 'typed' }, t.sessionId);
    return `typed http://open.code/ -> ${await waitForUrl(t.targetId, isOpenCodeUi)}`;
  },
  async omniboxSearch() {
    const t = await newTab();
    const search = 'https://www.google.com/search?client=opera&q=open.code&sourceid=opera&ie=UTF-8&oe=UTF-8';
    await send('Page.navigate', { url: search, transitionType: 'generated' }, t.sessionId);
    return `omnibox search -> ${await waitForUrl(t.targetId, isOpenCodeUi, 30000, t.sessionId)}`;
  },
  // Links (and anything else not typed or bookmarked) must never launch.
  async linkIsBlocked() {
    const launchesBefore = hostLaunchCount();
    const t = await newTab();
    await send('Page.navigate', { url: 'http://open.code/', transitionType: 'link' }, t.sessionId);
    await waitForUrl(t.targetId, (u) => u.startsWith(LAUNCH_PAGE), 15000);
    let state;
    for (let i = 0; i < 25; i++) {
      state = await launcherState(t.sessionId);
      if (state?.blocked) break;
      await sleep(200);
    }
    if (!state?.blocked) throw new Error('block notice was not shown: ' + JSON.stringify(state));
    if (state.hasLaunchButton) throw new Error('block notice offers a way to launch');
    await sleep(3000);
    const still = await tabUrl(t.targetId);
    if (!still.startsWith(LAUNCH_PAGE)) throw new Error('link-initiated navigation launched anyway: ' + still);
    const launched = hostLaunchCount() - launchesBefore;
    if (launched !== 0) throw new Error(`native host was asked to launch ${launched} time(s)`);
    return 'link -> block notice, no launch button, native host not contacted';
  },
  async unrelatedUntouched() {
    const t = await newTab();
    const urls = [
      'https://www.google.com/search?q=open.codes',
      'https://www.google.com/search?q=how+to+open.code',
      'http://example.com/',
    ];
    const out = [];
    for (const u of urls) {
      await send('Page.navigate', { url: u, transitionType: 'typed' }, t.sessionId);
      await sleep(2500);
      const now = await tabUrl(t.targetId);
      if (now.startsWith('chrome-extension://') || isOpenCodeUi(now)) throw new Error(`${u} was intercepted -> ${now}`);
      out.push(`${u} -> ${now.slice(0, 70)}`);
    }
    return out.join('\n             ');
  },
  // Six open OpenCode tabs use up the browser's six connections to the
  // server (each keeps an event stream open); a seventh launch must explain
  // that instead of spinning silently. Writes a screenshot for inspection.
  async connectionLimit() {
    const holders = [];
    let base;
    for (let i = 0; i < 6; i++) {
      const t = await newTab();
      await send('Page.navigate', { url: 'http://open.code/', transitionType: 'auto_bookmark' }, t.sessionId);
      base = await waitForUrl(t.targetId, isOpenCodeUi);
      holders.push(t);
    }
    await sleep(2000);
    const t = await newTab();
    await send('Page.navigate', { url: 'http://open.code/', transitionType: 'auto_bookmark' }, t.sessionId);
    await sleep(12000);
    const stuckAt = await tabUrl(t.targetId);
    const shot = await send('Page.captureScreenshot', { format: 'png' }, t.sessionId);
    const file = new URL('./connection-limit.png', import.meta.url);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    for (const h of holders) await send('Target.closeTarget', { targetId: h.targetId });
    const after = await waitForUrl(t.targetId, isOpenCodeUi, 20000);
    return `7th tab waited at ${stuckAt.slice(0, 60)} (screenshot ${file.pathname.split('/').pop()}); after closing the others -> ${after} (base ${base})`;
  },
  // --only customUrl --url <url> [--transition typed]: where does this URL end up?
  async customUrl() {
    const url = args[args.indexOf('--url') + 1];
    const transitionType = args.includes('--transition') ? args[args.indexOf('--transition') + 1] : 'typed';
    const t = await newTab();
    await send('Page.navigate', { url, transitionType }, t.sessionId);
    try {
      return `${url} (${transitionType}) -> ${await waitForUrl(t.targetId, isOpenCodeUi, 15000)}`;
    } catch (err) {
      throw new Error(`${url} (${transitionType}): ${err.message}`);
    }
  },
  async errorShown() {
    // Expects the caller to have broken the host config (see README); just
    // reports what the launcher page shows.
    const t = await newTab();
    await send('Page.navigate', { url: 'http://open.code/', transitionType: 'typed' }, t.sessionId);
    await waitForUrl(t.targetId, (u) => u.startsWith(LAUNCH_PAGE), 15000);
    let state;
    for (let i = 0; i < 100; i++) {
      state = await launcherState(t.sessionId);
      if (state?.error) break;
      await sleep(200);
    }
    if (!state?.error) throw new Error('no error shown: ' + JSON.stringify(state));
    return `error panel shown: ${state.errorCode}`;
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(scenarios)) {
  if (only ? !only.includes(name) : ['errorShown', 'customUrl', 'connectionLimit'].includes(name)) continue;
  try {
    console.log(`PASS ${name.padEnd(20)} ${await fn()}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name.padEnd(20)} ${err.message}`);
  }
}
ws.close();
process.exit(failed ? 1 : 0);
