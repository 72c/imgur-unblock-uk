// lib/settings.js — settings schema, migration/validation, persistence and the per-device pause
// (SPEC §4.1.1, §4.1.2, §4.7.5). `api` is only touched inside the async I/O functions.

import { api } from './api.js';

export const SETTINGS_VERSION = 1;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export const DEFAULT_SETTINGS = deepFreeze({
  v: 1,
  mode: 'auto',               // 'auto' | 'always' | 'ownproxy' | 'off'
  lastMode: 'auto',           // mode restored when the main toggle turns 'off' -> on
  disabledSites: [],          // hostnames, lowercase punycode, no leading 'www.'; max 100 entries of ≤ 100 chars
  backends: {
    disabled: [],             // ids of built-in backends the user switched off
    allowRelay: true,         // group 'relay' (imgup.uk): image fallback, video, album listing
    allowCommunity: false,    // group 'community' (Misskey volunteer media proxies)
    preferSeekable: false,    // with allowCommunity: Range-capable relays before imgup in the video chain
    custom: []                // max 3: { id, label, template, kinds, enabled }
  },
  pages: {
    instance: 'https://r.opnxng.com', // preferred rimgo origin (must be https origin)
    autoSwitch: true,                 // switch to the next healthy instance when the preferred one is down
    preferNoDataCollection: true,     // skip instances whose list note says "Data collected"
    customInstances: [],              // https origins added by the user; max 10
    singlePosts: 'viewer',            // 'viewer' | 'rimgo'  (single-image/video posts)
    albums: 'rimgo'                   // 'rimgo' | 'builtin' (top-level album/gallery-album pages)
  },
  embeds: { replace: true },          // rule 200 + content-script blockquote/video replacement
  ui: { badge: 'count' },             // 'count' | 'none'
  proxy: { scheme: 'http', host: '', port: 0, hasAuth: false, rememberCreds: false },
  debug: false                        // enables ibx:debugSetCanary (tests only); hidden in UI
});

// ---- Schema constants (extra exports, for UI and validation reuse) --------------------------------

export const MODES = Object.freeze(['auto', 'always', 'ownproxy', 'off']);
export const LAST_MODES = Object.freeze(['auto', 'always', 'ownproxy']);
export const PROXY_SCHEMES = Object.freeze(['http', 'https', 'socks5', 'socks4']);
export const CUSTOM_RELAY_IDS = Object.freeze(['custom-1', 'custom-2', 'custom-3']);
/** HOST_OK from §4.7.5: DNS name, dotted IPv4 or bracketed IPv6. */
export const HOST_OK = /^(?:[A-Za-z0-9-]{1,63}\.)*[A-Za-z0-9-]{1,63}$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9A-Fa-f:]+\]$/;
export const SETTINGS_MAX_BYTES = 8000;
export const TOO_LARGE_MESSAGE = 'Too many entries: remove some disabled sites, custom relays or mirrors';

const SITE_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const BACKEND_ID_RE = /^[a-z0-9-]{1,40}$/;
const MAX_SITES = 100;
const MAX_SITE_LEN = 100;
const MAX_DISABLED_BACKENDS = 20;
const MAX_CUSTOM_RELAYS = 3;
const MAX_CUSTOM_INSTANCES = 10;
const MAX_HOST_LEN = 253;
const MAX_LABEL = 40;
const MAX_PAUSE_MS = 7 * 24 * 60 * 60 * 1000;
const KINDS = ['image', 'video'];

const KEYS = {
  root: ['v', 'mode', 'lastMode', 'disabledSites', 'backends', 'pages', 'embeds', 'ui', 'proxy', 'debug'],
  backends: ['disabled', 'allowRelay', 'allowCommunity', 'preferSeekable', 'custom'],
  custom: ['id', 'label', 'template', 'kinds', 'enabled'],
  pages: ['instance', 'autoSwitch', 'preferNoDataCollection', 'customInstances', 'singlePosts', 'albums'],
  embeds: ['replace'],
  ui: ['badge'],
  proxy: ['scheme', 'host', 'port', 'hasAuth', 'rememberCreds']
};
const ENUMS = {
  singlePosts: ['viewer', 'rimgo'],
  albums: ['rimgo', 'builtin'],
  badge: ['count', 'none']
};

// ---- Small helpers ---------------------------------------------------------------------------------

function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function pickEnum(v, allowed, fallback) {
  return allowed.includes(v) ? v : fallback;
}

function pickBool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

/** Strips one leading 'www.' as long as a dotted name remains ('www.com' stays as is). */
function stripWww(host) {
  return host.startsWith('www.') && host.indexOf('.', 4) !== -1 ? host.slice(4) : host;
}

/** True for localhost names, IPv4 literals and IPv6 literals (hostname as produced by the URL parser). */
export function isIpOrLocalHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.startsWith('[') || h.includes(':')) return true;
  return false;
}

/**
 * Normalizes a rimgo instance address to its https origin (§4.1.1): it must parse as https:, have no
 * path, query, hash or credentials, and its host must not be an IP literal or localhost. Else null.
 */
export function normalizeOrigin(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s || s.length > 300) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (u.pathname !== '/' || u.search || u.hash) return null;
  if (isIpOrLocalHost(u.hostname)) return null;
  return u.origin;
}

// ---- Validators (§4.7.5) ---------------------------------------------------------------------------

/** Custom relay template rules (§4.7.5). dnrSafe = the template uses {url}. */
export function validateRelayTemplate(t) {
  const fail = error => ({ ok: false, dnrSafe: false, error });
  if (typeof t !== 'string' || t.length < 12 || t.length > 300) return fail('The template must be 12 to 300 characters long.');
  if (!t.startsWith('https://')) return fail('The template must start with https://');
  if (count(t, '{url}') + count(t, '{enc}') !== 1) return fail('The template must contain {url} or {enc} exactly once.');
  if (/[\\#\s"]/.test(t)) return fail('The template must not contain spaces, backslashes, # or double quotes.');
  let u;
  try {
    u = new URL(t.replace(/\{url\}|\{enc\}/, 'https%3A%2F%2Fi.imgur.com%2Fx.jpg'));
  } catch {
    return fail('The template is not a valid web address.');
  }
  if (isIpOrLocalHost(u.hostname)) return fail('The relay must use a public host name, not an IP address or localhost.');
  return { ok: true, dnrSafe: t.includes('{url}') };
}

/**
 * A valid relay template in the form the browser actually requests (the WHATWG URL serialisation, with the
 * placeholder kept): 'https://Relay.example.com:443?url={url}' → 'https://relay.example.com/?url={url}'. Header-fixup
 * rules, csConfig.backendPrefixes and bounce detection match the text before the placeholder against real request
 * URLs, so they must be built from this form. Anything that cannot be canonicalised is returned unchanged.
 */
export function canonicalRelayTemplate(t) {
  if (!validateRelayTemplate(t).ok) return t;
  const placeholder = t.includes('{url}') ? '{url}' : '{enc}';
  let marker = 'ibxrelaytemplateplaceholder'; // letters only: the URL parser never escapes or rewrites it
  while (t.includes(marker)) marker += 'x';
  let href;
  try {
    href = new URL(t.replace(placeholder, marker)).href;
  } catch {
    return t;
  }
  const i = href.indexOf(marker);
  if (i < 0 || href.indexOf(marker, i + marker.length) >= 0) return t;
  const out = href.slice(0, i) + placeholder + href.slice(i + marker.length);
  return validateRelayTemplate(out).ok ? out : t;
}

/** Own-proxy form rules (§4.7.5). family is 'chromium' or 'firefox'. */
export function validateProxyConfig(cfg, family) {
  if (!isObj(cfg)) return { ok: false, error: 'Enter the proxy details.' };
  if (!PROXY_SCHEMES.includes(cfg.scheme)) return { ok: false, error: 'Choose a proxy type: HTTP, HTTPS, SOCKS5 or SOCKS4.' };
  if (typeof cfg.host !== 'string' || cfg.host.length > MAX_HOST_LEN || !HOST_OK.test(cfg.host)) {
    return { ok: false, error: 'Enter a valid proxy host name or IP address.' };
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) return { ok: false, error: 'Enter a port from 1 to 65535.' };
  if (family === 'chromium' && (cfg.scheme === 'socks5' || cfg.scheme === 'socks4') && cfg.hasAuth === true) {
    return { ok: false, error: 'Chrome/Edge cannot log in to SOCKS proxies' };
  }
  return { ok: true };
}

/** 'https://www.Reddit.com/r/x' | 'www.reddit.com' → 'reddit.com'; invalid or > 100 chars → null. */
export function normalizeSite(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s || s.length > 2048) return null;
  let host;
  try {
    if (/^[a-z][a-z0-9+.-]{0,30}:\/\//i.test(s)) {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      host = u.hostname;
    } else {
      host = new URL('http://' + s).hostname;
    }
  } catch {
    return null;
  }
  host = stripWww(host.toLowerCase().replace(/\.$/, ''));
  if (!host || host.length > MAX_SITE_LEN || !SITE_RE.test(host)) return null;
  return host;
}

/** Hostname minus a leading 'www.' (lowercase). */
export function effectiveSiteKey(hostname) {
  if (typeof hostname !== 'string') return '';
  return stripWww(hostname.trim().toLowerCase().replace(/\.$/, ''));
}

/** Exact or subdomain match of hostname against the disabled-site list. */
export function isSiteDisabled(hostname, disabledSites) {
  if (typeof hostname !== 'string' || !Array.isArray(disabledSites) || disabledSites.length === 0) return false;
  const h = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  return disabledSites.some(entry => {
    if (typeof entry !== 'string' || !entry) return false;
    const s = entry.toLowerCase();
    return h === s || h.endsWith('.' + s);
  });
}

// ---- migrate ---------------------------------------------------------------------------------------

function isValidSite(s) {
  return typeof s === 'string' && s.length <= MAX_SITE_LEN && SITE_RE.test(s);
}

/** Invalid entries are dropped (never repaired); a leading 'www.' is stripped; duplicates removed; ≤ 100. */
function migrateSites(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isValidSite(item)) continue;
    const s = stripWww(item);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_SITES) break;
  }
  return out;
}

function migrateIdList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const id of list) {
    if (typeof id === 'string' && BACKEND_ID_RE.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_DISABLED_BACKENDS) break;
  }
  return out;
}

/**
 * Field errors of one custom relay entry (ignoring unknown keys and duplicate ids): [[field, msg], …].
 * Shared by validateSettings (which reports them) and migrate (which drops any entry that has one).
 */
function customRelayErrors(c) {
  const errors = [];
  if (!CUSTOM_RELAY_IDS.includes(c.id)) errors.push(['id', 'Must be one of: ' + CUSTOM_RELAY_IDS.join(', ') + '.']);
  if (typeof c.label !== 'string' || c.label.length > MAX_LABEL || c.label.trim().length < 1) {
    errors.push(['label', 'The name must be 1 to ' + MAX_LABEL + ' characters.']);
  }
  const t = validateRelayTemplate(c.template);
  if (!t.ok) errors.push(['template', t.error]);
  if (!Array.isArray(c.kinds) || c.kinds.length === 0 || c.kinds.some(k => !KINDS.includes(k)) || new Set(c.kinds).size !== c.kinds.length) {
    errors.push(['kinds', 'Choose images, videos or both.']);
  }
  if (typeof c.enabled !== 'boolean') errors.push(['enabled', 'Must be true or false.']);
  return errors;
}

/** Only fully valid entries survive (unknown keys inside an entry are dropped); unique ids; ≤ 3; canonical templates. */
function migrateCustomRelays(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const ids = new Set();
  for (const c of list) {
    if (!isObj(c) || ids.has(c.id) || customRelayErrors(c).length > 0) continue;
    ids.add(c.id);
    out.push({ id: c.id, label: c.label, template: canonicalRelayTemplate(c.template), kinds: [...c.kinds], enabled: c.enabled });
    if (out.length >= MAX_CUSTOM_RELAYS) break;
  }
  return out;
}

function migrateInstances(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const o = normalizeOrigin(item);
    if (o && !out.includes(o)) out.push(o);
    if (out.length >= MAX_CUSTOM_INSTANCES) break;
  }
  return out;
}

function isValidProxyHost(host) {
  return typeof host === 'string' && (host === '' || (host.length <= MAX_HOST_LEN && HOST_OK.test(host)));
}

/**
 * → a complete, valid settings object: fills defaults, drops unknown keys and coerces invalid values to
 * their defaults (invalid list entries are dropped). Always returns a fresh, mutable object.
 */
export function migrate(raw) {
  const r = isObj(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;
  const b = isObj(r.backends) ? r.backends : {};
  const p = isObj(r.pages) ? r.pages : {};
  const e = isObj(r.embeds) ? r.embeds : {};
  const u = isObj(r.ui) ? r.ui : {};
  const x = isObj(r.proxy) ? r.proxy : {};
  return {
    v: SETTINGS_VERSION,
    mode: pickEnum(r.mode, MODES, d.mode),
    lastMode: pickEnum(r.lastMode, LAST_MODES, d.lastMode),
    disabledSites: migrateSites(r.disabledSites),
    backends: {
      disabled: migrateIdList(b.disabled),
      allowRelay: pickBool(b.allowRelay, d.backends.allowRelay),
      allowCommunity: pickBool(b.allowCommunity, d.backends.allowCommunity),
      preferSeekable: pickBool(b.preferSeekable, d.backends.preferSeekable),
      custom: migrateCustomRelays(b.custom)
    },
    pages: {
      instance: normalizeOrigin(p.instance) ?? d.pages.instance,
      autoSwitch: pickBool(p.autoSwitch, d.pages.autoSwitch),
      preferNoDataCollection: pickBool(p.preferNoDataCollection, d.pages.preferNoDataCollection),
      customInstances: migrateInstances(p.customInstances),
      singlePosts: pickEnum(p.singlePosts, ENUMS.singlePosts, d.pages.singlePosts),
      albums: pickEnum(p.albums, ENUMS.albums, d.pages.albums)
    },
    embeds: { replace: pickBool(e.replace, d.embeds.replace) },
    ui: { badge: pickEnum(u.badge, ENUMS.badge, d.ui.badge) },
    proxy: {
      scheme: pickEnum(x.scheme, PROXY_SCHEMES, d.proxy.scheme),
      host: isValidProxyHost(x.host) ? x.host : d.proxy.host,
      port: Number.isInteger(x.port) && x.port >= 0 && x.port <= 65535 ? x.port : d.proxy.port,
      hasAuth: pickBool(x.hasAuth, d.proxy.hasAuth),
      rememberCreds: pickBool(x.rememberCreds, d.proxy.rememberCreds)
    },
    debug: pickBool(r.debug, d.debug)
  };
}

// ---- validateSettings ------------------------------------------------------------------------------

/** Strict structural validation (no coercion). → { ok, errors:[{path, msg}] } */
export function validateSettings(s) {
  const errors = [];
  const err = (path, msg) => errors.push({ path, msg });
  if (!isObj(s)) {
    err('', 'Settings must be an object.');
    return { ok: false, errors };
  }
  const unknownKeys = (obj, allowed, prefix) => {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) err(prefix + k, 'Unknown setting.');
  };
  const bool = (v, path) => {
    if (typeof v !== 'boolean') err(path, 'Must be true or false.');
  };
  const oneOf = (v, allowed, path) => {
    if (!allowed.includes(v)) err(path, 'Must be one of: ' + allowed.join(', ') + '.');
  };
  const section = (v, path, keys) => {
    if (!isObj(v)) {
      err(path, 'Must be an object.');
      return null;
    }
    unknownKeys(v, keys, path + '.');
    return v;
  };

  unknownKeys(s, KEYS.root, '');
  if (s.v !== SETTINGS_VERSION) err('v', 'Must be ' + SETTINGS_VERSION + '.');
  oneOf(s.mode, MODES, 'mode');
  oneOf(s.lastMode, LAST_MODES, 'lastMode');

  if (!Array.isArray(s.disabledSites)) {
    err('disabledSites', 'Must be a list.');
  } else {
    if (s.disabledSites.length > MAX_SITES) err('disabledSites', 'At most ' + MAX_SITES + ' sites can be switched off.');
    s.disabledSites.forEach((site, i) => {
      if (!isValidSite(site)) err(`disabledSites[${i}]`, 'Not a valid site name (lowercase host name, at most ' + MAX_SITE_LEN + ' characters).');
    });
  }

  const b = section(s.backends, 'backends', KEYS.backends);
  if (b) {
    if (!Array.isArray(b.disabled) || b.disabled.length > MAX_DISABLED_BACKENDS || b.disabled.some(id => typeof id !== 'string' || !BACKEND_ID_RE.test(id))) {
      err('backends.disabled', 'Must be a list of backend ids.');
    }
    bool(b.allowRelay, 'backends.allowRelay');
    bool(b.allowCommunity, 'backends.allowCommunity');
    bool(b.preferSeekable, 'backends.preferSeekable');
    if (!Array.isArray(b.custom)) {
      err('backends.custom', 'Must be a list.');
    } else {
      if (b.custom.length > MAX_CUSTOM_RELAYS) err('backends.custom', 'At most ' + MAX_CUSTOM_RELAYS + ' custom relays.');
      const seen = new Set();
      b.custom.forEach((c, i) => {
        const path = `backends.custom[${i}]`;
        if (!isObj(c)) {
          err(path, 'Must be an object.');
          return;
        }
        unknownKeys(c, KEYS.custom, path + '.');
        for (const [field, msg] of customRelayErrors(c)) err(`${path}.${field}`, msg);
        if (CUSTOM_RELAY_IDS.includes(c.id)) {
          if (seen.has(c.id)) err(path + '.id', 'Duplicate custom relay id.');
          seen.add(c.id);
        }
      });
    }
  }

  const p = section(s.pages, 'pages', KEYS.pages);
  if (p) {
    if (!normalizeOrigin(p.instance)) err('pages.instance', 'Must be an https:// address with no path, and not an IP address or localhost.');
    bool(p.autoSwitch, 'pages.autoSwitch');
    bool(p.preferNoDataCollection, 'pages.preferNoDataCollection');
    if (!Array.isArray(p.customInstances)) {
      err('pages.customInstances', 'Must be a list.');
    } else {
      if (p.customInstances.length > MAX_CUSTOM_INSTANCES) err('pages.customInstances', 'At most ' + MAX_CUSTOM_INSTANCES + ' custom mirrors.');
      p.customInstances.forEach((o, i) => {
        if (!normalizeOrigin(o)) err(`pages.customInstances[${i}]`, 'Must be an https:// address with no path, and not an IP address or localhost.');
      });
    }
    oneOf(p.singlePosts, ENUMS.singlePosts, 'pages.singlePosts');
    oneOf(p.albums, ENUMS.albums, 'pages.albums');
  }

  const e = section(s.embeds, 'embeds', KEYS.embeds);
  if (e) bool(e.replace, 'embeds.replace');
  const u = section(s.ui, 'ui', KEYS.ui);
  if (u) oneOf(u.badge, ENUMS.badge, 'ui.badge');

  const x = section(s.proxy, 'proxy', KEYS.proxy);
  if (x) {
    oneOf(x.scheme, PROXY_SCHEMES, 'proxy.scheme');
    if (!isValidProxyHost(x.host)) {
      err('proxy.host', 'Enter a valid proxy host name or IP address.');
    }
    if (!Number.isInteger(x.port) || x.port < 0 || x.port > 65535) err('proxy.port', 'Enter a port from 1 to 65535.');
    bool(x.hasAuth, 'proxy.hasAuth');
    bool(x.rememberCreds, 'proxy.rememberCreds');
  }

  bool(s.debug, 'debug');
  return { ok: errors.length === 0, errors };
}

// ---- Persistence -----------------------------------------------------------------------------------

function deepMerge(base, patch) {
  const out = isObj(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}

/** storage.sync 'settings' → migrate(). Never throws (defaults on error or outside the extension). */
export async function getSettings() {
  try {
    const got = await api.storage.sync.get('settings');
    return migrate(got?.settings);
  } catch {
    return migrate(undefined);
  }
}

let saveChain = Promise.resolve();

/**
 * Deep-merges `patch` into the stored settings (arrays are replaced), validates, size-checks and writes.
 * Throws Error(msg) when the result is invalid or too large, or when storage fails. Returns the new settings.
 * Saves from one context are serialized so concurrent patches do not overwrite each other.
 */
export async function saveSettings(patch) {
  const run = saveChain.then(() => saveNow(patch));
  saveChain = run.catch(() => {});
  return run;
}

async function saveNow(patch) {
  if (!isObj(patch)) throw new Error('Invalid settings change.');
  const sync = api?.storage?.sync;
  if (!sync || typeof sync.get !== 'function') throw new Error('Extension storage is unavailable.');
  // Read strictly: merging into defaults after a failed read would overwrite the user's real settings.
  const got = await sync.get('settings');
  const merged = deepMerge(migrate(got?.settings), patch);
  const { ok, errors } = validateSettings(merged);
  if (!ok) {
    const first = errors[0];
    const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
    const e = new Error(`Invalid setting ${first.path || '(root)'}: ${first.msg}${more}`);
    e.errors = errors;
    throw e;
  }
  const next = migrate(merged);
  if (new TextEncoder().encode('settings' + JSON.stringify(next)).length > SETTINGS_MAX_BYTES) throw new Error(TOO_LARGE_MESSAGE);
  await sync.set({ settings: next });
  return next;
}

/** storage.onChanged ('sync', 'settings') → cb(migrated new settings). Returns an unsubscribe function. */
export function onSettingsChanged(cb) {
  const ev = api?.storage?.onChanged;
  if (typeof cb !== 'function' || !ev || typeof ev.addListener !== 'function') return () => {};
  const listener = (changes, area) => {
    if (area !== 'sync' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'settings')) return;
    cb(migrate(changes.settings?.newValue));
  };
  try {
    ev.addListener(listener);
  } catch {
    return () => {}; // extension context invalidated
  }
  return () => {
    try {
      ev.removeListener(listener);
    } catch {
      /* context gone */
    }
  };
}

// ---- Pause (storage.local 'pause', per device; §4.1.2) ---------------------------------------------

function pauseValue(record) {
  const until = isObj(record) ? record.until : undefined;
  return until === -1 || (Number.isSafeInteger(until) && until >= 0) ? until : 0;
}

/** storage.local 'pause'.until → 0 (not paused), -1 (until restart) or epoch ms. Never throws. */
export async function getPause() {
  try {
    const got = await api.storage.local.get('pause');
    return pauseValue(got?.pause);
  } catch {
    return 0;
  }
}

/** until ∈ {0, -1} or an integer epoch ms in (now, now + 7 d]. Throws on invalid input or storage failure. */
export async function setPause(until) {
  const now = Date.now();
  const valid = until === 0 || until === -1 || (Number.isSafeInteger(until) && until > now && until <= now + MAX_PAUSE_MS);
  if (!valid) throw new Error('Invalid pause: use 0, -1 or a time within the next 7 days.');
  const local = api?.storage?.local;
  if (!local || typeof local.set !== 'function') throw new Error('Extension storage is unavailable.');
  await local.set({ pause: { until: until === 0 ? 0 : until } });
}

/** storage.onChanged ('local', 'pause') → cb(until). Returns an unsubscribe function. */
export function onPauseChanged(cb) {
  const ev = api?.storage?.onChanged;
  if (typeof cb !== 'function' || !ev || typeof ev.addListener !== 'function') return () => {};
  const listener = (changes, area) => {
    if (area !== 'local' || !changes || !Object.prototype.hasOwnProperty.call(changes, 'pause')) return;
    cb(pauseValue(changes.pause?.newValue));
  };
  try {
    ev.addListener(listener);
  } catch {
    return () => {}; // extension context invalidated
  }
  return () => {
    try {
      ev.removeListener(listener);
    } catch {
      /* context gone */
    }
  };
}
