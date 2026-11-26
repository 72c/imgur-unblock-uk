// Runtime state, the applyState() pipeline, DNR rule application and alarms (SPEC §4.5 "Application", §5 M2 state.js).
// Background code: static imports only, no DOM APIs, `api` only (never chrome./browser. directly).

import { api, viewerUrl } from '../lib/api.js';
import { getSettings, getPause } from '../lib/settings.js';
import { allBackends, isEligible, selectHead } from '../lib/backends.js';
import { listInstances } from '../lib/rimgo.js';
import { diag } from '../lib/diag.js';
import { computeEffective, buildRules } from './rules.js';
import { breakersView } from './breaker.js';
import * as ownproxy from './ownproxy.js';
import { refreshBadges } from './tabs.js';

export const ALARMS = Object.freeze({
  CANARY: 'ibx-canary',
  CANARY_CONFIRM: 'ibx-canary-confirm',
  HEALTH: 'ibx-health',
  RIMGO_LIST: 'ibx-rimgo-list',
  UNPAUSE: 'ibx-unpause'
});

const PERIODIC_ALARMS = [
  [ALARMS.CANARY, 30],
  [ALARMS.HEALTH, 5],
  [ALARMS.RIMGO_LIST, 10080]
];

const APPLY_DEBOUNCE_MS = 250;
const MEMO_TTL_MS = 30 * 60 * 1000;
const MEMO_MAX = 500;

export function defaultRt() {
  return {
    canary: { verdict: 'unknown', at: 0, streak: 0, detail: null },
    effective: null,
    heads: { image: null, video: null },
    rulesHash: null,
    // `key` and `headsFallback` are M2-internal additions: the proxy config last applied
    // (scheme://host:port) and whether the installed heads came from the no-custom-relay fallback.
    proxy: { status: 'off', at: 0, detail: null, levelOfControl: null, key: null },
    headsFallback: false
  };
}

/** In-memory copies of storage.session `rt`, `breakers`, `urlMemo`, `tabs` (+ a settings cache). */
export const mem = {
  rt: defaultRt(),
  breakers: {},
  urlMemo: {},
  tabs: {},
  settings: null
};

// ---------------------------------------------------------------------------------------------
// small shared helpers

export function errText(e) {
  if (e === undefined || e === null) return 'error';
  if (typeof e === 'string') return e;
  return String(e.message || e);
}

/** Fire-and-forget diag(); never throws. */
export function log(kind, msg, data) {
  try {
    const p = diag(kind, msg, data);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* diag must never break the caller */
  }
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Template text before {url}/{enc} ('' if the template has neither). */
export function templatePrefix(backend) {
  const t = typeof backend?.template === 'string' ? backend.template : '';
  const i = t.search(/\{url\}|\{enc\}/);
  return i > 0 ? t.slice(0, i) : '';
}

/** Prefixes of every backend eligible for image or video (csConfig.backendPrefixes). */
export function eligiblePrefixes(settings) {
  const out = [];
  for (const b of allBackends(settings)) {
    if (!(isEligible(b, settings, 'image') || isEligible(b, settings, 'video'))) continue;
    const p = templatePrefix(b);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 'content'   — a content script (sender.tab set, sender.url not an extension URL)
 * 'extension' — an extension page (popup, options, onboarding, Viewer top-level or embedded)
 * 'foreign'   — another extension / unknown id
 * 'other'     — our id but neither of the above
 */
export function senderKind(sender) {
  if (!sender || sender.id !== api.runtime.id) return 'foreign';
  const base = api.runtime.getURL('');
  const url = typeof sender.url === 'string' ? sender.url : '';
  if (url && url.startsWith(base)) return 'extension';
  if (sender.tab) return 'content';
  return 'other';
}

// ---------------------------------------------------------------------------------------------
// settings cache

export async function currentSettings() {
  if (!mem.settings) mem.settings = await getSettings();
  return mem.settings;
}

export function setCachedSettings(settings) {
  if (settings && typeof settings === 'object') mem.settings = settings;
}

// ---------------------------------------------------------------------------------------------
// readiness: load rt / breakers / urlMemo / tabs from storage.session

let readyPromise = null;
let sessionWasEmpty = false;

function normalizeRt(raw) {
  const rt = defaultRt();
  if (!isObj(raw)) return rt;
  if (isObj(raw.canary)) rt.canary = { ...rt.canary, ...raw.canary };
  if (typeof raw.effective === 'string') rt.effective = raw.effective;
  if (isObj(raw.heads)) {
    rt.heads = {
      image: typeof raw.heads.image === 'string' ? raw.heads.image : null,
      video: typeof raw.heads.video === 'string' ? raw.heads.video : null
    };
  }
  if (typeof raw.rulesHash === 'string') rt.rulesHash = raw.rulesHash;
  if (isObj(raw.proxy)) rt.proxy = { ...rt.proxy, ...raw.proxy };
  rt.headsFallback = raw.headsFallback === true;
  return rt;
}

export function loadRuntimeFromSession() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    let got = {};
    try {
      got = (await api.storage.session.get(['rt', 'breakers', 'urlMemo', 'tabs'])) || {};
    } catch (e) {
      log('state', 'session-load-failed', errText(e));
    }
    mem.rt = normalizeRt(got.rt);
    mem.breakers = isObj(got.breakers) ? got.breakers : {};
    mem.urlMemo = isObj(got.urlMemo) ? got.urlMemo : {};
    mem.tabs = isObj(got.tabs) ? got.tabs : {};
    if (!isObj(got.rt)) {
      // Fresh session: derive a provisional effective state and heads (nothing is applied or written here; the
      // installed rules and csConfig may still be the previous session's). onInstalled/onStartup run applyState right
      // after; a disable → enable fires neither, and index.js then runs the start-up routine itself.
      sessionWasEmpty = true;
      try {
        const settings = await currentSettings();
        const pausedUntil = await getPause();
        const now = Date.now();
        mem.rt.effective = computeEffective(settings, mem.rt, pausedUntil, now);
        const heads = computeHeads(settings, now);
        mem.rt.heads = { image: heads.image?.id ?? null, video: heads.video?.id ?? null };
      } catch (e) {
        log('state', 'provisional-state-failed', errText(e));
      }
    }
  })();
  return readyPromise;
}

export function whenReady() {
  return loadRuntimeFromSession();
}

/**
 * True when this worker found no `rt` in storage.session. storage.session is cleared on a browser restart and also
 * when the extension is installed, updated, reloaded, or disabled and re-enabled (§4.1.3 names only the restart).
 */
export function startedWithEmptySession() {
  return sessionWasEmpty;
}

// ---------------------------------------------------------------------------------------------
// persistence

export async function persistRt() {
  try {
    await api.storage.session.set({ rt: mem.rt });
  } catch (e) {
    log('state', 'persist-rt-failed', errText(e));
  }
}

const persistTimers = Object.create(null);

/** Debounced write of mem[key] ('breakers' | 'urlMemo') to storage.session. */
export function schedulePersist(key, delayMs = 500) {
  if (persistTimers[key]) return;
  persistTimers[key] = setTimeout(() => {
    persistTimers[key] = null;
    try {
      const p = api.storage.session.set({ [key]: mem[key] });
      if (p && typeof p.catch === 'function') p.catch(e => log('state', 'persist-failed', { key, err: errText(e) }));
    } catch (e) {
      log('state', 'persist-failed', { key, err: errText(e) });
    }
  }, delayMs);
}

// ---------------------------------------------------------------------------------------------
// URL memo (storage.session urlMemo: LRU 500, TTL 30 min)

export function memoGet(canonical, now = Date.now()) {
  const e = canonical ? mem.urlMemo[canonical] : null;
  if (!e || typeof e.backendId !== 'string') return null;
  if (!(now - e.at <= MEMO_TTL_MS)) return null;
  return e.backendId;
}

export function memoSet(canonical, backendId, now = Date.now()) {
  if (!canonical || typeof backendId !== 'string') return;
  mem.urlMemo[canonical] = { backendId, at: now };
  const keys = Object.keys(mem.urlMemo);
  for (const k of keys) {
    if (!(now - mem.urlMemo[k]?.at <= MEMO_TTL_MS)) delete mem.urlMemo[k];
  }
  const left = Object.keys(mem.urlMemo);
  if (left.length > MEMO_MAX) {
    left
      .sort((a, b) => mem.urlMemo[a].at - mem.urlMemo[b].at)
      .slice(0, left.length - MEMO_MAX)
      .forEach(k => delete mem.urlMemo[k]);
  }
  schedulePersist('urlMemo', 1000);
}

// ---------------------------------------------------------------------------------------------
// heads

function safeHead(kind, settings, view) {
  try {
    return selectHead(kind, settings, view) ?? null;
  } catch (e) {
    log('state', 'select-head-failed', { kind, err: errText(e) });
    return null;
  }
}

/** { image: Backend|null, video: Backend|null } from the current breakers (derived view). */
export function computeHeads(settings, now = Date.now()) {
  const view = breakersView(mem.breakers, now);
  return { image: safeHead('image', settings, view), video: safeHead('video', settings, view) };
}

// ---------------------------------------------------------------------------------------------
// alarms

/**
 * Alarms are not durable (cleared on restart / add-on disable). Re-create missing periodic alarms without
 * touching existing ones (that would reset their schedule), and keep ibx-unpause in sync with the pause.
 */
export async function ensureAlarms(pausedUntil) {
  for (const [name, periodInMinutes] of PERIODIC_ALARMS) {
    try {
      if (!(await api.alarms.get(name))) await api.alarms.create(name, { periodInMinutes });
    } catch (e) {
      log('alarms', 'ensure-failed', { name, err: errText(e) });
    }
  }
  try {
    if (typeof pausedUntil === 'number' && pausedUntil > Date.now()) {
      const cur = await api.alarms.get(ALARMS.UNPAUSE);
      if (!cur || cur.scheduledTime !== pausedUntil) await api.alarms.create(ALARMS.UNPAUSE, { when: pausedUntil });
    } else {
      await api.alarms.clear(ALARMS.UNPAUSE);
    }
  } catch (e) {
    log('alarms', 'unpause-failed', errText(e));
  }
}

// ---------------------------------------------------------------------------------------------
// DNR rule application (SPEC §4.5 "Application")

const regexSupportCache = new Map();

async function regexSupported(regex) {
  if (regexSupportCache.has(regex)) return regexSupportCache.get(regex);
  let ok = true;
  let reason = null;
  try {
    const r = await api.declarativeNetRequest.isRegexSupported({ regex, requireCapturing: false });
    ok = !!(r && r.isSupported);
    reason = r && r.reason ? String(r.reason) : null;
  } catch (e) {
    ok = true; // the check itself failed: let updateDynamicRules be the judge
    reason = errText(e);
  }
  const res = { ok, reason };
  regexSupportCache.set(regex, res);
  return res;
}

async function installRules(rules) {
  const dnr = api.declarativeNetRequest;
  let addRules = rules;
  if (typeof dnr.isRegexSupported === 'function') {
    const distinct = [...new Set(rules.map(r => r.condition && r.condition.regexFilter).filter(Boolean))];
    const bad = new Map();
    for (const regex of distinct) {
      const res = await regexSupported(regex);
      if (!res.ok) bad.set(regex, res.reason);
    }
    if (bad.size) {
      addRules = rules.filter(r => {
        const re = r.condition && r.condition.regexFilter;
        if (re && bad.has(re)) {
          log('rules', 'unsupported-regex', { id: r.id, reason: bad.get(re) });
          return false;
        }
        return true;
      });
    }
  }
  const old = (await dnr.getDynamicRules()) || [];
  await dnr.updateDynamicRules({ removeRuleIds: old.map(r => r.id), addRules });
}

function withoutCustoms(settings) {
  return { ...settings, backends: { ...(settings.backends || {}), custom: [] } };
}

/** → { heads } actually installed, or { heads:null } when the stored hash matched (nothing changed). */
async function applyRules({ effective, settings, heads }) {
  const vUrl = viewerUrl();
  const rules = buildRules({ effective, settings, heads, viewerUrl: vUrl });
  const hash = JSON.stringify(rules);
  if (hash === mem.rt.rulesHash) return { heads: null };
  try {
    await installRules(rules);
    mem.rt.rulesHash = hash;
    mem.rt.headsFallback = false;
    return { heads };
  } catch (err) {
    log('rules', 'fallback', errText(err));
    const s2 = withoutCustoms(settings);
    const heads2 = computeHeads(s2, Date.now());
    const rules2 = buildRules({ effective, settings: s2, heads: heads2, viewerUrl: vUrl });
    try {
      await installRules(rules2);
      // Store the hash of the rules we were asked for: identical inputs would fail the same way.
      mem.rt.rulesHash = hash;
      mem.rt.headsFallback = true;
      return { heads: heads2 };
    } catch (err2) {
      log('rules', 'failed', errText(err2));
      return { heads }; // the previous rules stay installed; rulesHash unchanged, so the next applyState retries
    }
  }
}

// ---------------------------------------------------------------------------------------------
// csConfig and icon

let lastCsConfigKey = null;

/**
 * Order-independent identity of a csConfig (updatedAt excluded). Chromium hands back objects read from
 * storage.local with their keys sorted, so JSON.stringify of the stored copy never equals the written one.
 */
function csConfigKey(c) {
  return JSON.stringify([c.v, c.effective, c.mode, c.disabledSites, c.rimgoOrigins, c.backendPrefixes, c.replaceEmbeds]);
}

async function writeCsConfig(settings, effective) {
  let rimgoOrigins;
  try {
    rimgoOrigins = (await listInstances(settings))
      .map(i => i && i.origin)
      .filter(o => typeof o === 'string' && o)
      .slice(0, 40);
  } catch (e) {
    log('state', 'list-instances-failed', errText(e));
    rimgoOrigins = [settings.pages?.instance, ...(settings.pages?.customInstances || [])]
      .filter(o => typeof o === 'string' && o)
      .slice(0, 40);
  }
  const cfg = {
    v: 1,
    effective,
    mode: settings.mode,
    disabledSites: [...(settings.disabledSites || [])],
    rimgoOrigins,
    backendPrefixes: eligiblePrefixes(settings),
    replaceEmbeds: !!settings.embeds?.replace
  };
  const key = csConfigKey(cfg);
  if (key === lastCsConfigKey) return;
  if (lastCsConfigKey === null) {
    // First write since the worker started: skip it if storage already holds the same config, so that
    // content scripts in every tab are not woken by a no-op change.
    try {
      const cur = (await api.storage.local.get('csConfig'))?.csConfig;
      if (isObj(cur) && csConfigKey(cur) === key) {
        lastCsConfigKey = key;
        return;
      }
    } catch {
      /* fall through to the write */
    }
  }
  try {
    await api.storage.local.set({ csConfig: { ...cfg, updatedAt: Date.now() } });
    lastCsConfigKey = key;
  } catch (e) {
    log('state', 'csconfig-write-failed', errText(e));
  }
}

let iconKind = null;

async function setGlobalIcon(effective) {
  const kind = effective === 'active' || effective === 'ownproxy' ? 'active' : 'idle';
  if (kind === iconKind) return;
  try {
    await api.action.setIcon({ path: { 16: `/icons/${kind}-16.png`, 32: `/icons/${kind}-32.png` } });
    iconKind = kind;
  } catch (e) {
    log('state', 'icon-failed', errText(e));
  }
}

// ---------------------------------------------------------------------------------------------
// applyState: serialized (promise queue) + 250 ms debounce

let applyQueue = Promise.resolve();
let pendingApply = null;
let lastBadgeKey = null;

/**
 * Recomputes the effective state and applies it (rules, own proxy, csConfig, icon, rt).
 * Calls within the debounce window, or while an earlier run is still queued, share one run.
 * Resolves to the effective state after the run that covered this call.
 */
export async function applyState(reason) {
  if (pendingApply) {
    pendingApply.reasons.add(String(reason));
    return pendingApply.promise;
  }
  const job = { reasons: new Set([String(reason)]), promise: null };
  job.promise = new Promise(resolve => {
    setTimeout(() => {
      const run = applyQueue.then(() => {
        if (pendingApply === job) pendingApply = null;
        return doApply([...job.reasons]);
      });
      applyQueue = run.catch(() => {});
      run.then(resolve, e => {
        log('state', 'apply-failed', errText(e));
        resolve(mem.rt.effective);
      });
    }, APPLY_DEBOUNCE_MS);
  });
  pendingApply = job;
  return job.promise;
}

/** Resolves once any pending or running applyState has finished (used before building a snapshot). */
export function settled() {
  return pendingApply ? pendingApply.promise : applyQueue;
}

async function doApply(reasons) {
  await whenReady();
  // 1. settings, rt, pause
  const settings = await getSettings();
  mem.settings = settings;
  const pausedUntil = await getPause();
  // 2. alarms
  await ensureAlarms(pausedUntil);

  const rt = mem.rt;
  const prevEffective = rt.effective;
  // 3.–5. effective, heads, rules
  let now = Date.now();
  let effective = computeEffective(settings, rt, pausedUntil, now);
  let heads = computeHeads(settings, now);
  let installed = await applyRules({ effective, settings, heads });

  // 6. own proxy. The controller can change rt.proxy (e.g. not-controllable → failed), which changes the
  //    effective state (ownproxy → active relay fallback); rebuild the rules once if so.
  try {
    await ownproxy.apply(settings, effective);
  } catch (e) {
    log('proxy', 'apply-failed', errText(e));
  }
  now = Date.now();
  const after = computeEffective(settings, rt, pausedUntil, now);
  if (after !== effective) {
    effective = after;
    heads = computeHeads(settings, now);
    installed = await applyRules({ effective, settings, heads });
  }

  rt.effective = effective;
  if (installed.heads) {
    rt.heads = { image: installed.heads.image?.id ?? null, video: installed.heads.video?.id ?? null };
  } else if (!rt.headsFallback) {
    rt.heads = { image: heads.image?.id ?? null, video: heads.video?.id ?? null };
  }

  // 7. csConfig
  await writeCsConfig(settings, effective);
  // 8. icon
  await setGlobalIcon(effective);
  // 9. rt
  await persistRt();
  // 10. diag on change
  if (prevEffective !== effective) {
    log('state', `effective ${prevEffective ?? 'none'} -> ${effective}`, { reasons });
  }

  const badgeKey = [effective, settings.ui?.badge, (settings.disabledSites || []).join(',')].join('|');
  if (badgeKey !== lastBadgeKey) {
    lastBadgeKey = badgeKey;
    refreshBadges().catch(e => log('tabs', 'badge-refresh-failed', errText(e)));
  }
  return effective;
}
