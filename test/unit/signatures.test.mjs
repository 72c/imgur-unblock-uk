// lib/signatures.js: detection signatures and classifiers (SPEC §4.7.4, §7.1, §4.8 classifyRimgoHome).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SIG, RIMGO_TITLES, CHALLENGE_MARKERS, SHUTDOWN_MARKER,
  classifyDims, isPlaceholderResponse, classifyMediaResponse, classifyCanary, classifyRimgoHome, htmlTitle, sniffImageType
} from '../../src/lib/signatures.js';
import { readFixture, readFixtureText, sha256Hex, pngSize } from '../fixtures/support.mjs';

// Every known template prefix (§4.6). classifyMediaResponse gets the prefixes of every OTHER backend.
const PREFIX = {
  'ddg-proxy': 'https://proxy.duckduckgo.com/iu/?u=',
  'ddg-ext': 'https://external-content.duckduckgo.com/iu/?u=',
  imgup: 'https://imgup.uk/proxy/?url=',
  jiskey: 'https://media-proxy.jiskey.dev/?url='
};
const foreignFor = id => Object.entries(PREFIX).filter(([k]) => k !== id).map(([, v]) => v);

describe('constants (§4.7.4)', () => {
  test('SIG is exactly the SPEC table', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(SIG)), {
      PLACEHOLDER: { w: 336, h: 478, bytes: 34641, mime: 'image/png', sha256: 'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187' },
      REMOVED: { w: 161, h: 81, bytes: 503, mime: 'image/png', sha256: '9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9' },
      DDG_ERROR: { status: 400, mime: 'image/svg+xml', bytes: 1913, w: 260, h: 180 },
      DDG_TOO_LARGE: { status: 413 },
      MISSKEY_DUMMY: { w: 256, h: 256, bytes: 2224, mime: 'image/png' },
      RIMGO_ERROR_PNG: { w: 512, h: 512 },
      PAGE_BLOCK: { status: 403, bytes: 759, mime: 'text/html', title: 'Content Not Available', marker: 'Content not available in your region.' },
      API_BLOCK: { status: 403, bytes: 87, mime: 'application/json', marker: 'Content not available in your region.' },
      OVER_CAPACITY: { status: 403, marker: 'over capacity' }
    });
  });

  test('RIMGO_TITLES, CHALLENGE_MARKERS and SHUTDOWN_MARKER', () => {
    assert.deepEqual({ ...RIMGO_TITLES }, { notFound: 'Not Found - rimgo', rateLimited: 'Rate limited by Imgur - rimgo', error: 'Error - rimgo' });
    assert.deepEqual([...CHALLENGE_MARKERS], ["Making sure you're not a bot", 'Making sure you&#39;re not a bot', '/.within.website/',
      'Checking if wolf', '__goaway', 'go-away', '/.bunny-shield/', 'Establishing a secure connection', '/.gandalf/']);
    assert.equal(SHUTDOWN_MARKER, 'Service has been shutdown');
  });
});

describe('captured fixtures match the signatures', () => {
  test('placeholder.png: 34641 B, 336×478, sha256 = SIG.PLACEHOLDER', () => {
    const buf = readFixture('placeholder.png');
    assert.equal(buf.length, SIG.PLACEHOLDER.bytes);
    assert.equal(sha256Hex(buf), SIG.PLACEHOLDER.sha256);
    assert.deepEqual(pngSize(buf), { w: SIG.PLACEHOLDER.w, h: SIG.PLACEHOLDER.h });
    assert.equal(classifyDims(pngSize(buf).w, pngSize(buf).h), 'placeholder');
  });

  test('removed.png: 503 B, 161×81, sha256 = SIG.REMOVED', () => {
    const buf = readFixture('removed.png');
    assert.equal(buf.length, SIG.REMOVED.bytes);
    assert.equal(sha256Hex(buf), SIG.REMOVED.sha256);
    assert.deepEqual(pngSize(buf), { w: SIG.REMOVED.w, h: SIG.REMOVED.h });
    assert.equal(classifyDims(pngSize(buf).w, pngSize(buf).h), 'removed');
  });

  test('ddg-400.svg: 1913 B, 260×180', () => {
    const buf = readFixture('ddg-400.svg');
    assert.equal(buf.length, SIG.DDG_ERROR.bytes);
    const svg = buf.toString('utf8');
    assert.match(svg, /^<svg[^>]*\bwidth="260"/);
    assert.match(svg, /^<svg[^>]*\bheight="180"/);
    assert.equal(classifyDims(SIG.DDG_ERROR.w, SIG.DDG_ERROR.h), 'ddg-error');
  });

  test('the fixture bodies classify as their signature', () => {
    const ph = readFixture('placeholder.png');
    const rm = readFixture('removed.png');
    const svg = readFixture('ddg-400.svg');
    const resp = (status, contentType, buf) => ({ status, contentType, contentLength: String(buf.length), contentRange: null,
      bodyLength: buf.length, redirected: false, finalUrl: '' });
    assert.equal(classifyMediaResponse(resp(200, 'image/png', ph), { kind: 'image' }), 'placeholder');
    assert.equal(classifyMediaResponse(resp(200, 'image/png', rm), { kind: 'image' }), 'removed');
    assert.equal(classifyMediaResponse(resp(400, 'image/svg+xml', svg), { kind: 'image' }), 'refused');
    assert.equal(classifyCanary({ status: 200, contentType: 'image/png', bodyLength: ph.length, bodyText: '' }), 'blocked');
  });
});

describe('classifyDims', () => {
  const table = [
    [336, 478, 'placeholder'], [161, 81, 'removed'], [260, 180, 'ddg-error'], [256, 256, 'misskey-dummy'], [512, 512, 'rimgo-error'],
    [683, 1024, 'ok'], [242, 266, 'ok'], [478, 336, 'ok'], [81, 161, 'ok'], [180, 260, 'ok'], [337, 478, 'ok'], [1280, 1002, 'ok']
  ];
  for (const [w, h, expected] of table) test(`${w}×${h} → ${expected}`, () => assert.equal(classifyDims(w, h), expected));
});

describe('isPlaceholderResponse (§7.1)', () => {
  const base = { status: 200, contentType: 'image/png', contentLength: null, contentRange: null, bodyLength: undefined };
  const yes = [
    ['200 image/png content-length 34641', { contentLength: '34641' }],
    ['200 image/png body 34641', { bodyLength: 34641 }],
    ['200 image/png with parameters', { contentType: 'image/png; charset=binary', contentLength: '34641' }],
    ['206 content-range */34641', { status: 206, contentRange: 'bytes 0-1023/34641' }]
  ];
  const no = [
    ['image/jpeg 34641', { contentType: 'image/jpeg', contentLength: '34641' }],
    ['image/png 34640', { contentLength: '34640' }],
    ['image/png body 34642', { bodyLength: 34642 }],
    ['206 /346410', { status: 206, contentRange: 'bytes 0-1023/346410' }],
    ['206 without content-range', { status: 206 }],
    ['404 image/png 34641', { status: 404, contentLength: '34641' }],
    ['200 text/html 34641', { contentType: 'text/html', contentLength: '34641' }],
    ['no content-type', { contentType: '', contentLength: '34641' }]
  ];
  for (const [name, patch] of yes) test(`${name} → true`, () => assert.equal(isPlaceholderResponse({ ...base, ...patch }), true));
  for (const [name, patch] of no) test(`${name} → false`, () => assert.equal(isPlaceholderResponse({ ...base, ...patch }), false));
});

describe('classifyMediaResponse (§4.7.4 rules, §7.1 numbers)', () => {
  const r = patch => ({ status: 200, contentType: 'image/jpeg', contentLength: '146515', contentRange: null, bodyLength: undefined,
    redirected: false, finalUrl: 'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk.jpg', ...patch });
  const img = { kind: 'image', foreignPrefixes: foreignFor('ddg-proxy') };
  const vid = { kind: 'video', foreignPrefixes: foreignFor('imgup') };

  const table = [
    // [name, response patch, options, expected]
    ['200 image/jpeg (image) → ok', {}, img, 'ok'],
    ['200 image/gif (image) → ok', { contentType: 'image/gif', contentLength: '483093' }, img, 'ok'],
    ['200 image/webp (image) → ok', { contentType: 'image/webp' }, img, 'ok'],
    ['200 image/png real image (image) → ok', { contentType: 'image/png', contentLength: '130479', bodyLength: 130479 }, img, 'ok'],
    ['413 → too-large', { status: 413, contentType: 'text/plain', contentLength: '13', bodyLength: 13 }, img, 'too-large'],
    ['413 text/html → too-large (before not-media)', { status: 413, contentType: 'text/html', contentLength: '13' }, img, 'too-large'],
    ['400 image/svg+xml 1913 B → refused', { status: 400, contentType: 'image/svg+xml', contentLength: '1913', bodyLength: 1913 }, img, 'refused'],
    ['400 image/svg+xml (video) → refused', { status: 400, contentType: 'image/svg+xml', contentLength: '1913', bodyLength: 1913 }, vid, 'refused'],
    ['400 text/html → not-media (not refused)', { status: 400, contentType: 'text/html', contentLength: '200' }, img, 'not-media'],
    ['200 image/png 34641 → placeholder', { contentType: 'image/png', contentLength: '34641', bodyLength: 34641 }, img, 'placeholder'],
    ['206 image/png */34641 (video) → placeholder', { status: 206, contentType: 'image/png', contentLength: '1024', contentRange: 'bytes 0-1023/34641' }, vid, 'placeholder'],
    ['200 image/png 503 B → removed', { contentType: 'image/png', contentLength: '503', bodyLength: 503 }, img, 'removed'],
    ['200 image/png 2224 B → dummy', { contentType: 'image/png', contentLength: '2224', bodyLength: 2224 }, img, 'dummy'],
    ['200 image/png 503 B (video) → removed', { contentType: 'image/png', contentLength: '503', bodyLength: 503 }, vid, 'removed'],
    ['502 → down', { status: 502, contentType: 'text/html' }, img, 'down'],
    ['503 → down', { status: 503, contentType: 'text/plain' }, img, 'down'],
    ['500 image/jpeg → down', { status: 500 }, img, 'down'],
    ['429 → down', { status: 429, contentType: 'text/html' }, img, 'down'],
    ['200 text/html → not-media', { contentType: 'text/html; charset=utf-8', contentLength: '6601' }, img, 'not-media'],
    ['200 application/json → not-media', { contentType: 'application/json', contentLength: '87' }, img, 'not-media'],
    ['403 text/html 759 B (imgur page block) → not-media', { status: 403, contentType: 'text/html', contentLength: '759', bodyLength: 759 }, img, 'not-media'],
    ['200 video/mp4 (video) → ok', { contentType: 'video/mp4', contentLength: '255567' }, vid, 'ok'],
    ['206 video/mp4 */255567 (video) → ok', { status: 206, contentType: 'video/mp4', contentLength: '1024', contentRange: 'bytes 0-1023/255567' }, vid, 'ok'],
    ['206 application/octet-stream (video) → ok', { status: 206, contentType: 'application/octet-stream', contentLength: '1024', contentRange: 'bytes 0-1023/255567' }, vid, 'ok'],
    ['206 video/webm (video) → ok', { status: 206, contentType: 'video/webm', contentLength: '1024', contentRange: 'bytes 0-1023/99999' }, vid, 'ok'],
    ['200 application/octet-stream (video) → not-media', { contentType: 'application/octet-stream', contentLength: '255567' }, vid, 'not-media'],
    ['200 image/jpeg (video) → not-media', {}, vid, 'not-media'],
    ['206 image/png (video, not the placeholder) → not-media', { status: 206, contentType: 'image/png', contentLength: '1024', contentRange: 'bytes 0-1023/99999' }, vid, 'not-media'],
    ['200 video/mp4 (image) → not-media', { contentType: 'video/mp4', contentLength: '255567' }, img, 'not-media'],
    ['200 application/octet-stream (image) → not-media', { contentType: 'application/octet-stream' }, img, 'not-media']
  ];
  for (const [name, patch, opts, expected] of table) {
    test(name, () => assert.equal(classifyMediaResponse(r(patch), opts), expected));
  }

  test('foreignPrefixes defaults to [] (option omitted)', () => {
    assert.equal(classifyMediaResponse(r({}), { kind: 'image' }), 'ok');
  });
});

describe('classifyMediaResponse: bounce detection', () => {
  const r = patch => ({ status: 200, contentType: 'image/jpeg', contentLength: '146515', contentRange: null, bodyLength: undefined, ...patch });

  test('redirected to an imgur host → bounced', () => {
    for (const finalUrl of ['https://i.imgur.com/z4d4kWk.jpg', 'https://imgur.com/z4d4kWk', 'https://i.imgur.io/z4d4kWk.jpg']) {
      assert.equal(classifyMediaResponse(r({ redirected: true, finalUrl }), { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'bounced', finalUrl);
    }
  });

  test('redirected to an imgur host with the placeholder body → bounced (bounce is checked first)', () => {
    const resp = r({ redirected: true, finalUrl: 'https://i.imgur.com/z4d4kWk.jpg', contentType: 'image/png', contentLength: '34641', bodyLength: 34641 });
    assert.equal(classifyMediaResponse(resp, { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'bounced');
  });

  test("redirected onto another backend's prefix (Firefox: our own rule 100 caught the hop) → bounced", () => {
    const resp = r({ redirected: true, finalUrl: 'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk.jpg' });
    assert.equal(classifyMediaResponse(resp, { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'bounced');
    const vresp = r({ redirected: true, finalUrl: 'https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4', contentType: 'video/mp4' });
    assert.equal(classifyMediaResponse(vresp, { kind: 'video', foreignPrefixes: foreignFor('jiskey') }), 'bounced');
  });

  test('redirected to an unrelated CDN host → normal classification', () => {
    const resp = r({ redirected: true, finalUrl: 'https://cdn.relay-storage.example.net/files/abc.jpg' });
    assert.equal(classifyMediaResponse(resp, { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'ok');
    const html = r({ redirected: true, finalUrl: 'https://cdn.relay-storage.example.net/err', contentType: 'text/html' });
    assert.equal(classifyMediaResponse(html, { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'not-media');
  });

  test("redirected within the tested backend's own prefix is not a bounce", () => {
    const resp = r({ redirected: true, finalUrl: 'https://media-proxy.jiskey.dev/?url=https://i.imgur.com/z4d4kWk.jpg&r=1' });
    assert.equal(classifyMediaResponse(resp, { kind: 'image', foreignPrefixes: foreignFor('jiskey') }), 'ok');
  });

  test('a final URL on imgur without redirected:true is not a bounce', () => {
    const resp = r({ redirected: false, finalUrl: 'https://i.imgur.com/z4d4kWk.jpg' });
    assert.equal(classifyMediaResponse(resp, { kind: 'image', foreignPrefixes: [] }), 'ok');
  });

  test('redirected with an empty final URL is not a bounce', () => {
    assert.equal(classifyMediaResponse(r({ redirected: true, finalUrl: '' }), { kind: 'image', foreignPrefixes: [] }), 'ok');
  });

  test('413 and DDG refusals win over a bounce (rules are ordered)', () => {
    assert.equal(classifyMediaResponse(r({ status: 413, redirected: true, finalUrl: 'https://i.imgur.com/x.jpg' }), { kind: 'image' }), 'too-large');
    assert.equal(classifyMediaResponse(r({ status: 400, contentType: 'image/svg+xml', redirected: true, finalUrl: 'https://i.imgur.com/x.jpg' }),
      { kind: 'image' }), 'refused');
  });
});

describe('classifyCanary (§7.1)', () => {
  const table = [
    ['200 image/png 34641 → blocked', { status: 200, contentType: 'image/png', bodyLength: 34641, bodyText: '' }, 'blocked'],
    ['200 image/jpeg 12609 (J5LVHEL direct) → clear', { status: 200, contentType: 'image/jpeg', bodyLength: 12609, bodyText: '' }, 'clear'],
    ['200 image/jpeg with parameters → clear', { status: 200, contentType: 'image/jpeg; charset=binary', bodyLength: 12609, bodyText: '' }, 'clear'],
    ['200 image/jpeg 0 B → unknown', { status: 200, contentType: 'image/jpeg', bodyLength: 0, bodyText: '' }, 'unknown'],
    ['200 image/jpeg 34641 B → unknown', { status: 200, contentType: 'image/jpeg', bodyLength: 34641, bodyText: '' }, 'unknown'],
    ['200 image/png 12609 → unknown', { status: 200, contentType: 'image/png', bodyLength: 12609, bodyText: '' }, 'unknown'],
    ['403 JSON over capacity → vpn-blocked', { status: 403, contentType: 'application/json', bodyLength: 120,
      bodyText: '{"data":{"error":"Imgur is temporarily over capacity. Please try again later."},"success":false,"status":403}' }, 'vpn-blocked'],
    ['403 page block (Content not available) → unknown', { status: 403, contentType: 'text/html', bodyLength: 759,
      bodyText: '<html><head><title>Content Not Available</title></head><body>Content not available in your region.</body></html>' }, 'unknown'],
    ['403 API block → unknown', { status: 403, contentType: 'application/json', bodyLength: 87,
      bodyText: '{"data":{"error":"Content not available in your region."},"success":false,"status":403}' }, 'unknown'],
    ['200 text/html "over capacity" → unknown', { status: 200, contentType: 'text/html', bodyLength: 50, bodyText: 'over capacity' }, 'unknown'],
    ['500 → unknown', { status: 500, contentType: 'text/html', bodyLength: 10, bodyText: 'error' }, 'unknown'],
    ['status 0 (network error) → unknown', { status: 0, contentType: '', bodyLength: 0, bodyText: '' }, 'unknown']
  ];
  for (const [name, input, expected] of table) test(name, () => assert.equal(classifyCanary(input), expected));
});

describe('classifyRimgoHome (§4.8, one case per rule)', () => {
  const t = (title, body = '') => `<!DOCTYPE html><html><head><title>${title}</title></head><body>${body}</body></html>`;
  const table = [
    // rule 1: status >= 500
    ['502 → down', { status: 502, contentType: 'text/html', bodyText: t('502 Bad Gateway') }, 'down'],
    ['503 with a challenge marker → down (rule 1 before rule 4)', { status: 503, contentType: 'text/html', bodyText: t('x', '/.within.website/') }, 'down'],
    // rule 2: shutdown marker
    ['"Service has been shutdown" → down', { status: 200, contentType: 'text/html', bodyText: t('rimgo', 'Service has been shutdown') }, 'down'],
    // rule 3: rimgo error titles
    ['rate-limited page → degraded', { status: 200, contentType: 'text/html', bodyText: t('Rate limited by Imgur - rimgo', 'rimgo') }, 'degraded'],
    ['rate-limited page with 429 → degraded', { status: 429, contentType: 'text/html', bodyText: t('Rate limited by Imgur - rimgo') }, 'degraded'],
    ['error page → degraded', { status: 200, contentType: 'text/html', bodyText: t('Error - rimgo', 'rimgo') }, 'degraded'],
    // rule 4: challenge pages, whatever the status
    ['Anubis 200 → gated', { status: 200, contentType: 'text/html', bodyText: t("Making sure you're not a bot!", '<script src="/.within.website/x/cmd/anubis/static/js/main.mjs"></script>') }, 'gated'],
    ['Anubis 200 (HTML-escaped apostrophe) → gated', { status: 200, contentType: 'text/html', bodyText: t('Making sure you&#39;re not a bot!') }, 'gated'],
    ['Anubis 429 → gated', { status: 429, contentType: 'text/html', bodyText: t("Making sure you're not a bot!") }, 'gated'],
    ['go-away 418 → gated', { status: 418, contentType: 'text/html', bodyText: t('Checking you are not a bot', '<form action="/.well-known/.git.gammaspectra.live/git/go-away/cmd/go-away/challenge" class="__goaway">') }, 'gated'],
    ['BunnyShield 403 → gated', { status: 403, contentType: 'text/html', bodyText: t('Establishing a secure connection', '<script src="/.bunny-shield/assets/challenge.js"></script>') }, 'gated'],
    ['gandalf → gated', { status: 200, contentType: 'text/html', bodyText: t('Please wait', '<script src="/.gandalf/check.js"></script>') }, 'gated'],
    // rule 5: a live rimgo page
    ['rimgo home (200, <title>rimgo) → ok', { status: 200, contentType: 'text/html; charset=utf-8', bodyText: t('rimgo', 'rimgo is an alternative frontend') }, 'ok'],
    ['200 with " rimgo " title (trimmed) → ok', { status: 200, contentType: 'text/html', bodyText: t('  rimgo\n') }, 'ok'],
    ['200 body mentions rimgo → ok', { status: 200, contentType: 'text/html', bodyText: t('Home', 'powered by rimgo') }, 'ok'],
    // rule 6: anything else
    ['404 text/plain shell → down', { status: 404, contentType: 'text/plain; charset=utf-8', bodyText: '404 page not found\n' }, 'down'],
    ['404 rimgo-looking page → down (ok needs 200)', { status: 404, contentType: 'text/html', bodyText: t('rimgo') }, 'down'],
    ['200 parked page → down', { status: 200, contentType: 'text/html', bodyText: t('This domain is for sale') }, 'down'],
    ['403 without a challenge marker → down', { status: 403, contentType: 'text/html', bodyText: t('Forbidden') }, 'down']
  ];
  for (const [name, input, expected] of table) test(name, () => assert.equal(classifyRimgoHome(input), expected));

  test('captured mirror pages: r.opnxng.com and imgur.artemislena.eu → ok, rimgo.darkness.services → down', () => {
    assert.equal(classifyRimgoHome({ status: 200, contentType: 'text/html; charset=utf-8', bodyText: readFixtureText('rimgo-opnxng.html') }), 'ok');
    assert.equal(classifyRimgoHome({ status: 200, contentType: 'text/html; charset=utf-8', bodyText: readFixtureText('rimgo-artemis.html') }), 'ok');
    const dark = readFixtureText('rimgo-darkness.html');
    assert.equal(dark.length, 19);
    assert.equal(classifyRimgoHome({ status: 404, contentType: 'text/plain; charset=utf-8', bodyText: dark }), 'down');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review F14: a relay's image/svg+xml answer must never count as a working image, and the blob fallback only ever
// carries a raster type sniffed from the bytes (a blob: URL the content script creates belongs to the page's origin).
// ---------------------------------------------------------------------------------------------------------------

describe('classifyMediaResponse: only raster images count as image media', () => {
  const r = patch => ({ status: 200, contentType: 'image/jpeg', contentLength: '146515', contentRange: null, bodyLength: undefined, ...patch });
  test('raster types (any case, with parameters) are ok', () => {
    for (const ct of ['image/jpeg', 'image/JPEG', 'image/jpeg; charset=binary', 'image/jpg', 'image/pjpeg', 'image/png', 'image/x-png',
      'image/apng', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']) {
      assert.equal(classifyMediaResponse(r({ contentType: ct }), { kind: 'image' }), 'ok', ct);
    }
  });
  test('active or unknown image types are not media', () => {
    for (const ct of ['image/svg+xml', 'image/svg+xml; charset=utf-8', 'IMAGE/SVG+XML', 'image/x-icon', 'image/tiff', 'image/heic',
      'image/', 'image/foo']) {
      assert.equal(classifyMediaResponse(r({ contentType: ct, contentLength: '2000', bodyLength: 2000 }), { kind: 'image' }), 'not-media', ct);
    }
  });
  test("DDG's 400 SVG is still 'refused' (not a 200 SVG)", () => {
    assert.equal(classifyMediaResponse(r({ status: 400, contentType: 'image/svg+xml', contentLength: '1913', bodyLength: 1913 }), { kind: 'image' }), 'refused');
  });
});

describe('sniffImageType', () => {
  const bytes = (...parts) => {
    const out = [];
    for (const p of parts) for (const c of (typeof p === 'string' ? [...p].map(ch => ch.charCodeAt(0)) : p)) out.push(c);
    while (out.length < 32) out.push(0);
    return new Uint8Array(out);
  };
  test('the captured PNG fixtures are PNG', () => {
    assert.equal(sniffImageType(new Uint8Array(readFixture('placeholder.png'))), 'image/png');
    assert.equal(sniffImageType(new Uint8Array(readFixture('removed.png'))), 'image/png');
  });
  test('JPEG, GIF, WebP and AVIF magic numbers', () => {
    assert.equal(sniffImageType(bytes([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(sniffImageType(bytes('GIF89a')), 'image/gif');
    assert.equal(sniffImageType(bytes('GIF87a')), 'image/gif');
    assert.equal(sniffImageType(bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 ')), 'image/webp');
    assert.equal(sniffImageType(bytes([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0], 'avifmif1miaf')), 'image/avif');
    assert.equal(sniffImageType(bytes([0, 0, 0, 0x20], 'ftypmif1', [0, 0, 0, 0], 'mif1avifmiafMA1B')), 'image/avif', 'avif as a compatible brand');
  });
  test('SVG, HTML, MP4 and junk are not raster images', () => {
    assert.equal(sniffImageType(new Uint8Array(readFixture('ddg-400.svg'))), null);
    assert.equal(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>')), null);
    assert.equal(sniffImageType(new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>')), null);
    assert.equal(sniffImageType(new TextEncoder().encode('<!doctype html><html><body>hi</body></html>')), null);
    assert.equal(sniffImageType(bytes([0, 0, 0, 0x18], 'ftypmp42', [0, 0, 0, 0], 'isommp42')), null, 'an MP4 is not an image');
    assert.equal(sniffImageType(bytes('RIFF', [0x24, 0, 0, 0], 'WAVEfmt ')), null);
    assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8])), null, 'too short');
    assert.equal(sniffImageType(null), null);
    assert.equal(sniffImageType('GIF89a............'), null);
  });
  test('works on any typed-array view', () => {
    const buf = new Uint8Array(64);
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 16);
    assert.equal(sniffImageType(buf.subarray(16)), 'image/png');
    assert.equal(sniffImageType(new DataView(buf.buffer, 16)), 'image/png');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review F17: htmlTitle runs on 256 KiB of a third-party mirror's home page; the old regex was quadratic.
// ---------------------------------------------------------------------------------------------------------------

describe('htmlTitle', () => {
  const OLD = html => {
    const m = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
    return m ? m[1] : null;
  };
  test('the rimgo fixtures and simple pages', () => {
    assert.equal(htmlTitle('<html><head><title>rimgo</title></head></html>'), 'rimgo');
    assert.equal(htmlTitle('<TITLE lang="en"> Not Found - rimgo </TITLE>'), 'Not Found - rimgo');
    assert.equal(htmlTitle('<title>Rate limited by Imgur &amp; co - rimgo</title>'), 'Rate limited by Imgur & co - rimgo');
    assert.equal(htmlTitle('<title></title>'), '');
    assert.equal(htmlTitle('no title here'), null);
    assert.equal(htmlTitle(null), null);
    assert.equal(htmlTitle(readFixtureText('rimgo-opnxng.html')), 'rimgo');
  });
  test('matches the original regex on adversarial and random inputs', () => {
    const parts = ['<title', '<TITLE', '<title ', '<titles>', '>', '<', '</title>', '</TITLE>', '</titl', 'x', ' ', '&amp;', '<b>', '</b>', 'rimgo'];
    let seed = 12345;
    const rand = n => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 5000; i++) {
      let html = '';
      const len = 1 + rand(14);
      for (let k = 0; k < len; k++) html += parts[rand(parts.length)];
      const want = OLD(html);
      assert.equal(htmlTitle(html), want === null ? null : want.replace(/&amp;/g, '&').trim(), JSON.stringify(html));
    }
  });
  test('stays linear on 256 KiB of hostile input (the old regex took seconds)', () => {
    for (const unit of ['<title', '<title ', '<TITLE', '<title>x<']) {
      const html = unit.repeat(Math.ceil((256 * 1024) / unit.length));
      const t0 = performance.now();
      htmlTitle(html);
      classifyRimgoHome({ status: 200, bodyText: html });
      const ms = performance.now() - t0;
      assert.ok(ms < 250, `${JSON.stringify(unit)} x 256 KiB took ${ms.toFixed(0)} ms`);
    }
  });
});
