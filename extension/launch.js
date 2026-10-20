// Launcher page. open.code is redirected here; the service worker does the
// work and tells us where to go. We navigate with location.replace so this
// page never stays in the tab's history.

const $ = (id) => document.getElementById(id);
const STALLED_AFTER_MS = 8000;

// Completes "... and this time <reason>."
const REASONS = {
  link:
    'it was opened by a link (Opera also reports bookmarks opened from its Bookmarks page this way; ' +
    'use the bookmarks bar or the address bar instead)',
  form_submit: 'it came from a form or a search box on a web page',
  reload: 'the page was reloaded or restored',
  forward_back: 'you navigated back or forward to it',
  auto_toplevel: 'another application opened it',
  start_page: 'it was opened as a start page',
  unknown: 'the browser did not report how it was opened',
};

function show(section) {
  for (const id of ['working', 'blocked', 'error']) $(id).hidden = id !== section;
}

function setStatus(text) {
  show('working');
  $('status').textContent = text;
}

function showError(error) {
  show('error');
  document.title = 'OpenCode did not start';
  $('error-message').textContent = error.message || 'OpenCode could not be started.';
  $('error-hint').textContent = error.hint || '';
  $('error-code').textContent = error.code ? `Error ${error.code}` : '';
  $('error-log').textContent = error.log_file ? ` · log: ${error.log_file}` : '';
  $('error-details').hidden = !error.diagnostics;
  $('error-diagnostics').textContent = error.diagnostics || '';
  $('retry').focus();
}

async function main() {
  if (document.prerendering) {
    await new Promise((r) => document.addEventListener('prerenderingchange', r, { once: true }));
  }

  let navigating = false;
  const port = chrome.runtime.connect({ name: 'launcher' });

  port.onMessage.addListener((msg) => {
    switch (msg.type) {
      case 'progress':
        setStatus(msg.message || 'Working…');
        break;
      case 'blocked':
        show('blocked');
        document.title = 'OpenCode not started';
        $('blocked-reason').textContent = REASONS[msg.reason] || `the browser reported "${msg.reason}"`;
        $('go-back').focus();
        break;
      case 'navigate':
        navigating = true;
        setStatus('Opening OpenCode…');
        location.replace(msg.url);
        // The page stays alive until the new document commits; if that takes
        // this long the request is almost always queued behind the browser's
        // per-server connection limit.
        setTimeout(() => ($('stalled').hidden = false), STALLED_AFTER_MS);
        break;
      case 'error':
        showError(msg.error || {});
        break;
    }
  });

  port.onDisconnect.addListener(() => {
    if (!navigating) showError({ code: 'EXTENSION_DISCONNECTED', message: 'The extension stopped before OpenCode was ready.', hint: 'Reload this page to try again.' });
  });

  $('go-back').addEventListener('click', () => {
    if (history.length > 1) history.back();
    else location.replace('about:blank');
  });
  $('retry').addEventListener('click', () => {
    setStatus('Retrying…');
    document.title = 'Starting OpenCode…';
    port.postMessage({ type: 'retry' });
  });

  port.postMessage({ type: 'hello' });
}

main();
