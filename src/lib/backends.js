// lib/backends.js — backend registry, eligibility, chains, head selection and DNR helpers (SPEC §4.5, §4.6, §4.7.3).
// Pure module: no `api`, no DOM. Importable in Node 24.
//
// A `breakers` argument is always the DERIVED view built by background/breaker.js breakersView(): a stored
// 'open' record whose cooldown elapsed reads 'half-open', and only `.state === 'open'` excludes a backend.

import { DEFAULT_SETTINGS, CUSTOM_RELAY_IDS, validateRelayTemplate, canonicalRelayTemplate } from './settings.js';

/** @typedef {{ id:string, label:string, operator:string, group:'core'|'relay'|'community'|'archive'|'custom',
 *   kinds:('image'|'video')[], template:string, dnrSafe:boolean, range:boolean, cors:boolean,
 *   exact:boolean, maxBytes:number|null, homepage:string, privacy:string, enabled?:boolean }} Backend */

const def = b => Object.freeze({ ...b, kinds: Object.freeze([...b.kinds]) });

const PRIVACY_DDG = 'DuckDuckGo sees the addresses of the imgur images you load and your IP address.';
const PRIVACY_IMGUP = 'imgup.uk sees which imgur images, videos and albums you open, and your IP address.';
const PRIVACY_COMMUNITY = 'A volunteer-run server sees the addresses of the imgur media you load and your IP address.';
const PRIVACY_ARCHIVE = 'The Internet Archive sees which archived imgur file you request and your IP address.';
const PRIVACY_CUSTOM = 'Your custom relay sees the addresses of the imgur media you load and your IP address.';

/** The 8 built-in backends, in §4.6 table order. */
export const BACKENDS = Object.freeze([
  def({ id: 'ddg-proxy', label: 'DuckDuckGo image proxy', operator: 'DuckDuckGo', group: 'core', kinds: ['image'],
    template: 'https://proxy.duckduckgo.com/iu/?u={url}', dnrSafe: true, range: false, cors: false, exact: true,
    maxBytes: 10485760, homepage: 'https://duckduckgo.com', privacy: PRIVACY_DDG }),
  def({ id: 'ddg-ext', label: 'DuckDuckGo image proxy (alt host)', operator: 'DuckDuckGo', group: 'core', kinds: ['image'],
    template: 'https://external-content.duckduckgo.com/iu/?u={url}', dnrSafe: true, range: false, cors: false, exact: true,
    maxBytes: 10485760, homepage: 'https://duckduckgo.com', privacy: PRIVACY_DDG }),
  def({ id: 'imgup', label: 'imgup.uk relay', operator: 'imgup.uk', group: 'relay', kinds: ['image', 'video'],
    template: 'https://imgup.uk/proxy/?url={url}', dnrSafe: true, range: false, cors: true, exact: true,
    maxBytes: null, homepage: 'https://imgup.uk', privacy: PRIVACY_IMGUP }),
  def({ id: 'jiskey', label: 'jiskey.dev media proxy (Misskey, volunteer)', operator: 'jiskey.dev (volunteer)', group: 'community', kinds: ['image', 'video'],
    template: 'https://media-proxy.jiskey.dev/?url={url}', dnrSafe: true, range: true, cors: true, exact: true,
    maxBytes: null, homepage: 'https://jiskey.dev', privacy: PRIVACY_COMMUNITY }),
  def({ id: 'pari', label: 'pari.network media proxy (volunteer)', operator: 'pari.network (volunteer)', group: 'community', kinds: ['image', 'video'],
    template: 'https://resp.pari.network/image.webp?url={url}', dnrSafe: true, range: true, cors: true, exact: false,
    maxBytes: null, homepage: 'https://pari.network', privacy: PRIVACY_COMMUNITY }),
  def({ id: 'nekonet', label: 'nekonet media proxy (volunteer)', operator: 'nekonet.cyou (volunteer)', group: 'community', kinds: ['image', 'video'],
    template: 'https://proxy.nekonet.cyou/image.webp?url={url}', dnrSafe: true, range: true, cors: true, exact: false,
    maxBytes: null, homepage: 'https://nekonet.cyou', privacy: PRIVACY_COMMUNITY }),
  def({ id: 'misskey-online', label: 'misskey.online media proxy (volunteer)', operator: 'misskey.online (volunteer)', group: 'community', kinds: ['image', 'video'],
    template: 'https://proxy.misskey.online/image.webp?url={url}', dnrSafe: true, range: false, cors: true, exact: true,
    maxBytes: null, homepage: 'https://misskey.online', privacy: PRIVACY_COMMUNITY }),
  def({ id: 'wayback', label: 'Internet Archive (archived copies)', operator: 'Internet Archive', group: 'archive', kinds: ['image', 'video'],
    template: 'https://web.archive.org/web/2id_/{url}', dnrSafe: false, range: true, cors: false, exact: true,
    maxBytes: null, homepage: 'https://web.archive.org', privacy: PRIVACY_ARCHIVE })
]);

const BUILTIN_BY_ID = new Map(BACKENDS.map(b => [b.id, b]));
const IMAGE_ORDER = ['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'misskey-online', 'pari', 'nekonet'];
const VIDEO_ORDER_SEEKABLE = ['jiskey', 'pari', 'nekonet', 'imgup', 'misskey-online'];
const VIDEO_ORDER_DEFAULT = ['imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online'];
const DNR_SUBSTITUTION = Object.freeze({ image: 'https://i.imgur.com/\\1.jpg\\2', video: 'https://i.imgur.com/\\1.mp4' });
const PLACEHOLDER_RE = /\{url\}|\{enc\}/;

function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

/** The backend part of settings with defaults for anything missing or malformed. */
function backendSettings(settings) {
  const b = isObj(settings?.backends) ? settings.backends : {};
  const d = DEFAULT_SETTINGS.backends;
  return {
    disabled: Array.isArray(b.disabled) ? b.disabled : [],
    allowRelay: typeof b.allowRelay === 'boolean' ? b.allowRelay : d.allowRelay,
    allowCommunity: typeof b.allowCommunity === 'boolean' ? b.allowCommunity : d.allowCommunity,
    preferSeekable: typeof b.preferSeekable === 'boolean' ? b.preferSeekable : d.preferSeekable,
    custom: Array.isArray(b.custom) ? b.custom : []
  };
}

function templateOrigin(template) {
  try {
    return new URL(template.replace(PLACEHOLDER_RE, 'x')).origin;
  } catch {
    return '';
  }
}

/** Custom relays from settings as Backend objects (invalid entries are skipped; never more than 3). */
function customBackends(settings) {
  const out = [];
  const seen = new Set();
  for (const c of backendSettings(settings).custom) {
    if (!isObj(c) || !CUSTOM_RELAY_IDS.includes(c.id) || seen.has(c.id)) continue;
    const check = validateRelayTemplate(c.template);
    if (!check.ok) continue;
    // The form the browser requests: fixupRegexFor and template prefixes must match real request URLs.
    const template = canonicalRelayTemplate(c.template);
    const kinds = ['image', 'video'].filter(k => Array.isArray(c.kinds) && c.kinds.includes(k));
    if (kinds.length === 0) continue;
    seen.add(c.id);
    const label = typeof c.label === 'string' && c.label.trim() ? c.label.trim().slice(0, 40) : 'Custom relay ' + c.id.slice(-1);
    out.push(Object.freeze({
      id: c.id, label, operator: 'custom', group: 'custom', kinds: Object.freeze(kinds), template,
      dnrSafe: check.dnrSafe, range: false, cors: false, exact: true, maxBytes: null,
      homepage: templateOrigin(template), privacy: PRIVACY_CUSTOM, enabled: c.enabled === true
    }));
    if (out.length >= CUSTOM_RELAY_IDS.length) break;
  }
  return out;
}

/** [...customs, ...BACKENDS] */
export function allBackends(settings) {
  return [...customBackends(settings), ...BACKENDS];
}

/** Backend|null */
export function getBackend(id, settings) {
  if (typeof id !== 'string') return null;
  return allBackends(settings).find(b => b.id === id) ?? null;
}

/** §4.6 eligibility: kind supported, not archive, not switched off, and its group allowed. */
export function isEligible(backend, settings, kind) {
  if (!backend || typeof backend !== 'object') return false;
  if (!Array.isArray(backend.kinds) || !backend.kinds.includes(kind)) return false;
  if (backend.group === 'archive') return false;
  const bs = backendSettings(settings);
  if (bs.disabled.includes(backend.id)) return false;
  switch (backend.group) {
    case 'core': return true;
    case 'relay': return bs.allowRelay === true;
    case 'community': return bs.allowCommunity === true;
    case 'custom': return backend.enabled === true;
    default: return false;
  }
}

/** Ordered eligible chain for 'image' or 'video' (§4.6). */
export function chainFor(kind, settings) {
  if (kind !== 'image' && kind !== 'video') return [];
  const bs = backendSettings(settings);
  const order = kind === 'image' ? IMAGE_ORDER : (bs.preferSeekable && bs.allowCommunity ? VIDEO_ORDER_SEEKABLE : VIDEO_ORDER_DEFAULT);
  const customs = customBackends(settings).filter(b => b.kinds.includes(kind));
  return [...customs, ...order.map(id => BUILTIN_BY_ID.get(id))].filter(b => isEligible(b, settings, kind));
}

function stateOf(breakers, id) {
  return breakers && typeof breakers === 'object' ? breakers[id]?.state : undefined;
}

/**
 * DNR head: the first dnrSafe backend of the chain whose breaker is not 'open'; when every dnrSafe backend
 * is open, the one with the oldest openedAt; null when the chain has no dnrSafe backend.
 */
export function selectHead(kind, settings, breakers) {
  const candidates = chainFor(kind, settings).filter(b => b.dnrSafe);
  if (candidates.length === 0) return null;
  const notOpen = candidates.find(b => stateOf(breakers, b.id) !== 'open');
  if (notOpen) return notOpen;
  const openedAt = b => {
    const at = breakers?.[b.id]?.openedAt;
    return Number.isFinite(at) ? at : 0;
  };
  let head = candidates[0];
  for (const b of candidates) if (openedAt(b) < openedAt(head)) head = b;
  return head;
}

/** Next backend to try for one item (§4.7.3). Backend|null */
export function nextBackend({ kind, settings, tried = [], breakers = {}, memoId = null, tooLarge = false } = {}) {
  const skip = Array.isArray(tried) ? tried : [];
  const candidates = chainFor(kind, settings).filter(b =>
    !skip.includes(b.id) && stateOf(breakers, b.id) !== 'open' && !(tooLarge && b.maxBytes != null));
  if (memoId != null) {
    const memo = candidates.find(b => b.id === memoId);
    if (memo) return memo;
  }
  return candidates[0] ?? null;
}

/** Replaces {url} with the URL as is, or {enc} with encodeURIComponent(URL), in one pass. */
export function buildBackendUrl(backend, canonicalOrOriginal) {
  const template = typeof backend === 'string' ? backend : backend?.template;
  if (typeof template !== 'string') return null;
  const raw = String(canonicalOrOriginal ?? '');
  return template.replace(/\{url\}|\{enc\}/g, m => (m === '{url}' ? raw : encodeURIComponent(raw)));
}

/** DNR regexSubstitution for a dnrSafe backend: the template with {url} → §4.5 substitution; else null. */
export function dnrSubstitution(backend, kind) {
  if (!backend || backend.dnrSafe !== true || typeof backend.template !== 'string') return null;
  const sub = DNR_SUBSTITUTION[kind];
  if (!sub || !backend.template.includes('{url}')) return null;
  return backend.template.replace(/\{url\}/g, () => sub);
}

/** Template text before {url}/{enc} (the "template prefix" used by csConfig.backendPrefixes); null if none. */
export function templatePrefix(backendOrTemplate) {
  const t = typeof backendOrTemplate === 'string' ? backendOrTemplate : backendOrTemplate?.template;
  if (typeof t !== 'string') return null;
  const m = PLACEHOLDER_RE.exec(t);
  return m ? t.slice(0, m.index) : null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Header-fixup regex for a backend's URLs that carry an imgur URL (§4.5 rules 400+/420+); null for archive.
 * fixupRegexFor(ddg-proxy) === '^https://proxy\\.duckduckgo\\.com/iu/\\?u=https://i\\.imgur\\.com/'
 */
export function fixupRegexFor(backend) {
  if (!backend || backend.group === 'archive' || typeof backend.template !== 'string') return null;
  const m = PLACEHOLDER_RE.exec(backend.template);
  if (!m) return null;
  const tail = m[0] === '{url}' ? 'https://i\\.imgur\\.com/' : 'https%3A%2F%2Fi\\.imgur\\.com%2F';
  return '^' + escapeRe(backend.template.slice(0, m.index)) + tail;
}

/** The backend whose template prefix the URL starts with (longest prefix wins), else null. */
export function backendForUrl(url, settings) {
  const s = url instanceof URL ? url.href : url;
  if (typeof s !== 'string' || !s) return null;
  let best = null;
  let bestLen = 0;
  for (const b of allBackends(settings)) {
    const prefix = templatePrefix(b);
    if (prefix && prefix.length > bestLen && s.startsWith(prefix)) {
      best = b;
      bestLen = prefix.length;
    }
  }
  return best;
}

/** True iff the template contains '{url}' (and not '{enc}'). */
export function wouldBeDnrSafe(template) {
  return typeof template === 'string' && template.includes('{url}') && !template.includes('{enc}');
}
