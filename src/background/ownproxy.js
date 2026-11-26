// Own-proxy controller (SPEC §5 M2 "ownproxy.js"): routes only imgur through the user's proxy.
// Chromium: PAC via proxy.settings (+ webRequest.onAuthRequired asyncBlocking). Firefox: proxy.onRequest
// (+ onAuthRequired blocking for HTTP proxies; SOCKS5 credentials travel in the proxy info).

import { api, family } from '../lib/api.js';
import { validateProxyConfig, getPause } from '../lib/settings.js';
import { internalFetch } from '../lib/net.js';
import { loadRememberedCreds } from '../lib/secrets.js';
import { computeEffective } from './rules.js';
import { canaryFetch, runCanary, CANARY_URL } from './canary.js';
import { mem, whenReady, currentSettings, applyState, persistRt, log, errText } from './state.js';

const IMGUR_URL_FILTER = ['*://*.imgur.com/*', '*://*.imgur.io/*'];
// Same as HOST_OK in §4.7.5; re-checked here because the PAC is code.
const HOST_OK = /^(?:[A-Za-z0-9-]{1,63}\.)*[A-Za-z0-9-]{1,63}$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9A-Fa-f:]+\]$/;
const PAC_KEYWORD = Object.freeze({ http: 'PROXY', https: 'HTTPS', socks5: 'SOCKS5', socks4: 'SOCKS' });
const TEST_TIMEOUT_MS = 12000;
const PROXY_SETTLE_MS = 250;
const PRIME_MIN_GAP_MS = 10000;
const ERROR_CANARY_MIN_GAP_MS = 60000;
const AUTH_ATTEMPT_TTL_MS = 5 * 60 * 1000;

const sleep = ms => new Promise(r => setTimeout(r, ms));

let applied = null; // config this worker routes imgur through (Firefox listener / Chromium PAC); null = none
let ffLoaded = false; // Firefox: `applied` reflects settings (it is lazily rebuilt after an event-page wake)
let ffLoading = null;
let lastSetPac = null; // Chromium: last PAC body this worker installed
let testing = null; // { cfg, creds, token, challenges } while testProxy runs
let credsCache; // undefined = not loaded; null = none; { username, password }
let lastPrimeAt = 0;
let lastErrorCanaryAt = 0;
const authAttempts = new Map(); // requestId → { n, at }

let mutex = Promise.resolve();
function exclusive(fn) {
  const run = mutex.then(fn);
  mutex = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------------------------
// config helpers

function cleanCfg(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const scheme = String(cfg.scheme ?? '');
  const host = String(cfg.host ?? '');
  const port = Number(cfg.port);
  if (!PAC_KEYWORD[scheme] || !HOST_OK.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { scheme, host, port };
}

function cfgKey(c) {
  return c ? `${c.scheme}://${c.host}:${c.port}` : null;
}

function buildPac(c) {
  const target = `${PAC_KEYWORD[c.scheme]} ${c.host}:${c.port}`;
  return [
    'function FindProxyForURL(url, host) {',
    '  if (host === "i.stack.imgur.com") return "DIRECT";',
    '  if (host === "imgur.com" || dnsDomainIs(host, ".imgur.com") || host === "imgur.io" || dnsDomainIs(host, ".imgur.io"))',
    `    return "${target}";`,
    '  return "DIRECT";',
    '}'
  ].join('\n');
}

function validCfg(proxy, hasAuth) {
  let v;
  try {
    v = validateProxyConfig({ ...(proxy || {}), hasAuth: !!hasAuth }, family());
  } catch (e) {
    v = { ok: false, error: errText(e) };
  }
  return v && v.ok ? { cfg: cleanCfg(proxy), error: null } : { cfg: null, error: (v && v.error) || 'invalid proxy config' };
}

/** The config to route through for these settings, or null (not own-proxy mode, paused/off, or invalid). */
function wantedCfg(settings, effective) {
  if (settings.mode !== 'ownproxy' || effective === 'off' || effective === 'paused') return null;
  return validCfg(settings.proxy, settings.proxy && settings.proxy.hasAuth).cfg;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function bareHost(h) {
  return String(h || '').toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

// ---------------------------------------------------------------------------------------------
// credentials (storage.session proxyCreds; never storage.local/sync)

function normCreds(c) {
  return c && typeof c === 'object' && typeof c.username === 'string' && c.username
    ? { username: c.username, password: typeof c.password === 'string' ? c.password : '' }
    : null;
}

let credsLoad = null;

/**
 * storage.session.proxyCreds. storage.session is cleared on a browser restart and also when the extension is updated,
 * reloaded, or disabled and re-enabled; only a restart fires onStartup, and a re-enable fires no event at all. So
 * whenever the session holds no login and "Remember password" is on (settings.proxy.rememberCreds), the remembered
 * record (IndexedDB, §4.1.2a) is copied back here, whichever lifecycle event (if any) ran. Concurrent calls share one
 * read. → { username, password } | null
 */
export function loadSessionCreds() {
  if (!credsLoad) {
    credsLoad = (async () => {
      try {
        const r = await api.storage.session.get('proxyCreds');
        const c = normCreds(r && r.proxyCreds);
        if (c) return c;
      } catch {
        /* fall back to the remembered record */
      }
      const settings = await currentSettings();
      if (!(settings && settings.proxy && settings.proxy.rememberCreds === true)) return null;
      const remembered = normCreds(await loadRememberedCreds());
      if (!remembered) return null;
      try {
        await api.storage.session.set({ proxyCreds: remembered });
        log('proxy', 'creds-restored');
      } catch (e) {
        log('proxy', 'creds-restore-failed', errText(e));
      }
      return remembered;
    })().finally(() => {
      credsLoad = null;
    });
  }
  return credsLoad;
}

const readSessionCreds = () => loadSessionCreds().catch(() => null);

async function getCreds() {
  if (credsCache === undefined) credsCache = await readSessionCreds();
  return credsCache;
}

/** storage.onChanged('session', proxyCreds) → refresh the in-memory copy. */
export function onCredsChanged(newValue) {
  credsCache = normCreds(newValue);
}

// ---------------------------------------------------------------------------------------------
// listeners

function registerAvailable() {
  const fam = family();
  try {
    if (fam === 'chromium') {
      const ev = api.proxy && api.proxy.onProxyError;
      if (ev && !ev.hasListener(onChromiumProxyError)) ev.addListener(onChromiumProxyError);
    } else {
      const onReq = api.proxy && api.proxy.onRequest;
      if (onReq && !onReq.hasListener(onFirefoxRequest)) onReq.addListener(onFirefoxRequest, { urls: IMGUR_URL_FILTER });
      const onErr = api.proxy && api.proxy.onError;
      if (onErr && !onErr.hasListener(onFirefoxProxyError)) onErr.addListener(onFirefoxProxyError);
    }
  } catch (e) {
    log('proxy', 'proxy-listener-failed', errText(e));
  }
  try {
    const auth = api.webRequest && api.webRequest.onAuthRequired;
    if (auth && !auth.hasListener(onAuthRequired)) {
      auth.addListener(onAuthRequired, { urls: IMGUR_URL_FILTER }, fam === 'chromium' ? ['asyncBlocking'] : ['blocking']);
    }
  } catch (e) {
    log('proxy', 'auth-listener-failed', errText(e));
  }
}

/** Called synchronously at the top level of index.js. */
export function registerTopLevelListeners() {
  registerAvailable();
}

/** permissions.onAdded / onRemoved: (re)register listeners whose APIs became available. */
export async function onPermissionsChanged() {
  registerAvailable();
  if (family() === 'firefox') ffLoaded = false; // re-derive the routing decision on the next request
}

async function handleProxyError(err) {
  await whenReady();
  const settings = await currentSettings();
  const p = mem.rt.proxy || {};
  if (settings.mode !== 'ownproxy' || !p.key || p.status === 'failed') return;
  mem.rt.proxy = { ...p, status: 'failed', at: Date.now(), detail: 'proxy-error: ' + String(err || 'error').slice(0, 200) };
  await persistRt();
  log('proxy', 'proxy-error', String(err || '').slice(0, 200));
  applyState('proxy').catch(() => {});
  // The proxy stays configured so the canary can detect recovery; check soon rather than at the 30-min alarm.
  if (Date.now() - lastErrorCanaryAt > ERROR_CANARY_MIN_GAP_MS) {
    lastErrorCanaryAt = Date.now();
    runCanary('proxy').catch(() => {});
  }
}

function onChromiumProxyError(details) {
  if (testing) return; // errors during a test belong to the test
  handleProxyError(details && (details.error || details.details)).catch(() => {});
}

function onFirefoxProxyError(error) {
  if (testing) return;
  handleProxyError(error && (error.message || error)).catch(() => {});
}

function firefoxProxyInfo(c, creds) {
  const socks5 = c.scheme === 'socks5';
  const info = { type: socks5 ? 'socks' : c.scheme, host: bareHost(c.host), port: c.port, failoverTimeout: 5 };
  if (socks5 && creds) Object.assign(info, { username: creds.username, password: creds.password, proxyDNS: true });
  return [info, null]; // null: no failover to DIRECT
}

function loadFirefoxState() {
  if (!ffLoading) {
    ffLoading = (async () => {
      await whenReady();
      const settings = await currentSettings();
      const pausedUntil = await getPause();
      applied = wantedCfg(settings, computeEffective(settings, mem.rt, pausedUntil, Date.now()));
      credsCache = await readSessionCreds();
      ffLoaded = true;
    })().finally(() => {
      ffLoading = null;
    });
  }
  return ffLoading;
}

function onFirefoxRequest(details) {
  if (hostOf(details && details.url) === 'i.stack.imgur.com') return { type: 'direct' };
  if (testing) return firefoxProxyInfo(testing.cfg, testing.creds);
  if (ffLoaded) return applied ? firefoxProxyInfo(applied, credsCache || null) : { type: 'direct' };
  return loadFirefoxState().then(
    () => (testing ? firefoxProxyInfo(testing.cfg, testing.creds) : applied ? firefoxProxyInfo(applied, credsCache || null) : { type: 'direct' }),
    () => ({ type: 'direct' })
  );
}

function pruneAttempts(now) {
  for (const [id, v] of authAttempts) if (now - v.at > AUTH_ATTEMPT_TTL_MS) authAttempts.delete(id);
}

/** Chromium: the proxy setting in force is our PAC for exactly this config. */
async function ourPacRoutes(c) {
  try {
    const cur = await api.proxy.settings.get({ incognito: false });
    const v = cur && cur.value;
    return !!cur && cur.levelOfControl === 'controlled_by_this_extension' && !!v && v.mode === 'pac_script'
      && !!v.pacScript && v.pacScript.data === buildPac(c);
  } catch {
    return false;
  }
}

/** The proxy imgur is routed through right now (the one whose challenges we answer), or null. */
async function routedCfg() {
  if (applied) return applied;
  if (family() === 'firefox') {
    // proxy.onRequest routes from `applied`, which an event-page wake rebuilds lazily.
    if (!ffLoaded) await loadFirefoxState().catch(() => {});
    return applied;
  }
  await whenReady();
  const settings = await currentSettings();
  const c = settings.mode === 'ownproxy' ? cleanCfg(settings.proxy) : null;
  if (!c) return null;
  if (cfgKey(c) === (mem.rt.proxy && mem.rt.proxy.key)) return c;
  // No apply() has run in this worker yet (browser start, extension update, reload or re-enable: rt.proxy.key is null
  // until the first applyState), but the PAC persists across all of these and may already send imgur requests through
  // the proxy. Answer its challenges when that PAC is ours and is exactly this config's.
  return (await ourPacRoutes(c)) ? c : null;
}

function challengerMatches(ch, cfg) {
  if (!ch || !ch.host) return true;
  if (bareHost(ch.host) !== bareHost(cfg.host)) return false;
  return ch.port === undefined || ch.port === null || Number(ch.port) === cfg.port;
}

async function answerAuth(details) {
  if (!details || !details.isProxy) return {};
  const cfg = testing ? testing.cfg : await routedCfg();
  if (!cfg || !challengerMatches(details.challenger, cfg)) return {}; // never hand our creds to another proxy
  if (testing && typeof details.url === 'string' && details.url.includes(testing.token)) testing.challenges++;
  const now = Date.now();
  pruneAttempts(now);
  const id = String(details.requestId);
  const n = ((authAttempts.get(id) && authAttempts.get(id).n) || 0) + 1;
  authAttempts.set(id, { n, at: now });
  if (n > 1) return { cancel: true }; // one attempt per request: avoids a 407 loop
  const creds = testing ? testing.creds : await getCreds();
  if (!creds) return testing ? { cancel: true } : {};
  return { authCredentials: { username: creds.username, password: creds.password } };
}

function onAuthRequired(details, asyncCallback) {
  const p = answerAuth(details).catch(() => ({}));
  if (typeof asyncCallback === 'function') {
    p.then(r => asyncCallback(r || {}));
    return undefined;
  }
  return p; // Firefox 'blocking': a Promise<BlockingResponse>
}

// ---------------------------------------------------------------------------------------------
// apply

async function applyChromium(cfg, force) {
  let cur;
  try {
    cur = await api.proxy.settings.get({ incognito: false });
  } catch (e) {
    return { ok: false, error: errText(e), levelOfControl: null };
  }
  const loc = (cur && cur.levelOfControl) || null;
  const ours = loc === 'controlled_by_this_extension';
  if (!cfg) {
    if (ours) {
      try {
        await api.proxy.settings.clear({ scope: 'regular' });
        lastSetPac = null;
        return { ok: true, levelOfControl: 'controllable_by_this_extension' };
      } catch (e) {
        log('proxy', 'clear-failed', errText(e));
      }
    }
    return { ok: true, levelOfControl: loc };
  }
  if (loc !== 'controllable_by_this_extension' && !ours) return { ok: false, notControllable: true, levelOfControl: loc };
  const pac = buildPac(cfg);
  const installed = cur && cur.value && cur.value.mode === 'pac_script' && cur.value.pacScript ? cur.value.pacScript.data : null;
  if (!force && ours && (installed === pac || lastSetPac === pac)) return { ok: true, levelOfControl: loc };
  try {
    await api.proxy.settings.set({ value: { mode: 'pac_script', pacScript: { data: pac, mandatory: false } }, scope: 'regular' });
    lastSetPac = pac;
  } catch (e) {
    return { ok: false, error: errText(e), levelOfControl: loc };
  }
  return { ok: true, levelOfControl: 'controlled_by_this_extension' };
}

async function applyLocked(settings, effective, force) {
  await whenReady();
  const prev = mem.rt.proxy || {};
  const now = Date.now();
  const inMode = settings.mode === 'ownproxy' && effective !== 'off' && effective !== 'paused';
  const cfg = wantedCfg(settings, effective);
  let next;
  let changed = false;

  if (family() === 'chromium') {
    const r = await applyChromium(cfg, force);
    if (inMode && !cfg) {
      next = { status: 'failed', at: now, detail: 'invalid-config', levelOfControl: r.levelOfControl, key: null };
    } else if (!cfg) {
      next = { status: 'off', at: prev.status === 'off' ? prev.at || now : now, detail: null, levelOfControl: r.levelOfControl, key: null };
    } else if (r.notControllable) {
      next = { status: 'failed', at: now, detail: 'not-controllable', levelOfControl: r.levelOfControl, key: null };
    } else if (!r.ok) {
      next = { status: 'failed', at: now, detail: 'set-failed: ' + r.error, levelOfControl: r.levelOfControl, key: null };
    } else {
      const key = cfgKey(cfg);
      changed = key !== prev.key;
      next = changed
        ? { status: 'unknown', at: now, detail: null, levelOfControl: r.levelOfControl, key }
        : { ...prev, levelOfControl: r.levelOfControl, key };
    }
    applied = cfg && next.key ? cfg : null;
  } else {
    credsCache = await readSessionCreds();
    if (inMode && !cfg) {
      applied = null;
      next = { status: 'failed', at: now, detail: 'invalid-config', levelOfControl: null, key: null };
    } else if (!cfg) {
      applied = null;
      next = { status: 'off', at: prev.status === 'off' ? prev.at || now : now, detail: null, levelOfControl: null, key: null };
    } else if (!(api.proxy && api.proxy.onRequest)) {
      applied = null;
      next = { status: 'failed', at: now, detail: 'needs-permission', levelOfControl: null, key: null };
    } else {
      registerAvailable();
      applied = cfg;
      const key = cfgKey(cfg);
      changed = key !== prev.key;
      next = changed ? { status: 'unknown', at: now, detail: null, levelOfControl: null, key } : { ...prev, levelOfControl: null, key };
    }
    ffLoaded = true;
  }

  mem.rt.proxy = next;
  if (changed) {
    log('proxy', 'applied', { scheme: cfg.scheme });
    // Not awaited: runCanary → applyState would wait for the applyState run that is calling us.
    setTimeout(() => {
      primeProxyAuth()
        .catch(() => {})
        .then(() => runCanary('proxy'))
        .catch(e => log('proxy', 'post-apply-canary-failed', errText(e)));
    }, 0);
  }
}

/** Sets/clears the PAC (Chromium) or the in-memory routing config (Firefox) and updates rt.proxy. */
export async function apply(settings, effective) {
  return exclusive(() => applyLocked(settings, effective, false));
}

// ---------------------------------------------------------------------------------------------
// priming and testing

/** The first cross-site subresource through an authenticating proxy fails without a prior extension request. */
export async function primeProxyAuth() {
  const now = Date.now();
  if (now - lastPrimeAt < PRIME_MIN_GAP_MS) return;
  lastPrimeAt = now;
  try {
    const res = await internalFetch('https://i.imgur.com/favicon.ico?prime=' + now, {}, 8000);
    try {
      await res.arrayBuffer();
    } catch {
      /* ignore */
    }
  } catch (e) {
    log('proxy', 'prime-failed', errText(e));
  }
}

async function testLocked(cfgIn, credsIn) {
  await whenReady();
  const fam = family();
  const creds = normCreds(credsIn); // credentials count only with a username

  // 1. validate
  const { cfg, error } = validCfg(cfgIn, !!creds);
  if (!cfg) return { ok: false, result: 'invalid', detail: error };

  // 2. permissions
  try {
    if (creds && !(await api.permissions.contains({ permissions: ['webRequest', 'webRequestAuthProvider'] }))) {
      return { ok: false, result: 'needs-permission', detail: 'webRequest, webRequestAuthProvider' };
    }
    if (fam === 'firefox' && !(await api.permissions.contains({ permissions: ['proxy'] }))) {
      return { ok: false, result: 'needs-permission', detail: 'proxy' };
    }
  } catch (e) {
    return { ok: false, result: 'error', detail: errText(e) };
  }
  registerAvailable();
  if (fam === 'firefox' && !(api.proxy && api.proxy.onRequest)) return { ok: false, result: 'needs-permission', detail: 'proxy' };

  // 3. temporarily apply
  const token = 'ibxtest' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  if (fam === 'chromium') {
    let cur;
    try {
      cur = await api.proxy.settings.get({ incognito: false });
    } catch (e) {
      return { ok: false, result: 'error', detail: errText(e) };
    }
    const loc = cur && cur.levelOfControl;
    if (loc !== 'controllable_by_this_extension' && loc !== 'controlled_by_this_extension') {
      return { ok: false, result: 'not-controllable', detail: String(loc) };
    }
  }
  testing = { cfg, creds, token, challenges: 0 };
  try {
    if (fam === 'chromium') {
      const pac = buildPac(cfg);
      await api.proxy.settings.set({ value: { mode: 'pac_script', pacScript: { data: pac, mandatory: false } }, scope: 'regular' });
      lastSetPac = pac;
      await sleep(PROXY_SETTLE_MS);
    }

    // 4. canary-style fetch through the proxy
    const r = await canaryFetch({ url: `${CANARY_URL}?t=${token}`, timeoutMs: TEST_TIMEOUT_MS });
    if (!r.networkError) {
      // After one successful login the browser reuses the open tunnel and its proxy auth cache, so the proxy
      // never challenges again and the supplied credentials cannot be re-checked in this browser session.
      const detail = creds && testing.challenges === 0 ? `${r.detail}; credentials not re-checked (the browser reused an earlier login to this proxy)` : r.detail;
      if (r.verdict === 'clear') return { ok: true, result: 'working', latencyMs: r.latencyMs, detail };
      if (r.verdict === 'blocked') return { ok: false, result: 'uk-exit', latencyMs: r.latencyMs, detail };
      if (r.verdict === 'vpn-blocked') return { ok: false, result: 'imgur-blocks-ip', latencyMs: r.latencyMs, detail };
      return { ok: false, result: 'error', detail };
    }
    const challenges = testing.challenges;
    if (challenges >= 2 || (challenges >= 1 && !creds)) return { ok: false, result: 'auth-failed', detail: r.detail };
    return { ok: false, result: 'unreachable', detail: r.detail };
  } catch (e) {
    return { ok: false, result: 'error', detail: errText(e) };
  } finally {
    testing = null;
    // 5. restore, unless own-proxy mode already uses this exact config
    try {
      const settings = await currentSettings();
      const same = settings.mode === 'ownproxy' && cfgKey(cleanCfg(settings.proxy)) === cfgKey(cfg) && mem.rt.proxy && mem.rt.proxy.key === cfgKey(cfg);
      if (!same && fam === 'chromium') {
        await applyLocked(settings, mem.rt.effective, true);
        await persistRt();
      }
    } catch (e) {
      log('proxy', 'restore-failed', errText(e));
    }
  }
}

/** Implements ibx:proxyTest → ProxyTestResult. */
export async function testProxy(cfg, creds) {
  return exclusive(() => testLocked(cfg, creds));
}
