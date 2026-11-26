// lib/metadata.js — the `.gifv` oracle and the imgup album listing (SPEC §4.6, §4.7.6, §4.1.2 caches).
//
// Background-safe: HTML is parsed with regexes and string code only (no DOMParser). `api` is touched only
// inside the async functions (storage.local caches).

import { api } from './api.js';
import { internalFetch, fetchWithTimeout, readTextCapped, withLock } from './net.js';
import { ID_RE } from './imgur-url.js';
import { getSettings, migrate } from './settings.js';
import { htmlTitle } from './signatures.js';

/** Oracle page for an id; fetched via internalFetch (adds ibx=1). */
export const ORACLE_URL = id => `https://i.imgur.com/${id}.gifv`;
/** imgup album/gallery listing page (allowed only when allowRelay). */
export const ALBUM_LISTING_URL = (hint, id) => `https://imgup.uk/proxy/?url=${encodeURIComponent(`https://imgur.com/${hint === 'a' ? 'a' : 'gallery'}/${id}`)}`;

const ORACLE_TIMEOUT_MS = 6000;
const ALBUM_TIMEOUT_MS = 10000;
const ORACLE_CACHE = { key: 'oracleCache', ttlMs: 24 * 60 * 60 * 1000, max: 500 };
const ALBUM_CACHE = { key: 'albumCache', ttlMs: 7 * 24 * 60 * 60 * 1000, max: 200 };
const ALBUM_MAX_CACHED_ITEMS = 250; // larger albums are not cached, which keeps storage.local small
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const SIZE_SUFFIXES = 'sbtmlh';
const MEDIA_KINDS = ['still', 'animated', 'video'];

/** @typedef {{status:'single', id:string, kind:'still'|'animated'|'video', ext:string, title:string|null,
 *   width:number|null, height:number|null, size:number|null, poster:string|null}
 *   | {status:'not-single', id:string} | {status:'error', id:string, error:string}} MediaInfo */
/** @typedef {{id:string, stem:string, ext:string}} AlbumItem */

function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function errText(e) {
  const s = e && typeof e === 'object' && 'message' in e ? String(e.message) : String(e);
  return s.length > 200 ? s.slice(0, 200) : s;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function intFrom(match) {
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) ? n : null;
}

function discardBody(res) {
  try {
    const p = res?.body?.cancel?.();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* body already used or locked */
  }
}

// ---- Parsers (pure) --------------------------------------------------------------------------------

/**
 * Parses a 200 `.gifv` page into MediaInfo (status 'single'), per §4.7.6. `prefer_video` is deliberately
 * ignored; the presence of <meta property="og:video" separates native video from GIF-origin items.
 */
export function parseGifvHtml(html, id) {
  const text = typeof html === 'string' ? html : '';
  const sid = String(id ?? '');
  const size = intFrom(/window\.image_size\s*=\s*'(\d+)'/.exec(text));
  const width = intFrom(/window\.image_width\s*=\s*'(\d+)'/.exec(text));
  const height = intFrom(/window\.image_height\s*=\s*'(\d+)'/.exec(text));
  let title = htmlTitle(text);
  if (!title || title === 'Imgur') title = null;

  let kind;
  let ext;
  if (!/var\s+videoItem\s*=/.test(text)) {
    kind = 'still';
    // Anchored to the id: every .gifv page also has <img src="//i.imgur.com/favicon.ico">.
    const m = new RegExp('<img src="//i\\.imgur\\.com/' + escapeRe(sid) + '\\.([a-z0-9]{3,4})"').exec(text);
    ext = m ? m[1] : 'jpg';
  } else if (/<meta property="og:video"/.test(text)) {
    kind = 'video';
    ext = 'mp4';
  } else {
    kind = 'animated';
    ext = 'gif';
  }
  const poster = kind === 'still' ? null : `https://i.imgur.com/${sid}h.jpg`;
  return { status: 'single', id: sid, kind, ext, title, width, height, size, poster };
}

/**
 * Parses imgup's album viewer HTML (§4.7.6): the encoded i.imgur.com URLs in document order, deduped by
 * stem, minus poster stems (6/8 chars ending in s|b|t|m|l|h whose base stem is also listed).
 * shape: 'empty' (no items) | 'self-only' (exactly one item whose id is the album id) | 'list'.
 */
export function parseImgupAlbumHtml(html, albumId) {
  const text = typeof html === 'string' ? html : '';
  const order = [];
  const extOf = new Map();
  for (const m of text.matchAll(/i\.imgur\.com%2[Ff]([A-Za-z0-9]{5,8})\.([A-Za-z0-9]{3,4})/g)) {
    const stem = m[1];
    if (extOf.has(stem)) continue;
    extOf.set(stem, m[2].toLowerCase());
    order.push(stem);
  }
  const present = new Set(order);
  const items = [];
  for (const stem of order) {
    const suffixed = (stem.length === 6 || stem.length === 8) && SIZE_SUFFIXES.includes(stem[stem.length - 1]);
    if (suffixed && present.has(stem.slice(0, -1))) continue;
    items.push({ id: suffixed ? stem.slice(0, -1) : stem, stem, ext: extOf.get(stem) });
  }
  let shape = 'list';
  if (items.length === 0) shape = 'empty';
  else if (items.length === 1 && items[0].id === albumId) shape = 'self-only';
  return { items, shape };
}

// ---- storage.local LRU caches ---------------------------------------------------------------------

const writeChains = new Map();

async function readCacheMap(cfg) {
  const local = api?.storage?.local;
  if (!local || typeof local.get !== 'function') return null;
  const got = await local.get(cfg.key);
  return isObj(got?.[cfg.key]) ? got[cfg.key] : {};
}

async function cacheGet(cfg, key) {
  try {
    const map = await readCacheMap(cfg);
    const entry = map?.[key];
    const now = Date.now();
    if (!isObj(entry) || !Number.isFinite(entry.at) || entry.at > now || now - entry.at >= cfg.ttlMs) return null;
    return entry;
  } catch {
    return null;
  }
}

/**
 * Writes { at: now, ...value } under key; drops expired entries, then the oldest `at` beyond cfg.max.
 * The read-modify-write runs under a Web Lock shared by every extension context (the SW, pages and each
 * Viewer frame write these maps), so concurrent writers never drop each other's entries.
 */
function cachePut(cfg, key, value) {
  const prev = writeChains.get(cfg.key) ?? Promise.resolve();
  const next = prev.then(() => withLock('ibx:' + cfg.key, async () => {
    const map = await readCacheMap(cfg);
    if (!map) return;
    const now = Date.now();
    map[key] = { at: now, ...value };
    for (const [k, e] of Object.entries(map)) {
      if (!isObj(e) || !Number.isFinite(e.at) || e.at > now || now - e.at >= cfg.ttlMs) delete map[k];
    }
    const keys = Object.keys(map);
    if (keys.length > cfg.max) {
      keys.sort((a, b) => map[a].at - map[b].at);
      for (const k of keys.slice(0, keys.length - cfg.max)) delete map[k];
    }
    await api.storage.local.set({ [cfg.key]: map });
  }, { waitMs: 5000, holdMs: 5000 })).catch(() => {});
  writeChains.set(cfg.key, next);
  return next;
}

function isCachedInfo(info, id) {
  if (!isObj(info) || info.id !== id) return false;
  if (info.status === 'not-single') return true;
  return info.status === 'single' && MEDIA_KINDS.includes(info.kind) && typeof info.ext === 'string';
}

function cleanItems(items) {
  if (!Array.isArray(items)) return [];
  return items.filter(it => isObj(it) && typeof it.id === 'string' && typeof it.stem === 'string' && typeof it.ext === 'string'
    && /^[A-Za-z0-9]{5,8}$/.test(it.stem) && /^[a-z0-9]{3,4}$/.test(it.ext))
    .map(it => ({ id: it.id, stem: it.stem, ext: it.ext }));
}

// ---- Oracle ----------------------------------------------------------------------------------------

function looksLikeGifvPage(html, id) {
  return /window\.image(?:_size|_width|_height)?\s*=/.test(html) || /var\s+videoItem\s*=/.test(html)
    || html.includes('//i.imgur.com/' + id + '.');
}

async function queryOracle(id) {
  let res;
  try {
    res = await internalFetch(ORACLE_URL(id), { redirect: 'manual' }, ORACLE_TIMEOUT_MS);
  } catch (e) {
    return { status: 'error', id, error: errText(e) };
  }
  // A 3xx (album id, gallery-album id or dead id) is "not a single item"; browsers expose it as opaqueredirect.
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status <= 399)) {
    discardBody(res);
    return { status: 'not-single', id };
  }
  if (res.status !== 200) {
    discardBody(res);
    return { status: 'error', id, error: 'HTTP ' + res.status };
  }
  let html;
  try {
    html = await readTextCapped(res, MAX_HTML_BYTES);
  } catch (e) {
    return { status: 'error', id, error: errText(e) };
  }
  if (!looksLikeGifvPage(html, id)) return { status: 'error', id, error: 'unrecognized oracle page' };
  return parseGifvHtml(html, id);
}

const oracleInflight = new Map();

/**
 * MediaInfo for an imgur id via the `.gifv` oracle (timeout 6 s). Cached in storage.local 'oracleCache'
 * (24 h, 500 entries; 'error' is never cached). Concurrent calls per id share one request. Never throws.
 */
export async function fetchMediaInfo(id, { force = false } = {}) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return { status: 'error', id: String(id ?? ''), error: 'invalid id' };
  const key = (force ? 'force:' : '') + id;
  let p = oracleInflight.get(key);
  if (!p) {
    const cached = async () => {
      if (force) return null;
      const hit = await cacheGet(ORACLE_CACHE, id);
      return hit && isCachedInfo(hit.info, id) ? hit.info : null;
    };
    p = (async () => {
      const hit = await cached();
      if (hit) return hit;
      // Other extension contexts (several Viewer frames on one page) asking for the same id wait for this
      // request and then read its cache entry instead of sending their own.
      return withLock('ibx:oracle:' + id, async () => {
        const again = await cached();
        if (again) return again;
        const info = await queryOracle(id);
        if (info.status === 'single' || info.status === 'not-single') await cachePut(ORACLE_CACHE, id, { info });
        return info;
      }, { waitMs: ORACLE_TIMEOUT_MS + 2000, holdMs: ORACLE_TIMEOUT_MS + 2000 });
    })()
      .catch(e => ({ status: 'error', id, error: errText(e) }))
      .finally(() => oracleInflight.delete(key));
    oracleInflight.set(key, p);
  }
  // Every caller gets its own object, so one caller mutating the result cannot affect another.
  return p.then(info => ({ ...info }));
}

// ---- Album listing ---------------------------------------------------------------------------------

const albumInflight = new Map();

/**
 * Album items through imgup's listing (§4.6, §4.7.6). Uses the 'albumCache' (7 d, 200 albums), then a plain
 * fetchWithTimeout (not an imgur host) with a 10 s timeout. Never throws.
 * → { ok:true, items, source:'imgup' } | { ok:false, reason:'relay-disabled'|'self-only'|'not-found'|'error' }
 */
export async function fetchAlbumItems(id, hint, settings) {
  let s;
  try {
    s = isObj(settings) ? migrate(settings) : await getSettings();
  } catch {
    return { ok: false, reason: 'error' };
  }
  // imgup is the 'relay' group: it needs allowRelay, and the user may also have switched imgup off by id.
  if (!s.backends.allowRelay || s.backends.disabled.includes('imgup')) return { ok: false, reason: 'relay-disabled' };
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, reason: 'error' };
  const kind = hint === 'a' ? 'a' : 'gallery';
  const key = kind + ':' + id;
  let p = albumInflight.get(key);
  if (!p) {
    p = loadAlbum(id, kind, key)
      .catch(() => ({ ok: false, reason: 'error' }))
      .finally(() => albumInflight.delete(key));
    albumInflight.set(key, p);
  }
  return p.then(r => (r.ok ? { ...r, items: r.items.map(item => ({ ...item })) } : { ...r }));
}

async function cachedAlbum(key) {
  const hit = await cacheGet(ALBUM_CACHE, key);
  const items = hit ? cleanItems(hit.items) : [];
  return items.length ? { ok: true, items, source: 'imgup' } : null;
}

async function loadAlbum(id, kind, key) {
  const hit = await cachedAlbum(key);
  if (hit) return hit;
  // Several Viewer frames showing the same album share one listing request across contexts.
  return withLock('ibx:album:' + key, async () => (await cachedAlbum(key)) ?? fetchAlbum(id, kind, key),
    { waitMs: ALBUM_TIMEOUT_MS + 2000, holdMs: ALBUM_TIMEOUT_MS + 2000 });
}

async function fetchAlbum(id, kind, key) {
  let res;
  try {
    res = await fetchWithTimeout(ALBUM_LISTING_URL(kind, id),
      { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }, ALBUM_TIMEOUT_MS);
  } catch {
    return { ok: false, reason: 'error' };
  }
  if (!res.ok) {
    discardBody(res);
    return { ok: false, reason: 'error' };
  }
  const { items, shape } = parseImgupAlbumHtml(await readTextCapped(res, MAX_HTML_BYTES), id);
  if (shape === 'empty') return { ok: false, reason: 'not-found' };
  // Ambiguous (single-item post, or imgup's shell for a nonexistent album) and never cached: the Viewer
  // asks the oracle.
  if (shape === 'self-only') return { ok: false, reason: 'self-only' };
  if (items.length <= ALBUM_MAX_CACHED_ITEMS) await cachePut(ALBUM_CACHE, key, { items });
  return { ok: true, items, source: 'imgup' };
}
