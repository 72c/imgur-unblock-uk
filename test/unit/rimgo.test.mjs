// lib/rimgo.js: path mapping, forwarding, the bundled and remote instance lists, health checks and instance
// picking (SPEC §4.7.7, §4.8). Network and storage are stubbed: nothing leaves the process.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  installExtensionStub, installFetchStub, htmlResponse, textResponse, jsonResponse, networkError
} from '../fixtures/stubs.mjs';
import { readFixtureText, settingsWith, ROOT } from '../fixtures/support.mjs';

// lib/api.js reads the namespace at import time: install the stubs first, then import.
const ext = installExtensionStub();
const BUNDLED_URL = ext.ns.runtime.getURL('data/rimgo-instances.json');
const BUNDLED_FILE = path.join(ROOT, 'src', 'data', 'rimgo-instances.json');
let routes = new Map();
const unexpected = [];
const net = installFetchStub(async (url, init) => {
  if (url === BUNDLED_URL) {
    if (!fs.existsSync(BUNDLED_FILE)) throw networkError('src/data/rimgo-instances.json does not exist');
    return new Response(fs.readFileSync(BUNDLED_FILE), { headers: { 'content-type': 'application/json' } });
  }
  let origin = null;
  try { origin = new URL(url).origin; } catch { /* not a URL */ }
  const h = routes.get(url) ?? routes.get(origin);
  if (!h) {
    unexpected.push(url);
    throw networkError(`no route for ${url}`);
  }
  return h(url, init);
});

const {
  RIMGO_LIST_URL, SAFE_PATH_RE, rimgoPaths, forwardUrl, loadBundledInstances, listInstances,
  checkInstance, pickInstance, refreshRemoteList, reportRimgo, preferredInstanceChanged, forgetActiveInstance
} = await import('../../src/lib/rimgo.js');
const { parseImgurUrl } = await import('../../src/lib/imgur-url.js');

const delay = ms => new Promise(r => setTimeout(r, ms));
const rimgoHome = () => htmlResponse(readFixtureText('rimgo-opnxng.html'));
const notFoundShell = () => textResponse('404 page not found\n', { status: 404 });
const anubis = () => htmlResponse("<html><head><title>Making sure you're not a bot!</title></head><body><script src=\"/.within.website/x/cmd/anubis/static/js/main.mjs\"></script></body></html>");
const rateLimited = () => htmlResponse('<html><head><title>Rate limited by Imgur - rimgo</title></head><body>rimgo</body></html>');

/** SPEC §4.8 bundled list (origin and data-collection note). */
const SPEC_BUNDLED = [
  ['https://r.opnxng.com', 'DE', 'Datalix', false], ['https://imgur.artemislena.eu', 'DE', 'Vodafone Deutschland', false],
  ['https://rimgo.bloat.cat', 'DE', 'Datalix', false], ['https://anaimg.starbeamrainbowlabs.com', 'FR', 'OVH', false],
  ['https://ri.nadeko.net', 'CL', 'Movistar', false], ['https://rimgo.4o1x5.dev', 'HU', 'Telekom', true],
  ['https://rimgo.catsarch.com', 'US', 'OVH', true], ['https://ri.bcow.xyz', 'CA', 'BunnyCDN', true],
  ['https://rimgo.canine.tools', 'US', 'OVH', true]
];

/** What the remote-list filter must keep from the captured api.json (23 clearnet entries), in order. */
const REMOTE_KEPT = [
  ['https://ri.bcow.xyz', 'CA', 'BunnyCDN', true], ['https://imgur.artemislena.eu', 'DE', 'Vodafone Deutschland', false],
  ['https://ri.nadeko.net', 'CL', 'Movistar', false], ['https://rimgo.nohost.network', 'MX', 'Telmex', false],
  ['https://rimgo.catsarch.com', 'US', 'OVH', true], ['https://rimgo.bloat.cat', 'DE', 'Datalix', false],
  ['https://rimgo.4o1x5.dev', 'HU', 'Telekom', true], ['https://rimgo.aketawi.space', 'RU', 'Cloudflare', false],
  ['https://rimgo.canine.tools', 'US', 'OVH', true], ['https://r.opnxng.com', 'DE', 'Datalix', false],
  ['https://anaimg.starbeamrainbowlabs.com', 'FR', 'OVH', false]
];
const asRemote = rows => rows.map(([origin, country, provider, dataCollected]) =>
  ({ origin, country, provider, dataCollected, source: 'remote', verified: null }));

function resetStorage() {
  for (const area of ['local', 'session', 'sync']) {
    for (const k of Object.keys(ext.ns.storage[area].dump())) ext.ns.storage[area].remove(k);
  }
}

beforeEach(() => {
  routes = new Map();
  unexpected.length = 0;
  resetStorage();
});

// ----------------------------------------------------------------------------------------------------------------

describe('constants', () => {
  test('RIMGO_LIST_URL', () => assert.equal(RIMGO_LIST_URL, 'https://rimgo.codeberg.page/api.json'));

  test('SAFE_PATH_RE is the SPEC regex', () => {
    assert.equal(SAFE_PATH_RE.source, String.raw`^\/(?!\/)[A-Za-z0-9_.~%\/-]*$`);
    assert.equal(SAFE_PATH_RE.flags, '');
  });

  test('SAFE_PATH_RE rejects @evil.com, //evil.com, /\\evil and https://x', () => {
    for (const bad of ['@evil.com', '//evil.com', '/\\evil', 'https://x', '', 'a/b', '/a?x=1', '/a#b', '/a b', '/a@b.com:x']) {
      assert.ok(!SAFE_PATH_RE.test(bad), JSON.stringify(bad));
    }
  });

  test('SAFE_PATH_RE accepts ordinary rimgo paths', () => {
    for (const ok of ['/', '/a/0gqRnTf', '/gallery/GlHuw', '/GlHuw', '/t/funny%20cats/omERorP', '/r/aww/omERorP', '/z4d4kWk_d.webp', '/user/Name-1~x']) {
      assert.ok(SAFE_PATH_RE.test(ok), ok);
    }
  });
});

describe('rimgoPaths (§4.8 table)', () => {
  const rows = [
    ['https://imgur.com/a/0gqRnTf', ['/a/0gqRnTf', '/gallery/0gqRnTf', '/0gqRnTf']],
    ['https://m.imgur.com/a/bfISLFo', ['/a/bfISLFo', '/gallery/bfISLFo', '/bfISLFo']],
    ['https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw', ['/gallery/GlHuw', '/a/GlHuw', '/GlHuw']],
    ['https://imgur.com/gallery/2019-hs-produkt-acquired-license-local-production-of-fn-minimi-croatia-to-replace-rpk-croatian-military-Rg9nY72',
      ['/gallery/Rg9nY72', '/a/Rg9nY72', '/Rg9nY72']],
    ['https://imgur.com/z4d4kWk', ['/z4d4kWk', '/gallery/z4d4kWk', '/a/z4d4kWk']],
    ['https://i.imgur.com/z4d4kWk', ['/z4d4kWk', '/gallery/z4d4kWk', '/a/z4d4kWk']],
    ['https://imgur.com/t/funny/omERorP', ['/t/funny/omERorP', '/gallery/omERorP', '/a/omERorP']],
    ['https://imgur.com/t/funny%20cats/omERorP', ['/t/funny%20cats/omERorP', '/gallery/omERorP', '/a/omERorP']],
    ['https://imgur.com/r/aww/omERorP', ['/r/aww/omERorP', '/omERorP', '/a/omERorP']],
    ['https://i.imgur.com/z4d4kWkm.JPG', ['/z4d4kWkm.jpg']],
    ['https://i.imgur.com/K0qfrNT.png', ['/K0qfrNT.png']],
    ['https://i.imgur.com/1VkpwcL.gifv', ['/1VkpwcL.mp4']],
    ['https://i.imgur.com/0005Ubj.webm', ['/0005Ubj.mp4']],
    ['https://imgur.com/user/ThatOtherGirlYouKnow/posts', ['/user/ThatOtherGirlYouKnow']],
    ['https://imgur.com/hot', ['/trending']],
    ['https://imgur.com/hot/viral', ['/trending']],
    ['https://imgur.com/new/time', ['/trending']],
    ['https://imgur.com/top/week', ['/trending']],
    ['https://imgur.com/gallery', ['/trending']],
    ['https://imgur.com/rising', ['/trending']],
    ['https://imgur.com/discover', ['/trending']],
    ['https://imgur.com/search/score?q=cats', ['/search?q=cats']],
    ['https://imgur.com/r/aww', ['/t/aww']],
    ['https://imgur.com/gallery/1LklDUr/comment/2233445566', ['/gallery/1LklDUr', '/a/1LklDUr', '/1LklDUr']],
    ['https://imgur.com/user/ThatOtherGirlYouKnow', ['/user/ThatOtherGirlYouKnow']],
    ['https://imgur.com/', ['/']],
    ['https://imgur.com/t/funny', ['/t/funny']],
    ['https://imgur.com/search?q=cat', ['/search?q=cat']],
    ['https://imgur.com/user/ThatOtherGirlYouKnow/favorites?sort=new', ['/user/ThatOtherGirlYouKnow/favorites?sort=new']]
  ];
  for (const [input, expected] of rows) {
    test(input, () => {
      const p = parseImgurUrl(input);
      assert.ok(p, `parseImgurUrl(${input}) is null`);
      assert.deepEqual(rimgoPaths(p), expected);
    });
  }

  test('every multi-candidate result matches SAFE_PATH_RE', () => {
    let multi = 0;
    for (const [input] of rows) {
      const paths = rimgoPaths(parseImgurUrl(input));
      if (paths.length < 2) continue;
      multi++;
      for (const p of paths) assert.ok(SAFE_PATH_RE.test(p), `${input}: ${p}`);
    }
    assert.ok(multi >= 9);
  });

  test('ids are always extracted: slugs never reach rimgo', () => {
    for (const p of rimgoPaths(parseImgurUrl('https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw'))) {
      assert.ok(!p.includes('photoshop'), p);
    }
  });
});

describe('forwardUrl', () => {
  test('one candidate → no #ibxnext', () => {
    assert.equal(forwardUrl('https://r.opnxng.com', ['/trending']), 'https://r.opnxng.com/trending');
  });

  test('several candidates → the rest go into an encoded #ibxnext', () => {
    assert.equal(forwardUrl('https://r.opnxng.com', ['/a/0gqRnTf', '/gallery/0gqRnTf', '/0gqRnTf']),
      'https://r.opnxng.com/a/0gqRnTf#ibxnext=%2Fgallery%2F0gqRnTf%2C%2F0gqRnTf');
    assert.equal(forwardUrl('https://imgur.artemislena.eu', ['/gallery/GlHuw', '/a/GlHuw', '/GlHuw']),
      `https://imgur.artemislena.eu/gallery/GlHuw#ibxnext=${encodeURIComponent('/a/GlHuw,/GlHuw')}`);
  });

  // The M4 rimgo helper's documented validation (§5 M4): decode, split on ',', keep only if EVERY entry
  // matches SAFE_PATH_RE and stays on the mirror's origin.
  function helperNext(href) {
    const u = new URL(href);
    const m = /#ibxnext=([^&]*)/.exec(u.hash);
    if (!m) return [];
    let next;
    try { next = decodeURIComponent(m[1]).split(','); } catch { return []; }
    return next.every(e => SAFE_PATH_RE.test(e) && new URL(e, u.origin).origin === u.origin) ? next : [];
  }

  test('round trip: what forwardUrl emits is accepted by the helper validation', () => {
    for (const input of ['https://imgur.com/a/0gqRnTf', 'https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw',
      'https://imgur.com/t/funny%20cats/omERorP', 'https://imgur.com/r/aww/omERorP', 'https://imgur.com/z4d4kWk']) {
      const paths = rimgoPaths(parseImgurUrl(input));
      const href = forwardUrl('https://r.opnxng.com', paths);
      assert.equal(new URL(href).pathname, paths[0]);
      assert.deepEqual(helperNext(href), paths.slice(1), input);
    }
  });

  test('crafted #ibxnext values are rejected by the same validation', () => {
    for (const evil of [['@evil.com'], ['//evil.com'], ['/\\evil'], ['https://x'], ['/a/x', '@evil.com']]) {
      const href = `https://r.opnxng.com/gallery/x#ibxnext=${encodeURIComponent(evil.join(','))}`;
      assert.deepEqual(helperNext(href), [], evil.join(','));
    }
  });
});

describe('bundled instance list (§4.8)', () => {
  test('src/data/rimgo-instances.json is the SPEC list, in order', () => {
    const list = JSON.parse(fs.readFileSync(BUNDLED_FILE, 'utf8'));
    assert.ok(Array.isArray(list));
    assert.deepEqual(list.map(e => [e.origin, e.country, e.provider, e.dataCollected]), SPEC_BUNDLED);
    for (const e of list) {
      assert.equal(e.verified, '2026-10-16', e.origin);
      assert.equal(new URL(e.origin).origin, e.origin, 'origins have no path or trailing slash');
      assert.equal(new URL(e.origin).protocol, 'https:');
    }
  });

  test('loadBundledInstances fetches it from the extension package', async () => {
    const list = await loadBundledInstances();
    assert.deepEqual(list.map(e => e.origin), SPEC_BUNDLED.map(r => r[0]));
    assert.ok(net.calls.some(c => c.url === BUNDLED_URL), 'loaded through runtime.getURL');
  });
});

describe('refreshRemoteList: remote-entry validation (§4.8) on the captured api.json', () => {
  test('keeps valid https origins, drops the skip list, derives dataCollected', async () => {
    routes.set(RIMGO_LIST_URL, () => new Response(readFixtureText('rimgo-api.json'), { headers: { 'content-type': 'application/json' } }));
    const before = Date.now();
    await refreshRemoteList();
    assert.deepEqual(unexpected, []);
    const stored = ext.ns.storage.local.peek('rimgoRemote');
    assert.ok(stored, 'rimgoRemote was not written to storage.local');
    assert.ok(stored.fetchedAt >= before && stored.fetchedAt <= Date.now() + 1000, 'fetchedAt is the fetch time');
    assert.deepEqual(stored.entries.map(e => e.origin), REMOTE_KEPT.map(r => r[0]));
    for (const [origin, country, provider, dataCollected] of REMOTE_KEPT) {
      const e = stored.entries.find(x => x.origin === origin);
      assert.equal(e.dataCollected, dataCollected, `${origin} dataCollected`);
      assert.equal(e.country, country, `${origin} country`);
      assert.equal(e.provider, provider, `${origin} provider`);
      assert.equal(e.source, 'remote', `${origin} source`);
    }
  });

  test('synthetic entries: scheme, path, IP/localhost and parse failures are dropped', async () => {
    const body = { clearnet: [
      { domain: 'ok.example', url: 'https://ok.example', country: 'DE', provider: 'P', note: '✅ Data not collected' },
      { domain: 'slash.example', url: 'https://slash.example/', country: 'FR', provider: 'Q', note: '⚠️ Data collected' },
      { domain: 'path.example', url: 'https://path.example/rimgo', country: 'DE', provider: 'P', note: '' },
      { domain: 'http.example', url: 'http://http.example', country: 'DE', provider: 'P', note: '' },
      { domain: '1.2.3.4', url: 'https://1.2.3.4', country: 'DE', provider: 'P', note: '' },
      { domain: '[2001:db8::1]', url: 'https://[2001:db8::1]', country: 'DE', provider: 'P', note: '' },
      { domain: 'localhost', url: 'https://localhost', country: 'DE', provider: 'P', note: '' },
      { domain: 'bad', url: 'not a url', country: 'DE', provider: 'P', note: '' },
      { domain: 'rimgo.hostux.net', url: 'https://rimgo.hostux.net', country: 'FR', provider: 'Gandi', note: '✅ Data not collected' },
      { domain: 'imgur.fsky.io', url: 'https://imgur.fsky.io', country: 'PL', provider: 'OVH', note: '✅ Data not collected' }
    ], tor: [{ domain: 'x.onion', url: 'http://x.onion', note: '' }] };
    routes.set(RIMGO_LIST_URL, () => jsonResponse(body));
    await refreshRemoteList();
    const stored = ext.ns.storage.local.peek('rimgoRemote');
    assert.deepEqual(stored.entries.map(e => [e.origin, e.dataCollected]), [['https://ok.example', false], ['https://slash.example', true]]);
  });

  test('never throws: network error, HTTP error and invalid JSON', async () => {
    routes.set(RIMGO_LIST_URL, () => { throw networkError(); });
    await assert.doesNotReject(refreshRemoteList());
    routes.set(RIMGO_LIST_URL, () => textResponse('oops', { status: 500 }));
    await assert.doesNotReject(refreshRemoteList());
    routes.set(RIMGO_LIST_URL, () => new Response('{not json', { headers: { 'content-type': 'application/json' } }));
    await assert.doesNotReject(refreshRemoteList());
  });
});

describe('listInstances order (§4.8)', () => {
  const origins = list => list.map(i => i.origin);
  const seedRemote = () => ext.ns.storage.local.seed({ rimgoRemote: { fetchedAt: Date.now(), entries: asRemote(REMOTE_KEPT) } });

  test('defaults: preferred, bundled, then new remote entries; data-collecting ones dropped', async () => {
    seedRemote();
    assert.deepEqual(origins(await listInstances(settingsWith())), [
      'https://r.opnxng.com', 'https://imgur.artemislena.eu', 'https://rimgo.bloat.cat', 'https://anaimg.starbeamrainbowlabs.com',
      'https://ri.nadeko.net', 'https://rimgo.nohost.network', 'https://rimgo.aketawi.space'
    ]);
  });

  test('preferNoDataCollection false keeps everything, deduplicated by origin', async () => {
    seedRemote();
    assert.deepEqual(origins(await listInstances(settingsWith({ pages: { preferNoDataCollection: false } }))), [
      'https://r.opnxng.com', 'https://imgur.artemislena.eu', 'https://rimgo.bloat.cat', 'https://anaimg.starbeamrainbowlabs.com',
      'https://ri.nadeko.net', 'https://rimgo.4o1x5.dev', 'https://rimgo.catsarch.com', 'https://ri.bcow.xyz', 'https://rimgo.canine.tools',
      'https://rimgo.nohost.network', 'https://rimgo.aketawi.space'
    ]);
  });

  test('a data-collecting preferred instance is kept (and first)', async () => {
    seedRemote();
    assert.deepEqual(origins(await listInstances(settingsWith({ pages: { instance: 'https://rimgo.catsarch.com' } }))), [
      'https://rimgo.catsarch.com', 'https://r.opnxng.com', 'https://imgur.artemislena.eu', 'https://rimgo.bloat.cat',
      'https://anaimg.starbeamrainbowlabs.com', 'https://ri.nadeko.net', 'https://rimgo.nohost.network', 'https://rimgo.aketawi.space'
    ]);
  });

  test('custom instances come right after the preferred one', async () => {
    seedRemote();
    const s = settingsWith({ pages: { customInstances: ['https://my-rimgo.example.org', 'https://imgur.artemislena.eu'] } });
    assert.deepEqual(origins(await listInstances(s)), [
      'https://r.opnxng.com', 'https://my-rimgo.example.org', 'https://imgur.artemislena.eu', 'https://rimgo.bloat.cat',
      'https://anaimg.starbeamrainbowlabs.com', 'https://ri.nadeko.net', 'https://rimgo.nohost.network', 'https://rimgo.aketawi.space'
    ]);
  });

  test('without a remote list: preferred + bundled', async () => {
    assert.deepEqual(origins(await listInstances(settingsWith())), [
      'https://r.opnxng.com', 'https://imgur.artemislena.eu', 'https://rimgo.bloat.cat', 'https://anaimg.starbeamrainbowlabs.com', 'https://ri.nadeko.net'
    ]);
  });
});

describe('checkInstance (§4.8)', () => {
  test('a live rimgo home page is ok; the request omits credentials and keeps the browser UA', async () => {
    routes.set('https://ok-1.example', () => rimgoHome());
    const r = await checkInstance('https://ok-1.example');
    assert.equal(r.state, 'ok');
    assert.equal(typeof r.ms, 'number');
    const call = net.calls.find(c => c.url.startsWith('https://ok-1.example'));
    assert.equal(call.url, 'https://ok-1.example/');
    assert.equal(call.init.credentials, 'omit');
    assert.ok(!call.init.method || call.init.method.toUpperCase() === 'GET');
    const headers = new Headers(call.init.headers ?? {});
    assert.equal(headers.get('user-agent'), null, 'the User-Agent must never be changed');
  });

  test('the 404 text/plain shell is down; a network error is down', async () => {
    routes.set('https://dead-1.example', () => notFoundShell());
    assert.equal((await checkInstance('https://dead-1.example')).state, 'down');
    routes.set('https://dead-2.example', () => { throw networkError(); });
    assert.equal((await checkInstance('https://dead-2.example')).state, 'down');
  });

  test('a challenge page is gated; a rate-limit page is degraded', async () => {
    routes.set('https://gated-1.example', () => anubis());
    assert.equal((await checkInstance('https://gated-1.example')).state, 'gated');
    routes.set('https://slow-1.example', () => rateLimited());
    assert.equal((await checkInstance('https://slow-1.example')).state, 'degraded');
  });

  test('a timeout is down', async () => {
    routes.set('https://hang-1.example', () => new Promise(() => {}));
    const t0 = Date.now();
    assert.equal((await checkInstance('https://hang-1.example', { timeoutMs: 100 })).state, 'down');
    assert.ok(Date.now() - t0 < 3000, 'timeoutMs is honoured');
  });

  test('results are cached (no second request) unless force; rimgoHealth is written', async () => {
    let n = 0;
    routes.set('https://cache-1.example', () => { n++; return rimgoHome(); });
    assert.equal((await checkInstance('https://cache-1.example')).state, 'ok');
    assert.equal((await checkInstance('https://cache-1.example')).state, 'ok');
    assert.equal(n, 1, 'second check within 10 min must come from the cache');
    await checkInstance('https://cache-1.example', { force: true });
    assert.equal(n, 2, 'force bypasses the cache');
    const health = ext.ns.storage.local.peek('rimgoHealth');
    assert.ok(health && health['https://cache-1.example'], 'rimgoHealth entry missing');
    assert.equal(health['https://cache-1.example'].state, 'ok');
    assert.equal(typeof health['https://cache-1.example'].at, 'number');
  });
});

describe('pickInstance (§4.8)', () => {
  // Each test uses its own origins so cached health from another test can never leak in.
  const site = (prefix, name) => `https://${prefix}-${name}.example`;
  const settingsFor = (prefix, extra = {}) => settingsWith({
    pages: { instance: site(prefix, 'a'), customInstances: ['b', 'c', 'd', 'e'].map(n => site(prefix, n)), ...extra }
  });

  test('the preferred instance when it is up', async () => {
    routes.set(site('p1', 'a'), () => rimgoHome());
    assert.deepEqual(await pickInstance(settingsFor('p1')), { origin: site('p1', 'a'), switchedFrom: null });
  });

  test('preferred down → the first candidate in LIST order that is up (checked in parallel)', async () => {
    routes.set(site('p2', 'a'), () => notFoundShell());
    routes.set(site('p2', 'b'), async () => { await delay(60); return rimgoHome(); });
    routes.set(site('p2', 'c'), () => rimgoHome()); // answers first, but is second in list order
    routes.set(site('p2', 'd'), () => rimgoHome());
    const r = await pickInstance(settingsFor('p2'));
    assert.deepEqual(r, { origin: site('p2', 'b'), switchedFrom: site('p2', 'a') });
    assert.equal(ext.ns.storage.session.peek('rimgoActive'), site('p2', 'b'), 'the pick is stored as rimgoActive');
  });

  test('gated counts as up', async () => {
    routes.set(site('p3', 'a'), () => { throw networkError(); });
    routes.set(site('p3', 'b'), () => notFoundShell());
    routes.set(site('p3', 'c'), () => anubis());
    routes.set(site('p3', 'd'), () => rimgoHome());
    assert.deepEqual(await pickInstance(settingsFor('p3')), { origin: site('p3', 'c'), switchedFrom: site('p3', 'a') });
  });

  test('autoSwitch off → the preferred instance even when it is down', async () => {
    routes.set(site('p4', 'a'), () => notFoundShell());
    routes.set(site('p4', 'b'), () => rimgoHome());
    const r = await pickInstance(settingsFor('p4', { autoSwitch: false }));
    assert.equal(r.origin, site('p4', 'a'));
  });

  test('nothing up → null', async () => {
    for (const n of ['a', 'b', 'c', 'd', 'e']) routes.set(site('p5', n), () => notFoundShell());
    for (const [o] of SPEC_BUNDLED) routes.set(o, () => notFoundShell());
    assert.equal(await pickInstance(settingsFor('p5')), null);
  });

  test('the sticky session instance is tried first', async () => {
    ext.ns.storage.session.seed({ rimgoActive: site('p6', 'c') });
    routes.set(site('p6', 'a'), () => rimgoHome());
    routes.set(site('p6', 'c'), () => rimgoHome());
    const r = await pickInstance(settingsFor('p6'));
    assert.equal(r.origin, site('p6', 'c'));
  });

  test('exclude skips an instance even when it is up', async () => {
    for (const n of ['a', 'b', 'c', 'd']) routes.set(site('p7', n), () => rimgoHome());
    const r = await pickInstance(settingsFor('p7'), { exclude: [site('p7', 'a')] });
    assert.ok(r && r.origin !== site('p7', 'a'), JSON.stringify(r));
  });

  test('a failure reported by the rimgo helper makes the next pick switch away', async () => {
    routes.set(site('p8', 'a'), () => rimgoHome()); // would look fine on a fresh check
    routes.set(site('p8', 'b'), () => rimgoHome());
    routes.set(site('p8', 'c'), () => rimgoHome());
    routes.set(site('p8', 'd'), () => rimgoHome());
    await reportRimgo(site('p8', 'a'), false, 'rate-limited');
    const health = ext.ns.storage.local.peek('rimgoHealth');
    assert.ok(health && health[site('p8', 'a')], 'reportRimgo must update rimgoHealth');
    assert.ok(!['ok', 'gated'].includes(health[site('p8', 'a')].state), `state after a failure report: ${health[site('p8', 'a')].state}`);
    const r = await pickInstance(settingsFor('p8'));
    assert.deepEqual(r, { origin: site('p8', 'b'), switchedFrom: site('p8', 'a') });
  });

  test('reportRimgo(ok) records the instance as ok', async () => {
    await reportRimgo(site('p9', 'a'), true);
    assert.equal(ext.ns.storage.local.peek('rimgoHealth')[site('p9', 'a')].state, 'ok');
  });
});

describe('pickInstance: the preference, the sticky instance and switchedFrom (review F9)', () => {
  const site = (prefix, name) => `https://${prefix}-${name}.example`;
  const homesFetched = since => net.calls.slice(since).map(c => c.url).filter(u => u !== BUNDLED_URL);

  test('choosing another preferred instance takes effect at once (the background forgets the sticky one)', async () => {
    routes.set(site('q1', 'a'), () => rimgoHome());
    routes.set(site('q1', 'b'), () => rimgoHome());
    const before = settingsWith({ pages: { instance: site('q1', 'a') } });
    assert.deepEqual(await pickInstance(before), { origin: site('q1', 'a'), switchedFrom: null });
    assert.equal(ext.ns.storage.session.peek('rimgoActive'), site('q1', 'a'), 'an ordinary pick is sticky for the session');
    const after = settingsWith({ pages: { instance: site('q1', 'b') } });
    assert.equal(preferredInstanceChanged(before, after), true);
    await forgetActiveInstance(); // background/index.js does this on that settings change
    assert.equal(ext.ns.storage.session.peek('rimgoActive'), undefined);
    const n = net.calls.length;
    assert.deepEqual(await pickInstance(after), { origin: site('q1', 'b'), switchedFrom: null },
      'the new choice is used, and is not reported as replaced');
    assert.deepEqual(homesFetched(n), [`${site('q1', 'b')}/`], 'the new preferred mirror is checked; the old one is not contacted');
  });

  test('preferredInstanceChanged compares only pages.instance (raw or migrated settings)', () => {
    assert.equal(preferredInstanceChanged(undefined, settingsWith()), false, 'first install: defaults on both sides');
    assert.equal(preferredInstanceChanged(settingsWith(), settingsWith({ mode: 'off', pages: { autoSwitch: false } })), false);
    assert.equal(preferredInstanceChanged({ pages: { instance: 'https://x.example/' } }, { pages: { instance: 'https://x.example' } }), false);
    assert.equal(preferredInstanceChanged(settingsWith(), settingsWith({ pages: { instance: 'https://rimgo.bloat.cat' } })), true);
  });

  test('switchedFrom always names the preferred instance, and only when another one is used', async () => {
    const s = settingsWith({ pages: { instance: site('q2', 'a'), customInstances: ['b', 'c', 'd'].map(n => site('q2', n)) } });
    routes.set(site('q2', 'a'), () => rimgoHome());
    routes.set(site('q2', 'c'), () => rimgoHome());
    ext.ns.storage.session.seed({ rimgoActive: site('q2', 'c') });
    assert.deepEqual(await pickInstance(s), { origin: site('q2', 'c'), switchedFrom: site('q2', 'a') });
    // The sticky instance goes down: the preferred one (first candidate) is back, and nothing was "switched from".
    routes.set(site('q2', 'c'), () => notFoundShell());
    await checkInstance(site('q2', 'c'), { force: true });
    assert.deepEqual(await pickInstance(s), { origin: site('q2', 'a'), switchedFrom: null });
    assert.equal(ext.ns.storage.session.peek('rimgoActive'), site('q2', 'a'));
  });
});

describe('pickInstance: at most the next 3 fallback mirrors are checked (review F16, §4.8 step 4)', () => {
  const site = (prefix, name) => `https://${prefix}-${name}.example`;
  const homesFetched = since => net.calls.slice(since).map(c => c.url).filter(u => u !== BUNDLED_URL);
  const settingsFor = prefix => settingsWith({ pages: { instance: site(prefix, 'a'), customInstances: ['b', 'c', 'd', 'e', 'f'].map(n => site(prefix, n)) } });

  test('every mirror failing fast: 1 + 3 home pages, then null', async () => {
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) routes.set(site('q3', n), () => notFoundShell());
    for (const [o] of SPEC_BUNDLED) routes.set(o, () => notFoundShell());
    const n = net.calls.length;
    assert.equal(await pickInstance(settingsFor('q3')), null);
    assert.deepEqual(homesFetched(n).sort(), ['a', 'b', 'c', 'd'].map(x => `${site('q3', x)}/`).sort());
  });

  test('a working 4th candidate is not reached: the album route takes over instead', async () => {
    for (const n of ['a', 'b', 'c', 'd']) routes.set(site('q4', n), () => notFoundShell());
    routes.set(site('q4', 'e'), () => rimgoHome());
    assert.equal(await pickInstance(settingsFor('q4')), null);
    assert.ok(!net.calls.some(c => c.url.startsWith(site('q4', 'e'))), 'the 4th fallback is never contacted');
  });

  test('mirrors already known to be down are passed over without traffic and keep no place', async () => {
    const now = Date.now();
    ext.ns.storage.local.seed({ rimgoHealth: {
      [site('q5', 'b')]: { state: 'down', at: now, ms: 5, fails: 1 },
      [site('q5', 'c')]: { state: 'degraded', at: now, ms: 5, fails: 1 }
    } });
    routes.set(site('q5', 'a'), () => notFoundShell());
    routes.set(site('q5', 'd'), () => notFoundShell());
    routes.set(site('q5', 'e'), () => notFoundShell());
    routes.set(site('q5', 'f'), () => rimgoHome());
    const n = net.calls.length;
    assert.deepEqual(await pickInstance(settingsFor('q5')), { origin: site('q5', 'f'), switchedFrom: site('q5', 'a') });
    assert.deepEqual(homesFetched(n).sort(), ['a', 'd', 'e', 'f'].map(x => `${site('q5', x)}/`).sort());
  });
});
