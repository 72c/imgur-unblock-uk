// Self-test of the DNR simulator (test/unit/dnr-sim.mjs). Independent of src/: if this file fails, the
// simulator is wrong, not the extension.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureGroupCount, re2Problems, substitutionRefs, toJsReplacement, ruleMatches, evaluate, followRedirects,
  applyHeaderOps, validateRules
} from './dnr-sim.mjs';

const IMAGE = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,8}(?:_d)?)\.(?:jpe?g|png|gif|webp)(\?[^&#]*|)(?:[&#].*)?$`;
const VIDEO = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$`;
const PAGE = String.raw`^https?://(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)(?:[/?#].*)?$`;
const MARKER = String.raw`^https?://(?:[a-z0-9-]+\.)*imgur\.(?:com|io)/[^#]*[?&]ibx=1(?:[&#].*)?$`;

const rule = (id, priority, action, condition) => ({ id, priority, action, condition });
const allow = (id, priority, condition) => rule(id, priority, { type: 'allow' }, condition);
const redirect = (id, priority, regexSubstitution, condition) => rule(id, priority, { type: 'redirect', redirect: { regexSubstitution } }, condition);

describe('regex helpers', () => {
  test('captureGroupCount', () => {
    assert.equal(captureGroupCount(IMAGE), 2);
    assert.equal(captureGroupCount(VIDEO), 1);
    assert.equal(captureGroupCount(PAGE), 0);
    assert.equal(captureGroupCount(MARKER), 0);
    assert.equal(captureGroupCount(String.raw`(a)(?:b)(?<n>c)(?P<m>d)[(]\(`), 3);
    assert.equal(captureGroupCount(String.raw`[\]()](x)`), 1);
    assert.equal(captureGroupCount(String.raw`(?=a)(?!b)(?<=c)(?<!d)(e)`), 1);
  });

  test('re2Problems', () => {
    for (const ok of [IMAGE, VIDEO, PAGE, MARKER, '^https://proxy\\.duckduckgo\\.com/iu/\\?u=https://i\\.imgur\\.com/']) {
      assert.deepEqual(re2Problems(ok), [], ok);
    }
    for (const bad of ['a(?=b)', 'a(?!b)', '(?<=a)b', '(?<!a)b', '(?<name>a)', '(a)\\1', '(?<n>a)\\k<n>', '(?>a)']) {
      assert.ok(re2Problems(bad).length > 0, bad);
    }
    assert.deepEqual(re2Problems('[\\1]'), [], 'an escape inside a class is not a backreference');
  });

  test('substitutionRefs', () => {
    assert.deepEqual(substitutionRefs(String.raw`https://x/?u=https://i.imgur.com/\1.jpg\2`), [1, 2]);
    assert.deepEqual(substitutionRefs(String.raw`chrome-extension://id/pages/viewer.html#\0`), [0]);
    assert.deepEqual(substitutionRefs(String.raw`a\\b`), []);
    assert.throws(() => substitutionRefs(String.raw`a\qb`));
    assert.throws(() => substitutionRefs('a\\'));
  });

  test('toJsReplacement: \\0 → $&, \\N → $N, \\\\ → \\, $ → $$', () => {
    assert.equal(toJsReplacement(String.raw`\0`), '$&');
    assert.equal(toJsReplacement(String.raw`x\1y\9`), 'x$1y$9');
    assert.equal(toJsReplacement(String.raw`a\\b`), 'a\\b');
    assert.equal(toJsReplacement('cost$1'), 'cost$$1');
    assert.throws(() => toJsReplacement(String.raw`\x`));
    // the translation applied with String.replace reproduces DNR semantics
    const re = new RegExp(IMAGE, 'i');
    assert.equal('https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&f=g'.replace(re, toJsReplacement(String.raw`D?u=https://i.imgur.com/\1.jpg\2`)),
      'D?u=https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760');
    assert.equal('https://imgur.com/a/x'.replace(new RegExp(PAGE), toJsReplacement(String.raw`V#\0`)), 'V#https://imgur.com/a/x');
    assert.equal('https://i.imgur.com/abcde.jpg'.replace(re, toJsReplacement(String.raw`$1:\1`)), '$1:abcde');
  });
});

describe('ruleMatches', () => {
  const url = 'https://i.imgur.com/abcde.jpg';
  test('no resourceTypes and no excludedResourceTypes → every type but main_frame', () => {
    const r = allow(1, 1, { regexFilter: IMAGE });
    for (const type of ['image', 'imageset', 'sub_frame', 'media', 'xmlhttprequest', 'other', 'script']) assert.ok(ruleMatches(r, { url, type }), type);
    assert.ok(!ruleMatches(r, { url, type: 'main_frame' }));
  });

  test('excludedResourceTypes → every type except the listed ones, main_frame included unless listed', () => {
    const r = allow(1, 1, { regexFilter: IMAGE, excludedResourceTypes: ['sub_frame'] });
    assert.ok(ruleMatches(r, { url, type: 'main_frame' }));
    assert.ok(!ruleMatches(r, { url, type: 'sub_frame' }));
    assert.ok(ruleMatches(r, { url, type: 'imageset' }));
    const r2 = allow(1, 1, { regexFilter: IMAGE, excludedResourceTypes: ['main_frame', 'sub_frame'] });
    assert.ok(!ruleMatches(r2, { url, type: 'main_frame' }));
  });

  test('resourceTypes → only the listed types', () => {
    const r = allow(1, 1, { regexFilter: IMAGE, resourceTypes: ['main_frame'] });
    assert.ok(ruleMatches(r, { url, type: 'main_frame' }));
    assert.ok(!ruleMatches(r, { url, type: 'image' }));
  });

  test('both resourceTypes and excludedResourceTypes is an error', () => {
    assert.throws(() => ruleMatches(allow(1, 1, { regexFilter: IMAGE, resourceTypes: ['image'], excludedResourceTypes: ['media'] }), { url, type: 'image' }));
  });

  test('case sensitivity follows isUrlFilterCaseSensitive === false', () => {
    const upper = 'https://i.imgur.com/abcde.JPG';
    assert.ok(ruleMatches(allow(1, 1, { regexFilter: IMAGE, isUrlFilterCaseSensitive: false }), { url: upper, type: 'image' }));
    assert.ok(!ruleMatches(allow(1, 1, { regexFilter: IMAGE }), { url: upper, type: 'image' }));
    assert.ok(!ruleMatches(allow(1, 1, { regexFilter: IMAGE, isUrlFilterCaseSensitive: true }), { url: upper, type: 'image' }));
  });

  test('requestDomains / excludedRequestDomains match the domain and its subdomains', () => {
    const r = allow(1, 1, { requestDomains: ['imgur.com'] });
    assert.ok(ruleMatches(r, { url: 'https://imgur.com/x', type: 'image' }));
    assert.ok(ruleMatches(r, { url: 'https://i.stack.imgur.com/x', type: 'image' }));
    assert.ok(!ruleMatches(r, { url: 'https://notimgur.com/x', type: 'image' }));
    assert.ok(!ruleMatches(r, { url: 'https://imgur.com.evil.com/x', type: 'image' }));
    const ex = allow(1, 1, { excludedRequestDomains: ['imgur.com'] });
    assert.ok(!ruleMatches(ex, { url: 'https://i.imgur.com/x', type: 'image' }));
  });

  test('initiatorDomains / excludedInitiatorDomains; requests without an initiator are never excluded', () => {
    const ex = allow(1, 1, { excludedInitiatorDomains: ['reddit.com'] });
    assert.ok(!ruleMatches(ex, { url, type: 'image', initiator: 'https://www.reddit.com' }));
    assert.ok(!ruleMatches(ex, { url, type: 'image', initiator: 'https://reddit.com' }));
    assert.ok(ruleMatches(ex, { url, type: 'image', initiator: 'https://notreddit.com' }));
    assert.ok(ruleMatches(ex, { url, type: 'image' }));
    const inc = allow(1, 1, { initiatorDomains: ['reddit.com'] });
    assert.ok(ruleMatches(inc, { url, type: 'image', initiator: 'https://old.reddit.com' }));
    assert.ok(!ruleMatches(inc, { url, type: 'image' }));
  });

  test('unmodelled condition keys and unknown types throw instead of being ignored', () => {
    assert.throws(() => ruleMatches(allow(1, 1, { urlFilter: '||imgur.com' }), { url, type: 'image' }));
    assert.throws(() => ruleMatches(allow(1, 1, { tabIds: [1] }), { url, type: 'image' }));
    assert.throws(() => ruleMatches(allow(1, 1, {}), { url, type: 'picture' }));
  });
});

describe('evaluate', () => {
  const url = 'https://i.imgur.com/abcde.jpg?ibx=1';
  test('priority, then action precedence (allow > allowAllRequests > block > upgradeScheme > redirect), then id', () => {
    const red = redirect(10, 5, 'https://x.example/', { regexFilter: IMAGE });
    const al = allow(20, 5, { regexFilter: MARKER });
    assert.equal(evaluate([red, al], { url, type: 'image' }).ruleId, 20, 'allow beats redirect at equal priority');
    assert.equal(evaluate([redirect(10, 6, 'https://x.example/', { regexFilter: IMAGE }), al], { url, type: 'image' }).ruleId, 10, 'higher priority wins');
    const block = rule(30, 5, { type: 'block' }, { regexFilter: IMAGE });
    assert.equal(evaluate([red, block], { url, type: 'image' }).outcome, 'block');
    assert.equal(evaluate([redirect(12, 5, 'https://a.example/', { regexFilter: IMAGE }), redirect(11, 5, 'https://b.example/', { regexFilter: IMAGE })],
      { url, type: 'image' }).ruleId, 11);
  });

  test('modifyHeaders: applied alone, masked by a higher-priority allow, kept above a lower-priority allow, dropped on redirect', () => {
    const mh = rule(400, 2, { type: 'modifyHeaders', responseHeaders: [{ header: 'x-a', operation: 'set', value: '1' }] }, { regexFilter: IMAGE });
    assert.deepEqual(evaluate([mh], { url, type: 'image' }).headerRuleIds, [400]);
    assert.deepEqual(evaluate([mh, allow(1, 5, { regexFilter: IMAGE })], { url, type: 'image' }).headerRuleIds, []);
    assert.deepEqual(evaluate([mh, allow(1, 1, { regexFilter: IMAGE })], { url, type: 'image' }).headerRuleIds, [400]);
    assert.deepEqual(evaluate([mh, redirect(2, 1, 'https://x.example/', { regexFilter: IMAGE })], { url, type: 'image' }).headerRuleIds, []);
  });

  test('redirect targets: regexSubstitution replaces the match; a plain url is used as is', () => {
    const r = evaluate([redirect(1, 1, String.raw`https://p.example/?u=https://i.imgur.com/\1.jpg\2`, { regexFilter: IMAGE, isUrlFilterCaseSensitive: false })],
      { url: 'https://i.imgur.com/AbCdE.PNG?w=1&x=2', type: 'image' });
    assert.equal(r.target, 'https://p.example/?u=https://i.imgur.com/AbCdE.jpg?w=1');
    const u = evaluate([rule(1, 1, { type: 'redirect', redirect: { url: 'https://fixed.example/' } }, { regexFilter: IMAGE })], { url: 'https://i.imgur.com/abcde.jpg', type: 'image' });
    assert.equal(u.target, 'https://fixed.example/');
  });

  test('followRedirects stops at the first non-redirect and detects loops', () => {
    const a = redirect(1, 1, 'https://b.example/x', { regexFilter: '^https://a\\.example/' });
    const b = redirect(2, 1, 'https://a.example/x', { regexFilter: '^https://b\\.example/' });
    assert.equal(followRedirects([a], { url: 'https://a.example/x', type: 'image' }).length, 2);
    assert.throws(() => followRedirects([a, b], { url: 'https://a.example/x', type: 'image' }), /loop/);
    const toExt = redirect(3, 1, 'chrome-extension://id/pages/viewer.html#\\0', { regexFilter: '^https://a\\.example/.*$', resourceTypes: ['main_frame'] });
    const hops = followRedirects([toExt], { url: 'https://a.example/q', type: 'main_frame' });
    assert.equal(hops.at(-1).url, 'chrome-extension://id/pages/viewer.html#https://a.example/q');
  });
});

describe('applyHeaderOps and validateRules', () => {
  test('applyHeaderOps', () => {
    assert.deepEqual(applyHeaderOps({ Referer: 'r', A: '1' }, [{ header: 'referer', operation: 'remove' }, { header: 'b', operation: 'set', value: '2' },
      { header: 'a', operation: 'append', value: '3' }]), { a: '1, 3', b: '2' });
  });

  test('validateRules accepts well-formed rules and reports every kind of problem', () => {
    assert.deepEqual(validateRules([allow(1, 1000, { regexFilter: MARKER, requestDomains: ['imgur.com'] }),
      redirect(100, 10, String.raw`https://x/\1\2`, { regexFilter: IMAGE, excludedResourceTypes: ['main_frame', 'sub_frame'] })]), []);
    const problems = validateRules([
      allow(1, 1, { regexFilter: MARKER }), allow(1, 1, { regexFilter: MARKER }),
      allow(2, 1, { regexFilter: IMAGE, resourceTypes: ['image'], excludedResourceTypes: ['media'] }),
      allow(3, 1, { regexFilter: IMAGE, requestDomains: [] }),
      allow(4, 1, { regexFilter: IMAGE, excludedInitiatorDomains: ['Reddit.com'] }),
      redirect(5, 1, String.raw`https://x/\3`, { regexFilter: IMAGE }),
      allow(6, 1, { regexFilter: 'a(?=b)' }),
      rule(7, 1, { type: 'redirect', redirect: { url: 'https://x/', regexSubstitution: 'y' } }, { regexFilter: IMAGE }),
      rule(8, 1, { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'remove', value: 'x' }] }, { regexFilter: IMAGE }),
      rule(9, 1, { type: 'modifyHeaders', responseHeaders: [{ header: 'a', operation: 'set' }] }, { regexFilter: IMAGE }),
      rule(10, 0, { type: 'allow' }, { regexFilter: IMAGE }),
      rule(11, 1, { type: 'teleport' }, { regexFilter: IMAGE })
    ]);
    for (const needle of ['duplicate id', 'both resourceTypes', 'requestDomains must be a non-empty', 'lowercase host', '\\3 exceeds',
      'lookahead', 'exactly one of', 'remove must not carry', 'set needs a string', 'priority', 'unknown action']) {
      assert.ok(problems.some(p => p.includes(needle)), `no problem mentioning "${needle}" in ${JSON.stringify(problems)}`);
    }
  });
});
