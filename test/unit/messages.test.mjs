// lib/messages.js (SPEC §4.2, §4.7.9) against a stubbed runtime.sendMessage.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { installExtensionStub } from '../fixtures/stubs.mjs';

const ext = installExtensionStub();
const { MSG, EMBED_SIZE, send } = await import('../../src/lib/messages.js');

describe('constants', () => {
  test('MSG and EMBED_SIZE are exactly the SPEC strings', () => {
    assert.deepEqual({ ...MSG }, {
      RESOLVE: 'ibx:resolve', FETCH_MEDIA: 'ibx:fetchMedia', REPORT: 'ibx:report', GET_STATE: 'ibx:getState',
      RECHECK: 'ibx:recheck', PROXY_TEST: 'ibx:proxyTest', PROBE_RELAY: 'ibx:probeRelay', DEBUG_SET_CANARY: 'ibx:debugSetCanary'
    });
    assert.equal(EMBED_SIZE, 'ibx:embedSize');
  });
});

describe('send', () => {
  test('sends { type, ...payload } and resolves with the reply', async () => {
    ext.setSendMessage(async msg => ({ ok: true, echo: msg }));
    const r = await send(MSG.GET_STATE, { tabId: 7, includeRimgo: true });
    assert.deepEqual(r, { ok: true, echo: { type: 'ibx:getState', tabId: 7, includeRimgo: true } });
    assert.deepEqual(ext.sent.at(-1), { type: 'ibx:getState', tabId: 7, includeRimgo: true });
  });

  test('the payload defaults to {}', async () => {
    ext.setSendMessage(async () => ({ ok: true }));
    await send(MSG.RECHECK);
    assert.deepEqual(ext.sent.at(-1), { type: 'ibx:recheck' });
  });

  test('a falsy-but-defined reply is delivered', async () => {
    ext.setSendMessage(async () => ({ ok: false, reason: 'exhausted' }));
    assert.deepEqual(await send(MSG.RESOLVE, { url: 'https://i.imgur.com/z4d4kWk.jpg', tried: [], reason: 'initial' }), { ok: false, reason: 'exhausted' });
  });

  test('rejects on an undefined reply (no listener answered)', async () => {
    ext.setSendMessage(async () => undefined);
    await assert.rejects(send(MSG.GET_STATE));
  });

  test('rejects after timeoutMs when no reply comes', async () => {
    ext.setSendMessage(() => new Promise(() => {}));
    const t0 = Date.now();
    await assert.rejects(send(MSG.GET_STATE, {}, 50));
    assert.ok(Date.now() - t0 < 2000, 'timeoutMs is honoured');
  });

  test('rejects when sendMessage rejects or throws synchronously', async () => {
    ext.setSendMessage(() => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')));
    await assert.rejects(send(MSG.GET_STATE));
    ext.setSendMessage(() => { throw new Error('Extension context invalidated.'); });
    await assert.rejects(async () => send(MSG.GET_STATE));
  });
});
