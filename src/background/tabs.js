// Per-tab stats and badge (SPEC §5 M2 "tabs.js"). Stats live in memory and are flushed to
// storage.session `tabs` at most once per second; tabs without stats never cause a write.

import { api } from '../lib/api.js';
import { isSiteDisabled } from '../lib/settings.js';
import { parseImgurUrl } from '../lib/imgur-url.js';
import { runCanary } from './canary.js';
import { mem, whenReady, currentSettings, senderKind, log, errText } from './state.js';

const COUNTER_FOR = Object.freeze({
  fixed: 'fixed',
  recovered: 'recovered',
  genuine: 'recovered',
  removed: 'removed',
  failed: 'failed',
  'needs-relay': 'needsRelay'
});
const MAX_ITEMS = 50;
const MAX_EVENTS = 50;
const FLUSH_MIN_GAP_MS = 1000;
const BADGE_COLORS = Object.freeze({ off: '#6b7280', warn: '#b45309', ok: '#15803d' });
const VIAS = new Set(['dnr', 'src', 'blob', 'iframe', 'viewer']);

const dirty = new Set();
let flushTimer = null;
let lastFlushAt = 0;
const hosts = new Map(); // tabId (string) → lowercase hostname of the tab's http(s) URL

function emptyStats() {
  return { fixed: 0, recovered: 0, removed: 0, failed: 0, needsRelay: 0, items: [] };
}

function hostOf(url) {
  if (typeof url !== 'string' || !/^https?:/i.test(url)) return null;
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** In-memory stats of a tab, or null. */
export function statsFor(tabId) {
  const s = mem.tabs[String(tabId)];
  return s && typeof s === 'object' ? s : null;
}

function markDirty(key) {
  dirty.add(String(key));
  if (flushTimer) return;
  const wait = Math.max(0, FLUSH_MIN_GAP_MS - (Date.now() - lastFlushAt));
  flushTimer = setTimeout(() => {
    flush().catch(e => log('tabs', 'flush-failed', errText(e)));
  }, wait);
}

async function flush() {
  flushTimer = null;
  lastFlushAt = Date.now();
  const ids = [...dirty];
  dirty.clear();
  if (!ids.length) return;
  try {
    await api.storage.session.set({ tabs: mem.tabs });
  } catch (e) {
    log('tabs', 'session-write-failed', errText(e));
  }
  const settings = await currentSettings();
  for (const id of ids) {
    if (mem.tabs[id]) await setBadge(Number(id), badgeFor(id, settings, hosts.get(id)));
  }
}

/** Badge for a tab per §5 M2 (text '' clears it). */
function badgeFor(tabId, settings, host) {
  if (settings?.ui?.badge !== 'count') return { text: '' };
  const eff = mem.rt.effective;
  if (eff !== 'active' && eff !== 'ownproxy') return { text: '' };
  if (host && isSiteDisabled(host, settings.disabledSites || [])) return { text: 'off', color: BADGE_COLORS.off };
  const s = statsFor(tabId);
  if (s && (s.failed || 0) + (s.needsRelay || 0) > 0) return { text: '!', color: BADGE_COLORS.warn };
  const n = s ? (s.fixed || 0) + (s.recovered || 0) : 0;
  if (n > 0) return { text: n > 999 ? '999+' : String(n), color: BADGE_COLORS.ok };
  return { text: '' };
}

async function setBadge(tabId, badge) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    await api.action.setBadgeText({ tabId, text: badge.text });
    if (badge.color) await api.action.setBadgeBackgroundColor({ tabId, color: badge.color });
  } catch {
    /* the tab is gone */
  }
}

/** Canonical video URL (https://i.imgur.com/{id}.mp4) of a report URL; null for anything else. */
function videoKeyOf(url) {
  const p = parseImgurUrl(url);
  return p && p.kind === 'video' ? p.canonical : null;
}

/**
 * A video the content script replaces with a Viewer embed is reported twice into the same tab: once by the content
 * script when it swaps the element ('recovered' via 'iframe', or 'needs-relay'; §5 M4 replaceVideo step 4), and
 * once by the embedded Viewer with the real outcome (via 'viewer'; §5 M5 renderVideo). The content script's event
 * is provisional: the Viewer's outcome for the same video replaces it, whichever arrives first, so one video counts
 * once and never as both "recovered" and "failed".
 * → false when the event must be dropped.
 */
function reconcileVideo(s, ev, url, fromContent) {
  const vkey = videoKeyOf(url);
  if (!vkey) return true;
  const provisional = fromContent && (ev.via === 'iframe' || ev.outcome === 'needs-relay');
  if (provisional) {
    // The embedded Viewer already reported this video's real outcome.
    return !s.items.some(it => it.via === 'viewer' && videoKeyOf(it.url) === vkey);
  }
  if (ev.via === 'viewer') {
    const i = s.items.findIndex(it => it.via === 'iframe' && videoKeyOf(it.url) === vkey);
    if (i >= 0) {
      const [old] = s.items.splice(i, 1);
      const c = COUNTER_FOR[old.outcome];
      if (c && s[c] > 0) s[c]--;
    }
  }
  return true;
}

/**
 * ibx:report events → counters and items of sender.tab.id. A 'placeholder' event re-probes the canary while the
 * content scripts are passive: in auto mode while standing by, and in own-proxy mode (a placeholder means the proxy
 * exits in the UK or is being bypassed). In 'active' the verdict is already acted on.
 */
export async function applyReport(msg, sender) {
  await whenReady();
  const events = Array.isArray(msg && msg.events) ? msg.events.slice(0, MAX_EVENTS) : [];
  if (!events.length) return;
  const tabId = sender && sender.tab ? sender.tab.id : undefined;
  const hasTab = Number.isInteger(tabId) && tabId >= 0;
  const key = hasTab ? String(tabId) : null;
  if (hasTab && sender.tab.url) {
    const h = hostOf(sender.tab.url);
    if (h) hosts.set(key, h);
  }
  const fromContent = senderKind(sender) === 'content';

  let sawPlaceholder = false;
  let touched = false;
  const now = Date.now();
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.outcome === 'placeholder') {
      sawPlaceholder = true;
      continue;
    }
    const counter = COUNTER_FOR[ev.outcome];
    if (!counter || !hasTab) continue;
    const url = typeof ev.url === 'string' && ev.url.length <= 2048 ? ev.url : null;
    if (!url || !parseImgurUrl(url)) continue; // items only ever hold imgur URLs, never page URLs
    const s = mem.tabs[key] || (mem.tabs[key] = emptyStats());
    if (!Array.isArray(s.items)) s.items = [];
    if (!reconcileVideo(s, ev, url, fromContent)) continue;
    s[counter] = (s[counter] || 0) + 1;
    const item = { url, outcome: ev.outcome, at: now };
    if (typeof ev.backendId === 'string' && ev.backendId && ev.backendId.length <= 64) item.backendId = ev.backendId;
    // A content-script 'needs-relay' always comes from a replaced video (provisional, like via 'iframe').
    const via = fromContent && ev.outcome === 'needs-relay' && videoKeyOf(url) ? 'iframe' : ev.via;
    if (VIAS.has(via)) item.via = via;
    s.items.unshift(item);
    if (s.items.length > MAX_ITEMS) s.items.length = MAX_ITEMS;
    touched = true;
  }
  if (touched) markDirty(key);

  if (sawPlaceholder) {
    const settings = await currentSettings();
    const eff = mem.rt.effective;
    if ((settings.mode === 'auto' && eff === 'standby') || eff === 'ownproxy') {
      runCanary('placeholder').catch(e => log('tabs', 'canary-failed', errText(e)));
    }
  }
}

/** tabs.onUpdated: 'loading' clears stats in memory (no write for tabs without stats); 'complete' sets the badge. */
export async function onTabUpdated(tabId, changeInfo, tab) {
  if (!changeInfo || (changeInfo.status !== 'loading' && changeInfo.status !== 'complete')) return;
  await whenReady();
  const key = String(tabId);
  const url = (tab && tab.url) || changeInfo.url;
  if (typeof url === 'string') {
    const h = hostOf(url);
    if (h) hosts.set(key, h);
    else hosts.delete(key);
  }
  if (changeInfo.status === 'loading') {
    if (mem.tabs[key]) {
      delete mem.tabs[key];
      markDirty(key);
    }
    return;
  }
  const settings = await currentSettings();
  const badge = badgeFor(key, settings, hosts.get(key));
  if (badge.text === 'off' || mem.tabs[key]) await setBadge(tabId, badge);
}

/** tabs.onRemoved: drop the stats (from session on the next flush). */
export function onTabRemoved(tabId) {
  const key = String(tabId);
  hosts.delete(key);
  if (mem.tabs[key]) {
    delete mem.tabs[key];
    markDirty(key);
  }
}

/** Re-applies every tab's badge (after an effective-state or badge-setting change). */
export async function refreshBadges() {
  await whenReady();
  const settings = await currentSettings();
  let tabs = [];
  try {
    tabs = (await api.tabs.query({})) || [];
  } catch {
    return;
  }
  for (const t of tabs) {
    if (!t || !Number.isInteger(t.id) || t.id < 0) continue;
    const key = String(t.id);
    const h = hostOf(t.url);
    if (h) hosts.set(key, h);
    await setBadge(t.id, badgeFor(key, settings, h || hosts.get(key)));
  }
}
