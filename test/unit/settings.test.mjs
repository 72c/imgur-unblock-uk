// lib/settings.js (SPEC §4.1.1, §4.1.2 pause, §4.7.5). saveSettings/getSettings/pause functions run against an
// in-memory storage stub installed on globalThis.chrome (with runtime.id) BEFORE lib/api.js is imported.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installExtensionStub, settle } from '../fixtures/stubs.mjs';
import { SPEC_DEFAULT_SETTINGS, settingsWith, clone } from '../fixtures/support.mjs';

const ext = installExtensionStub();
const sync = ext.ns.storage.sync;
const local = ext.ns.storage.local;
const { api } = await import('../../src/lib/api.js');
const {
  SETTINGS_VERSION, DEFAULT_SETTINGS, migrate, validateSettings, getSettings, saveSettings, onSettingsChanged,
  getPause, setPause, onPauseChanged, validateRelayTemplate, canonicalRelayTemplate, validateProxyConfig, normalizeSite, isSiteDisabled,
  effectiveSiteKey
} = await import('../../src/lib/settings.js');

const DAY = 86400000;
const syncSize = s => new TextEncoder().encode('settings' + JSON.stringify(s)).length;
const SITE_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

/** A valid disabledSites host of exactly `len` chars (labels of at most 63). */
function hostOfLength(i, len) {
  const tail = `-${String(i).padStart(3, '0')}.example`; // 12 chars
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(len - 40 - 1 - tail.length);
  const h = `${first}.${second}${tail}`;
  assert.equal(h.length, len);
  assert.match(h, SITE_RE);
  return h;
}

function isDeepFrozen(o) {
  if (!o || typeof o !== 'object') return true;
  return Object.isFrozen(o) && Object.values(o).every(isDeepFrozen);
}

const VALID_CUSTOM = { id: 'custom-1', label: 'My relay', template: 'https://relay.example.org/proxy?url={url}', kinds: ['image', 'video'], enabled: true };

describe('test setup', () => {
  test('lib/api.js picked up the stub namespace (chrome with runtime.id)', () => {
    assert.equal(api, globalThis.chrome);
  });
});

describe('DEFAULT_SETTINGS and migrate (§4.1.1)', () => {
  test('SETTINGS_VERSION is 1 and DEFAULT_SETTINGS is the SPEC object, deep-frozen', () => {
    assert.equal(SETTINGS_VERSION, 1);
    assert.deepEqual(clone(DEFAULT_SETTINGS), clone(SPEC_DEFAULT_SETTINGS));
    assert.ok(isDeepFrozen(DEFAULT_SETTINGS), 'DEFAULT_SETTINGS must be deep-frozen');
  });

  test('migrate(undefined) deep-equals the defaults and has no pausedUntil', () => {
    const m = migrate(undefined);
    assert.deepEqual(clone(m), clone(SPEC_DEFAULT_SETTINGS));
    assert.ok(!('pausedUntil' in m), 'pausedUntil must not exist (the pause lives in storage.local)');
    assert.ok(!JSON.stringify(m).includes('pause'), 'no pause field anywhere in settings');
  });

  test('migrate of junk gives the defaults', () => {
    for (const raw of [null, 'settings', 42, true, [], {}, { v: 99 }]) {
      assert.deepEqual(clone(migrate(raw)), clone(SPEC_DEFAULT_SETTINGS), JSON.stringify(raw));
    }
  });

  test('a fully valid, non-default object survives migrate unchanged', () => {
    const s = settingsWith({
      mode: 'always', lastMode: 'always', disabledSites: ['reddit.com', 'news.example.org', 'localhost'],
      backends: { disabled: ['ddg-ext'], allowRelay: false, allowCommunity: true, preferSeekable: true, custom: [VALID_CUSTOM] },
      pages: { instance: 'https://imgur.artemislena.eu', autoSwitch: false, preferNoDataCollection: false,
        customInstances: ['https://my-rimgo.example.org'], singlePosts: 'rimgo', albums: 'builtin' },
      embeds: { replace: false }, ui: { badge: 'none' },
      proxy: { scheme: 'socks5', host: 'proxy.example.com', port: 1080, hasAuth: false, rememberCreds: false },
      debug: true
    });
    assert.deepEqual(clone(migrate(clone(s))), s);
    for (const mode of ['auto', 'always', 'ownproxy', 'off']) assert.equal(migrate(settingsWith({ mode })).mode, mode);
    for (const scheme of ['http', 'https', 'socks5', 'socks4']) assert.equal(migrate(settingsWith({ proxy: { scheme } })).proxy.scheme, scheme);
  });

  test('missing fields are filled with defaults', () => {
    const m = migrate({ mode: 'always', pages: { albums: 'builtin' } });
    assert.deepEqual(clone(m), settingsWith({ mode: 'always', pages: { albums: 'builtin' } }));
  });

  test('unknown keys are dropped at every level', () => {
    const raw = { ...clone(SPEC_DEFAULT_SETTINGS), foo: 1, pausedUntil: 123,
      backends: { ...clone(SPEC_DEFAULT_SETTINGS.backends), bar: 2 }, pages: { ...clone(SPEC_DEFAULT_SETTINGS.pages), baz: 3 } };
    assert.deepEqual(clone(migrate(raw)), clone(SPEC_DEFAULT_SETTINGS));
  });

  test('invalid enum values are coerced field by field; valid siblings are kept', () => {
    const m = migrate(settingsWith({ mode: 'bogus', lastMode: 'bogus', ui: { badge: 'loud' },
      pages: { singlePosts: 'x', albums: 'y', autoSwitch: false }, proxy: { scheme: 'ftp', host: 'proxy.example.com', port: 8080 } }));
    assert.equal(m.mode, 'auto');
    assert.equal(m.lastMode, 'auto');
    assert.equal(m.ui.badge, 'count');
    assert.equal(m.pages.singlePosts, 'viewer');
    assert.equal(m.pages.albums, 'rimgo');
    assert.equal(m.pages.autoSwitch, false, 'a valid sibling is kept');
    assert.equal(m.proxy.scheme, 'http');
    assert.equal(m.proxy.host, 'proxy.example.com');
    assert.equal(m.proxy.port, 8080);
  });

  test('wrong types are coerced to the defaults', () => {
    const m = migrate(settingsWith({ backends: { allowRelay: 'yes', allowCommunity: 1, preferSeekable: 'true', disabled: 'ddg-proxy' },
      embeds: { replace: 'no' }, debug: 'true', pages: { autoSwitch: null, preferNoDataCollection: 0, customInstances: 'x' },
      disabledSites: 'reddit.com' }));
    assert.equal(m.backends.allowRelay, true);
    assert.equal(m.backends.allowCommunity, false);
    assert.equal(m.backends.preferSeekable, false);
    assert.deepEqual(m.backends.disabled, []);
    assert.equal(m.embeds.replace, true);
    assert.equal(m.debug, false);
    assert.equal(m.pages.autoSwitch, true);
    assert.equal(m.pages.preferNoDataCollection, true);
    assert.deepEqual(m.pages.customInstances, []);
    assert.deepEqual(m.disabledSites, []);
  });

  test('pages.instance must be an https origin without path, query or hash, not an IP or localhost', () => {
    for (const bad of ['http://insecure.example', 'https://r.opnxng.com/path', 'https://r.opnxng.com/?x=1', 'https://r.opnxng.com/#h',
      'https://1.2.3.4', 'https://[::1]', 'https://localhost', 'not a url', 42, '']) {
      assert.equal(migrate(settingsWith({ pages: { instance: bad } })).pages.instance, 'https://r.opnxng.com', JSON.stringify(bad));
    }
  });

  test('pages.instance is stored as url.origin', () => {
    assert.equal(migrate(settingsWith({ pages: { instance: 'https://imgur.artemislena.eu/' } })).pages.instance, 'https://imgur.artemislena.eu');
    assert.equal(migrate(settingsWith({ pages: { instance: 'https://IMGUR.ArtemisLena.EU' } })).pages.instance, 'https://imgur.artemislena.eu');
  });

  test('customInstances: valid origins kept, invalid ones never survive, at most 10', () => {
    const valid = ['https://a.example.org', 'https://b.example.org'];
    assert.deepEqual(migrate(settingsWith({ pages: { customInstances: valid } })).pages.customInstances, valid);
    const mixed = migrate(settingsWith({ pages: { customInstances: [...valid, 'http://c.example.org', 'https://d.example.org/x', 'https://127.0.0.1'] } }));
    for (const o of mixed.pages.customInstances) assert.ok(valid.includes(o), `invalid instance survived: ${o}`);
    const eleven = Array.from({ length: 11 }, (_, i) => `https://m${i}.example.org`);
    const capped = migrate(settingsWith({ pages: { customInstances: eleven } })).pages.customInstances;
    assert.ok(capped.length <= 10, `${capped.length} custom instances kept`);
  });

  test('backends.custom: at most 3, every survivor valid', () => {
    const c = n => ({ ...VALID_CUSTOM, id: `custom-${n}`, label: `Relay ${n}` });
    const isValidCustom = r => ['custom-1', 'custom-2', 'custom-3'].includes(r.id) && typeof r.label === 'string' &&
      r.label.length >= 1 && r.label.length <= 40 && r.template === VALID_CUSTOM.template && Array.isArray(r.kinds) &&
      r.kinds.length > 0 && r.kinds.every(k => k === 'image' || k === 'video') && typeof r.enabled === 'boolean';
    assert.deepEqual(migrate(settingsWith({ backends: { custom: [c(1), c(2)] } })).backends.custom, [c(1), c(2)]);
    const four = migrate(settingsWith({ backends: { custom: [c(1), c(2), c(3), { ...c(3), id: 'custom-4' }] } })).backends.custom;
    assert.ok(four.length <= 3);
    // entries that cannot be repaired never survive
    for (const bad of [{ ...c(1), template: 'http://relay.example.org/?u={url}' }, { ...c(1), template: 'https://1.2.3.4/?u={url}' },
      { ...c(1), kinds: [] }, { ...c(1), kinds: ['audio'] }, { ...c(1), id: 'custom-9' }, { ...c(1), id: 7 }, 'custom-1', null]) {
      const out = migrate(settingsWith({ backends: { custom: [bad] } })).backends.custom;
      assert.deepEqual(out, [], `invalid custom relay survived: ${JSON.stringify(bad)}`);
    }
    // fields that may be coerced (label, enabled): whatever survives is valid, and coercion never enables a relay
    // that was not explicitly enabled (the §4.6 probe gate decides enabled:true)
    for (const odd of [{ ...c(1), label: '' }, { ...c(1), label: 'x'.repeat(41) }, { ...c(1), enabled: 'yes' }, { ...c(1), enabled: 1 },
      { ...c(1), kinds: ['image', 'audio'] }]) {
      const out = migrate(settingsWith({ backends: { custom: [odd] } })).backends.custom;
      assert.ok(out.length <= 1);
      for (const r of out) {
        assert.ok(isValidCustom(r), `coerced custom relay is invalid: ${JSON.stringify(r)}`);
        if (odd.enabled !== true) assert.equal(r.enabled, false, `a relay with enabled ${JSON.stringify(odd.enabled)} must not come out enabled`);
      }
    }
  });

  test('disabledSites: valid entries kept; malformed, over-long and excess entries never survive', () => {
    assert.deepEqual(migrate(settingsWith({ disabledSites: ['reddit.com', 'old.example.co.uk', 'localhost'] })).disabledSites,
      ['reddit.com', 'old.example.co.uk', 'localhost']);
    const bad = ['Reddit.com', 'bad host', 'a..b', '.lead', 'trail.', 'https://x.com', hostOfLength(1, 100) + 'z'];
    const mixed = migrate(settingsWith({ disabledSites: ['reddit.com', ...bad] })).disabledSites;
    for (const s of mixed) {
      assert.ok(s.length <= 100 && SITE_RE.test(s), `invalid site survived: ${s}`);
      assert.ok(!bad.includes(s));
    }
    const many = Array.from({ length: 150 }, (_, i) => `site${i}.example`);
    const capped = migrate(settingsWith({ disabledSites: many })).disabledSites;
    assert.ok(capped.length <= 100, `${capped.length} disabled sites kept`);
    for (const s of capped) assert.ok(many.includes(s));
  });

  test('proxy: host must match HOST_OK and port must be an integer 1..65535 (or 0)', () => {
    for (const [host, port] of [['proxy.example.com', 8080], ['10.0.0.1', 1], ['[2001:db8::1]', 65535], ['localhost', 3128], ['', 0]]) {
      const m = migrate(settingsWith({ proxy: { host, port } }));
      assert.equal(m.proxy.host, host);
      assert.equal(m.proxy.port, port);
    }
    assert.equal(migrate(settingsWith({ proxy: { host: 'bad host!' } })).proxy.host, '');
    assert.equal(migrate(settingsWith({ proxy: { host: 'proxy.example.com:8080' } })).proxy.host, '');
    for (const port of [70000, -1, 8080.5, '8080', 65536, NaN, Infinity, null]) {
      const s = settingsWith({ proxy: { host: 'proxy.example.com' } });
      s.proxy.port = port; // assigned after cloning: settingsWith() round-trips through JSON, which turns NaN into null
      assert.equal(migrate(s).proxy.port, 0, String(port));
    }
  });
});

describe('validateSettings', () => {
  test('the defaults are valid', () => {
    const r = validateSettings(clone(SPEC_DEFAULT_SETTINGS));
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
  });

  test('every invalid field is reported with its path', () => {
    const cases = [
      [{ mode: 'bogus' }, 'mode'],
      [{ ui: { badge: 'loud' } }, 'badge'],
      [{ pages: { instance: 'http://x.example' } }, 'instance'],
      [{ proxy: { port: 70000 } }, 'port'],
      [{ disabledSites: ['Bad Host'] }, 'disabledSites']
    ];
    for (const [patch, needle] of cases) {
      const r = validateSettings(settingsWith(patch));
      assert.equal(r.ok, false, JSON.stringify(patch));
      assert.ok(r.errors.length > 0);
      for (const e of r.errors) assert.ok('path' in e && 'msg' in e, 'errors are { path, msg }');
      assert.ok(JSON.stringify(r.errors.map(e => e.path)).includes(needle), `${needle} not in ${JSON.stringify(r.errors)}`);
    }
  });

  test('disabledSites caps: 100 entries of 100 chars are valid; 101 entries or a 101-char entry are not', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => hostOfLength(i, 100));
    assert.equal(validateSettings(settingsWith({ disabledSites: hundred })).ok, true);
    const tooMany = [...hundred, 'one-more.example'];
    assert.equal(validateSettings(settingsWith({ disabledSites: tooMany })).ok, false);
    assert.equal(validateSettings(settingsWith({ disabledSites: [hostOfLength(0, 100) + 'x'] })).ok, false);
  });
});

describe('validateRelayTemplate (§4.7.5)', () => {
  const ok = [
    ['https://relay.example.org/proxy?url={url}', true],
    ['https://relay.example.org/proxy?url={enc}', false],
    ['https://relay.example.org:8443/p/{url}', true],
    ['https://media-proxy.jiskey.dev/?url={url}', true],
    ['https://xn--bcher-kva.example/?u={enc}&x=1', false],
    [`https://relay.example.org/${'a'.repeat(266)}?u={url}`, true] // exactly 300 chars
  ];
  for (const [t, dnrSafe] of ok) {
    test(`ok: ${t.length > 80 ? `${t.slice(0, 40)}… (${t.length} chars)` : t}`, () => {
      const r = validateRelayTemplate(t);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.dnrSafe, dnrSafe);
    });
  }

  const bad = [
    ['not https', 'http://relay.example.org/?u={url}'],
    ['no placeholder', 'https://relay.example.org/?u='],
    ['placeholder case', 'https://relay.example.org/?u={URL}'],
    ['{url} twice', 'https://relay.example.org/?u={url}&v={url}'],
    ['{url} and {enc}', 'https://relay.example.org/?u={url}&v={enc}'],
    ['backslash', 'https://relay.example.org/\\?u={url}'],
    ['hash', 'https://relay.example.org/?u={url}#frag'],
    ['space', 'https://relay.example.org/?u= {url}'],
    ['tab', 'https://relay.example.org/?u=\t{url}'],
    ['double quote', 'https://relay.example.org/?u="{url}"'],
    ['301 chars', `https://relay.example.org/${'a'.repeat(267)}?u={url}`],
    ['IPv4 host', 'https://1.2.3.4/?u={url}'],
    ['IPv6 host', 'https://[::1]/?u={url}'],
    ['localhost', 'https://localhost/?u={url}'],
    ['LOCALHOST with port', 'https://LOCALHOST:8080/?u={url}'],
    ['does not parse with the placeholder filled in', 'https://{url}/x']
  ];
  for (const [name, t] of bad) {
    test(`rejected: ${name}`, () => {
      const r = validateRelayTemplate(t);
      assert.equal(r.ok, false);
      assert.equal(typeof r.error, 'string');
      assert.ok(r.error.length > 0);
    });
  }

  test('non-strings are rejected without throwing', () => {
    for (const t of [null, undefined, 42, {}, ['https://relay.example.org/?u={url}']]) {
      let r;
      assert.doesNotThrow(() => { r = validateRelayTemplate(t); });
      assert.equal(r.ok, false);
    }
  });
});

describe('validateProxyConfig (§4.7.5)', () => {
  const cfg = patch => ({ scheme: 'http', host: 'proxy.example.com', port: 8080, hasAuth: false, ...patch });
  const SOCKS_MSG = 'Chrome/Edge cannot log in to SOCKS proxies';

  test('valid configurations in both families', () => {
    for (const family of ['chromium', 'firefox']) {
      for (const c of [cfg(), cfg({ scheme: 'https', host: '10.0.0.1', port: 443, hasAuth: true }), cfg({ scheme: 'socks5', host: 'localhost', port: 1080 }),
        cfg({ scheme: 'socks4', port: 1 }), cfg({ host: '[2001:db8::1]', port: 65535 }), cfg({ host: 'a-b.c-d.example' })]) {
        assert.equal(validateProxyConfig(c, family).ok, true, `${family} ${JSON.stringify(c)}`);
      }
    }
  });

  test('SOCKS with authentication: rejected on Chromium with the SPEC message, accepted on Firefox', () => {
    for (const scheme of ['socks5', 'socks4']) {
      const r = validateProxyConfig(cfg({ scheme, hasAuth: true }), 'chromium');
      assert.equal(r.ok, false, scheme);
      assert.ok(String(r.error).includes(SOCKS_MSG), r.error);
    }
    assert.equal(validateProxyConfig(cfg({ scheme: 'socks5', hasAuth: true }), 'firefox').ok, true);
  });

  test('invalid scheme, host or port', () => {
    for (const family of ['chromium', 'firefox']) {
      for (const c of [cfg({ scheme: 'ftp' }), cfg({ scheme: 'socks' }), cfg({ host: '' }), cfg({ host: 'bad host' }),
        cfg({ host: 'proxy.example.com:8080' }), cfg({ host: 'a'.repeat(64) }), cfg({ host: 'proxy.example.com/' }),
        cfg({ port: 0 }), cfg({ port: 65536 }), cfg({ port: 8080.5 }), cfg({ port: -1 }), cfg({ port: '8080' })]) {
        const r = validateProxyConfig(c, family);
        assert.equal(r.ok, false, `${family} ${JSON.stringify(c)}`);
        assert.equal(typeof r.error, 'string');
      }
    }
  });
});

describe('site helpers', () => {
  test('normalizeSite', () => {
    const rows = [
      ['https://www.Reddit.com/r/x', 'reddit.com'], ['www.reddit.com', 'reddit.com'], ['reddit.com', 'reddit.com'],
      ['Old.Reddit.COM', 'old.reddit.com'], ['localhost', 'localhost'], ['http://localhost:8080/index.html', 'localhost'],
      ['https://bücher.example/x', 'xn--bcher-kva.example'], ['https://news.example.co.uk/a?b#c', 'news.example.co.uk'],
      [hostOfLength(7, 100), hostOfLength(7, 100)]
    ];
    for (const [input, expected] of rows) assert.equal(normalizeSite(input), expected, input);
    for (const input of ['', 'not a host!', 'https://', 'http://a b.com', `${'a'.repeat(60)}.${'b'.repeat(40)}.example`, null, undefined, 42]) {
      let r;
      assert.doesNotThrow(() => { r = normalizeSite(input); }, String(input));
      assert.equal(r, null, String(input));
    }
  });

  test('isSiteDisabled: exact or subdomain match, case-insensitive', () => {
    const list = ['reddit.com', 'news.example.org'];
    assert.equal(isSiteDisabled('reddit.com', list), true);
    assert.equal(isSiteDisabled('old.reddit.com', list), true);
    assert.equal(isSiteDisabled('www.reddit.com', list), true);
    assert.equal(isSiteDisabled('Reddit.COM', list), true);
    assert.equal(isSiteDisabled('a.b.news.example.org', list), true);
    assert.equal(isSiteDisabled('notreddit.com', list), false);
    assert.equal(isSiteDisabled('reddit.com.evil.com', list), false);
    assert.equal(isSiteDisabled('example.org', list), false);
    assert.equal(isSiteDisabled('reddit.com', []), false);
    assert.equal(isSiteDisabled('reddit.com', ['old.reddit.com']), false);
  });

  test('effectiveSiteKey strips one leading www. and lowercases', () => {
    assert.equal(effectiveSiteKey('www.reddit.com'), 'reddit.com');
    assert.equal(effectiveSiteKey('WWW.Reddit.com'), 'reddit.com');
    assert.equal(effectiveSiteKey('old.reddit.com'), 'old.reddit.com');
    assert.equal(effectiveSiteKey('reddit.com'), 'reddit.com');
    assert.equal(effectiveSiteKey('www2.example.com'), 'www2.example.com');
    assert.equal(effectiveSiteKey('localhost'), 'localhost');
  });
});

describe('getSettings / saveSettings / onSettingsChanged (storage stub)', () => {
  beforeEach(async () => {
    sync.failGet = null;
    sync.failSet = null;
    sync.throwSync = false;
    await sync.remove('settings');
    await settle();
  });

  test('getSettings: absent → defaults; stored junk → migrated; never throws', async () => {
    assert.deepEqual(clone(await getSettings()), clone(SPEC_DEFAULT_SETTINGS));
    sync.seed({ settings: { mode: 'bogus', ui: { badge: 'none' } } });
    const m = await getSettings();
    assert.equal(m.mode, 'auto');
    assert.equal(m.ui.badge, 'none');
    sync.failGet = new Error('storage broken');
    assert.deepEqual(clone(await getSettings()), clone(SPEC_DEFAULT_SETTINGS));
    sync.failGet = null;
    sync.throwSync = true;
    assert.deepEqual(clone(await getSettings()), clone(SPEC_DEFAULT_SETTINGS));
  });

  test('saveSettings deep-merges (arrays replaced), validates, writes and returns the new settings', async () => {
    const first = await saveSettings({ disabledSites: ['a.example'], backends: { allowCommunity: true } });
    assert.deepEqual(first.disabledSites, ['a.example']);
    assert.equal(first.backends.allowCommunity, true);
    assert.equal(first.backends.allowRelay, true, 'nested siblings are kept');
    const second = await saveSettings({ disabledSites: ['b.example'], pages: { albums: 'builtin' } });
    assert.deepEqual(second.disabledSites, ['b.example'], 'arrays are replaced, not concatenated');
    assert.equal(second.backends.allowCommunity, true, 'earlier changes persist');
    assert.equal(second.pages.albums, 'builtin');
    assert.equal(second.pages.instance, 'https://r.opnxng.com');
    assert.deepEqual(clone(sync.peek('settings')), clone(second), 'storage.sync "settings" holds the returned object');
    assert.deepEqual(clone(await getSettings()), clone(second));
  });

  test('saveSettings throws on invalid input and writes nothing', async () => {
    await saveSettings({ mode: 'always' });
    const writes = sync.calls.set.length;
    const stored = sync.peek('settings');
    await assert.rejects(saveSettings({ mode: 'sideways' }), Error);
    await assert.rejects(saveSettings({ pages: { instance: 'http://insecure.example' } }), Error);
    await assert.rejects(saveSettings({ backends: { custom: [{ ...VALID_CUSTOM, template: 'https://1.2.3.4/?u={url}' }] } }), Error);
    assert.equal(sync.calls.set.length, writes);
    assert.deepEqual(sync.peek('settings'), stored);
  });

  test('saveSettings throws "Too many entries" above 8000 bytes, even where the 8192-byte quota would still accept it', async () => {
    const sites = [];
    while (syncSize(settingsWith({ disabledSites: sites })) <= 8040) sites.push(hostOfLength(sites.length, 80));
    const size = syncSize(settingsWith({ disabledSites: sites }));
    assert.ok(size > 8000 && size <= 8192 && sites.length <= 100, `fixture premise: ${size} B, ${sites.length} sites`);
    assert.equal(validateSettings(settingsWith({ disabledSites: sites })).ok, true, 'fixture premise: the object is otherwise valid');
    const writes = sync.calls.set.length;
    await assert.rejects(saveSettings({ disabledSites: sites }), err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /^Too many entries/);
      return true;
    });
    assert.equal(sync.calls.set.length, writes, 'nothing was written');
    assert.equal(sync.peek('settings'), undefined);
  });

  test('saveSettings throws the same friendly error above the 8192-byte quota', async () => {
    const sites = Array.from({ length: 100 }, (_, i) => hostOfLength(i, 95));
    assert.ok(syncSize(settingsWith({ disabledSites: sites })) > 8192);
    await assert.rejects(saveSettings({ disabledSites: sites }),
      { message: 'Too many entries: remove some disabled sites, custom relays or mirrors' });
    assert.equal(sync.peek('settings'), undefined);
  });

  test('just under 8000 bytes is accepted', async () => {
    const sites = [];
    while (sites.length < 100 && syncSize(settingsWith({ disabledSites: [...sites, hostOfLength(sites.length, 76)] })) <= 7990) {
      sites.push(hostOfLength(sites.length, 76));
    }
    const size = syncSize(settingsWith({ disabledSites: sites }));
    assert.ok(size > 7900 && size <= 7990 && sites.length <= 100, `fixture premise: ${size} B, ${sites.length} sites`);
    const saved = await saveSettings({ disabledSites: sites });
    assert.equal(saved.disabledSites.length, sites.length);
  });

  test('onSettingsChanged delivers the new settings and unsubscribes', async () => {
    const seen = [];
    const unsubscribe = onSettingsChanged(s => seen.push(s));
    assert.equal(typeof unsubscribe, 'function');
    await saveSettings({ mode: 'always' });
    await settle(20);
    assert.ok(seen.length >= 1, 'callback not called');
    assert.equal(seen.at(-1).mode, 'always');
    await local.set({ unrelated: 1 });
    await settle(20);
    const count = seen.length;
    assert.ok(seen.every(s => s && typeof s === 'object' && 'mode' in s), 'only settings objects are delivered');
    unsubscribe();
    await saveSettings({ mode: 'off' });
    await settle(20);
    assert.equal(seen.length, count, 'no callback after unsubscribe');
  });
});

describe('pause (§4.1.2: storage.local "pause")', () => {
  beforeEach(async () => {
    local.failGet = null;
    local.throwSync = false;
    await local.remove('pause');
    await settle();
  });

  test('getPause: absent → 0', async () => {
    assert.equal(await getPause(), 0);
  });

  test('setPause writes { until } and getPause reads it back', async () => {
    await setPause(-1);
    assert.deepEqual(local.peek('pause'), { until: -1 });
    assert.equal(await getPause(), -1);
    const hour = Date.now() + 3600000;
    await setPause(hour);
    assert.deepEqual(local.peek('pause'), { until: hour });
    assert.equal(await getPause(), hour);
    const nearlyWeek = Date.now() + 7 * DAY - 60000;
    await setPause(nearlyWeek);
    assert.equal(await getPause(), nearlyWeek);
    await setPause(0);
    assert.equal(await getPause(), 0);
  });

  test('setPause rejects anything but 0, -1 or an integer in (now, now + 7 d]', async () => {
    for (const bad of [Date.now() - 1000, Date.now() + 7 * DAY + 60000, 1.5, -2, NaN, '3600000', null, undefined, Infinity]) {
      await assert.rejects(async () => setPause(bad), Error, String(bad));
    }
    assert.equal(local.peek('pause'), undefined, 'nothing written');
  });

  test('getPause: invalid stored values → 0; storage failures → 0 (never throws)', async () => {
    for (const v of [{ until: 'x' }, { until: 1.5 }, { until: null }, 'junk', 42]) {
      local.seed({ pause: v });
      assert.equal(await getPause(), 0, JSON.stringify(v));
    }
    local.failGet = new Error('broken');
    assert.equal(await getPause(), 0);
    local.failGet = null;
    local.throwSync = true;
    assert.equal(await getPause(), 0);
  });

  test('onPauseChanged delivers the new until and unsubscribes', async () => {
    const seen = [];
    const unsubscribe = onPauseChanged(u => seen.push(u));
    await setPause(-1);
    await settle(20);
    assert.deepEqual(seen, [-1]);
    await sync.set({ settings: clone(SPEC_DEFAULT_SETTINGS) });
    await settle(20);
    assert.deepEqual(seen, [-1], 'other keys do not trigger it');
    unsubscribe();
    await setPause(0);
    await settle(20);
    assert.deepEqual(seen, [-1], 'no callback after unsubscribe');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review F15: the header-fixup rules and prefixes match the template text against the URL the browser requests, which
// is always the WHATWG serialisation. Templates are therefore stored in that form.
// ---------------------------------------------------------------------------------------------------------------

describe('canonicalRelayTemplate', () => {
  test('rewrites a valid template to the form the browser requests', () => {
    for (const [input, want] of [
      ['https://relay.example.com?url={url}', 'https://relay.example.com/?url={url}'],
      ['https://relay.example.com:443/?url={url}', 'https://relay.example.com/?url={url}'],
      ['https://Relay.EXAMPLE.com/Path?U={url}', 'https://relay.example.com/Path?U={url}'],
      ["https://relay.example.com/p?k='x'&url={url}", 'https://relay.example.com/p?k=%27x%27&url={url}'],
      ['https://relay.example.com/a/../p?url={url}', 'https://relay.example.com/p?url={url}'],
      ['https://relay.example.com/./p/{url}', 'https://relay.example.com/p/{url}'],
      ['https://relay.example.com/p?u={enc}&v=1', 'https://relay.example.com/p?u={enc}&v=1'],
      ['https://relay.example.org:8443/p/{url}', 'https://relay.example.org:8443/p/{url}']
    ]) {
      const got = canonicalRelayTemplate(input);
      assert.equal(got, want, input);
      assert.equal(validateRelayTemplate(got).ok, true, `${input}: still valid`);
      assert.equal(validateRelayTemplate(got).dnrSafe, validateRelayTemplate(input).dnrSafe, `${input}: same placeholder`);
      assert.equal(canonicalRelayTemplate(got), got, `${input}: idempotent`);
    }
  });

  test('its text before the placeholder is exactly what the browser requests', () => {
    for (const t of ['https://relay.example.com?url={url}', 'https://relay.example.com:443/?url={url}', "https://relay.example.com/p?k='x'&url={url}",
      'https://relay.example.com/a/../p?url={url}', 'https://RELAY.example.com?url={url}']) {
      const c = canonicalRelayTemplate(t);
      const requested = new URL(t.replace('{url}', 'https://i.imgur.com/z4d4kWk.jpg')).href;
      assert.ok(requested.startsWith(c.slice(0, c.indexOf('{url}'))), `${t}: ${requested}`);
    }
  });

  test('anything invalid is returned unchanged', () => {
    for (const t of ['http://relay.example.org/?u={url}', 'https://1.2.3.4/?u={url}', 'not a template', '', null, 42]) {
      assert.equal(canonicalRelayTemplate(t), t);
    }
  });

  test('migrate and saveSettings store the canonical template', async () => {
    const raw = { ...VALID_CUSTOM, template: 'https://Relay.example.org:443?url={url}' };
    assert.equal(migrate({ backends: { custom: [raw] } }).backends.custom[0].template, 'https://relay.example.org/?url={url}');
    const saved = await saveSettings({ backends: { custom: [raw] } });
    assert.equal(saved.backends.custom[0].template, 'https://relay.example.org/?url={url}');
    assert.equal(sync.peek('settings').backends.custom[0].template, 'https://relay.example.org/?url={url}');
    await saveSettings({ backends: { custom: [] } });
  });
});
