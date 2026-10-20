// Pure decision logic shared by the service worker and the Node test suite.

export const NATIVE_HOST = 'local.chromium_opencode_launcher';

// Navigation transitions that can only come from the user acting in the
// browser UI: typing in the address bar (typed / generated for a search),
// choosing a search keyword, or clicking a bookmark. Anything else - links,
// form posts, reloads, history navigation, or external apps - could have been
// triggered by a web page, so it never launches anything.
const USER_TRANSITIONS = new Set(['typed', 'generated', 'auto_bookmark', 'keyword', 'keyword_generated']);

export function decideLaunch(nav) {
  if (!nav) return { auto: false, reason: 'unknown' };
  const qualifiers = nav.transitionQualifiers || [];
  if (qualifiers.includes('forward_back')) return { auto: false, reason: 'forward_back' };
  if (USER_TRANSITIONS.has(nav.transitionType)) return { auto: true, reason: nav.transitionType };
  return { auto: false, reason: nav.transitionType || 'unknown' };
}

export const TRIGGER_TEXT = 'open.code';

// Opera's address bar treats a typed "open.code" as a search (".code" is not a
// known TLD), so typing it produces a navigation such as
//   https://www.google.com/search?client=opera&q=open.code&sourceid=opera...
// with transition "generated" - the type the browser uses only for a search
// chosen in the address bar. Matching on that transition plus a query
// parameter equal to exactly "open.code" works for any search engine and
// never fires for a search typed into a web page's own search box
// (form_submit) or for links.
export function isAddressBarSearchForTrigger(nav) {
  if (!nav || nav.transitionType !== 'generated') return false;
  if ((nav.transitionQualifiers || []).includes('forward_back')) return false;
  let url;
  try {
    url = new URL(nav.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  for (const value of url.searchParams.values()) {
    if (value.trim().toLowerCase() === TRIGGER_TEXT) return true;
  }
  return false;
}

export function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

// Second line of defence after the native host's own validation: only ever
// navigate the tab to a loopback http(s) URL without embedded credentials.
export function isSafeTargetUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && isLoopbackHostname(url.hostname);
}

const INSTALL_HINT = 'Run scripts\\install.ps1 from the project folder, then reload the extension.';

// chrome.runtime.lastError messages for native messaging failures.
export function describeNativeError(message) {
  const m = String(message || '');
  if (/not found/i.test(m)) {
    return { code: 'HOST_NOT_FOUND', message: 'The OpenCode launcher native host is not registered.', hint: INSTALL_HINT };
  }
  if (/forbidden/i.test(m)) {
    return {
      code: 'HOST_FORBIDDEN',
      message: "The native host is registered, but not for this extension's ID.",
      hint: 'Re-run scripts\\install.ps1 (pass -ExtensionId if you removed the manifest "key").',
    };
  }
  if (/exited/i.test(m)) {
    return { code: 'HOST_EXITED', message: 'The native host exited before answering.', hint: 'See logs\\host.log inside the launcher folder.' };
  }
  if (/communicating|invalid native messaging host name/i.test(m)) {
    return { code: 'HOST_PROTOCOL', message: 'Communication with the native host failed.', hint: INSTALL_HINT };
  }
  return { code: 'HOST_DISCONNECTED', message: m || 'The native host disconnected unexpectedly.', hint: INSTALL_HINT };
}
