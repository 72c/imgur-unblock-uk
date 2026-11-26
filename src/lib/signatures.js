// lib/signatures.js — exact detection signatures and pure classifiers (SPEC §4.7.4, §4.8, §7.1).
// Pure module: no `api`, no DOM. Importable in Node 24.

import { isImgurHost } from './imgur-url.js';

export const SIG = Object.freeze({
  PLACEHOLDER: Object.freeze({ w: 336, h: 478, bytes: 34641, mime: 'image/png',
    sha256: 'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187' }),
  REMOVED: Object.freeze({ w: 161, h: 81, bytes: 503, mime: 'image/png',
    sha256: '9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9' }),
  DDG_ERROR: Object.freeze({ status: 400, mime: 'image/svg+xml', bytes: 1913, w: 260, h: 180 }), // Edge: <img> load 260x180; Firefox: error
  DDG_TOO_LARGE: Object.freeze({ status: 413 }),
  MISSKEY_DUMMY: Object.freeze({ w: 256, h: 256, bytes: 2224, mime: 'image/png' }),
  RIMGO_ERROR_PNG: Object.freeze({ w: 512, h: 512 }),
  PAGE_BLOCK: Object.freeze({ status: 403, bytes: 759, mime: 'text/html', title: 'Content Not Available', marker: 'Content not available in your region.' }),
  API_BLOCK: Object.freeze({ status: 403, bytes: 87, mime: 'application/json', marker: 'Content not available in your region.' }),
  OVER_CAPACITY: Object.freeze({ status: 403, marker: 'over capacity' })
});

export const RIMGO_TITLES = Object.freeze({ notFound: 'Not Found - rimgo', rateLimited: 'Rate limited by Imgur - rimgo', error: 'Error - rimgo' });

export const CHALLENGE_MARKERS = Object.freeze(["Making sure you're not a bot", 'Making sure you&#39;re not a bot', '/.within.website/',
  'Checking if wolf', '__goaway', 'go-away', '/.bunny-shield/', 'Establishing a secure connection', '/.gandalf/']);

export const SHUTDOWN_MARKER = 'Service has been shutdown';

function lower(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Number from a number or numeric string; null otherwise. */
function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value);
  return null;
}

/** Classifies the natural size of a loaded image. */
export function classifyDims(w, h) {
  const W = num(w);
  const H = num(h);
  if (W === SIG.PLACEHOLDER.w && H === SIG.PLACEHOLDER.h) return 'placeholder';
  if (W === SIG.REMOVED.w && H === SIG.REMOVED.h) return 'removed';
  if (W === SIG.DDG_ERROR.w && H === SIG.DDG_ERROR.h) return 'ddg-error';
  if (W === SIG.MISSKEY_DUMMY.w && H === SIG.MISSKEY_DUMMY.h) return 'misskey-dummy';
  if (W === SIG.RIMGO_ERROR_PNG.w && H === SIG.RIMGO_ERROR_PNG.h) return 'rimgo-error';
  return 'ok';
}

/**
 * imgur's UK geoblock placeholder (§7.1): image/png and either status 200 with content-length 34641 (or a
 * 34641-byte body), or status 206 whose content-range ends in /34641.
 */
export function isPlaceholderResponse({ status, contentType, contentLength, contentRange, bodyLength } = {}) {
  if (!lower(contentType).startsWith('image/png')) return false;
  const st = num(status);
  const bytes = SIG.PLACEHOLDER.bytes;
  if (st === 200 && (String(contentLength ?? '').trim() === String(bytes) || num(bodyLength) === bytes)) return true;
  if (st === 206 && /\/34641$/.test(String(contentRange ?? '').trim())) return true;
  return false;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Raster image types a backend may answer an imgur still with. Anything else (image/svg+xml above all: active
// content) never counts as working image media.
const RASTER_IMAGE_TYPE_RE = /^image\/(?:jpeg|jpg|pjpeg|png|x-png|apng|gif|webp|avif|bmp|x-ms-bmp)$/;

function ascii(b, from, to) {
  let s = '';
  for (let i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/**
 * The raster image type of `bytes` from its magic number: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' |
 * 'image/avif', or null (anything else, an SVG or HTML document included).
 */
export function sniffImageType(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  if (ascii(b, 4, 8) === 'ftyp') {
    // ISO-BMFF: the major brand, then the compatible brands, up to the end of the ftyp box.
    const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    const end = Math.min(b.length, size >= 16 ? size : 16, 64);
    for (let i = 8; i + 4 <= end; i += 4) {
      if (i === 12) continue; // minor version
      const brand = ascii(b, i, i + 4);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
  }
  return null;
}

/**
 * Classifies a backend's answer for a canonical imgur media URL (§4.7.4). Network errors and timeouts
 * are mapped to 'down' by the caller.
 * @returns {'ok'|'placeholder'|'removed'|'refused'|'too-large'|'dummy'|'not-media'|'bounced'|'down'}
 */
export function classifyMediaResponse(resp = {}, { kind, foreignPrefixes = [] } = {}) {
  const r = resp && typeof resp === 'object' ? resp : {};
  const status = num(r.status) ?? 0;
  const ct = lower(r.contentType);
  const size = r.bodyLength != null ? num(r.bodyLength) : num(r.contentLength);

  if (status === 413) return 'too-large';
  if (status === 400 && ct.includes('svg')) return 'refused';
  if (r.redirected && typeof r.finalUrl === 'string' && r.finalUrl) {
    const finalUrl = r.finalUrl;
    const prefixes = Array.isArray(foreignPrefixes) ? foreignPrefixes : [];
    if (isImgurHost(hostOf(finalUrl)) || prefixes.some(p => typeof p === 'string' && p !== '' && finalUrl.startsWith(p))) return 'bounced';
  }
  if (isPlaceholderResponse(r)) return 'placeholder';
  if (ct.startsWith('image/png') && size === SIG.REMOVED.bytes) return 'removed';
  if (ct.startsWith('image/png') && size === SIG.MISSKEY_DUMMY.bytes) return 'dummy';
  if (status >= 500 || status === 429) return 'down';
  if (ct.startsWith('text/html') || ct.startsWith('application/json')) return 'not-media';
  // A non-2xx answer is never credited as working media, whatever its content-type (see report).
  if (status < 200 || status > 299) return 'not-media';
  if (kind === 'image' && RASTER_IMAGE_TYPE_RE.test(ct.split(';')[0].trim())) return 'ok';
  if (kind === 'video' && (ct.startsWith('video/') || (status === 206 && !ct.startsWith('image/png')))) return 'ok';
  return 'not-media';
}

/** Geoblock canary verdict for https://i.imgur.com/J5LVHEL.jpg (§7.1). */
export function classifyCanary({ status, contentType, bodyLength, bodyText } = {}) {
  const st = num(status);
  const ct = lower(contentType);
  const len = num(bodyLength);
  if (st === 200 && ct.startsWith('image/png') && len === SIG.PLACEHOLDER.bytes) return 'blocked';
  if (st === 200 && ct.startsWith('image/jpeg') && len !== null && len > 0 && len !== SIG.PLACEHOLDER.bytes) return 'clear';
  if (st === 403 && typeof bodyText === 'string' && bodyText.includes(SIG.OVER_CAPACITY.marker)) return 'vpn-blocked';
  return 'unknown';
}

const ENTITY_RE = /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|amp|lt|gt|quot|apos);/g;
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes &amp; &lt; &gt; &quot; &apos; and numeric character references in one pass. */
export function decodeHtmlEntities(text) {
  return String(text).replace(ENTITY_RE, (match, name) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name];
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
    return String.fromCodePoint(code);
  });
}

/**
 * Trimmed, entity-decoded text of the first <title> element, or null. The same match as
 * /<title[^>]*>([^<]*)<\/title>/i, in linear time: that regex rescans to the end of the input for every '<title' that
 * has no '>' after it, so 256 KiB of '<title' from a hostile mirror home page froze the calling page for seconds.
 * For a '<title' at i the tag ends at the first '>' after it (gt) and the text at the first '<' after that (lt), so
 * every other '<title' before lt has the same gt and lt and the same outcome: the search goes on from lt.
 */
export function htmlTitle(html) {
  if (typeof html !== 'string') return null;
  const open = /<title/gi;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const gt = html.indexOf('>', m.index + 6);
    if (gt < 0) return null;
    const lt = html.indexOf('<', gt + 1);
    if (lt < 0) return null;
    if (html.slice(lt, lt + 8).toLowerCase() === '</title>') return decodeHtmlEntities(html.slice(gt + 1, lt)).trim();
    open.lastIndex = lt;
  }
  return null;
}

/**
 * State of a rimgo instance from its home page (§4.8 checkInstance rules, in order). Network errors and
 * timeouts are passed as status 0 (or handled by the caller) and give 'down'.
 * @returns {'ok'|'gated'|'degraded'|'down'}
 */
export function classifyRimgoHome({ status, bodyText } = {}) {
  // `contentType` is part of the contract's argument shape; none of the §4.8 rules depends on it.
  const st = num(status) ?? 0;
  if (st <= 0 || st >= 500) return 'down';
  const body = typeof bodyText === 'string' ? bodyText : '';
  if (body.includes(SHUTDOWN_MARKER)) return 'down';
  const title = htmlTitle(body);
  if (title === RIMGO_TITLES.rateLimited || title === RIMGO_TITLES.error) return 'degraded';
  if (CHALLENGE_MARKERS.some(m => body.includes(m))) return 'gated';
  if (st === 200 && (title === 'rimgo' || body.includes('rimgo'))) return 'ok';
  return 'down';
}
