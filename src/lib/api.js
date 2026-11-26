// lib/api.js — the single place that resolves the WebExtension namespace (SPEC §4.0, §4.7.1).
//
// `browser` is used only when `browser.runtime.id` exists. That is the same guard webextension-polyfill
// uses, and it stops a page element with id="browser" from replacing the namespace through the window's
// named-property lookup (Chromium 121–147 has no native `browser`). In Node (unit tests) both globals are
// absent and `api` is undefined; no lib module touches `api` at module top level, so every lib module
// still imports there.

export const api = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

function requireRuntime() {
  const rt = api?.runtime;
  if (!rt || typeof rt.getURL !== 'function') throw new Error('Extension API unavailable');
  return rt;
}

/** 'firefox' when the extension origin is moz-extension:, otherwise 'chromium'. */
export function family() {
  let base = '';
  try {
    base = String(api?.runtime?.getURL?.('') ?? '');
  } catch {
    base = '';
  }
  return base.startsWith('moz-extension:') ? 'firefox' : 'chromium';
}

/** Absolute URL of the Viewer page (SPEC §4.4). */
export function viewerUrl() {
  return requireRuntime().getURL('pages/viewer.html');
}

/** Origin of the extension, e.g. chrome-extension://<id> or moz-extension://<uuid>. */
export function extOrigin() {
  const u = new URL(requireRuntime().getURL(''));
  // Browsers give extension schemes a real origin; a strict WHATWG URL (Node) reports 'null' for them.
  return u.origin !== 'null' ? u.origin : `${u.protocol}//${u.host}`;
}
