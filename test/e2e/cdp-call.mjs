// node cdp-call.mjs <port> <Method> [<base64 of JSON params>]  -> prints the JSON result.
// Tiny helper for the PowerShell E2E script. Params are base64 because
// Windows PowerShell 5.1 mangles quotes in native command arguments.
const [port, method, b64 = ''] = process.argv.slice(2);
const params = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '{}';
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id !== 1) return;
  if (msg.error) {
    console.error(msg.error.message);
    process.exit(1);
  }
  console.log(JSON.stringify(msg.result));
  ws.close();
  process.exit(0);
};
ws.send(JSON.stringify({ id: 1, method, params: JSON.parse(params) }));
