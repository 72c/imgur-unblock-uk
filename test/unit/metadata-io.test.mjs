// lib/metadata.js I/O: fetchMediaInfo (the .gifv oracle) and fetchAlbumItems (imgup listing), SPEC §4.7.6 and
// the caches of §4.1.2. fetch() and storage are stubbed: nothing leaves the process.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  installExtensionStub, installFetchStub, htmlResponse, textResponse, redirectResponse, opaqueRedirectResponse, networkError
} from '../fixtures/stubs.mjs';
import { readFixtureText, settingsWith } from '../fixtures/support.mjs';

const ext = installExtensionStub();
const local = ext.ns.storage.local;
let routes = new Map();
const net = installFetchStub(async (url, init) => {
  const h = routes.get(url);
  if (!h) throw networkError(`no route for ${url}`);
  return h(url, init);
});
const { fetchMediaInfo, fetchAlbumItems, ALBUM_LISTING_URL } = await import('../../src/lib/metadata.js');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const oracle = id => `https://i.imgur.com/${id}.gifv?ibx=1`; // internalFetch adds the marker (§4.0)
const callsTo = url => net.calls.filter(c => c.url === url).length;
const delay = ms => new Promise(r => setTimeout(r, ms));

beforeEach(async () => {
  routes = new Map();
  await local.remove(['oracleCache', 'albumCache']);
});

describe('fetchMediaInfo', () => {
  test('200 → parsed MediaInfo; fetched through internalFetch with redirect:"manual"', async () => {
    routes.set(oracle('z4d4kWk'), () => htmlResponse(readFixtureText('gifv-z4d4kWk.html')));
    const info = await fetchMediaInfo('z4d4kWk');
    assert.equal(info.status, 'single');
    assert.equal(info.kind, 'still');
    assert.equal(info.size, 146515);
    const call = net.calls.find(c => c.url === oracle('z4d4kWk'));
    assert.ok(call, `expected a request to ${oracle('z4d4kWk')}; got ${net.calls.map(c => c.url).join(', ')}`);
    assert.equal(call.init.redirect, 'manual');
    assert.equal(call.init.credentials, 'omit');
  });

  test('a cached answer is reused (oracleCache); force refetches', async () => {
    routes.set(oracle('1VkpwcL'), () => htmlResponse(readFixtureText('gifv-1VkpwcL.html')));
    const a = await fetchMediaInfo('1VkpwcL');
    const b = await fetchMediaInfo('1VkpwcL');
    assert.deepEqual(b, a);
    assert.equal(callsTo(oracle('1VkpwcL')), 1, 'second call served from the cache');
    const cache = local.peek('oracleCache');
    assert.ok(cache && cache['1VkpwcL'], 'stored in storage.local oracleCache');
    assert.equal(typeof cache['1VkpwcL'].at, 'number');
    assert.equal(cache['1VkpwcL'].info.kind, 'video');
    await fetchMediaInfo('1VkpwcL', { force: true });
    assert.equal(callsTo(oracle('1VkpwcL')), 2, 'force bypasses the cache');
  });

  test('3xx (album id, gallery album, dead id) → not-single, both as a status and as an opaque redirect', async () => {
    routes.set(oracle('0gqRnTf'), () => redirectResponse(301, 'https://imgur.com/'));
    assert.deepEqual(await fetchMediaInfo('0gqRnTf'), { status: 'not-single', id: '0gqRnTf' });
    routes.set(oracle('1LklDUr'), () => redirectResponse(302, 'https://imgur.com/gallery/1LklDUr'));
    assert.deepEqual(await fetchMediaInfo('1LklDUr'), { status: 'not-single', id: '1LklDUr' });
    routes.set(oracle('bfISLFo'), () => opaqueRedirectResponse());
    assert.deepEqual(await fetchMediaInfo('bfISLFo'), { status: 'not-single', id: 'bfISLFo' });
  });

  test('any other status, or a network error → error, which is never cached', async () => {
    let n = 0;
    routes.set(oracle('ErrErr1'), () => { n++; return textResponse('boom', { status: 500 }); });
    const e = await fetchMediaInfo('ErrErr1');
    assert.equal(e.status, 'error');
    assert.equal(e.id, 'ErrErr1');
    assert.equal(typeof e.error, 'string');
    await fetchMediaInfo('ErrErr1');
    assert.equal(n, 2, 'an error is not cached');
    assert.ok(!(local.peek('oracleCache') || {}).ErrErr1);
    routes.set(oracle('NetErr1'), () => { throw networkError(); });
    assert.equal((await fetchMediaInfo('NetErr1')).status, 'error');
    routes.set(oracle('Forbid1'), () => textResponse('Content not available in your region.', { status: 403, contentType: 'text/html' }));
    assert.equal((await fetchMediaInfo('Forbid1')).status, 'error');
  });

  test('concurrent calls for one id share a single request', async () => {
    routes.set(oracle('X4HOGfd'), async () => { await delay(30); return htmlResponse(readFixtureText('gifv-X4HOGfd.html')); });
    const [a, b, c] = await Promise.all([fetchMediaInfo('X4HOGfd'), fetchMediaInfo('X4HOGfd'), fetchMediaInfo('X4HOGfd')]);
    assert.equal(callsTo(oracle('X4HOGfd')), 1);
    assert.equal(a.kind, 'animated');
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
  });

  test('TTL 24 h: an entry older than a day is refetched, a recent one is reused', async () => {
    const stale = { status: 'single', id: 'OldOld1', kind: 'still', ext: 'png', title: 'stale', width: 1, height: 1, size: 1, poster: null };
    const fresh = { ...stale, id: 'NewNew1', title: 'fresh' };
    local.seed({ oracleCache: { OldOld1: { at: Date.now() - 25 * HOUR, info: stale }, NewNew1: { at: Date.now() - HOUR, info: fresh } } });
    routes.set(oracle('OldOld1'), () => htmlResponse(readFixtureText('gifv-z4d4kWk.html').replaceAll('z4d4kWk', 'OldOld1')));
    const old = await fetchMediaInfo('OldOld1');
    assert.equal(callsTo(oracle('OldOld1')), 1, 'stale entry refetched');
    assert.equal(old.title, 'Eyes of Sauron');
    const recent = await fetchMediaInfo('NewNew1');
    assert.equal(callsTo(oracle('NewNew1')), 0, 'fresh entry reused');
    assert.equal(recent.title, 'fresh');
  });

  test('LRU 500: adding an entry to a full cache drops the oldest one', async () => {
    const now = Date.now();
    const cache = {};
    for (let i = 1; i <= 500; i++) {
      const id = `C${String(i).padStart(6, '0')}`;
      cache[id] = { at: now - i * 1000, info: { status: 'single', id, kind: 'still', ext: 'jpg', title: null, width: 1, height: 1, size: 1, poster: null } };
    }
    local.seed({ oracleCache: cache });
    routes.set(oracle('ymFAV'), () => htmlResponse(readFixtureText('gifv-ymFAV.html')));
    await fetchMediaInfo('ymFAV');
    const after = local.peek('oracleCache');
    assert.ok(Object.keys(after).length <= 500, `${Object.keys(after).length} entries`);
    assert.ok(after.ymFAV, 'the new entry is stored');
    assert.ok(!after.C000500, 'the oldest entry (largest age) is evicted');
    assert.ok(after.C000001, 'the newest seeded entry survives');
  });
});

describe('fetchAlbumItems', () => {
  const listing = (hint, id) => ALBUM_LISTING_URL(hint, id);

  test('relay not allowed → relay-disabled, without any request', async () => {
    const before = net.calls.length;
    assert.deepEqual(await fetchAlbumItems('0gqRnTf', 'a', settingsWith({ backends: { allowRelay: false } })), { ok: false, reason: 'relay-disabled' });
    assert.equal(net.calls.length, before);
  });

  test('a listed album → ok with items from imgup; the listing URL is fetched as is (not an imgur host, no marker)', async () => {
    routes.set(listing('a', '0gqRnTf'), () => htmlResponse(readFixtureText('imgup-a-0gqRnTf.html')));
    const r = await fetchAlbumItems('0gqRnTf', 'a', settingsWith());
    assert.equal(r.ok, true);
    assert.equal(r.source, 'imgup');
    assert.deepEqual(r.items.map(i => i.stem), ['QThGni8', 'DaSNSiR', 'xis0QGP', 'yDw3aCY', 'BySYiG9']);
    assert.equal(callsTo(listing('a', '0gqRnTf')), 1);
    const imgupCalls = net.calls.filter(c => c.url.startsWith('https://imgup.uk/'));
    assert.ok(imgupCalls.length > 0 && imgupCalls.every(c => !c.url.includes('ibx=1')), 'the marker is only for imgur hosts');
  });

  test('cached per kind and id (albumCache "a:" / "gallery:" keys)', async () => {
    routes.set(listing('gallery', 'GlHuw'), () => htmlResponse(readFixtureText('imgup-gallery-GlHuw.html')));
    const a = await fetchAlbumItems('GlHuw', 'gallery', settingsWith());
    const b = await fetchAlbumItems('GlHuw', 'gallery', settingsWith());
    assert.equal(a.items.length, 18);
    assert.deepEqual(b.items, a.items);
    assert.equal(callsTo(listing('gallery', 'GlHuw')), 1, 'second call served from the cache');
    const cache = local.peek('albumCache');
    assert.ok(cache && cache['gallery:GlHuw'], `albumCache keys: ${Object.keys(cache || {})}`);
    assert.equal(cache['gallery:GlHuw'].items.length, 18);
  });

  test('TTL 7 d', async () => {
    const items = [{ id: 'AAAAAAA', stem: 'AAAAAAA', ext: 'jpg' }, { id: 'BBBBBBB', stem: 'BBBBBBB', ext: 'jpg' }];
    local.seed({ albumCache: { 'a:Fresh01': { at: Date.now() - 6 * DAY, items }, 'a:Stale01': { at: Date.now() - 8 * DAY, items } } });
    routes.set(listing('a', 'Stale01'), () => htmlResponse(readFixtureText('imgup-a-0gqRnTf.html')));
    assert.deepEqual((await fetchAlbumItems('Fresh01', 'a', settingsWith())).items, items);
    assert.equal(callsTo(listing('a', 'Fresh01')), 0);
    const stale = await fetchAlbumItems('Stale01', 'a', settingsWith());
    assert.equal(callsTo(listing('a', 'Stale01')), 1);
    assert.equal(stale.items.length, 5);
  });

  test("imgup's shell for one item → self-only; no items → not-found; failures → error", async () => {
    routes.set(listing('a', 'zzzzzzz'), () => htmlResponse(readFixtureText('imgup-a-zzzzzzz.html')));
    assert.deepEqual(await fetchAlbumItems('zzzzzzz', 'a', settingsWith()), { ok: false, reason: 'self-only' });
    routes.set(listing('gallery', 'ymFAV'), () => htmlResponse(readFixtureText('imgup-gallery-ymFAV.html')));
    assert.deepEqual(await fetchAlbumItems('ymFAV', 'gallery', settingsWith()), { ok: false, reason: 'self-only' });
    routes.set(listing('a', 'Empty01'), () => htmlResponse('<html><body>No images</body></html>'));
    assert.deepEqual(await fetchAlbumItems('Empty01', 'a', settingsWith()), { ok: false, reason: 'not-found' });
    routes.set(listing('a', 'Down001'), () => { throw networkError(); });
    assert.deepEqual(await fetchAlbumItems('Down001', 'a', settingsWith()), { ok: false, reason: 'error' });
  });
});

// Several extension contexts (the SW, Options, every Viewer frame of a page) share storage.local. A second module
// instance stands in for a second context: it has its own in-memory queues and in-flight maps, like a separate
// realm, but the same storage and the same Web Locks (integration fix for the cross-context cache races).
describe('across extension contexts', () => {
  test('two contexts writing oracleCache at the same moment keep both entries', async () => {
    const other = await import('../../src/lib/metadata.js?context=viewer-frame');
    routes.set(oracle('z4d4kWk'), () => htmlResponse(readFixtureText('gifv-z4d4kWk.html')));
    routes.set(oracle('1VkpwcL'), () => htmlResponse(readFixtureText('gifv-1VkpwcL.html')));
    const [a, b] = await Promise.all([fetchMediaInfo('z4d4kWk'), other.fetchMediaInfo('1VkpwcL')]);
    assert.equal(a.status, 'single');
    assert.equal(b.status, 'single');
    const cache = local.peek('oracleCache');
    assert.ok(cache?.z4d4kWk && cache?.['1VkpwcL'], `both entries survive; cache has ${Object.keys(cache ?? {}).join(', ')}`);
  });

  test('two contexts asking for the same id at once send one oracle request', async () => {
    const other = await import('../../src/lib/metadata.js?context=second-frame');
    const before = callsTo(oracle('X4HOGfd'));
    routes.set(oracle('X4HOGfd'), async () => {
      await delay(30);
      return htmlResponse(readFixtureText('gifv-X4HOGfd.html'));
    });
    const [a, b] = await Promise.all([fetchMediaInfo('X4HOGfd'), other.fetchMediaInfo('X4HOGfd')]);
    assert.deepEqual(a, b);
    assert.equal(a.kind, 'animated');
    assert.equal(callsTo(oracle('X4HOGfd')) - before, 1, 'the second context waited for the first and read its cache entry');
  });

  test('two contexts listing the same album at once send one imgup request', async () => {
    const other = await import('../../src/lib/metadata.js?context=third-frame');
    const url = ALBUM_LISTING_URL('a', '0gqRnTf');
    const before = callsTo(url);
    routes.set(url, async () => {
      await delay(30);
      return htmlResponse(readFixtureText('imgup-a-0gqRnTf.html'));
    });
    const [a, b] = await Promise.all([
      fetchAlbumItems('0gqRnTf', 'a', settingsWith()),
      other.fetchAlbumItems('0gqRnTf', 'a', settingsWith())
    ]);
    assert.equal(a.ok, true);
    assert.deepEqual(b, a);
    assert.equal(callsTo(url) - before, 1, 'the second context waited for the first and read its cache entry');
  });
});
