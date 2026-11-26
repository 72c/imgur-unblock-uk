// lib/imgur-url.js: SPEC §4.5 regex constants and §4.7.2 (host lists, classification, directUrl).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DNR_MARKER_RE, DNR_IMAGE_RE, DNR_VIDEO_RE, DNR_PAGE_RE, DNR_REQUEST_DOMAINS,
  MEDIA_HOSTS, PAGE_HOSTS, ID_RE, RESERVED_SINGLE, UNSUPPORTED_FIRST,
  isImgurHost, parseImgurUrl, directUrl
} from '../../src/lib/imgur-url.js';

const KEYS = ['kind', 'original', 'host', 'id', 'stem', 'suffix', 'ext', 'query', 'canonical', 'originalMedia',
  'postHint', 'tag', 'sub', 'path', 'unsupported'];
const pick = p => Object.fromEntries(KEYS.map(k => [k, p[k]]));

function parsed(input) {
  const p = parseImgurUrl(input);
  assert.ok(p, `parseImgurUrl(${JSON.stringify(input)}) returned ${p}`);
  return p;
}

function assertFields(input, expected) {
  const p = parsed(input);
  for (const [k, v] of Object.entries(expected)) {
    assert.deepEqual(p[k], v, `parseImgurUrl(${input}).${k}`);
  }
}

describe('§4.5 DNR regex constants (exact text)', () => {
  test('the four regex strings and the request domains are exactly the SPEC values', () => {
    assert.equal(DNR_MARKER_RE, String.raw`^https?://(?:[a-z0-9-]+\.)*imgur\.(?:com|io)/[^#]*[?&]ibx=1(?:[&#].*)?$`);
    assert.equal(DNR_IMAGE_RE, String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,8}(?:_d)?)\.(?:jpe?g|png|gif|webp)(\?[^&#]*|)(?:[&#].*)?$`);
    assert.equal(DNR_VIDEO_RE, String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$`);
    assert.equal(DNR_PAGE_RE, String.raw`^https?://(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)(?:[/?#].*)?$`);
    assert.deepEqual([...DNR_REQUEST_DOMAINS], ['imgur.com', 'imgur.io']);
  });

  test('every constant compiles as a JS RegExp and has no lookaround (RE2-compatible)', () => {
    for (const src of [DNR_MARKER_RE, DNR_IMAGE_RE, DNR_VIDEO_RE, DNR_PAGE_RE]) {
      assert.doesNotThrow(() => new RegExp(src));
      for (const bad of ['(?=', '(?!', '(?<']) assert.ok(!src.includes(bad), `${src} contains ${bad}`);
    }
  });

  test('host anchoring: look-alike hosts and proxy URLs never match', () => {
    const img = new RegExp(DNR_IMAGE_RE, 'i');
    const vid = new RegExp(DNR_VIDEO_RE, 'i');
    const page = new RegExp(DNR_PAGE_RE, 'i');
    for (const u of ['https://i.stack.imgur.com/abcde.png', 'https://api.imgur.com/abcde.jpg', 'https://s.imgur.com/abcde.jpg',
      'https://help.imgur.com/abcde.jpg', 'https://imgur.net/abcde.jpg', 'https://imgur.com.evil.com/abcde.jpg',
      'https://evilimgur.com/abcde.jpg', 'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/abcde.jpg']) {
      assert.ok(!img.test(u), `image RE matched ${u}`);
      assert.ok(!vid.test(u.replace('.jpg', '.mp4').replace('.png', '.mp4')), `video RE matched ${u}`);
    }
    for (const u of ['https://api.imgur.com/3/image/x', 'https://i.stack.imgur.com/x', 'https://imgur.com.evil.com/',
      'https://help.imgur.com/hc/en-us']) {
      assert.ok(!page.test(u), `page RE matched ${u}`);
    }
  });

  test('the image capture groups: (\\?[^&#]*|) always participates', () => {
    const img = new RegExp(DNR_IMAGE_RE, 'i');
    assert.deepEqual([...img.exec('https://i.imgur.com/z4d4kWk.jpg')].slice(1), ['z4d4kWk', '']);
    assert.deepEqual([...img.exec('https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand')].slice(1), ['z4d4kWk_d', '?maxwidth=760']);
    assert.deepEqual([...img.exec('https://i.imgur.com/z4d4kWk.png#x')].slice(1), ['z4d4kWk', '']);
  });

  test('the marker regex needs ibx=1 as a whole query parameter', () => {
    const m = new RegExp(DNR_MARKER_RE);
    for (const u of ['https://i.imgur.com/J5LVHEL.jpg?ibx=1', 'https://i.imgur.com/J5LVHEL.jpg?t=1&ibx=1',
      'https://i.imgur.com/J5LVHEL.jpg?ibx=1&t=1', 'https://imgur.com/a/x?ibx=1#frag', 'https://i.imgur.io/x.gifv?ibx=1',
      'https://api.imgur.com/3/x?ibx=1']) {
      assert.ok(m.test(u), `marker RE did not match ${u}`);
    }
    for (const u of ['https://i.imgur.com/J5LVHEL.jpg', 'https://i.imgur.com/J5LVHEL.jpg?xibx=1', 'https://i.imgur.com/J5LVHEL.jpg?ibx=10',
      'https://i.imgur.com/J5LVHEL.jpg#?ibx=1', 'https://evil.com/?u=https://i.imgur.com/x.jpg?ibx=1']) {
      assert.ok(!m.test(u), `marker RE matched ${u}`);
    }
  });
});

describe('§4.7.2 host lists and word lists', () => {
  test('MEDIA_HOSTS and PAGE_HOSTS are exactly the SPEC lists', () => {
    assert.deepEqual([...MEDIA_HOSTS], ['i.imgur.com', 'i.imgur.io', 'p.imgur.com', 'p.imgur.io', 'img.imgur.com', 'img.imgur.io']);
    assert.deepEqual([...PAGE_HOSTS], ['imgur.com', 'www.imgur.com', 'm.imgur.com', 'imgur.io', 'www.imgur.io', 'm.imgur.io']);
  });

  test('every MEDIA/PAGE host is accepted by DNR_IMAGE_RE and DNR_VIDEO_RE', () => {
    const img = new RegExp(DNR_IMAGE_RE, 'i');
    const vid = new RegExp(DNR_VIDEO_RE, 'i');
    for (const h of [...MEDIA_HOSTS, ...PAGE_HOSTS]) {
      assert.ok(img.test(`https://${h}/z4d4kWk.jpg`), h);
      assert.ok(vid.test(`https://${h}/1VkpwcL.mp4`), h);
    }
  });

  test('ID_RE accepts 5–7 alphanumerics only', () => {
    for (const ok of ['GlHuw', 'ymFAVs', 'z4d4kWk', '00000']) assert.ok(ID_RE.test(ok), ok);
    for (const bad of ['abcd', 'abcdefgh', 'abc-de', 'abc_d', 'abcd!', '', 'z4d4kWk.jpg']) assert.ok(!ID_RE.test(bad), bad);
  });

  test('RESERVED_SINGLE and UNSUPPORTED_FIRST are exactly the SPEC lists', () => {
    const reserved = ['upload', 'signin', 'signup', 'login', 'register', 'logout', 'account', 'settings', 'emails',
      'notifications', 'messages', 'search', 'random', 'rising', 'trending', 'about', 'privacy', 'rules', 'tos', 'apps', 'blog', 'jobs',
      'help', 'contact', 'store', 'upgrade', 'emerald', 'memegen', 'vidgif', 'gallery', 'discover', 'removalrequest', 'oauth2', 'sitemap'];
    assert.deepEqual([...RESERVED_SINGLE], reserved);
    assert.deepEqual([...UNSUPPORTED_FIRST], reserved.filter(w => !['search', 'gallery', 'trending', 'rising', 'discover'].includes(w)));
  });
});

describe('isImgurHost', () => {
  test('true for every MEDIA_HOSTS ∪ PAGE_HOSTS entry, case-insensitively', () => {
    for (const h of [...MEDIA_HOSTS, ...PAGE_HOSTS]) {
      assert.equal(isImgurHost(h), true, h);
      assert.equal(isImgurHost(h.toUpperCase()), true, h.toUpperCase());
    }
  });

  test('false for other imgur subdomains and look-alikes', () => {
    for (const h of ['i.stack.imgur.com', 'api.imgur.com', 's.imgur.com', 'help.imgur.com', 'imgur.net', 'imgur.com.evil.com',
      'evilimgur.com', 'i.imgur.co', 'duckduckgo.com', '']) {
      assert.equal(isImgurHost(h), false, JSON.stringify(h));
    }
  });
});

describe('parseImgurUrl: the required rows of §4.7.2', () => {
  const rows = [
    ['https://i.imgur.com/z4d4kWk.jpg', { kind: 'still', id: 'z4d4kWk', canonical: 'https://i.imgur.com/z4d4kWk.jpg' }],
    ['https://i.imgur.com/J5LVHEL.JPG', { kind: 'still', ext: 'jpg', canonical: 'https://i.imgur.com/J5LVHEL.jpg' }],
    ['https://i.imgur.com/z4d4kWkm.jpg', { kind: 'still', stem: 'z4d4kWkm', id: 'z4d4kWk', suffix: 'm' }],
    ['https://i.imgur.com/ymFAVs.jpg', { id: 'ymFAV', suffix: 's' }],
    ['https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand', { canonical: 'https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760' }],
    ['https://imgur.com/z4d4kWk.png', { kind: 'still', canonical: 'https://i.imgur.com/z4d4kWk.jpg' }],
    ['https://i.imgur.io/J5LVHEL.jpg', { kind: 'still' }],
    ['https://i.imgur.com/1VkpwcL.gifv', { kind: 'video', canonical: 'https://i.imgur.com/1VkpwcL.mp4' }],
    ['https://i.imgur.com/0005Ubj.webm', { kind: 'video', canonical: 'https://i.imgur.com/0005Ubj.mp4' }],
    ['https://imgur.com/a/0gqRnTf', { kind: 'post', postHint: 'a', id: '0gqRnTf' }],
    ['https://imgur.com/gallery/2019-hs-produkt-acquired-license-local-production-of-fn-minimi-croatia-to-replace-rpk-croatian-military-Rg9nY72',
      { kind: 'post', postHint: 'gallery', id: 'Rg9nY72' }],
    ['https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw', { kind: 'post', postHint: 'gallery', id: 'GlHuw' }],
    ['https://imgur.com/t/funny/omERorP', { kind: 'post', postHint: 'tag', tag: 'funny', id: 'omERorP' }],
    ['https://m.imgur.com/a/bfISLFo', { kind: 'post', postHint: 'a', id: 'bfISLFo' }],
    ['https://i.imgur.com/z4d4kWk', { kind: 'post', postHint: 'media', id: 'z4d4kWk' }],
    ['https://imgur.com/user/ThatOtherGirlYouKnow', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/', { kind: 'listing', path: '/' }],
    ['https://imgur.com/upload', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/signin', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/about', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/random', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/gallery', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/search?q=cat', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/upload/abcdefg', { kind: 'listing', unsupported: true }],
    ['https://p.imgur.io/J5LVHEL.jpg', { kind: 'still', canonical: 'https://i.imgur.com/J5LVHEL.jpg' }],
    ['https://img.imgur.io/J5LVHEL.jpg', { kind: 'still', canonical: 'https://i.imgur.com/J5LVHEL.jpg' }],
    ['https://p.imgur.io/1VkpwcL.mp4', { kind: 'video', canonical: 'https://i.imgur.com/1VkpwcL.mp4' }]
  ];
  for (const [input, expected] of rows) {
    test(input, () => assertFields(input, expected));
  }

  for (const input of ['https://i.stack.imgur.com/abc.png', 'https://api.imgur.com/3/image/x', 'https://imgur.net/x.jpg',
    'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg']) {
    test(`${input} → null`, () => assert.equal(parseImgurUrl(input), null));
  }
});

describe('parseImgurUrl: complete ParsedImgur objects', () => {
  test('still with suffix _d and a query', () => {
    const input = 'https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand';
    assert.deepEqual(pick(parsed(input)), {
      kind: 'still', original: input, host: 'i.imgur.com', id: 'z4d4kWk', stem: 'z4d4kWk_d', suffix: '_d', ext: 'webp',
      query: '?maxwidth=760', canonical: 'https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760',
      originalMedia: 'https://i.imgur.com/z4d4kWk_d.webp', postHint: null, tag: null, sub: null,
      path: '/z4d4kWk_d.webp?maxwidth=760&fidelity=grand', unsupported: false
    });
  });

  test('still on a page host (imgur.com/{id}.png)', () => {
    assert.deepEqual(pick(parsed('https://imgur.com/z4d4kWk.png')), {
      kind: 'still', original: 'https://imgur.com/z4d4kWk.png', host: 'imgur.com', id: 'z4d4kWk', stem: 'z4d4kWk', suffix: '',
      ext: 'png', query: '', canonical: 'https://i.imgur.com/z4d4kWk.jpg', originalMedia: 'https://i.imgur.com/z4d4kWk.png',
      postHint: null, tag: null, sub: null, path: '/z4d4kWk.png', unsupported: false
    });
  });

  test('video .gifv (originalMedia uses .mp4)', () => {
    assert.deepEqual(pick(parsed('https://i.imgur.com/1VkpwcL.gifv')), {
      kind: 'video', original: 'https://i.imgur.com/1VkpwcL.gifv', host: 'i.imgur.com', id: '1VkpwcL', stem: '1VkpwcL', suffix: '',
      ext: 'gifv', query: '', canonical: 'https://i.imgur.com/1VkpwcL.mp4', originalMedia: 'https://i.imgur.com/1VkpwcL.mp4',
      postHint: null, tag: null, sub: null, path: '/1VkpwcL.gifv', unsupported: false
    });
  });

  test('video .webm (originalMedia keeps .webm, canonical is .mp4)', () => {
    const p = parsed('https://i.imgur.com/0005Ubj.webm');
    assert.equal(p.originalMedia, 'https://i.imgur.com/0005Ubj.webm');
    assert.equal(p.canonical, 'https://i.imgur.com/0005Ubj.mp4');
    assert.equal(p.ext, 'webm');
  });

  test('post tag', () => {
    assert.deepEqual(pick(parsed('https://imgur.com/t/funny/omERorP')), {
      kind: 'post', original: 'https://imgur.com/t/funny/omERorP', host: 'imgur.com', id: 'omERorP', stem: null, suffix: '',
      ext: null, query: '', canonical: null, originalMedia: null, postHint: 'tag', tag: 'funny', sub: null,
      path: '/t/funny/omERorP', unsupported: false
    });
  });

  test('post sub', () => {
    assert.deepEqual(pick(parsed('https://imgur.com/r/aww/omERorP')), {
      kind: 'post', original: 'https://imgur.com/r/aww/omERorP', host: 'imgur.com', id: 'omERorP', stem: null, suffix: '',
      ext: null, query: '', canonical: null, originalMedia: null, postHint: 'sub', tag: null, sub: 'aww',
      path: '/r/aww/omERorP', unsupported: false
    });
  });

  test('unsupported listing', () => {
    assert.deepEqual(pick(parsed('https://imgur.com/upload')), {
      kind: 'listing', original: 'https://imgur.com/upload', host: 'imgur.com', id: null, stem: null, suffix: '', ext: null,
      query: '', canonical: null, originalMedia: null, postHint: null, tag: null, sub: null, path: '/upload', unsupported: true
    });
  });
});

describe('parseImgurUrl: additional cases', () => {
  const rows = [
    // ?ibx=1 (the extension's own marker) is an ordinary first query parameter for the classifier
    ['https://i.imgur.com/J5LVHEL.jpg?ibx=1', { kind: 'still', id: 'J5LVHEL', query: '?ibx=1', canonical: 'https://i.imgur.com/J5LVHEL.jpg?ibx=1' }],
    ['https://i.imgur.com/J5LVHEL.jpg?t=1&ibx=1', { kind: 'still', query: '?t=1', canonical: 'https://i.imgur.com/J5LVHEL.jpg?t=1' }],
    ['https://i.imgur.com/1VkpwcL.gifv?ibx=1', { kind: 'video', id: '1VkpwcL', canonical: 'https://i.imgur.com/1VkpwcL.mp4' }],
    ['https://imgur.com/a/0gqRnTf?ibx=1', { kind: 'post', postHint: 'a', id: '0gqRnTf', path: '/a/0gqRnTf?ibx=1' }],
    // http://
    ['http://i.imgur.com/z4d4kWk.jpg', { kind: 'still', original: 'http://i.imgur.com/z4d4kWk.jpg', canonical: 'https://i.imgur.com/z4d4kWk.jpg' }],
    ['http://imgur.com/gallery/1LklDUr', { kind: 'post', postHint: 'gallery', id: '1LklDUr' }],
    // .jpeg
    ['https://i.imgur.com/z4d4kWk.jpeg', { kind: 'still', ext: 'jpeg', canonical: 'https://i.imgur.com/z4d4kWk.jpg', originalMedia: 'https://i.imgur.com/z4d4kWk.jpeg' }],
    // _d.webp without a query
    ['https://i.imgur.com/z4d4kWk_d.webp', { kind: 'still', stem: 'z4d4kWk_d', id: 'z4d4kWk', suffix: '_d', ext: 'webp', query: '', canonical: 'https://i.imgur.com/z4d4kWk_d.jpg' }],
    // hosts are case-insensitive; ids keep their case
    ['https://I.IMGUR.COM/z4d4kWk.jpg', { kind: 'still', host: 'i.imgur.com', id: 'z4d4kWk' }],
    // suffix rules
    ['https://i.imgur.com/1VkpwcLh.jpg', { kind: 'still', stem: '1VkpwcLh', id: '1VkpwcL', suffix: 'h' }],
    ['https://i.imgur.com/abcdef.png', { kind: 'still', stem: 'abcdef', id: 'abcdef', suffix: '' }],
    ['https://i.imgur.com/abcdefs.jpg', { kind: 'still', stem: 'abcdefs', id: 'abcdefs', suffix: '' }],
    ['https://i.imgur.com/z4d4kWkb.gif', { kind: 'still', id: 'z4d4kWk', suffix: 'b', ext: 'gif', canonical: 'https://i.imgur.com/z4d4kWkb.jpg' }],
    // the still rule applies only to single-segment paths
    ['https://i.imgur.com/a/z4d4kWk.jpg', { kind: 'listing' }],
    // video on a page host, uppercase extension
    ['https://imgur.com/1VkpwcL.mp4', { kind: 'video', canonical: 'https://i.imgur.com/1VkpwcL.mp4' }],
    ['https://i.imgur.com/1VkpwcL.GIFV', { kind: 'video', ext: 'gifv', canonical: 'https://i.imgur.com/1VkpwcL.mp4' }],
    // post shapes
    ['https://imgur.com/a/0gqRnTf/embed?pub=true', { kind: 'post', postHint: 'a', id: '0gqRnTf', path: '/a/0gqRnTf/embed?pub=true' }],
    ['https://imgur.com/0gqRnTf/embed', { kind: 'post', postHint: 'media', id: '0gqRnTf' }],
    ['https://imgur.com/download/z4d4kWk', { kind: 'post', postHint: 'media', id: 'z4d4kWk' }],
    ['https://imgur.com/gallery/1LklDUr/comment/2233445566', { kind: 'post', postHint: 'gallery', id: '1LklDUr' }],
    ['https://i.imgur.com/a/0gqRnTf', { kind: 'post', postHint: 'a', id: '0gqRnTf' }],
    ['https://www.imgur.com/gallery/1LklDUr', { kind: 'post', postHint: 'gallery', id: '1LklDUr' }],
    ['https://imgur.io/a/0gqRnTf', { kind: 'post', postHint: 'a', id: '0gqRnTf' }],
    ['https://imgur.com/a/0gqRnTf#comments', { kind: 'post', path: '/a/0gqRnTf' }],
    // percent-encoded segments are decoded once
    ['https://imgur.com/t/funny%20cats/omERorP', { kind: 'post', postHint: 'tag', tag: 'funny cats', id: 'omERorP' }],
    ['https://imgur.com/gallery/some%2Dslug%2DGlHuw', { kind: 'post', postHint: 'gallery', id: 'GlHuw' }],
    // listings
    ['https://imgur.com/r/aww', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/t/funny', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/hot', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/gallery/abc', { kind: 'listing' }],
    ['https://imgur.com/gallery/abcdefgh', { kind: 'listing' }],
    ['https://imgur.com/signin/embed', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/UPLOAD', { kind: 'listing', unsupported: true }],
    ['https://imgur.com/Gallery', { kind: 'listing', unsupported: false }],
    ['https://imgur.com/trending', { kind: 'listing', unsupported: false }],
    // query/fragment edge cases on stills
    ['https://i.imgur.com/z4d4kWk.png#frag', { kind: 'still', query: '', canonical: 'https://i.imgur.com/z4d4kWk.jpg' }],
    ['https://i.imgur.com/z4d4kWk.jpg?', { kind: 'still', query: '', canonical: 'https://i.imgur.com/z4d4kWk.jpg' }]
  ];
  for (const [input, expected] of rows) {
    test(input, () => assertFields(input, expected));
  }

  for (const input of ['https://imgur.com@evil.com/z4d4kWk.jpg', 'https://evil.com/i.imgur.com/z4d4kWk.jpg',
    'https://imgur.com.evil.com/a/0gqRnTf']) {
    test(`${input} → null (host is not imgur)`, () => assert.equal(parseImgurUrl(input), null));
  }

  test('garbage input returns null and never throws', () => {
    for (const input of ['', 'not a url', 'javascript:alert(1)', 'https://', '//i.imgur.com/z4d4kWk.jpg', null, undefined, 42, {}, []]) {
      let r;
      assert.doesNotThrow(() => { r = parseImgurUrl(input); }, `threw on ${JSON.stringify(input)}`);
      assert.equal(r, null, `parseImgurUrl(${JSON.stringify(input)})`);
    }
  });

  test('malformed percent-encoding on an imgur host does not throw', () => {
    for (const input of ['https://imgur.com/%E0%A4%A', 'https://imgur.com/gallery/%zz-GlHuw', 'https://i.imgur.com/%E0.jpg']) {
      let r;
      assert.doesNotThrow(() => { r = parseImgurUrl(input); }, input);
      assert.ok(r === null || (typeof r === 'object' && typeof r.kind === 'string'), `${input} → ${JSON.stringify(r)}`);
    }
  });
});

describe('DNR substitution and parseImgurUrl agree on the canonical URL', () => {
  // rule 100 rewrites to https://i.imgur.com/\1.jpg\2 and rule 110 to https://i.imgur.com/\1.mp4 (§4.5);
  // the classifier's canonical form must name the same object, or verification and memo keys diverge.
  const img = new RegExp(DNR_IMAGE_RE, 'i');
  const vid = new RegExp(DNR_VIDEO_RE, 'i');
  const stills = ['https://i.imgur.com/z4d4kWk.jpg', 'https://i.imgur.com/J5LVHEL.JPG', 'https://i.imgur.com/K0qfrNT.png',
    'https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand', 'https://imgur.com/z4d4kWk.jpg', 'https://i.imgur.io/J5LVHEL.jpg',
    'https://p.imgur.com/z4d4kWkm.jpg', 'https://img.imgur.io/r8KqkG2.gif', 'https://www.imgur.com/ymFAVs.jpeg',
    'https://m.imgur.com/z4d4kWk.webp?a=1', 'http://i.imgur.com/z4d4kWk.jpg#x', 'https://i.imgur.com/J5LVHEL.jpg?ibx=1'];
  for (const u of stills) {
    test(u, () => {
      const p = parsed(u);
      assert.equal(p.kind, 'still');
      const m = img.exec(u);
      assert.ok(m, `DNR_IMAGE_RE does not match ${u}`);
      assert.equal(`https://i.imgur.com/${m[1]}.jpg${m[2]}`, p.canonical);
    });
  }
  for (const u of ['https://i.imgur.com/1VkpwcL.gifv', 'https://i.imgur.com/0005Ubj.webm', 'https://p.imgur.io/1VkpwcL.mp4?x=1',
    'https://imgur.com/1VkpwcL.MP4']) {
    test(u, () => {
      const p = parsed(u);
      assert.equal(p.kind, 'video');
      const m = vid.exec(u);
      assert.ok(m, `DNR_VIDEO_RE does not match ${u}`);
      assert.equal(`https://i.imgur.com/${m[1]}.mp4`, p.canonical);
    });
  }
});

describe('directUrl (§4.7.2)', () => {
  const rows = [
    // required rows
    ['https://i.imgur.com/z4d4kWk.jpg', 'https://i.imgur.com/z4d4kWk.jpg?ibx=1'],
    ['https://i.imgur.com/1VkpwcL.gifv', 'https://imgur.com/1VkpwcL?ibx=1'],
    ['https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw', 'https://imgur.com/gallery/GlHuw?ibx=1'],
    ['https://m.imgur.com/a/bfISLFo', 'https://imgur.com/a/bfISLFo?ibx=1'],
    // every other row of the table
    ['https://i.imgur.com/0005Ubj.webm', 'https://imgur.com/0005Ubj?ibx=1'],
    ['https://imgur.com/z4d4kWk', 'https://imgur.com/z4d4kWk?ibx=1'],
    ['https://imgur.com/r/aww/omERorP', 'https://imgur.com/omERorP?ibx=1'],
    ['https://imgur.com/a/0gqRnTf/embed', 'https://imgur.com/a/0gqRnTf?ibx=1'],
    ['https://imgur.com/t/funny/omERorP', 'https://imgur.com/gallery/omERorP?ibx=1'],
    ['https://imgur.com/user/ThatOtherGirlYouKnow', 'https://imgur.com/user/ThatOtherGirlYouKnow?ibx=1'],
    ['https://imgur.com/search?q=cat', 'https://imgur.com/search?q=cat&ibx=1'],
    ['https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760', 'https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&ibx=1']
  ];
  for (const [input, expected] of rows) {
    test(`${input} → ${expected}`, () => assert.equal(directUrl(parsed(input)), expected));
  }

  test('every directUrl result carries the marker that rule 1 allows', () => {
    const marker = new RegExp(DNR_MARKER_RE);
    for (const [input] of rows) {
      const d = directUrl(parsed(input));
      assert.ok(marker.test(d), `${d} does not match DNR_MARKER_RE`);
      assert.ok(isImgurHost(new URL(d).hostname), d);
    }
  });
});
