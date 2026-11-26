// lib/backends.js: the backend registry, eligibility, chains, heads and URL helpers (SPEC §4.6, §4.7.3).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKENDS, allBackends, getBackend, isEligible, chainFor, selectHead, nextBackend,
  buildBackendUrl, dnrSubstitution, fixupRegexFor, backendForUrl, wouldBeDnrSafe
} from '../../src/lib/backends.js';
import { settingsWith, BUILTIN_IDS } from '../fixtures/support.mjs';

const ids = list => list.map(b => b.id);

const CUSTOM_URL = { id: 'custom-1', label: 'My relay', template: 'https://relay.example.org/proxy?url={url}', kinds: ['image', 'video'], enabled: true };
const CUSTOM_ENC = { id: 'custom-2', label: 'Encoded relay', template: 'https://enc.example.net/fetch?u={enc}&v=1', kinds: ['video'], enabled: true };
const CUSTOM_OFF = { id: 'custom-3', label: 'Switched off', template: 'https://off.example.com/?u={url}', kinds: ['image'], enabled: false };
const withCustoms = (extra = {}) => settingsWith({ backends: { custom: [CUSTOM_URL, CUSTOM_ENC, CUSTOM_OFF], ...extra } });

describe('BACKENDS (the §4.6 table)', () => {
  const table = {
    'ddg-proxy': { label: 'DuckDuckGo image proxy', group: 'core', kinds: ['image'], template: 'https://proxy.duckduckgo.com/iu/?u={url}', dnrSafe: true, range: false, cors: false, exact: true, maxBytes: 10485760 },
    'ddg-ext': { label: 'DuckDuckGo image proxy (alt host)', group: 'core', kinds: ['image'], template: 'https://external-content.duckduckgo.com/iu/?u={url}', dnrSafe: true, range: false, cors: false, exact: true, maxBytes: 10485760 },
    imgup: { label: 'imgup.uk relay', group: 'relay', kinds: ['image', 'video'], template: 'https://imgup.uk/proxy/?url={url}', dnrSafe: true, range: false, cors: true, exact: true, maxBytes: null },
    jiskey: { label: 'jiskey.dev media proxy (Misskey, volunteer)', group: 'community', kinds: ['image', 'video'], template: 'https://media-proxy.jiskey.dev/?url={url}', dnrSafe: true, range: true, cors: true, exact: true, maxBytes: null },
    pari: { label: 'pari.network media proxy (volunteer)', group: 'community', kinds: ['image', 'video'], template: 'https://resp.pari.network/image.webp?url={url}', dnrSafe: true, range: true, cors: true, exact: false, maxBytes: null },
    nekonet: { label: 'nekonet media proxy (volunteer)', group: 'community', kinds: ['image', 'video'], template: 'https://proxy.nekonet.cyou/image.webp?url={url}', dnrSafe: true, range: true, cors: true, exact: false, maxBytes: null },
    'misskey-online': { label: 'misskey.online media proxy (volunteer)', group: 'community', kinds: ['image', 'video'], template: 'https://proxy.misskey.online/image.webp?url={url}', dnrSafe: true, range: false, cors: true, exact: true, maxBytes: null },
    wayback: { label: 'Internet Archive (archived copies)', group: 'archive', kinds: ['image', 'video'], template: 'https://web.archive.org/web/2id_/{url}', dnrSafe: false, range: true, cors: false, exact: true, maxBytes: null }
  };

  test('8 built-ins, in table order, as a frozen array', () => {
    assert.deepEqual(ids(BACKENDS), BUILTIN_IDS);
    assert.ok(Object.isFrozen(BACKENDS), 'BACKENDS must be frozen');
  });

  for (const [id, expected] of Object.entries(table)) {
    test(`${id} has the §4.6 values`, () => {
      const b = BACKENDS.find(x => x.id === id);
      assert.ok(b, `${id} missing`);
      for (const [k, v] of Object.entries(expected)) assert.deepEqual(b[k], v, `${id}.${k}`);
      for (const k of ['operator', 'homepage', 'privacy']) assert.equal(typeof b[k], 'string', `${id}.${k} must be a string`);
    });
  }
});

describe('allBackends / getBackend', () => {
  test('allBackends = [...customs, ...BACKENDS]', () => {
    const s = withCustoms();
    assert.deepEqual(ids(allBackends(s)), ['custom-1', 'custom-2', 'custom-3', ...BUILTIN_IDS]);
    assert.deepEqual(ids(allBackends(settingsWith())), BUILTIN_IDS);
  });

  test('custom relays become Backends with the §4.6 fixed fields', () => {
    const [c1, c2, c3] = allBackends(withCustoms());
    for (const c of [c1, c2, c3]) {
      assert.equal(c.group, 'custom');
      assert.equal(c.operator, 'custom');
      assert.equal(c.range, false);
      assert.equal(c.cors, false);
      assert.equal(c.exact, true);
      assert.equal(c.maxBytes, null);
    }
    assert.equal(c1.dnrSafe, true, '{url} template is dnrSafe');
    assert.equal(c2.dnrSafe, false, '{enc} template is not dnrSafe');
    assert.equal(c1.homepage, 'https://relay.example.org');
    assert.equal(c2.homepage, 'https://enc.example.net');
    assert.equal(c1.label, 'My relay');
    assert.equal(c1.template, CUSTOM_URL.template);
    assert.deepEqual(c1.kinds, ['image', 'video']);
    assert.deepEqual(c2.kinds, ['video']);
    assert.equal(c1.enabled, true);
    assert.equal(c3.enabled, false);
  });

  test('getBackend finds built-ins and customs, null otherwise', () => {
    const s = withCustoms();
    assert.equal(getBackend('imgup', s).id, 'imgup');
    assert.equal(getBackend('wayback', s).id, 'wayback');
    assert.equal(getBackend('custom-2', s).template, CUSTOM_ENC.template);
    assert.equal(getBackend('nope', s), null);
    assert.equal(getBackend('custom-1', settingsWith()), null);
  });
});

describe('isEligible (§4.6)', () => {
  const b = id => getBackend(id, withCustoms());
  test('defaults: core and relay yes, community and archive no', () => {
    const s = settingsWith();
    assert.equal(isEligible(b('ddg-proxy'), s, 'image'), true);
    assert.equal(isEligible(b('ddg-ext'), s, 'image'), true);
    assert.equal(isEligible(b('imgup'), s, 'image'), true);
    assert.equal(isEligible(b('imgup'), s, 'video'), true);
    assert.equal(isEligible(b('jiskey'), s, 'image'), false);
    assert.equal(isEligible(b('misskey-online'), s, 'video'), false);
    assert.equal(isEligible(b('wayback'), s, 'image'), false);
    assert.equal(isEligible(b('wayback'), s, 'video'), false);
  });

  test('kinds must include the kind', () => {
    assert.equal(isEligible(b('ddg-proxy'), settingsWith(), 'video'), false);
  });

  test('backends.disabled switches a backend off', () => {
    const s = settingsWith({ backends: { disabled: ['ddg-proxy', 'imgup'] } });
    assert.equal(isEligible(b('ddg-proxy'), s, 'image'), false);
    assert.equal(isEligible(b('imgup'), s, 'video'), false);
    assert.equal(isEligible(b('ddg-ext'), s, 'image'), true);
  });

  test('allowRelay / allowCommunity gate their groups', () => {
    assert.equal(isEligible(b('imgup'), settingsWith({ backends: { allowRelay: false } }), 'image'), false);
    const comm = settingsWith({ backends: { allowCommunity: true } });
    for (const id of ['jiskey', 'pari', 'nekonet', 'misskey-online']) {
      assert.equal(isEligible(b(id), comm, 'image'), true, id);
      assert.equal(isEligible(b(id), comm, 'video'), true, id);
    }
    assert.equal(isEligible(b('wayback'), comm, 'image'), false, 'archive is never eligible');
  });

  test('custom relays need enabled:true and the kind', () => {
    const s = withCustoms();
    assert.equal(isEligible(b('custom-1'), s, 'image'), true);
    assert.equal(isEligible(b('custom-1'), s, 'video'), true);
    assert.equal(isEligible(b('custom-2'), s, 'video'), true);
    assert.equal(isEligible(b('custom-2'), s, 'image'), false);
    assert.equal(isEligible(b('custom-3'), s, 'image'), false);
    assert.equal(isEligible(b('custom-1'), withCustoms({ disabled: ['custom-1'] }), 'image'), false);
  });
});

describe('chainFor (§4.6)', () => {
  const cases = [
    ['default', settingsWith(), ['ddg-proxy', 'ddg-ext', 'imgup'], ['imgup']],
    ['allowRelay false', settingsWith({ backends: { allowRelay: false } }), ['ddg-proxy', 'ddg-ext'], []],
    ['allowCommunity', settingsWith({ backends: { allowCommunity: true } }),
      ['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'misskey-online', 'pari', 'nekonet'],
      ['imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online']],
    ['preferSeekable + allowCommunity', settingsWith({ backends: { allowCommunity: true, preferSeekable: true } }),
      ['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'misskey-online', 'pari', 'nekonet'],
      ['jiskey', 'pari', 'nekonet', 'imgup', 'misskey-online']],
    ['preferSeekable without allowCommunity', settingsWith({ backends: { preferSeekable: true } }), ['ddg-proxy', 'ddg-ext', 'imgup'], ['imgup']],
    ['customs', withCustoms(), ['custom-1', 'ddg-proxy', 'ddg-ext', 'imgup'], ['custom-1', 'custom-2', 'imgup']],
    ['customs + preferSeekable + allowCommunity', withCustoms({ allowCommunity: true, preferSeekable: true }),
      ['custom-1', 'ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'misskey-online', 'pari', 'nekonet'],
      ['custom-1', 'custom-2', 'jiskey', 'pari', 'nekonet', 'imgup', 'misskey-online']],
    ['DDG disabled (E18)', settingsWith({ backends: { disabled: ['ddg-proxy', 'ddg-ext'] } }), ['imgup'], ['imgup']],
    ['everything off', settingsWith({ backends: { disabled: ['ddg-proxy', 'ddg-ext'], allowRelay: false } }), [], []]
  ];
  for (const [name, s, image, video] of cases) {
    test(`${name}: image`, () => assert.deepEqual(ids(chainFor('image', s)), image));
    test(`${name}: video`, () => assert.deepEqual(ids(chainFor('video', s)), video));
  }

  test('wayback is never in a chain', () => {
    const s = settingsWith({ backends: { allowCommunity: true } });
    assert.ok(!ids(chainFor('image', s)).includes('wayback'));
    assert.ok(!ids(chainFor('video', s)).includes('wayback'));
  });
});

describe('selectHead (§4.6)', () => {
  const open = openedAt => ({ state: 'open', fails: [], openedAt, cooldownMs: 120000, lastError: 'down', lastOkAt: 0, lastFailAt: openedAt, lastProbeAt: 0 });

  test('defaults: DDG for images, imgup for video', () => {
    assert.equal(selectHead('image', settingsWith(), {}).id, 'ddg-proxy');
    assert.equal(selectHead('video', settingsWith(), {}).id, 'imgup');
  });

  test('skips open breakers; half-open and closed count as available', () => {
    const s = settingsWith();
    assert.equal(selectHead('image', s, { 'ddg-proxy': open(1) }).id, 'ddg-ext');
    assert.equal(selectHead('image', s, { 'ddg-proxy': open(1), 'ddg-ext': open(2) }).id, 'imgup');
    assert.equal(selectHead('image', s, { 'ddg-proxy': { ...open(1), state: 'half-open' } }).id, 'ddg-proxy');
    assert.equal(selectHead('image', s, { 'ddg-proxy': { ...open(1), state: 'closed' } }).id, 'ddg-proxy');
  });

  test('every dnrSafe backend open → the one with the oldest openedAt', () => {
    const s = settingsWith();
    assert.equal(selectHead('image', s, { 'ddg-proxy': open(3000), 'ddg-ext': open(1000), imgup: open(2000) }).id, 'ddg-ext');
    assert.equal(selectHead('video', s, { imgup: open(5) }).id, 'imgup');
  });

  test('a chain without a dnrSafe backend has no head', () => {
    assert.equal(selectHead('video', settingsWith({ backends: { allowRelay: false } }), {}), null);
    const encOnly = settingsWith({ backends: { allowRelay: false, custom: [CUSTOM_ENC] } });
    assert.deepEqual(ids(chainFor('video', encOnly)), ['custom-2']);
    assert.equal(selectHead('video', encOnly, {}), null);
  });

  test('a {enc} custom relay first in the chain is skipped for the head', () => {
    const s = settingsWith({ backends: { custom: [{ ...CUSTOM_ENC, kinds: ['image'] }] } });
    assert.equal(ids(chainFor('image', s))[0], 'custom-2');
    assert.equal(selectHead('image', s, {}).id, 'ddg-proxy');
  });

  test('an enabled {url} custom relay becomes the head', () => {
    assert.equal(selectHead('image', withCustoms(), {}).id, 'custom-1');
    assert.equal(selectHead('video', withCustoms(), {}).id, 'custom-1');
  });
});

describe('nextBackend (§4.7.3)', () => {
  const s = settingsWith();
  const nb = args => nextBackend({ kind: 'image', settings: s, ...args });

  test('walks the chain by tried', () => {
    assert.equal(nb({}).id, 'ddg-proxy');
    assert.equal(nb({ tried: [] }).id, 'ddg-proxy');
    assert.equal(nb({ tried: ['ddg-proxy'] }).id, 'ddg-ext');
    assert.equal(nb({ tried: ['ddg-proxy', 'ddg-ext'] }).id, 'imgup');
    assert.equal(nb({ tried: ['ddg-proxy', 'ddg-ext', 'imgup'] }), null);
  });

  test('skips open breakers but not half-open ones', () => {
    assert.equal(nb({ breakers: { 'ddg-proxy': { state: 'open' } } }).id, 'ddg-ext');
    assert.equal(nb({ breakers: { 'ddg-proxy': { state: 'half-open' } } }).id, 'ddg-proxy');
    assert.equal(nb({ breakers: { 'ddg-proxy': { state: 'open' }, 'ddg-ext': { state: 'open' }, imgup: { state: 'open' } } }), null);
  });

  test('memoId is returned first when it is a candidate', () => {
    assert.equal(nb({ memoId: 'imgup' }).id, 'imgup');
    assert.equal(nb({ memoId: 'imgup', tried: ['imgup'] }).id, 'ddg-proxy', 'a tried memo is not a candidate');
    assert.equal(nb({ memoId: 'imgup', breakers: { imgup: { state: 'open' } } }).id, 'ddg-proxy', 'an open memo is not a candidate');
    assert.equal(nb({ memoId: 'jiskey' }).id, 'ddg-proxy', 'an ineligible memo is ignored');
    assert.equal(nb({ memoId: null }).id, 'ddg-proxy');
  });

  test('tooLarge skips every backend with a maxBytes cap', () => {
    assert.equal(nb({ tooLarge: true }).id, 'imgup');
    assert.equal(nb({ tooLarge: true, memoId: 'ddg-ext' }).id, 'imgup');
    assert.equal(nextBackend({ kind: 'image', settings: settingsWith({ backends: { allowRelay: false } }), tooLarge: true }), null);
    const comm = settingsWith({ backends: { allowCommunity: true } });
    assert.equal(nextBackend({ kind: 'image', settings: comm, tried: ['imgup'], tooLarge: true }).id, 'jiskey');
  });

  test('video', () => {
    assert.equal(nextBackend({ kind: 'video', settings: s }).id, 'imgup');
    assert.equal(nextBackend({ kind: 'video', settings: s, tried: ['imgup'] }), null);
    const comm = settingsWith({ backends: { allowCommunity: true } });
    assert.equal(nextBackend({ kind: 'video', settings: comm, tried: ['imgup'] }).id, 'jiskey');
  });

  test('a {enc} custom relay is a candidate even though it is not dnrSafe', () => {
    const encImg = settingsWith({ backends: { custom: [{ ...CUSTOM_ENC, kinds: ['image'] }] } });
    assert.equal(nextBackend({ kind: 'image', settings: encImg }).id, 'custom-2');
  });
});

describe('buildBackendUrl', () => {
  const canonical = 'https://i.imgur.com/z4d4kWk.jpg';
  test('{url} is replaced unencoded', () => {
    assert.equal(buildBackendUrl(getBackend('ddg-proxy', settingsWith()), canonical),
      'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk.jpg');
    assert.equal(buildBackendUrl(getBackend('ddg-proxy', settingsWith()), 'https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760'),
      'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760');
    assert.equal(buildBackendUrl(getBackend('imgup', settingsWith()), 'https://i.imgur.com/1VkpwcL.mp4'),
      'https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4');
    assert.equal(buildBackendUrl(getBackend('custom-1', withCustoms()), canonical),
      'https://relay.example.org/proxy?url=https://i.imgur.com/z4d4kWk.jpg');
  });

  test('{enc} is replaced with encodeURIComponent', () => {
    assert.equal(buildBackendUrl(getBackend('custom-2', withCustoms()), canonical),
      'https://enc.example.net/fetch?u=https%3A%2F%2Fi.imgur.com%2Fz4d4kWk.jpg&v=1');
    assert.equal(buildBackendUrl(getBackend('custom-2', withCustoms()), 'https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760'),
      'https://enc.example.net/fetch?u=https%3A%2F%2Fi.imgur.com%2Fz4d4kWk_d.jpg%3Fmaxwidth%3D760&v=1');
  });

  test('wayback takes the original media URL', () => {
    assert.equal(buildBackendUrl(getBackend('wayback', settingsWith()), 'https://i.imgur.com/z4d4kWk.png'),
      'https://web.archive.org/web/2id_/https://i.imgur.com/z4d4kWk.png');
  });
});

describe('dnrSubstitution (§4.5 substitutions)', () => {
  const s = withCustoms();
  test('image heads rewrite to https://i.imgur.com/\\1.jpg\\2', () => {
    assert.equal(dnrSubstitution(getBackend('ddg-proxy', s), 'image'), String.raw`https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/\1.jpg\2`);
    assert.equal(dnrSubstitution(getBackend('ddg-ext', s), 'image'), String.raw`https://external-content.duckduckgo.com/iu/?u=https://i.imgur.com/\1.jpg\2`);
    assert.equal(dnrSubstitution(getBackend('imgup', s), 'image'), String.raw`https://imgup.uk/proxy/?url=https://i.imgur.com/\1.jpg\2`);
    assert.equal(dnrSubstitution(getBackend('custom-1', s), 'image'), String.raw`https://relay.example.org/proxy?url=https://i.imgur.com/\1.jpg\2`);
  });

  test('video heads rewrite to https://i.imgur.com/\\1.mp4', () => {
    assert.equal(dnrSubstitution(getBackend('imgup', s), 'video'), String.raw`https://imgup.uk/proxy/?url=https://i.imgur.com/\1.mp4`);
    assert.equal(dnrSubstitution(getBackend('jiskey', s), 'video'), String.raw`https://media-proxy.jiskey.dev/?url=https://i.imgur.com/\1.mp4`);
    assert.equal(dnrSubstitution(getBackend('custom-1', s), 'video'), String.raw`https://relay.example.org/proxy?url=https://i.imgur.com/\1.mp4`);
  });

  test('null when the backend is not dnrSafe', () => {
    assert.equal(dnrSubstitution(getBackend('wayback', s), 'image'), null);
    assert.equal(dnrSubstitution(getBackend('custom-2', s), 'video'), null);
  });
});

describe('fixupRegexFor (§4.7.3)', () => {
  const s = withCustoms({ allowCommunity: true });

  test('ddg-proxy is exactly the SPEC regex', () => {
    assert.equal(fixupRegexFor(getBackend('ddg-proxy', s)), '^https://proxy\\.duckduckgo\\.com/iu/\\?u=https://i\\.imgur\\.com/');
  });

  test('null for the archive backend', () => {
    assert.equal(fixupRegexFor(getBackend('wayback', s)), null);
  });

  for (const id of ['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online', 'custom-1', 'custom-2', 'custom-3']) {
    test(`${id}: anchored, escaped, matches its own imgur URLs and nothing else`, () => {
      const b = getBackend(id, s);
      const src = fixupRegexFor(b);
      assert.equal(typeof src, 'string');
      assert.ok(src.startsWith('^'), 'must be anchored');
      for (const bad of ['(?=', '(?!', '(?<']) assert.ok(!src.includes(bad));
      const re = new RegExp(src);
      for (const media of ['https://i.imgur.com/z4d4kWk.jpg', 'https://i.imgur.com/1VkpwcL.mp4', 'https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760']) {
        assert.ok(re.test(buildBackendUrl(b, media)), `${src} does not match ${buildBackendUrl(b, media)}`);
      }
      assert.ok(!re.test(buildBackendUrl(b, 'https://example.com/x.jpg')), 'must only cover imgur targets');
      // dots in the prefix are escaped: a different character in their place must not match
      const prefix = b.template.split(/\{url\}|\{enc\}/)[0];
      const mangled = prefix.replace(/\./g, 'X') + b.template.slice(prefix.length);
      assert.ok(!re.test(mangled.replace(/\{url\}/, 'https://i.imgur.com/x.jpg').replace(/\{enc\}/, 'https%3A%2F%2Fi.imgur.com%2Fx.jpg')),
        'unescaped "." in the prefix');
      assert.ok(!re.test(`https://evil.example/?x=${buildBackendUrl(b, 'https://i.imgur.com/z4d4kWk.jpg')}`), 'must be anchored at the start');
    });
  }

  test('the {enc} form expects the encoded imgur prefix', () => {
    const src = fixupRegexFor(getBackend('custom-2', s));
    assert.ok(src.endsWith('https%3A%2F%2Fi\\.imgur\\.com%2F'), src);
    const urlSrc = fixupRegexFor(getBackend('custom-1', s));
    assert.ok(urlSrc.endsWith('https://i\\.imgur\\.com/'), urlSrc);
  });
});

describe('backendForUrl / wouldBeDnrSafe', () => {
  const s = withCustoms();
  test('identifies the backend by its template prefix', () => {
    assert.equal(backendForUrl('https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg', s).id, 'ddg-proxy');
    assert.equal(backendForUrl('https://external-content.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg', s).id, 'ddg-ext');
    assert.equal(backendForUrl('https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4', s).id, 'imgup');
    assert.equal(backendForUrl('https://media-proxy.jiskey.dev/?url=https://i.imgur.com/x.jpg', s).id, 'jiskey');
    assert.equal(backendForUrl('https://web.archive.org/web/2id_/https://i.imgur.com/x.jpg', s).id, 'wayback');
    assert.equal(backendForUrl('https://relay.example.org/proxy?url=https://i.imgur.com/x.jpg', s).id, 'custom-1');
    assert.equal(backendForUrl('https://enc.example.net/fetch?u=https%3A%2F%2Fi.imgur.com%2Fx.jpg&v=1', s).id, 'custom-2');
  });

  test('null for anything else', () => {
    assert.equal(backendForUrl('https://i.imgur.com/z4d4kWk.jpg', s), null);
    assert.equal(backendForUrl('https://example.com/iu/?u=https://i.imgur.com/x.jpg', s), null);
    assert.equal(backendForUrl('https://relay.example.org/proxy?url=https://i.imgur.com/x.jpg', settingsWith()), null,
      'a custom relay that is not in the settings is unknown');
  });

  test('wouldBeDnrSafe is true iff the template uses {url}', () => {
    assert.equal(wouldBeDnrSafe('https://relay.example.org/proxy?url={url}'), true);
    assert.equal(wouldBeDnrSafe('https://relay.example.org/proxy?url={enc}'), false);
    assert.equal(wouldBeDnrSafe('https://relay.example.org/proxy?url='), false);
  });
});

// Review F15: a custom relay's template is used in the form the browser requests, whatever form the user typed.
describe('custom relay templates are canonical', () => {
  test('allBackends, fixupRegexFor and backendForUrl use the serialised form', () => {
    const s = settingsWith({ backends: { custom: [{ ...CUSTOM_URL, template: 'https://Relay.example.org:443?url={url}' }] } });
    const b = getBackend('custom-1', s);
    assert.equal(b.template, 'https://relay.example.org/?url={url}');
    assert.equal(b.homepage, 'https://relay.example.org');
    const requested = new URL(buildBackendUrl(b, 'https://i.imgur.com/z4d4kWk.jpg')).href;
    assert.ok(new RegExp(fixupRegexFor(b)).test(requested), requested);
    assert.equal(backendForUrl(requested, s)?.id, 'custom-1');
  });
});
