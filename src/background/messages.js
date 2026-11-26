// Message router (SPEC §4.2, §5 M2 "messages.js"). index.js wraps dispatch() in the plain, non-async
// runtime.onMessage listener from §4.0.

import { api, family } from '../lib/api.js';
import { MSG } from '../lib/messages.js';
import { allBackends, getBackend, isEligible } from '../lib/backends.js';
import {
  getSettings,
  getPause,
  setPause,
  validateProxyConfig,
  isSiteDisabled,
  effectiveSiteKey
} from '../lib/settings.js';
import { listInstances, reportRimgo } from '../lib/rimgo.js';
import { computeEffective } from './rules.js';
import { breakerState } from './breaker.js';
import { resolve } from './resolve.js';
import { fetchMedia } from './media.js';
import { applyReport, statsFor } from './tabs.js';
import { noteReportEvents, probeHeads, probeRelay } from './health.js';
import { runCanary } from './canary.js';
import { testProxy } from './ownproxy.js';
import { mem, whenReady, currentSettings, applyState, settled, persistRt, senderKind, log, errText } from './state.js';

const CONTENT_SCRIPT_TYPES = new Set([MSG.RESOLVE, MSG.FETCH_MEDIA, MSG.REPORT]);
const VERDICTS = new Set(['blocked', 'clear', 'vpn-blocked', 'unknown']);
const RIMGO_HEALTH_TTL_MS = 10 * 60 * 1000;
const MAX_REPORT_EVENTS = 50;

/** Validates the sender (§4.2) and routes. Never throws for bad input; answers { ok:false, reason }. */
export async function dispatch(msg, sender) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return { ok: false, reason: 'bad-message' };
  const kind = senderKind(sender);
  if (kind === 'content') {
    if (!CONTENT_SCRIPT_TYPES.has(msg.type)) return { ok: false, reason: 'forbidden' };
  } else if (kind !== 'extension') {
    return { ok: false, reason: 'forbidden' };
  }
  await whenReady();
  switch (msg.type) {
    case MSG.RESOLVE:
      return resolve(msg, sender);
    case MSG.FETCH_MEDIA:
      return fetchMedia(msg, sender);
    case MSG.REPORT:
      return report(msg, sender, kind);
    case MSG.GET_STATE:
      return getState(msg);
    case MSG.RECHECK:
      return recheck(msg);
    case MSG.PROXY_TEST:
      return testProxy(msg.cfg, msg.creds);
    case MSG.PROBE_RELAY:
      return probeRelay(msg);
    case MSG.DEBUG_SET_CANARY:
      return debugSetCanary(msg);
    default:
      return { ok: false, reason: 'unknown-type' };
  }
}

// ---------------------------------------------------------------------------------------------
// ibx:report

function httpsOrigin(s) {
  if (typeof s !== 'string' || s.length > 200) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

async function report(msg, sender, kind) {
  const events = Array.isArray(msg.events) ? msg.events.slice(0, MAX_REPORT_EVENTS) : [];
  if (events.length) {
    await applyReport({ events }, sender);
    noteReportEvents(events, kind).catch(e => log('health', 'report-note-failed', errText(e)));
  }
  const r = msg.rimgo;
  if (r && typeof r === 'object' && typeof r.ok === 'boolean') {
    const origin = httpsOrigin(r.origin);
    if (origin) {
      try {
        await reportRimgo(origin, r.ok, typeof r.reason === 'string' ? r.reason.slice(0, 100) : undefined);
      } catch (e) {
        log('rimgo', 'report-failed', errText(e));
      }
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// ibx:getState → StateSnapshot

async function originAllowed(url) {
  const u = new URL(url);
  try {
    return !!(await api.permissions.contains({ origins: [u.origin + '/*'] }));
  } catch {
    try {
      return !!(await api.permissions.contains({ origins: [`${u.protocol}//${u.hostname}/*`] }));
    } catch {
      return false;
    }
  }
}

async function rimgoList(settings, now) {
  let list = [];
  try {
    list = (await listInstances(settings)) || [];
  } catch (e) {
    log('rimgo', 'list-failed', errText(e));
  }
  let health = {};
  try {
    health = (await api.storage.local.get('rimgoHealth'))?.rimgoHealth || {};
  } catch {
    health = {};
  }
  return list
    .filter(i => i && typeof i.origin === 'string')
    .map(i => {
      const h = health[i.origin];
      const fresh = h && typeof h.at === 'number' && now - h.at <= RIMGO_HEALTH_TTL_MS;
      return {
        origin: i.origin,
        country: i.country ?? null,
        dataCollected: i.dataCollected ?? null,
        state: fresh && typeof h.state === 'string' ? h.state : 'unknown',
        ms: h && typeof h.ms === 'number' ? h.ms : null,
        at: h && typeof h.at === 'number' ? h.at : null
      };
    });
}

async function tabInfo(tabId, settings, allUrls) {
  let t = null;
  try {
    t = await api.tabs.get(tabId);
  } catch {
    t = null;
  }
  if (!t) return { tab: null, permission: null };
  const url = typeof t.url === 'string' && t.url ? t.url : undefined;
  const web = !!url && /^https?:/i.test(url);
  let permission;
  if (url === undefined) {
    // The URL is hidden without host access. With <all_urls> granted every http(s) URL is visible,
    // so a hidden URL then belongs to a non-web page (new tab, settings, …).
    permission = allUrls ? null : false;
  } else if (web) {
    permission = await originAllowed(url);
  } else {
    permission = null;
  }
  let hostname = null;
  if (web) {
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {
      hostname = null;
    }
  }
  const s = statsFor(tabId);
  return {
    permission,
    tab: {
      id: tabId,
      host: hostname ? effectiveSiteKey(hostname) : null,
      siteDisabled: !!(hostname && isSiteDisabled(hostname, settings.disabledSites || [])),
      stats: {
        fixed: s?.fixed || 0,
        recovered: s?.recovered || 0,
        removed: s?.removed || 0,
        failed: s?.failed || 0,
        needsRelay: s?.needsRelay || 0
      },
      items: s && Array.isArray(s.items) ? s.items.slice(0, 50).map(i => ({ ...i })) : []
    }
  };
}

async function getState(msg) {
  let pausedUntil = await getPause();
  if (pausedUntil > 0 && pausedUntil <= Date.now()) {
    // The ibx-unpause alarm was lost or is late: never report a pause that has already ended.
    try {
      await setPause(0);
    } catch (e) {
      log('state', 'unpause-failed', errText(e));
    }
    await applyState('unpause');
    pausedUntil = 0;
  }
  await settled();
  const now = Date.now();
  const settings = await currentSettings();
  const rt = mem.rt;

  const headOf = id => {
    const b = id ? getBackend(id, settings) : null;
    return b ? { id: b.id, label: b.label } : null;
  };
  const backends = allBackends(settings).map(b => {
    const rec = mem.breakers[b.id];
    return {
      id: b.id,
      label: b.label,
      group: b.group,
      kinds: [...(b.kinds || [])],
      eligible: (b.kinds || []).some(k => isEligible(b, settings, k)),
      breaker: breakerState(rec, now),
      lastError: rec?.lastError ?? null,
      lastOkAt: rec?.lastOkAt ?? null,
      lastFailAt: rec?.lastFailAt ?? null
    };
  });

  let rimgoActive = null;
  try {
    const v = (await api.storage.session.get('rimgoActive'))?.rimgoActive;
    rimgoActive = typeof v === 'string' ? v : null;
  } catch {
    rimgoActive = null;
  }
  const rimgo = { preferred: settings.pages?.instance ?? null, active: rimgoActive };
  if (msg && msg.includeRimgo) rimgo.list = await rimgoList(settings, now);

  let configured = false;
  try {
    configured = !!validateProxyConfig(settings.proxy, family())?.ok;
  } catch {
    configured = false;
  }

  let allUrls = false;
  try {
    allUrls = !!(await api.permissions.contains({ origins: ['<all_urls>'] }));
  } catch {
    allUrls = false;
  }

  let tab = null;
  let tabPermission = null;
  const tabId = msg && Number.isInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
  if (tabId !== null) {
    const info = await tabInfo(tabId, settings, allUrls);
    tab = info.tab;
    tabPermission = info.permission;
  }

  return {
    version: api.runtime.getManifest().version,
    family: family(),
    effective: rt.effective || computeEffective(settings, rt, pausedUntil, now),
    mode: settings.mode,
    pausedUntil,
    canary: {
      verdict: rt.canary?.verdict ?? 'unknown',
      at: rt.canary?.at ?? 0,
      streak: rt.canary?.streak ?? 0,
      detail: rt.canary?.detail ?? null
    },
    heads: { image: headOf(rt.heads?.image), video: headOf(rt.heads?.video) },
    backends,
    rimgo,
    proxy: {
      configured,
      status: rt.proxy?.status ?? 'off',
      detail: rt.proxy?.detail ?? null,
      levelOfControl: rt.proxy?.levelOfControl ?? null
    },
    permissions: { allUrls, tab: tabPermission },
    tab
  };
}

// ---------------------------------------------------------------------------------------------
// ibx:recheck, ibx:debugSetCanary

async function recheck(msg) {
  const scope = msg && msg.scope === 'all' ? 'all' : 'canary';
  await runCanary('user');
  if (scope === 'all') {
    const eff = mem.rt.effective;
    if (eff !== 'off' && eff !== 'paused') await probeHeads();
    await applyState('recheck');
  }
  return getState({ tabId: msg && msg.tabId, includeRimgo: !!(msg && msg.includeRimgo) });
}

async function debugSetCanary(msg) {
  const settings = await getSettings(); // fresh: tests flip `debug` right before calling this
  if (settings.debug !== true) return { ok: false, reason: 'debug-off' };
  const verdict = VERDICTS.has(msg.verdict) ? msg.verdict : null;
  const streak = Number.isInteger(msg.streak) && msg.streak >= 0 ? msg.streak : null;
  if (!verdict || streak === null) return { ok: false, reason: 'invalid' };
  mem.rt.canary = { verdict, streak, at: Date.now(), detail: 'debug' };
  await persistRt();
  await applyState('debug');
  return { ok: true };
}
