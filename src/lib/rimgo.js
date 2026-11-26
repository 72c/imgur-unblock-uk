// lib/rimgo.js — rimgo mirrors: path mapping, instance list, health checks and picking (SPEC §4.7.7, §4.8).
//
// Health checks are a plain GET of the instance home page with the browser's own User-Agent (never
// changed) and no credentials. Results are cached for 10 minutes in storage.local 'rimgoHealth', so
// volunteer mirrors see very little traffic. `api` is touched only inside the async functions.

import { api } from './api.js';
import { fetchWithTimeout, readTextCapped, withLock } from './net.js';
import { ID_RE } from './imgur-url.js';
import { classifyRimgoHome } from './signatures.js';
import { getSettings, migrate, normalizeOrigin } from './settings.js';

export const RIMGO_LIST_URL = 'https://rimgo.codeberg.page/api.json';
/** Every #ibxnext entry must match (the M4 helper keeps a literal copy). */
export const SAFE_PATH_RE = /^\/(?!\/)[A-Za-z0-9_.~%\/-]*$/;

/** Known-dead or known-throttled hosts, skipped in the remote list (§4.8). */
export const RIMGO_SKIP_HOSTS = Object.freeze(['rimgo.hostux.net', 'imgur.nerdvpn.de', 'rimgo.pussthecat.org',
  'rimgo.privacyredirect.com', 'rimgo.reallyaweso.me', 'rmgur.com', 'imgur.fsky.io', 'rimgo.darkness.services',
  'rg.kuuro.net', 'rimgo.proxik.cloud', 'rimgo.ducks.party', 'rimgo.wuemeli.com', 'rimgo.manerakai.com']);

/** @typedef {{ origin:string, country:string|null, provider:string|null, dataCollected:boolean|null,
 *   source:'bundled'|'remote'|'custom', verified:string|null }} RimgoInstance */

const HEALTH_KEY = 'rimgoHealth';
const REMOTE_KEY = 'rimgoRemote';
const ACTIVE_KEY = 'rimgoActive';
const HEALTH_TTL_MS = 10 * 60 * 1000;
const HEALTH_KEEP_MS = 24 * 60 * 60 * 1000;
const HEALTH_MAX_ENTRIES = 100;
const PICK_BUDGET_MS = 6000;
const START_CHECK_MS = 4000;   // leaves part of the 6 s budget for the parallel fallback checks
const PICK_BATCH = 3;          // §4.8 step 4: the next 3 candidates, checked in parallel (one batch, then null)
const MIN_CHECK_MS = 500;
const LIST_TIMEOUT_MS = 10000;
const HOME_MAX_BYTES = 256 * 1024;
const LIST_MAX_BYTES = 1024 * 1024;
const MAX_REMOTE = 100;
const SKIP = new Set(RIMGO_SKIP_HOSTS);
const UP_STATES = ['ok', 'gated'];
const HEALTH_STATES = ['ok', 'gated', 'degraded', 'down'];

function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function shortStr(v, n) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, n) : null;
}

// ---- Path mapping (pure) ---------------------------------------------------------------------------

/** encodeURIComponent plus !'()* so every encoded segment stays inside SAFE_PATH_RE. */
function encSeg(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function listingPath(parsed) {
  let url = null;
  try {
    url = new URL(parsed.original);
  } catch {
    url = null;
  }
  const fallback = typeof parsed.path === 'string' && parsed.path.startsWith('/') ? parsed.path : '/';
  if (!url) return fallback;
  const segs = url.pathname.split('/').filter(s => s !== '').map(safeDecode);
  const first = (segs[0] ?? '').toLowerCase();
  if (first === 'user' && segs.length >= 3 && segs[2].toLowerCase() === 'posts') return '/user/' + encSeg(segs[1]);
  if (first === 'hot' || first === 'new' || first === 'top') return '/trending';
  if (segs.length === 1 && (first === 'gallery' || first === 'rising' || first === 'discover')) return '/trending';
  if (first === 'search') {
    const q = url.searchParams.get('q');
    return q ? '/search?q=' + encodeURIComponent(q) : '/search';
  }
  if (first === 'r' && segs.length >= 2) return '/t/' + encSeg(segs[1]);
  return fallback;
}

/**
 * Ordered candidate rimgo paths for a parsed imgur URL (§4.8). The id is always ours, never a slug.
 * Every entry of a multi-candidate result matches SAFE_PATH_RE.
 */
export function rimgoPaths(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  const id = typeof parsed.id === 'string' && ID_RE.test(parsed.id) ? parsed.id : null;
  switch (parsed.kind) {
    case 'still':
      if (typeof parsed.stem !== 'string' || !/^[A-Za-z0-9_]{5,10}$/.test(parsed.stem) || typeof parsed.ext !== 'string') return [];
      return ['/' + parsed.stem + '.' + parsed.ext.toLowerCase()];
    case 'video':
      return id ? ['/' + id + '.mp4'] : [];
    case 'post': {
      if (!id) return [];
      switch (parsed.postHint) {
        case 'a': return [`/a/${id}`, `/gallery/${id}`, `/${id}`];
        case 'gallery': return [`/gallery/${id}`, `/a/${id}`, `/${id}`];
        case 'tag': return parsed.tag ? [`/t/${encSeg(parsed.tag)}/${id}`, `/gallery/${id}`, `/a/${id}`] : [`/gallery/${id}`, `/a/${id}`];
        case 'sub': return parsed.sub ? [`/r/${encSeg(parsed.sub)}/${id}`, `/${id}`, `/a/${id}`] : [`/${id}`, `/a/${id}`];
        default: return [`/${id}`, `/gallery/${id}`, `/a/${id}`];
      }
    }
    case 'listing':
      return [listingPath(parsed)];
    default:
      return [];
  }
}

/** origin + paths[0] + ('#ibxnext=' + encodeURIComponent(rest.join(',')) when there are more candidates). */
export function forwardUrl(origin, paths) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const list = (Array.isArray(paths) ? paths : [paths]).filter(p => typeof p === 'string' && p !== '');
  const first = list.length ? '/' + list[0].replace(/^\/+/, '') : '/';
  const rest = list.slice(1).filter(p => SAFE_PATH_RE.test(p));
  return base + first + (rest.length ? '#ibxnext=' + encodeURIComponent(rest.join(',')) : '');
}

// ---- Instance lists --------------------------------------------------------------------------------

function freezeInstance(origin, e, source, dataCollected) {
  return Object.freeze({
    origin,
    country: shortStr(e?.country, 40),
    provider: shortStr(e?.provider, 80),
    dataCollected,
    source,
    verified: shortStr(e?.verified, 40)
  });
}

function hostOfOrigin(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return '';
  }
}

/**
 * Validates rimgo's api.json (`{ clearnet:[{domain,url,country,provider,note}], … }`) into remote
 * RimgoInstance entries: https, no path beyond '/', not an IP or localhost, not on the skip list.
 * dataCollected = /Data collected/.test(note) && !/Data not collected/.test(note).
 */
export function parseRemoteList(json) {
  const list = Array.isArray(json?.clearnet) ? json.clearnet : [];
  const out = [];
  const seen = new Set();
  for (const e of list) {
    if (!isObj(e) || typeof e.url !== 'string') continue;
    const origin = normalizeOrigin(e.url);
    if (!origin || seen.has(origin) || SKIP.has(hostOfOrigin(origin))) continue;
    const note = typeof e.note === 'string' ? e.note : '';
    seen.add(origin);
    out.push(freezeInstance(origin, { country: e.country, provider: e.provider }, 'remote',
      /Data collected/.test(note) && !/Data not collected/.test(note)));
    if (out.length >= MAX_REMOTE) break;
  }
  return out;
}

function sanitizeStored(list, source) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const e of list) {
    if (!isObj(e)) continue;
    const origin = normalizeOrigin(e.origin);
    if (!origin || seen.has(origin)) continue;
    if (source === 'remote' && SKIP.has(hostOfOrigin(origin))) continue;
    seen.add(origin);
    out.push(freezeInstance(origin, e, source, typeof e.dataCollected === 'boolean' ? e.dataCollected : null));
    if (out.length >= MAX_REMOTE) break;
  }
  return out;
}

let bundledPromise = null;

/** The bundled list (data/rimgo-instances.json), validated. Cached in memory; [] when unavailable. */
export async function loadBundledInstances() {
  if (!bundledPromise) {
    bundledPromise = (async () => {
      const res = await fetch(api.runtime.getURL('data/rimgo-instances.json'));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return sanitizeStored(await res.json(), 'bundled');
    })();
    bundledPromise.catch(() => {
      bundledPromise = null;
    });
  }
  try {
    return (await bundledPromise).slice();
  } catch {
    return [];
  }
}

async function readRemote() {
  try {
    const got = await api.storage.local.get(REMOTE_KEY);
    const r = got?.[REMOTE_KEY];
    return isObj(r) ? sanitizeStored(r.entries, 'remote') : [];
  } catch {
    return [];
  }
}

/**
 * Ordered instances (§4.8): preferred, customs, bundled, remote (new ones only); deduplicated by origin.
 * With preferNoDataCollection, entries with dataCollected === true are dropped except the preferred
 * instance and custom ones.
 */
export async function listInstances(settings) {
  try {
    return await buildInstanceList(isObj(settings) ? migrate(settings) : await getSettings());
  } catch {
    return [];
  }
}

async function buildInstanceList(s) {
  const [bundled, remote] = await Promise.all([loadBundledInstances(), readRemote()]);
  const known = new Map();
  for (const e of [...bundled, ...remote]) if (!known.has(e.origin)) known.set(e.origin, e);
  const customs = s.pages.customInstances;
  const asCustom = origin => {
    const k = known.get(origin);
    return freezeInstance(origin, k, 'custom', k ? k.dataCollected : null);
  };
  const out = [];
  const seen = new Set();
  const add = inst => {
    if (inst && !seen.has(inst.origin)) {
      seen.add(inst.origin);
      out.push(inst);
    }
  };
  const preferred = s.pages.instance;
  add(known.has(preferred) && !customs.includes(preferred) ? known.get(preferred) : asCustom(preferred));
  for (const c of customs) add(asCustom(c));
  for (const e of bundled) add(e);
  for (const e of remote) add(e);
  if (!s.pages.preferNoDataCollection) return out;
  return out.filter(i => i.origin === preferred || i.source === 'custom' || i.dataCollected !== true);
}

/** JSON from a Response: size-capped when it has a body stream; plain json()/text() otherwise. */
async function readJsonCapped(res, maxBytes) {
  if (res?.body && typeof res.body.getReader === 'function') return JSON.parse(await readTextCapped(res, maxBytes));
  if (typeof res?.json === 'function') return res.json();
  return JSON.parse(await res.text());
}

/** Fetches RIMGO_LIST_URL, validates it and stores storage.local 'rimgoRemote'. Never throws. */
export async function refreshRemoteList() {
  try {
    const res = await fetchWithTimeout(RIMGO_LIST_URL, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' }, LIST_TIMEOUT_MS);
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
    const entries = parseRemoteList(await readJsonCapped(res, LIST_MAX_BYTES));
    // An empty result means the format changed or the list broke: keep the previous list.
    if (entries.length === 0) return { ok: false, error: 'no usable entries' };
    await api.storage.local.set({ [REMOTE_KEY]: { fetchedAt: Date.now(), entries } });
    return { ok: true, count: entries.length };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

// ---- Health ----------------------------------------------------------------------------------------

async function readHealthMap() {
  try {
    const got = await api.storage.local.get(HEALTH_KEY);
    return isObj(got?.[HEALTH_KEY]) ? got[HEALTH_KEY] : {};
  } catch {
    return {};
  }
}

function validRecord(rec) {
  return isObj(rec) && HEALTH_STATES.includes(rec.state) && Number.isFinite(rec.at);
}

function isFresh(rec, now = Date.now()) {
  return validRecord(rec) && rec.at <= now && now - rec.at < HEALTH_TTL_MS;
}

let healthChain = Promise.resolve();

/**
 * Serialized read-modify-write of one origin's record; `update(prev)` returns the new record or null to skip.
 * The SW (reportRimgo), the Viewer (pickInstance) and Options (checkInstance) all write rimgoHealth, so the
 * write runs under a Web Lock shared by every extension context, on top of this context's own queue.
 */
function updateHealth(origin, update) {
  healthChain = healthChain.then(() => withLock('ibx:' + HEALTH_KEY, async () => {
    const local = api?.storage?.local;
    if (!local || typeof local.set !== 'function') return;
    const map = await readHealthMap();
    const next = update(validRecord(map[origin]) ? map[origin] : null);
    if (!next) return;
    map[origin] = next;
    const now = Date.now();
    for (const [k, rec] of Object.entries(map)) {
      if (!validRecord(rec) || now - rec.at > HEALTH_KEEP_MS || rec.at > now + 60000) delete map[k];
    }
    const keys = Object.keys(map);
    if (keys.length > HEALTH_MAX_ENTRIES) {
      keys.sort((a, b) => map[a].at - map[b].at);
      for (const k of keys.slice(0, keys.length - HEALTH_MAX_ENTRIES)) delete map[k];
    }
    await local.set({ [HEALTH_KEY]: map });
  }, { waitMs: 5000, holdMs: 5000 })).catch(() => {});
  return healthChain;
}

async function probeHome(origin, timeoutMs) {
  const started = Date.now();
  try {
    const res = await fetchWithTimeout(origin + '/',
      { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'follow' }, timeoutMs);
    const bodyText = await readTextCapped(res, HOME_MAX_BYTES);
    const contentType = typeof res.headers?.get === 'function' ? res.headers.get('content-type') ?? '' : '';
    const state = classifyRimgoHome({ status: res.status, contentType, bodyText });
    return { state, ms: Date.now() - started, timedOut: false };
  } catch (e) {
    return { state: 'down', ms: Date.now() - started, timedOut: e?.message === 'timeout' };
  }
}

const checksInflight = new Map();

/** Live check of one origin; records the result. A timeout after an earlier success keeps that record. */
function runCheck(origin, timeoutMs) {
  const running = checksInflight.get(origin);
  if (running) return running;
  const p = (async () => {
    const r = await probeHome(origin, timeoutMs);
    await updateHealth(origin, prev => {
      if (r.timedOut && prev && UP_STATES.includes(prev.state)) return null;
      const failed = r.state === 'down' || r.state === 'degraded';
      return { state: r.state, at: Date.now(), ms: r.ms, fails: failed ? (prev?.fails ?? 0) + 1 : 0 };
    });
    return r;
  })().finally(() => checksInflight.delete(origin));
  checksInflight.set(origin, p);
  return p;
}

/** → { state:'ok'|'gated'|'degraded'|'down', ms } for an instance origin (cached 10 min unless force). */
export async function checkInstance(origin, { timeoutMs = 6000, force = false } = {}) {
  const o = normalizeOrigin(origin);
  if (!o) return { state: 'down', ms: 0 };
  if (!force) {
    const rec = (await readHealthMap())[o];
    if (isFresh(rec)) return { state: rec.state, ms: Number.isFinite(rec.ms) ? rec.ms : 0 };
  }
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 6000;
  const r = await runCheck(o, ms);
  return { state: r.state, ms: r.ms };
}

/** Records a page-level observation from the content-script helper (§5 M4) in rimgoHealth. */
export async function reportRimgo(origin, ok, reason) {
  const o = normalizeOrigin(origin);
  if (!o) return;
  await updateHealth(o, prev => {
    const at = Date.now();
    const ms = Number.isFinite(prev?.ms) ? prev.ms : 0;
    if (ok === true) return { state: 'ok', at, ms, fails: 0 };
    const state = /shut\s*down/i.test(String(reason ?? '')) ? 'down' : 'degraded';
    return { state, at, ms, fails: (prev?.fails ?? 0) + 1 };
  });
}

// ---- Picking ---------------------------------------------------------------------------------------

async function readActive() {
  try {
    const got = await api.storage.session.get(ACTIVE_KEY);
    return normalizeOrigin(got?.[ACTIVE_KEY]);
  } catch {
    return null;
  }
}

async function writeActive(origin, current) {
  if (origin === current) return;
  try {
    await api.storage.session.set({ [ACTIVE_KEY]: origin });
  } catch {
    /* storage.session unavailable: the pick is simply not sticky */
  }
}

/**
 * Whether settings.pages.instance differs between two settings objects (raw or migrated; e.g. the oldValue and
 * newValue of a storage.onChanged 'settings' change).
 */
export function preferredInstanceChanged(oldSettings, newSettings) {
  return migrate(oldSettings).pages.instance !== migrate(newSettings).pages.instance;
}

/**
 * Forgets the session's sticky instance (rimgoActive). Called when the user picks another preferred instance: the
 * sticky one belonged to the old choice and would otherwise override the new one for the rest of the session.
 */
export async function forgetActiveInstance() {
  try {
    await api.storage.session.remove(ACTIVE_KEY);
  } catch {
    /* storage.session unavailable: nothing is sticky either */
  }
}

/**
 * Chooses the rimgo instance to forward to (§4.8), within a 6 s budget:
 * the session's sticky instance (rimgoActive) or the preferred one if it is ok/gated; with autoSwitch off,
 * the preferred one regardless; otherwise the first ok/gated candidate in list order among the next 3, checked in
 * parallel. switchedFrom is the preferred instance whenever another one is returned.
 * → { origin, switchedFrom:string|null } | null
 */
export async function pickInstance(settings, { exclude = [] } = {}) {
  const deadline = Date.now() + PICK_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  try {
    const s = isObj(settings) ? migrate(settings) : await getSettings();
    const excluded = new Set((Array.isArray(exclude) ? exclude : [exclude]).map(normalizeOrigin).filter(Boolean));
    const list = await listInstances(s);
    const origins = list.map(i => i.origin);
    const preferred = s.pages.instance;
    const sticky = await readActive();
    const start = s.pages.autoSwitch && sticky && origins.includes(sticky) ? sticky : preferred;
    const health = await readHealthMap();
    const now = Date.now();
    const picked = async origin => {
      await writeActive(origin, sticky);
      return { origin, switchedFrom: origin !== preferred ? preferred : null };
    };

    if (!excluded.has(start)) {
      if (!s.pages.autoSwitch) return picked(start);
      const rec = health[start];
      let up = isFresh(rec, now) && UP_STATES.includes(rec.state);
      if (!isFresh(rec, now)) {
        const r = await runCheck(start, Math.max(MIN_CHECK_MS, Math.min(START_CHECK_MS, remaining())));
        up = UP_STATES.includes(r.state) || (r.timedOut && validRecord(rec) && UP_STATES.includes(rec.state));
      }
      if (up) return picked(start);
    }

    // One parallel batch of the next 3 candidates (§4.8 step 4, §7.3 "≤3 parallel checks"), then null: volunteer
    // mirrors see at most 1 + 3 home-page checks per pick. Candidates whose fresh record says down or degraded are
    // passed over without traffic and do not take one of the 3 places.
    const batch = [];
    for (const origin of origins) {
      if (batch.length >= PICK_BATCH || remaining() <= MIN_CHECK_MS) break;
      if (origin === start || excluded.has(origin)) continue;
      const rec = health[origin];
      if (isFresh(rec)) {
        if (UP_STATES.includes(rec.state)) batch.push({ origin, check: Promise.resolve({ state: rec.state }) });
        continue;
      }
      batch.push({ origin, check: runCheck(origin, Math.max(MIN_CHECK_MS, remaining())) });
    }
    for (const { origin, check } of batch) {
      const r = await check;
      if (UP_STATES.includes(r.state)) return picked(origin);
    }
    return null;
  } catch {
    return null;
  }
}
