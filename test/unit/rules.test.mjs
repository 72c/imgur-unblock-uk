// background/rules.js buildRules (SPEC §4.5) checked as snapshots, structurally, and end to end through the
// DNR simulator (test/unit/dnr-sim.mjs) against the §5 M7 target table.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRules } from '../../src/background/rules.js';
import { getBackend, fixupRegexFor } from '../../src/lib/backends.js';
import { evaluate, followRedirects, validateRules, captureGroupCount, substitutionRefs, applyHeaderOps } from './dnr-sim.mjs';
import { settingsWith, VIEWER_CHROMIUM as VIEWER, VIEWER_FIREFOX } from '../fixtures/support.mjs';

// §4.5, literally (so a wrong constant in lib/imgur-url.js also shows up here)
const MARKER = String.raw`^https?://(?:[a-z0-9-]+\.)*imgur\.(?:com|io)/[^#]*[?&]ibx=1(?:[&#].*)?$`;
const IMAGE = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,8}(?:_d)?)\.(?:jpe?g|png|gif|webp)(\?[^&#]*|)(?:[&#].*)?$`;
const VIDEO = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$`;
const PAGE = String.raw`^https?://(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)(?:[/?#].*)?$`;
const RD = ['imgur.com', 'imgur.io'];
const DDG_SUB = String.raw`https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/\1.jpg\2`;
const IMGUP_IMG_SUB = String.raw`https://imgup.uk/proxy/?url=https://i.imgur.com/\1.jpg\2`;
const IMGUP_VID_SUB = String.raw`https://imgup.uk/proxy/?url=https://i.imgur.com/\1.mp4`;
const DDG = 'https://proxy.duckduckgo.com/iu/?u=';
const IMGUP = 'https://imgup.uk/proxy/?url=';

const excl = sites => (sites && sites.length ? { excludedInitiatorDomains: sites } : {});
const R1 = { id: 1, priority: 1000, action: { type: 'allow' }, condition: { regexFilter: MARKER, requestDomains: RD } };
const R2 = { id: 2, priority: 1000, action: { type: 'allow' }, condition: { regexFilter: MARKER, requestDomains: RD, resourceTypes: ['main_frame'] } };
const R100 = (sub, sites) => ({ id: 100, priority: 10, action: { type: 'redirect', redirect: { regexSubstitution: sub } },
  condition: { regexFilter: IMAGE, isUrlFilterCaseSensitive: false, requestDomains: RD, excludedResourceTypes: ['main_frame', 'sub_frame'], ...excl(sites) } });
const R110 = (sub, sites) => ({ id: 110, priority: 10, action: { type: 'redirect', redirect: { regexSubstitution: sub } },
  condition: { regexFilter: VIDEO, isUrlFilterCaseSensitive: false, requestDomains: RD, resourceTypes: ['media', 'xmlhttprequest', 'other'], ...excl(sites) } });
const R200 = (viewer, sites) => ({ id: 200, priority: 11, action: { type: 'redirect', redirect: { regexSubstitution: `${viewer}?embed=1#\\0` } },
  condition: { regexFilter: PAGE, isUrlFilterCaseSensitive: false, requestDomains: RD, resourceTypes: ['sub_frame'], ...excl(sites) } });
const R300 = viewer => ({ id: 300, priority: 10, action: { type: 'redirect', redirect: { regexSubstitution: `${viewer}#\\0` } },
  condition: { regexFilter: PAGE, isUrlFilterCaseSensitive: false, requestDomains: RD, resourceTypes: ['main_frame'] } });
const FIX = (i, regexFilter) => [
  { id: 400 + i, priority: 1, action: { type: 'modifyHeaders', responseHeaders: [
    { header: 'access-control-allow-origin', operation: 'set', value: '*' },
    { header: 'cross-origin-resource-policy', operation: 'set', value: 'cross-origin' }] }, condition: { regexFilter } },
  { id: 420 + i, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'remove' }] }, condition: { regexFilter } }
];
const fixFor = (ids, settings) => ids.flatMap((id, i) => FIX(i, fixupRegexFor(getBackend(id, settings))));

const byId = rules => [...rules].sort((a, b) => a.id - b.id);
/** Rules as DNR receives them (JSON-serialisable data), sorted by id. */
const norm = rules => byId(JSON.parse(JSON.stringify(rules)));

function build({ effective = 'active', settings = settingsWith(), image = 'ddg-proxy', video = 'imgup', viewerUrl = VIEWER } = {}) {
  const heads = { image: image ? getBackend(image, settings) : null, video: video ? getBackend(video, settings) : null };
  const rules = buildRules({ effective, settings, heads, viewerUrl });
  assert.ok(Array.isArray(rules), 'buildRules must return an array');
  return rules;
}

const CUSTOM_URL = { id: 'custom-1', label: 'My relay', template: 'https://relay.example.org/proxy?url={url}', kinds: ['image', 'video'], enabled: true };
const CUSTOM_ENC = { id: 'custom-2', label: 'Encoded relay', template: 'https://enc.example.net/fetch?u={enc}', kinds: ['image'], enabled: true };

// name → { input, expected }
const SCENARIOS = {
  'active with DDG + imgup heads': () => ({
    rules: build(),
    expected: [R1, R2, R100(DDG_SUB), R110(IMGUP_VID_SUB), R200(VIEWER), R300(VIEWER), ...fixFor(['ddg-proxy', 'ddg-ext', 'imgup'], settingsWith())]
  }),
  'active with disabled sites': () => {
    const sites = ['example.com', 'news.example.org'];
    const s = settingsWith({ disabledSites: sites });
    return {
      rules: build({ settings: s }),
      expected: [R1, R2, R100(DDG_SUB, sites), R110(IMGUP_VID_SUB, sites), R200(VIEWER, sites), R300(VIEWER), ...fixFor(['ddg-proxy', 'ddg-ext', 'imgup'], s)]
    };
  },
  standby: () => ({ rules: build({ effective: 'standby' }), expected: [R1, R2] }),
  ownproxy: () => ({ rules: build({ effective: 'ownproxy' }), expected: [R1, R2] }),
  'video head null (no video relay)': () => {
    const s = settingsWith({ backends: { allowRelay: false } });
    return {
      rules: build({ settings: s, video: null }),
      expected: [R1, R2, R100(DDG_SUB), R200(VIEWER), R300(VIEWER), ...fixFor(['ddg-proxy', 'ddg-ext'], s)]
    };
  },
  // beyond the five required snapshots
  paused: () => ({ rules: build({ effective: 'paused' }), expected: [R1, R2] }),
  off: () => ({ rules: build({ effective: 'off' }), expected: [R1, R2] }),
  'embeds.replace = false': () => {
    const s = settingsWith({ embeds: { replace: false } });
    return { rules: build({ settings: s }), expected: [R1, R2, R100(DDG_SUB), R110(IMGUP_VID_SUB), R300(VIEWER), ...fixFor(['ddg-proxy', 'ddg-ext', 'imgup'], s)] };
  },
  'no heads at all': () => {
    const s = settingsWith({ backends: { disabled: ['ddg-proxy', 'ddg-ext'], allowRelay: false } });
    return { rules: build({ settings: s, image: null, video: null }), expected: [R1, R2, R200(VIEWER), R300(VIEWER)] };
  },
  'DDG disabled → imgup image head (E18)': () => {
    const s = settingsWith({ backends: { disabled: ['ddg-proxy', 'ddg-ext'] } });
    return { rules: build({ settings: s, image: 'imgup' }), expected: [R1, R2, R100(IMGUP_IMG_SUB), R110(IMGUP_VID_SUB), R200(VIEWER), R300(VIEWER), ...fixFor(['imgup'], s)] };
  },
  'community relays allowed': () => {
    const s = settingsWith({ backends: { allowCommunity: true } });
    return { rules: build({ settings: s }), expected: [R1, R2, R100(DDG_SUB), R110(IMGUP_VID_SUB), R200(VIEWER), R300(VIEWER),
      ...fixFor(['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online'], s)] };
  },
  'custom relays (customs first in allBackends order)': () => {
    const s = settingsWith({ backends: { custom: [CUSTOM_URL, CUSTOM_ENC, { ...CUSTOM_URL, id: 'custom-3', enabled: false }] } });
    return { rules: build({ settings: s, image: 'custom-1', video: 'custom-1' }), expected: [R1, R2,
      R100(String.raw`https://relay.example.org/proxy?url=https://i.imgur.com/\1.jpg\2`),
      R110(String.raw`https://relay.example.org/proxy?url=https://i.imgur.com/\1.mp4`), R200(VIEWER), R300(VIEWER),
      ...fixFor(['custom-1', 'custom-2', 'ddg-proxy', 'ddg-ext', 'imgup'], s)] };
  },
  'Firefox viewer URL': () => ({
    rules: build({ viewerUrl: VIEWER_FIREFOX }),
    expected: [R1, R2, R100(DDG_SUB), R110(IMGUP_VID_SUB), R200(VIEWER_FIREFOX), R300(VIEWER_FIREFOX), ...fixFor(['ddg-proxy', 'ddg-ext', 'imgup'], settingsWith())]
  })
};

describe('buildRules snapshots (§4.5)', () => {
  for (const [name, make] of Object.entries(SCENARIOS)) {
    test(name, () => {
      const { rules, expected } = make();
      assert.deepEqual(norm(rules), byId(expected));
    });
  }

  test('rule ids after install are [1,2,100,110,200,300,400,…] (§5 M2 acceptance)', () => {
    assert.deepEqual(byId(build()).map(r => r.id), [1, 2, 100, 110, 200, 300, 400, 401, 402, 420, 421, 422]);
  });

  test('buildRules is deterministic (state.js skips re-applying when JSON.stringify(rules) is unchanged)', () => {
    assert.equal(JSON.stringify(build()), JSON.stringify(build()));
  });
});

describe('buildRules structure (every scenario)', () => {
  const all = Object.entries(SCENARIOS).map(([name, make]) => [name, make().rules]);

  test('rules are plain data and pass DNR validation', () => {
    const plain = v => v === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof v) ||
      (Array.isArray(v) && v.every(plain)) ||
      (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(plain));
    for (const [name, rules] of all) {
      assert.deepEqual(validateRules(rules), [], name);
      assert.ok(plain(rules), `${name}: rules must be plain objects/arrays/strings/numbers (no RegExp, Set, class instances)`);
    }
  });

  test("rule 100 has excludedResourceTypes ['main_frame','sub_frame'] and no resourceTypes key", () => {
    for (const [name, rules] of all) {
      const r = rules.find(x => x.id === 100);
      if (!r) continue;
      assert.deepEqual(r.condition.excludedResourceTypes, ['main_frame', 'sub_frame'], name);
      assert.ok(!('resourceTypes' in r.condition), `${name}: rule 100 must not have a resourceTypes key`);
    }
  });

  test('excludedInitiatorDomains is omitted (never an empty list) when no site is disabled', () => {
    for (const [name, rules] of all) {
      for (const r of rules) {
        const v = r.condition.excludedInitiatorDomains;
        assert.ok(v === undefined || (Array.isArray(v) && v.length > 0), `${name}: rule ${r.id} has excludedInitiatorDomains ${JSON.stringify(v)}`);
      }
    }
  });

  test('every regexFilter is under 2000 chars and contains no (?=, (?!, (?<', () => {
    for (const [name, rules] of all) {
      for (const r of rules) {
        const re = r.condition.regexFilter;
        assert.equal(typeof re, 'string', `${name}: rule ${r.id} has no regexFilter`);
        assert.ok(re.length < 2000, `${name}: rule ${r.id} regexFilter is ${re.length} chars`);
        for (const bad of ['(?=', '(?!', '(?<']) assert.ok(!re.includes(bad), `${name}: rule ${r.id} contains ${bad}`);
      }
    }
  });

  test('every substitution backreference is ≤ the capture-group count', () => {
    let checked = 0;
    for (const [name, rules] of all) {
      for (const r of rules) {
        const sub = r.action.redirect?.regexSubstitution;
        if (sub === undefined) continue;
        const groups = captureGroupCount(r.condition.regexFilter);
        for (const n of substitutionRefs(sub)) assert.ok(n <= groups, `${name}: rule ${r.id} uses \\${n} with ${groups} group(s)`);
        checked++;
      }
    }
    assert.ok(checked > 20);
  });

  test('ids sit in their reserved ranges (§4.5)', () => {
    for (const [name, rules] of all) {
      for (const r of rules) {
        const t = r.action.type;
        const types = r.condition.resourceTypes ?? [];
        let ok;
        if (t === 'allow') ok = r.id >= 1 && r.id <= 9;
        else if (t === 'modifyHeaders') ok = r.id >= 400 && r.id <= 439;
        else if (t === 'redirect' && types.length === 1 && types[0] === 'main_frame') ok = r.id >= 300 && r.id <= 399;
        else if (t === 'redirect' && types.length === 1 && types[0] === 'sub_frame') ok = r.id >= 200 && r.id <= 299;
        else if (t === 'redirect') ok = r.id >= 100 && r.id <= 199;
        assert.ok(ok, `${name}: rule ${r.id} (${t}) outside its range`);
      }
    }
  });

  test('at most 20 fixup backends', () => {
    const many = settingsWith({ backends: { allowCommunity: true, custom: [CUSTOM_URL, CUSTOM_ENC, { ...CUSTOM_URL, id: 'custom-3' }] } });
    const rules = build({ settings: many, image: 'custom-1', video: 'custom-1' });
    const fix = rules.filter(r => r.action.type === 'modifyHeaders');
    assert.equal(fix.filter(r => r.id < 420).length, fix.filter(r => r.id >= 420).length);
    assert.ok(fix.length <= 40);
    assert.deepEqual(validateRules(rules), []);
  });
});

describe('DNR simulation: the §5 M7 target table (active, defaults)', () => {
  const rules = build();
  const rulesNoEmbeds = build({ settings: settingsWith({ embeds: { replace: false } }) });
  const req = (url, type, initiator = 'http://localhost:8080') => ({ url, type, initiator });

  const redirects = [
    ['https://i.imgur.com/z4d4kWk.jpg', 'image', 100, `${DDG}https://i.imgur.com/z4d4kWk.jpg`],
    ['https://i.imgur.com/J5LVHEL.JPG', 'image', 100, `${DDG}https://i.imgur.com/J5LVHEL.jpg`],
    ['https://i.imgur.com/K0qfrNT.png', 'imageset', 100, `${DDG}https://i.imgur.com/K0qfrNT.jpg`],
    ['https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand', 'image', 100, `${DDG}https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760`],
    ['https://imgur.com/z4d4kWk.jpg', 'image', 100, `${DDG}https://i.imgur.com/z4d4kWk.jpg`],
    ['https://i.imgur.com/1VkpwcL.gifv', 'media', 110, `${IMGUP}https://i.imgur.com/1VkpwcL.mp4`],
    ['https://imgur.com/gallery/1LklDUr', 'main_frame', 300, `${VIEWER}#https://imgur.com/gallery/1LklDUr`],
    ['https://i.imgur.com/z4d4kWk.jpg', 'main_frame', 300, `${VIEWER}#https://i.imgur.com/z4d4kWk.jpg`],
    ['https://imgur.com/a/0gqRnTf/embed?pub=true', 'sub_frame', 200, `${VIEWER}?embed=1#https://imgur.com/a/0gqRnTf/embed?pub=true`],
    ['https://i.imgur.com/z4d4kWk.jpg', 'sub_frame', 200, `${VIEWER}?embed=1#https://i.imgur.com/z4d4kWk.jpg`],
    ['https://i.imgur.com/z4d4kWk.jpg', 'media', 100, `${DDG}https://i.imgur.com/z4d4kWk.jpg`],
    ['https://i.imgur.com/z4d4kWk.jpg', 'other', 100, `${DDG}https://i.imgur.com/z4d4kWk.jpg`]
  ];
  for (const [url, type, ruleId, target] of redirects) {
    test(`${url} [${type}] → rule ${ruleId}`, () => {
      const r = evaluate(rules, req(url, type));
      assert.equal(r.outcome, 'redirect');
      assert.equal(r.ruleId, ruleId);
      assert.equal(r.target, target);
    });
  }

  test('https://i.imgur.com/z4d4kWk.jpg [sub_frame] with embeds.replace=false → no match (rule 100 excludes sub_frame)', () => {
    const r = evaluate(rulesNoEmbeds, req('https://i.imgur.com/z4d4kWk.jpg', 'sub_frame'));
    assert.equal(r.outcome, 'none');
    assert.deepEqual(r.matchedIds, []);
  });

  test('https://i.imgur.com/1VkpwcL.gifv?ibx=1 [xmlhttprequest] → allowed (rule 1)', () => {
    const r = evaluate(rules, req('https://i.imgur.com/1VkpwcL.gifv?ibx=1', 'xmlhttprequest'));
    assert.equal(r.outcome, 'allow');
    assert.equal(r.ruleId, 1);
    assert.ok(r.matchedIds.includes(110), 'the video redirect also matched and lost on priority');
  });

  test('https://i.imgur.com/J5LVHEL.jpg?ibx=1&t=1 [xmlhttprequest] → allowed, no redirect', () => {
    const r = evaluate(rules, req('https://i.imgur.com/J5LVHEL.jpg?ibx=1&t=1', 'xmlhttprequest'));
    assert.equal(r.outcome, 'allow');
    assert.equal(r.ruleId, 1);
    assert.equal(r.target, null);
  });

  test('https://i.stack.imgur.com/abc.png [image] → no match', () => {
    const r = evaluate(rules, req('https://i.stack.imgur.com/abc.png', 'image'));
    assert.equal(r.outcome, 'none');
    assert.deepEqual(r.matchedIds, []);
  });

  test('https://api.imgur.com/3/image/x [xmlhttprequest] → no match', () => {
    const r = evaluate(rules, req('https://api.imgur.com/3/image/x', 'xmlhttprequest'));
    assert.equal(r.outcome, 'none');
    assert.deepEqual(r.matchedIds, []);
  });

  test('https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg [image] → header fixups only', () => {
    const r = evaluate(rules, req('https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg', 'image'));
    assert.equal(r.outcome, 'none');
    assert.deepEqual([...r.headerRuleIds].sort((a, b) => a - b), [400, 420]);
    assert.deepEqual(applyHeaderOps({ 'Content-Type': 'image/jpeg' }, r.responseHeaders),
      { 'content-type': 'image/jpeg', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
    assert.deepEqual(applyHeaderOps({ Referer: 'http://localhost:8080/index.html', Accept: '*/*' }, r.requestHeaders), { accept: '*/*' });
  });
});

describe('DNR simulation: more behaviour', () => {
  const rules = build();
  const req = (url, type, initiator = 'http://localhost:8080') => ({ url, type, initiator });

  test('redirect chains end on the relay with the header fixups applied, and never loop', () => {
    for (const [url, type, relay, fixIds] of [
      ['https://i.imgur.com/z4d4kWk.jpg', 'image', DDG, [400, 420]],
      ['https://i.imgur.com/1VkpwcL.gifv', 'media', IMGUP, [402, 422]],
      ['https://i.imgur.com/1VkpwcL.mp4', 'xmlhttprequest', IMGUP, [402, 422]]
    ]) {
      const hops = followRedirects(rules, req(url, type));
      assert.equal(hops.length, 2, url);
      assert.ok(hops[1].url.startsWith(relay), hops[1].url);
      assert.equal(hops[1].outcome, 'none');
      assert.deepEqual([...hops[1].headerRuleIds].sort((a, b) => a - b), fixIds);
    }
  });

  test('navigation and frame redirects end on the extension page', () => {
    for (const [url, type] of [['https://imgur.com/gallery/1LklDUr', 'main_frame'], ['https://imgur.com/a/0gqRnTf/embed', 'sub_frame']]) {
      const hops = followRedirects(rules, req(url, type));
      assert.ok(hops.at(-1).url.startsWith(VIEWER), hops.at(-1).url);
    }
  });

  test('marked internal fetches are never redirected, for every type (rules 1 and 2)', () => {
    const urls = ['https://i.imgur.com/z4d4kWk.jpg?ibx=1', 'https://i.imgur.com/z4d4kWk.jpg?t=123&ibx=1', 'https://i.imgur.com/1VkpwcL.gifv?ibx=1',
      'https://imgur.com/a/0gqRnTf?ibx=1', 'https://i.imgur.com/1VkpwcL?ibx=1', 'https://imgur.com/z4d4kWk.png?ibx=1#x'];
    for (const url of urls) {
      for (const type of ['image', 'imageset', 'media', 'xmlhttprequest', 'other', 'sub_frame', 'main_frame']) {
        const r = evaluate(rules, req(url, type));
        assert.notEqual(r.outcome, 'redirect', `${url} [${type}] was redirected by rule ${r.ruleId}`);
        if (r.matchedIds.length) {
          assert.equal(r.outcome, 'allow', `${url} [${type}]`);
          assert.equal(r.ruleId, type === 'main_frame' ? 2 : 1, `${url} [${type}]`);
        }
      }
    }
  });

  test('main_frame navigations: pages, listings and media all route to the Viewer', () => {
    for (const url of ['https://imgur.com/', 'https://imgur.com/upload', 'https://m.imgur.com/a/bfISLFo', 'https://www.imgur.com/t/funny/omERorP',
      'https://i.imgur.com/1VkpwcL.gifv', 'https://i.imgur.io/J5LVHEL.jpg', 'https://imgur.io/gallery/1LklDUr?x=1']) {
      const r = evaluate(rules, req(url, 'main_frame'));
      assert.equal(r.ruleId, 300, url);
      assert.equal(r.target, `${VIEWER}#${new URL(url).href}`, url);
    }
    for (const url of ['https://api.imgur.com/3/image/x', 'https://i.stack.imgur.com/abc.png', 'https://s.imgur.com/min/global.js']) {
      assert.equal(evaluate(rules, req(url, 'main_frame')).outcome, 'none', url);
    }
  });

  test('videos are not touched as images, stills not as videos', () => {
    assert.equal(evaluate(rules, req('https://i.imgur.com/1VkpwcL.gifv', 'image')).outcome, 'none');
    assert.equal(evaluate(rules, req('https://i.imgur.com/1VkpwcL.mp4', 'image')).outcome, 'none');
    assert.equal(evaluate(rules, req('https://i.imgur.com/z4d4kWk.jpg', 'media')).ruleId, 100);
    assert.equal(evaluate(rules, req('https://i.imgur.com/1VkpwcL.webm', 'media')).target, `${IMGUP}https://i.imgur.com/1VkpwcL.mp4`);
    assert.equal(evaluate(rules, req('https://i.imgur.com/1VkpwcL.MP4', 'other')).target, `${IMGUP}https://i.imgur.com/1VkpwcL.mp4`);
    assert.equal(evaluate(rules, req('https://i.imgur.com/1VkpwcL.mp4', 'sub_frame')).ruleId, 200);
  });

  test('case-insensitive matching and .jpeg / page-host normalisation', () => {
    assert.equal(evaluate(rules, req('https://i.imgur.com/J5LVHEL.JPEG', 'image')).target, `${DDG}https://i.imgur.com/J5LVHEL.jpg`);
    assert.equal(evaluate(rules, req('https://www.imgur.com/z4d4kWk.gif', 'image')).target, `${DDG}https://i.imgur.com/z4d4kWk.jpg`);
    assert.equal(evaluate(rules, req('https://p.imgur.io/z4d4kWkm.webp', 'image')).target, `${DDG}https://i.imgur.com/z4d4kWkm.jpg`);
    assert.equal(evaluate(rules, req('http://i.imgur.com/z4d4kWk.png#frag', 'image')).target, `${DDG}https://i.imgur.com/z4d4kWk.jpg`);
  });

  test('disabled sites: subresources and frames from the site are untouched, navigations still route (§4.5 EXCL)', () => {
    const s = settingsWith({ disabledSites: ['example.com'] });
    const r = build({ settings: s });
    for (const initiator of ['https://example.com', 'https://www.example.com', 'https://a.b.example.com']) {
      assert.equal(evaluate(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image', initiator)).outcome, 'none', initiator);
      assert.equal(evaluate(r, req('https://i.imgur.com/1VkpwcL.mp4', 'media', initiator)).outcome, 'none', initiator);
      assert.equal(evaluate(r, req('https://imgur.com/a/0gqRnTf/embed', 'sub_frame', initiator)).outcome, 'none', initiator);
      assert.equal(evaluate(r, req('https://imgur.com/gallery/0XP5I4z', 'main_frame', initiator)).ruleId, 300, initiator);
    }
    assert.equal(evaluate(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image', 'https://notexample.com')).ruleId, 100);
    assert.equal(evaluate(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image', 'http://localhost:8080')).ruleId, 100);
    // header fixups are not site-scoped: a page on a disabled site that loads a relay URL itself still gets CORS
    assert.deepEqual(evaluate(r, req(`${DDG}https://i.imgur.com/z4d4kWk.jpg`, 'image', 'https://example.com')).headerRuleIds.sort((a, b) => a - b), [400, 420]);
  });

  test('standby / ownproxy / paused / off: nothing is redirected, the marker is still allowed', () => {
    for (const effective of ['standby', 'ownproxy', 'paused', 'off']) {
      const r = build({ effective });
      assert.equal(evaluate(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image')).outcome, 'none', effective);
      assert.equal(evaluate(r, req('https://imgur.com/gallery/1LklDUr', 'main_frame')).outcome, 'none', effective);
      assert.equal(evaluate(r, req('https://i.imgur.com/J5LVHEL.jpg?ibx=1', 'xmlhttprequest')).ruleId, 1, effective);
      assert.equal(evaluate(r, req('https://i.imgur.com/J5LVHEL.jpg?ibx=1', 'main_frame')).ruleId, 2, effective);
      assert.equal(evaluate(r, req(`${DDG}https://i.imgur.com/z4d4kWk.jpg`, 'image')).outcome, 'none', effective);
    }
  });

  test('a custom {url} head and a {enc} relay get their own fixups', () => {
    const s = settingsWith({ backends: { custom: [CUSTOM_URL, CUSTOM_ENC] } });
    const r = build({ settings: s, image: 'custom-1', video: 'custom-1' });
    const hops = followRedirects(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image'));
    assert.equal(hops[0].target, 'https://relay.example.org/proxy?url=https://i.imgur.com/z4d4kWk.jpg');
    assert.deepEqual([...hops[1].headerRuleIds].sort((a, b) => a - b), [400, 420]);
    const enc = evaluate(r, req('https://enc.example.net/fetch?u=https%3A%2F%2Fi.imgur.com%2Fz4d4kWk.jpg', 'image'));
    assert.deepEqual([...enc.headerRuleIds].sort((a, b) => a - b), [401, 421]);
  });

  test('Firefox: rules target the moz-extension viewer', () => {
    const r = build({ viewerUrl: VIEWER_FIREFOX });
    assert.equal(evaluate(r, req('https://imgur.com/gallery/1LklDUr', 'main_frame')).target, `${VIEWER_FIREFOX}#https://imgur.com/gallery/1LklDUr`);
    assert.equal(evaluate(r, req('https://i.imgur.com/1VkpwcL.gifv', 'sub_frame')).target, `${VIEWER_FIREFOX}?embed=1#https://i.imgur.com/1VkpwcL.gifv`);
  });
});

// Review F15: rules 400+/420+ match a custom relay's URLs by the template text before {url}; the browser requests the
// WHATWG-serialised URL, so a template typed in another form must still get its CORS/CORP fixups and Referer removal.
describe('custom relay fixups match the URL the browser actually requests', () => {
  const req = (url, type, initiator = 'http://localhost:8080') => ({ url, type, initiator });
  for (const template of ['https://relay.example.com?url={url}', 'https://relay.example.com:443/?url={url}',
    "https://relay.example.com/p?k='x'&url={url}", 'https://relay.example.com/a/../p?url={url}', 'https://RELAY.example.com/?url={url}']) {
    test(template, () => {
      const s = settingsWith({ backends: { custom: [{ ...CUSTOM_URL, template }] } });
      const r = build({ settings: s, image: 'custom-1', video: 'custom-1' });
      const first = evaluate(r, req('https://i.imgur.com/z4d4kWk.jpg', 'image'));
      assert.equal(first.outcome, 'redirect');
      const requested = new URL(first.target).href; // what the browser fetches after the redirect
      const hop = evaluate(r, req(requested, 'image', 'https://example.com'));
      assert.deepEqual([...hop.headerRuleIds].sort((a, b) => a - b), [400, 420], `${requested}: fixups and Referer removal apply`);
      const fetched = evaluate(r, req(new URL(template.replace('{url}', 'https://i.imgur.com/J5LVHEL.jpg')).href, 'xmlhttprequest', 'https://example.com'));
      assert.deepEqual([...fetched.headerRuleIds].sort((a, b) => a - b), [400, 420], 'a page fetch() of the relay URL too');
    });
  }
});
