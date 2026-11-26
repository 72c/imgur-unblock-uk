// Drift check between the classic content script and lib/. src/content/content.js (M4) cannot import lib/, so it
// keeps literal copies of a few contracts (SPEC §5 M4 "Constants"). This file reads content.js AS TEXT — it is never
// imported or executed — and checks those copies against §5 M4 and against the lib modules they mirror.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../fixtures/support.mjs';
import { DNR_IMAGE_RE, DNR_VIDEO_RE, DNR_PAGE_RE } from '../../src/lib/imgur-url.js';
import { BACKENDS } from '../../src/lib/backends.js';
import { SAFE_PATH_RE as LIB_SAFE_PATH_RE } from '../../src/lib/rimgo.js';
import { sniffImageType } from '../../src/lib/signatures.js';

const SRC = fs.readFileSync(path.join(ROOT, 'src', 'content', 'content.js'), 'utf8');

/** The regex literal assigned to `const <name> = /…/flags`, rebuilt as a RegExp. */
function extractRegex(name) {
  const m = new RegExp(`\\bconst\\s+${name}\\s*=\\s*`).exec(SRC);
  assert.ok(m, `const ${name} not found in content.js`);
  const start = m.index + m[0].length;
  assert.equal(SRC[start], '/', `${name} is not a regex literal`);
  let i = start + 1;
  let inClass = false;
  for (; i < SRC.length; i++) {
    const c = SRC[i];
    if (c === '\n') assert.fail(`unterminated regex literal for ${name}`);
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') { inClass = true; continue; }
    if (c === '/') break;
  }
  const flags = /^[a-z]*/.exec(SRC.slice(i + 1))[0];
  return new RegExp(SRC.slice(start + 1, i), flags);
}

/** The string elements of `const <name> = [ '…', "…" ]`. */
function extractStringArray(name) {
  const m = new RegExp(`\\bconst\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(SRC);
  assert.ok(m, `const ${name} not found in content.js`);
  return [...m[1].matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)].map(x => x[1] ?? x[2]);
}

const MEDIA_RE = extractRegex('MEDIA_RE');
const VIDEO_ID_RE = extractRegex('VIDEO_ID_RE');
const EMBED_FRAME_RE = extractRegex('EMBED_FRAME_RE');
const SAFE_PATH_RE = extractRegex('SAFE_PATH_RE');
const RASTER_MIME_RE = extractRegex('RASTER_MIME_RE');

describe('content.js constants are the §5 M4 literals', () => {
  const same = (actual, expected) => assert.deepEqual([actual.source, actual.flags], [expected.source, expected.flags]);
  test('MEDIA_RE', () => same(MEDIA_RE, /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/[A-Za-z0-9]{5,8}(?:_d)?\.(?:jpe?g|png|gif|webp|mp4|webm|gifv)(?:[?#].*)?$/i));
  test('VIDEO_ID_RE', () => same(VIDEO_ID_RE, /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$/i));
  test('EMBED_FRAME_RE', () => same(EMBED_FRAME_RE, /^https?:\/\/(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)\//i));
  test('SAFE_PATH_RE is a literal copy of lib/rimgo.js SAFE_PATH_RE', () => {
    same(SAFE_PATH_RE, /^\/(?!\/)[A-Za-z0-9_.~%\/-]*$/);
    same(SAFE_PATH_RE, LIB_SAFE_PATH_RE);
  });
  test('DEFAULT_BACKEND_PREFIXES are the template prefixes of ddg-proxy, ddg-ext and imgup', () => {
    const prefixes = extractStringArray('DEFAULT_BACKEND_PREFIXES');
    assert.deepEqual(prefixes, ['https://proxy.duckduckgo.com/iu/?u=', 'https://external-content.duckduckgo.com/iu/?u=', 'https://imgup.uk/proxy/?url=']);
    const fromLib = ['ddg-proxy', 'ddg-ext', 'imgup'].map(id => BACKENDS.find(b => b.id === id).template.split('{url}')[0]);
    assert.deepEqual(prefixes, fromLib);
  });
});

describe('content.js and the DNR rules recognise the same imgur URLs', () => {
  const img = new RegExp(DNR_IMAGE_RE, 'i');
  const vid = new RegExp(DNR_VIDEO_RE, 'i');
  const page = new RegExp(DNR_PAGE_RE, 'i');
  const media = ['https://i.imgur.com/z4d4kWk.jpg', 'https://i.imgur.com/J5LVHEL.JPG', 'https://i.imgur.com/K0qfrNT.png',
    'https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand', 'https://imgur.com/z4d4kWk.jpg', 'https://i.imgur.io/J5LVHEL.jpg',
    'https://p.imgur.io/J5LVHEL.jpeg', 'https://img.imgur.com/r8KqkG2.gif', 'https://m.imgur.com/z4d4kWkm.jpg', 'https://www.imgur.com/ymFAVs.jpg#x',
    'https://i.imgur.com/1VkpwcL.gifv', 'https://i.imgur.com/1VkpwcL.mp4?ibx=1', 'https://i.imgur.com/0005Ubj.webm', 'http://i.imgur.com/1VkpwcL.MP4'];

  test('every URL rule 100 or 110 redirects is a MEDIA_RE match (so the content script can recover it)', () => {
    for (const u of media) {
      assert.ok(img.test(u) || vid.test(u), `corpus premise: ${u} is a DNR media URL`);
      assert.ok(MEDIA_RE.test(u), `MEDIA_RE misses ${u}`);
    }
  });

  test('VIDEO_ID_RE extracts the same id as DNR_VIDEO_RE', () => {
    for (const u of media.filter(x => vid.test(x))) assert.equal(VIDEO_ID_RE.exec(u)?.[1], vid.exec(u)[1], u);
  });

  test('EMBED_FRAME_RE matches every frame URL rule 200 redirects', () => {
    for (const u of ['https://imgur.com/a/0gqRnTf/embed?pub=true&context=false', 'https://i.imgur.com/1VkpwcL.gifv', 'https://imgur.com/gallery/1LklDUr',
      'https://m.imgur.com/a/bfISLFo', 'https://i.imgur.io/J5LVHEL.jpg', 'https://imgur.com/']) {
      assert.ok(page.test(u), `corpus premise: ${u}`);
      assert.ok(EMBED_FRAME_RE.test(u), `EMBED_FRAME_RE misses ${u}`);
    }
  });

  test('neither touches look-alike hosts or relay URLs', () => {
    for (const u of ['https://i.stack.imgur.com/abcde.png', 'https://api.imgur.com/3/image/x', 'https://imgur.com.evil.com/abcde.jpg',
      'https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk.jpg', 'https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4']) {
      assert.ok(!MEDIA_RE.test(u), `MEDIA_RE matched ${u}`);
      assert.ok(!VIDEO_ID_RE.test(u), `VIDEO_ID_RE matched ${u}`);
      assert.ok(!EMBED_FRAME_RE.test(u), `EMBED_FRAME_RE matched ${u}`);
    }
  });
});

describe('the blob fallback and ibx:fetchMedia agree on image types (review F14)', () => {
  const pad = arr => { const b = new Uint8Array(32); b.set(arr); return b; };
  const ascii = str => [...str].map(c => c.charCodeAt(0));
  test('RASTER_MIME_RE accepts every type sniffImageType gives, and no active type', () => {
    const samples = [pad([0xff, 0xd8, 0xff, 0xe0]), pad([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a]), pad(ascii('GIF89a')),
      pad([...ascii('RIFF'), 0x24, 0, 0, 0, ...ascii('WEBPVP8 ')]), pad([0, 0, 0, 0x1c, ...ascii('ftypavif'), 0, 0, 0, 0, ...ascii('avif')])];
    const types = samples.map(sniffImageType);
    assert.deepEqual(types, ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
    for (const t of types) assert.ok(RASTER_MIME_RE.test(t), t);
    for (const t of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'image/svg', 'application/octet-stream', 'image/jpeg;x']) {
      assert.ok(!RASTER_MIME_RE.test(t), t);
    }
  });
});
