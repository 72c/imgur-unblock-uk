// lib/api.js: the namespace guard of SPEC §4.0/§4.7.1:
//   api = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome   (undefined in Node)
// lib/api.js evaluates this once at import time, so every case imports a fresh module instance
// (a distinct ?query in the module URL) after setting up the globals.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

let n = 0;
const freshApi = () => import(`../../src/lib/api.js?case=${++n}`);

function fakeNamespace(base, id = 'ext-id') {
  return { runtime: { id, getURL: p => base + String(p).replace(/^\//, '') } };
}

afterEach(() => {
  delete globalThis.chrome;
  delete globalThis.browser;
});

describe('lib/api.js namespace selection', () => {
  test('in Node, with no extension globals, api is undefined and importing does not throw', async () => {
    const m = await freshApi();
    assert.equal(m.api, undefined);
    for (const f of ['family', 'viewerUrl', 'extOrigin']) assert.equal(typeof m[f], 'function', f);
  });

  test('Chromium (chrome only): api is chrome', async () => {
    const chrome = fakeNamespace('chrome-extension://abcdefghijklmnopabcdefghijklmnop/');
    globalThis.chrome = chrome;
    const m = await freshApi();
    assert.equal(m.api, chrome);
    assert.equal(m.family(), 'chromium');
    assert.equal(m.viewerUrl(), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/viewer.html');
    assert.equal(m.extOrigin(), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
  });

  test('Edge 155 / Firefox (browser with runtime.id): api is browser', async () => {
    const chrome = fakeNamespace('chrome-extension://abcdefghijklmnopabcdefghijklmnop/');
    const browser = fakeNamespace('chrome-extension://abcdefghijklmnopabcdefghijklmnop/');
    globalThis.chrome = chrome;
    globalThis.browser = browser;
    const m = await freshApi();
    assert.equal(m.api, browser);
  });

  test('a page element id="browser" (no runtime.id) cannot replace the namespace', async () => {
    const chrome = fakeNamespace('chrome-extension://abcdefghijklmnopabcdefghijklmnop/');
    globalThis.chrome = chrome;
    globalThis.browser = { tagName: 'DIV', id: 'browser' }; // what named-property lookup would return
    assert.equal((await freshApi()).api, chrome);
    globalThis.browser = { runtime: {} }; // runtime without id
    assert.equal((await freshApi()).api, chrome);
  });

  test('Firefox: family() is firefox and the origin is the moz-extension UUID', async () => {
    const base = 'moz-extension://0d6c1b3e-8a52-4c9e-9f1d-2b7a4e6c8d10/';
    const browser = fakeNamespace(base, 'imgur-unblock-uk@extension.local');
    globalThis.browser = browser;
    const m = await freshApi();
    assert.equal(m.api, browser);
    assert.equal(m.family(), 'firefox');
    assert.equal(m.viewerUrl(), `${base}pages/viewer.html`);
    assert.equal(m.extOrigin(), 'moz-extension://0d6c1b3e-8a52-4c9e-9f1d-2b7a4e6c8d10');
  });
});
