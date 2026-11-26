// lib/net.js (SPEC §4.7.8, §4.0 marker rule). fetch() is stubbed: nothing leaves the process.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { installFetchStub, textResponse } from '../fixtures/stubs.mjs';
import { readFixture, sha256Hex as nodeSha256 } from '../fixtures/support.mjs';

const net = installFetchStub();
const { isImgurUrl, addMarker, fetchWithTimeout, internalFetch, bytesToBase64, sha256Hex } = await import('../../src/lib/net.js');
const { DNR_MARKER_RE } = await import('../../src/lib/imgur-url.js');

describe('isImgurUrl', () => {
  test('host matches /(^|\\.)imgur\\.(com|io)$/i', () => {
    for (const u of ['https://i.imgur.com/x.jpg', 'https://imgur.com/', 'https://api.imgur.com/3/x', 'https://i.stack.imgur.com/x.png',
      'http://IMGUR.IO/a', 'https://m.imgur.io/a/x']) {
      assert.equal(isImgurUrl(u), true, u);
    }
    for (const u of ['https://imgur.net/x', 'https://notimgur.com/x', 'https://evil.com/?u=https://i.imgur.com/x.jpg', 'https://imgur.com.evil.com/',
      'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg']) {
      assert.equal(isImgurUrl(u), false, u);
    }
  });
});

describe('addMarker', () => {
  const rows = [
    ['https://i.imgur.com/J5LVHEL.jpg', 'https://i.imgur.com/J5LVHEL.jpg?ibx=1'],
    ['https://i.imgur.com/J5LVHEL.jpg?t=123', 'https://i.imgur.com/J5LVHEL.jpg?t=123&ibx=1'],
    ['https://i.imgur.com/z4d4kWk.gifv', 'https://i.imgur.com/z4d4kWk.gifv?ibx=1'],
    ['https://imgur.com/a/0gqRnTf#frag', 'https://imgur.com/a/0gqRnTf?ibx=1#frag'],
    ['https://imgur.com/search?q=cat', 'https://imgur.com/search?q=cat&ibx=1']
  ];
  for (const [input, expected] of rows) test(`${input} → ${expected}`, () => assert.equal(addMarker(input), expected));

  test('non-imgur URLs are returned unchanged', () => {
    for (const u of ['https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg', 'https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4',
      'https://r.opnxng.com/a/0gqRnTf']) {
      assert.equal(addMarker(u), u);
    }
  });

  test('every marked imgur URL matches DNR_MARKER_RE (rules 1/2 let internal fetches through)', () => {
    const re = new RegExp(DNR_MARKER_RE);
    for (const u of ['https://i.imgur.com/J5LVHEL.jpg', `https://i.imgur.com/J5LVHEL.jpg?t=${Date.now()}`, 'https://i.imgur.com/X4HOGfd.gifv',
      'https://imgur.com/a/0gqRnTf#frag', 'https://i.imgur.com/favicon.ico?prime=1', 'https://i.imgur.io/J5LVHEL.jpg']) {
      assert.ok(re.test(addMarker(u)), addMarker(u));
    }
  });
});

describe('bytesToBase64 / sha256Hex', () => {
  test('bytesToBase64 matches Buffer for sizes around the 0x8000 chunk boundary', () => {
    for (const len of [0, 1, 2, 3, 0x7fff, 0x8000, 0x8001, 70001]) {
      const u8 = new Uint8Array(len);
      for (let i = 0; i < len; i++) u8[i] = (i * 131 + 7) & 0xff;
      assert.equal(bytesToBase64(u8), Buffer.from(u8).toString('base64'), `length ${len}`);
    }
  });

  test('bytesToBase64 of the placeholder fixture', () => {
    const buf = readFixture('placeholder.png');
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    assert.equal(bytesToBase64(u8), buf.toString('base64'));
  });

  test('sha256Hex of an ArrayBuffer', async () => {
    const buf = readFixture('placeholder.png');
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    assert.equal(await sha256Hex(ab), 'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187');
    assert.equal(await sha256Hex(new ArrayBuffer(0)), nodeSha256(Buffer.alloc(0)));
  });
});

describe('fetchWithTimeout', () => {
  test('resolves with the response and passes init through', async () => {
    net.setHandler(() => textResponse('hello'));
    const res = await fetchWithTimeout('https://example.test/a', { method: 'HEAD', headers: { 'x-a': '1' } }, 2000);
    assert.equal(await res.text(), 'hello');
    const call = net.calls.at(-1);
    assert.equal(call.url, 'https://example.test/a');
    assert.equal(call.init.method, 'HEAD');
    assert.ok(call.signal, 'a signal is always passed so the request can be aborted');
  });

  test("rejects with Error('timeout') and aborts the request", async () => {
    net.setHandler(() => new Promise(() => {}));
    const t0 = Date.now();
    await assert.rejects(fetchWithTimeout('https://example.test/slow', {}, 60), err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'timeout');
      return true;
    });
    assert.ok(Date.now() - t0 < 2000);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(net.calls.at(-1).aborted, true, 'the underlying fetch was aborted');
  });

  test('aborting the caller signal aborts the request', async () => {
    net.setHandler(() => new Promise(() => {}));
    const ac = new AbortController();
    const p = fetchWithTimeout('https://example.test/abort', { signal: ac.signal }, 5000);
    setTimeout(() => ac.abort(), 20);
    const t0 = Date.now();
    await assert.rejects(p);
    assert.ok(Date.now() - t0 < 2000, 'rejected promptly, not at the timeout');
    assert.equal(net.calls.at(-1).aborted, true);
  });

  test('a network error rejects', async () => {
    net.setHandler(() => { throw new TypeError('fetch failed'); });
    await assert.rejects(fetchWithTimeout('https://example.test/down', {}, 1000));
  });
});

describe('internalFetch', () => {
  test('adds the marker and the private defaults; the caller init wins', async () => {
    net.setHandler(() => textResponse('ok'));
    await internalFetch('https://i.imgur.com/J5LVHEL.jpg?t=5', { redirect: 'manual' }, 2000);
    const call = net.calls.at(-1);
    assert.equal(call.url, 'https://i.imgur.com/J5LVHEL.jpg?t=5&ibx=1');
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.init.cache, 'no-store');
    assert.equal(call.init.referrerPolicy, 'no-referrer');
    assert.equal(call.init.redirect, 'manual');
    await internalFetch('https://i.imgur.com/J5LVHEL.jpg', { cache: 'default' }, 2000);
    assert.equal(net.calls.at(-1).init.cache, 'default');
  });

  test('times out like fetchWithTimeout', async () => {
    net.setHandler(() => new Promise(() => {}));
    await assert.rejects(internalFetch('https://i.imgur.com/J5LVHEL.jpg', {}, 50), { message: 'timeout' });
  });
});

// withLock (integration addition): one Web Lock per shared storage.local map, so the SW, extension pages and
// Viewer frames never lose each other's read-modify-writes (oracleCache, albumCache, rimgoHealth, diag).
describe('withLock', async () => {
  const { withLock } = await import('../../src/lib/net.js');
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  test('premise: Node 24 exposes navigator.locks (the same API the extension contexts share)', () => {
    assert.equal(typeof globalThis.navigator?.locks?.request, 'function');
  });

  test('serialises callers of the same name and returns each result', async () => {
    const log = [];
    const job = (tag, ms) => withLock('ibx:test-serial', async () => {
      log.push(`${tag}+`);
      await sleep(ms);
      log.push(`${tag}-`);
      return tag;
    });
    const results = await Promise.all([job('a', 40), job('b', 5), job('c', 5)]);
    assert.deepEqual(results, ['a', 'b', 'c']);
    assert.deepEqual(log, ['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  });

  test('different names do not wait for each other', async () => {
    let releaseA;
    const a = withLock('ibx:test-a', () => new Promise(r => { releaseA = r; }));
    const t0 = Date.now();
    assert.equal(await withLock('ibx:test-b', () => 'b'), 'b');
    assert.ok(Date.now() - t0 < 500);
    releaseA('a');
    assert.equal(await a, 'a');
  });

  test('a rejection reaches the caller and releases the lock', async () => {
    await assert.rejects(withLock('ibx:test-reject', async () => { throw new Error('boom'); }), { message: 'boom' });
    assert.equal(await withLock('ibx:test-reject', () => 'next'), 'next');
  });

  test('a stuck holder keeps the lock no longer than holdMs', async () => {
    const stuck = withLock('ibx:test-hold', () => new Promise(() => {}), { holdMs: 60 });
    const t0 = Date.now();
    assert.equal(await withLock('ibx:test-hold', () => 'after', { waitMs: 5000 }), 'after');
    const waited = Date.now() - t0;
    assert.ok(waited >= 40 && waited < 2000, `waited ${waited} ms`);
    void stuck; // never settles by design
  });

  test('when the lock cannot be had within waitMs, fn runs unlocked', async () => {
    let release;
    const held = navigator.locks.request('ibx:test-wait', () => new Promise(r => { release = r; }));
    await sleep(10);
    const t0 = Date.now();
    assert.equal(await withLock('ibx:test-wait', () => 'unlocked', { waitMs: 60 }), 'unlocked');
    assert.ok(Date.now() - t0 < 2000);
    release();
    await held;
  });

  test('without navigator.locks (old engines) fn simply runs', async () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    try {
      assert.equal(await withLock('ibx:test-none', () => 42), 42);
      await assert.rejects(withLock('ibx:test-none', () => { throw new Error('sync throw'); }), { message: 'sync throw' });
    } finally {
      Object.defineProperty(globalThis, 'navigator', desc);
    }
  });
});
