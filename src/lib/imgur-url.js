// lib/imgur-url.js — imgur URL constants, DNR regexes and the URL classifier (SPEC §4.5, §4.7.2).
// Pure module: no `api`, no DOM. Importable in Node 24.

import { addMarker } from './net.js';

// DNR regex constants (RE2-compatible: no lookarounds). Kept as String.raw strings exactly as in §4.5.
export const DNR_MARKER_RE = String.raw`^https?://(?:[a-z0-9-]+\.)*imgur\.(?:com|io)/[^#]*[?&]ibx=1(?:[&#].*)?$`;
export const DNR_IMAGE_RE = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,8}(?:_d)?)\.(?:jpe?g|png|gif|webp)(\?[^&#]*|)(?:[&#].*)?$`;
export const DNR_VIDEO_RE = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$`;
export const DNR_PAGE_RE = String.raw`^https?://(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)(?:[/?#].*)?$`;
export const DNR_REQUEST_DOMAINS = Object.freeze(['imgur.com', 'imgur.io']);

/** Every media host DNR_IMAGE_RE / DNR_VIDEO_RE accept. */
export const MEDIA_HOSTS = Object.freeze(['i.imgur.com', 'i.imgur.io', 'p.imgur.com', 'p.imgur.io', 'img.imgur.com', 'img.imgur.io']);
export const PAGE_HOSTS = Object.freeze(['imgur.com', 'www.imgur.com', 'm.imgur.com', 'imgur.io', 'www.imgur.io', 'm.imgur.io']);
export const ID_RE = /^[A-Za-z0-9]{5,7}$/;

/** Single-segment imgur routes that must never be read as a media post id (§4.7.2 step 3). */
export const RESERVED_SINGLE = Object.freeze(['upload', 'signin', 'signup', 'login', 'register', 'logout', 'account', 'settings', 'emails',
  'notifications', 'messages', 'search', 'random', 'rising', 'trending', 'about', 'privacy', 'rules', 'tos', 'apps', 'blog', 'jobs',
  'help', 'contact', 'store', 'upgrade', 'emerald', 'memegen', 'vidgif', 'gallery', 'discover', 'removalrequest', 'oauth2', 'sitemap']);

/** Listing roots rimgo cannot serve: login/upload/account pages and imgur's own info pages. */
export const UNSUPPORTED_FIRST = Object.freeze(RESERVED_SINGLE.filter(w => !['search', 'gallery', 'trending', 'rising', 'discover'].includes(w)));

const IMGUR_HOSTS = new Set([...MEDIA_HOSTS, ...PAGE_HOSTS]);
const RESERVED_SET = new Set(RESERVED_SINGLE);
const UNSUPPORTED_SET = new Set(UNSUPPORTED_FIRST);
const STILL_SEG_RE = /^([A-Za-z0-9]{5,8}(?:_d)?)\.(jpe?g|png|gif|webp)$/i;
const VIDEO_SEG_RE = /^([A-Za-z0-9]{5,7})\.(mp4|webm|gifv)$/i;
const SIZE_SUFFIXES = 'sbtmlh';

/** True for MEDIA_HOSTS ∪ PAGE_HOSTS (case-insensitive). False for i.stack.imgur.com, api., s., help., imgur.net, … */
export function isImgurHost(hostname) {
  return typeof hostname === 'string' && IMGUR_HOSTS.has(hostname.toLowerCase());
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Non-empty path segments, each %-decoded once. */
function pathSegments(pathname) {
  return pathname.split('/').filter(s => s !== '').map(safeDecode);
}

/** Post id = the text after the last '-' (slugs), validated with ID_RE; null when invalid. */
function postId(x) {
  const id = x.slice(x.lastIndexOf('-') + 1);
  return ID_RE.test(id) ? id : null;
}

/** Step-4 post shapes. Returns { hint, x, tag?, sub? } or null. Segment names compare case-sensitively. */
function matchPostShape(segs) {
  const n = segs.length;
  if (n >= 2 && segs[0] === 'a') return { hint: 'a', x: segs[1] };
  if (n >= 2 && segs[0] === 'gallery') return { hint: 'gallery', x: segs[1] };
  if (n === 3 && segs[0] === 't') return { hint: 'tag', x: segs[2], tag: segs[1] };
  if (n === 3 && segs[0] === 'r') return { hint: 'sub', x: segs[2], sub: segs[1] };
  if (n === 2 && segs[0] === 'download') return { hint: 'media', x: segs[1] };
  if (n === 1) return { hint: 'media', x: segs[0] };
  if (n === 2 && segs[1] === 'embed') return { hint: 'media', x: segs[0] };
  return null;
}

/**
 * Classifies an imgur URL (§4.7.2). Returns ParsedImgur, or null when the input is not an http(s) URL on
 * an imgur media/page host. Never throws.
 * @returns {null | {kind:'still'|'video'|'post'|'listing', original:string, host:string, id:string|null,
 *   stem:string|null, suffix:''|'s'|'b'|'t'|'m'|'l'|'h'|'_d', ext:string|null, query:string,
 *   canonical:string|null, originalMedia:string|null, postHint:'a'|'gallery'|'media'|'tag'|'sub'|null,
 *   tag:string|null, sub:string|null, path:string, unsupported:boolean}}
 */
export function parseImgurUrl(input) {
  let url;
  try {
    if (input instanceof URL) url = new URL(input.href);
    else if (typeof input === 'string') url = new URL(input);
    else return null;
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (!isImgurHost(host)) return null;

  const segs = pathSegments(url.pathname);
  const base = {
    kind: 'listing', original: url.href, host, id: null, stem: null, suffix: '', ext: null, query: '',
    canonical: null, originalMedia: null, postHint: null, tag: null, sub: null,
    path: url.pathname + url.search, unsupported: false
  };

  if (segs.length === 1) {
    // 1. Still: exactly one segment, on media and page hosts alike.
    const still = STILL_SEG_RE.exec(segs[0]);
    if (still) {
      const stem = still[1];
      const ext = still[2].toLowerCase();
      let id = stem;
      let suffix = '';
      if (/_d$/i.test(stem)) {
        suffix = '_d';
        id = stem.slice(0, -2);
      } else if ((stem.length === 6 || stem.length === 8) && SIZE_SUFFIXES.includes(stem[stem.length - 1])) {
        suffix = stem[stem.length - 1];
        id = stem.slice(0, -1);
      }
      const query = url.search.length > 1 ? '?' + url.search.slice(1).split('&')[0] : '';
      return {
        ...base, kind: 'still', id, stem, suffix, ext, query,
        canonical: `https://i.imgur.com/${stem}.jpg${query}`,
        originalMedia: `https://i.imgur.com/${stem}.${ext}`
      };
    }
    // 2. Video.
    const video = VIDEO_SEG_RE.exec(segs[0]);
    if (video) {
      const id = video[1];
      const ext = video[2].toLowerCase();
      return {
        ...base, kind: 'video', id, stem: id, ext,
        canonical: `https://i.imgur.com/${id}.mp4`,
        originalMedia: `https://i.imgur.com/${id}.${ext === 'gifv' ? 'mp4' : ext}`
      };
    }
  }

  // 3. Reserved single routes (/{x} or /{x}/embed) are listings, as on imgur.com itself.
  const single = segs.length === 1 || (segs.length === 2 && segs[1] === 'embed');
  if (single && RESERVED_SET.has(segs[0].toLowerCase())) return asListing(base, segs);

  // 4. Posts.
  const shape = matchPostShape(segs);
  if (shape) {
    const id = postId(shape.x);
    if (id) {
      return { ...base, kind: 'post', id, postHint: shape.hint, tag: shape.tag ?? null, sub: shape.sub ?? null };
    }
  }

  // 5. Everything else on an imgur host.
  return asListing(base, segs);
}

function asListing(base, segs) {
  return { ...base, kind: 'listing', unsupported: segs.length > 0 && UNSUPPORTED_SET.has(segs[0].toLowerCase()) };
}

/**
 * "Open on imgur.com (works only with a VPN)" link carrying the ibx=1 marker (§4.7.2). The marker must
 * survive imgur's own redirects, so videos and posts link to extensionless page URLs.
 */
export function directUrl(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  switch (parsed.kind) {
    case 'still':
    case 'listing':
      return typeof parsed.original === 'string' ? addMarker(parsed.original) : null;
    case 'video':
      return parsed.id ? addMarker('https://imgur.com/' + parsed.id) : null;
    case 'post':
      if (!parsed.id) return null;
      if (parsed.postHint === 'a') return addMarker('https://imgur.com/a/' + parsed.id);
      if (parsed.postHint === 'gallery' || parsed.postHint === 'tag') return addMarker('https://imgur.com/gallery/' + parsed.id);
      return addMarker('https://imgur.com/' + parsed.id);
    default:
      return null;
  }
}
