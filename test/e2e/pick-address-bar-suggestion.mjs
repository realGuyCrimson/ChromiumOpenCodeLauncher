// After type-in-address-bar.ps1 has put text into a test Opera's address bar,
// this "presses Enter" by clicking the dropdown's active (default) suggestion
// with a trusted DevTools mouse event, which opens the same match Enter would.
// No OS focus or real input is used.
//
//   node test/e2e/pick-address-bar-suggestion.mjs [port]
import { setTimeout as sleep } from 'node:timers/promises';

const port = Number(process.argv[2] || 9333);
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
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    setTimeout(() => resolve({ timeout: method }), 8000);
  });

const { result: { targetInfos } } = await send('Target.getTargets');
const dropdown = targetInfos.find((t) => t.url === 'chrome://address-bar-dropdown/');
if (!dropdown) throw new Error('address bar dropdown target not found');
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: dropdown.targetId, flatten: true });
const r = await send(
  'Runtime.evaluate',
  {
    expression: `(() => { const el = document.querySelector('[class*="SuggestionLine_active"]');
      if (!el) return null; const b = el.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, text: el.textContent.trim(), href: el.getAttribute('href') }; })()`,
    returnByValue: true,
  },
  sessionId,
);
const target = r.result?.result?.value;
if (!target) throw new Error('no active suggestion in the dropdown (type something first)');
console.log(`active suggestion: "${target.text}" -> ${target.href}`);

const before = new Set(targetInfos.filter((t) => t.type === 'page').map((t) => `${t.targetId} ${t.url}`));
for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, sessionId);
}

// Report what happened to the page targets for a few seconds.
const seen = [];
for (let i = 0; i < 40; i++) {
  await sleep(250);
  const { result } = await send('Target.getTargets');
  for (const t of result.targetInfos.filter((t) => t.type === 'page')) {
    const key = `${t.targetId} ${t.url}`;
    if (!before.has(key) && !seen.includes(key)) seen.push(key);
  }
  if (seen.some((k) => /http:\/\/127\.0\.0\.1:\d+\/$/.test(k))) break;
}
for (const k of seen) console.log('  ' + k.slice(0, 8) + ' ' + k.slice(k.indexOf(' ') + 1).replace(/connect\/[^\s"]+/g, 'connect/<code>'));
ws.close();
process.exit(0);
