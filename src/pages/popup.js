// Imgur Unblock (UK): toolbar popup (module M6, SPEC §5 M6 "Popup").
//
// Test hooks (§4.9): #ibx-pill[data-effective], #ibx-grant (permission banner), #ibx-recheck. E38 also reads
// #site-host (its text) and #site-stats (its text, hidden when there are no stats), proposed for §4.9 in SPEC v1.2.
// When opened as a normal tab with ?tab=<id> (E2E), that tab id is used instead of the active tab.

import { api, family, viewerUrl } from '../lib/api.js';
import { MSG, send } from '../lib/messages.js';
import { getSettings, saveSettings, setPause, effectiveSiteKey, isSiteDisabled } from '../lib/settings.js';
import { parseImgurUrl } from '../lib/imgur-url.js';
import {
  h, clear, setPill, relTime, copyText, setStatus, setBusy, errText, sleep, effectiveText, hostOf, shortUrl
} from '../ui/dom.js';

const FAMILY = family();
const CANARY_STALE_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const RESTORABLE_MODES = ['auto', 'always', 'ownproxy'];
const SITE_KEY_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const MAX_DISABLED_SITES = 100;
const MAX_SITE_LEN = 100;
const MAX_ITEMS = 50;
const PRIVATE_HINT_CHROMIUM = "InPrivate/Incognito windows: Imgur Unblock is not available there (Edge and Chrome can't open its Viewer in private windows).";

const params = new URLSearchParams(location.search);
const TAB_PARAM = /^\d+$/.test(params.get('tab') ?? '') ? Number(params.get('tab')) : null;
// Opened as an ordinary tab (tests): never window.close() after opening another tab.
const AS_TAB = TAB_PARAM !== null;

const VERDICT_SHORT = {
  blocked: 'blocked here (UK geoblock)',
  clear: 'works directly',
  'vpn-blocked': 'refused (VPN or data-centre address)',
  unknown: "couldn't check"
};
const OUTCOME_LABEL = {
  fixed: 'Fixed', recovered: 'Recovered', genuine: 'Shown', removed: 'Removed', failed: 'Failed',
  'needs-relay': 'Needs video relay', placeholder: 'Blocked'
};
const OUTCOME_TONE = {
  fixed: 'ok', recovered: 'ok', genuine: 'ok', removed: 'muted', failed: 'bad', 'needs-relay': 'warn', placeholder: 'warn'
};
const BREAKER_TONE = { closed: 'ok', 'half-open': 'warn', open: 'bad' };
const BREAKER_WORD = { closed: 'working', 'half-open': 'being retried', open: 'failing' };
const RIMGO_TONE = { ok: 'ok', gated: 'warn', degraded: 'warn', down: 'bad' };
const RIMGO_WORD = { ok: 'up', gated: 'bot check', degraded: 'struggling', down: 'down' };

const byId = id => document.getElementById(id);
const ui = {
  mainSwitch: byId('main-switch'),
  pill: byId('ibx-pill'),
  pauseBtn: byId('pause-btn'),
  pauseMenu: byId('pause-menu'),
  canaryLine: byId('canary-line'),
  bannerSlot: byId('banner-slot'),
  siteHost: byId('site-host'),
  siteNote: byId('site-note'),
  siteSwitchWrap: byId('site-switch-wrap'),
  siteSwitch: byId('site-switch'),
  siteStats: byId('site-stats'),
  siteReload: byId('site-reload'),
  siteReloadBtn: byId('site-reload-btn'),
  siteItems: byId('site-items'),
  siteItemsSummary: byId('site-items-summary'),
  siteItemList: byId('site-item-list'),
  routeImages: byId('route-images'),
  routeVideo: byId('route-video'),
  routePages: byId('route-pages'),
  routesNote: byId('routes-note'),
  recheck: byId('ibx-recheck'),
  linkOptions: byId('link-options'),
  linkPrivacy: byId('link-privacy'),
  copyDiag: byId('copy-diag'),
  privateHint: byId('private-hint'),
  msg: byId('popup-msg')
};

let tabId = null;
let snap = null;      // last StateSnapshot (§4.2)
let settings = null;  // last settings (§4.1.1)
let refreshTimer = 0;
let refreshSeq = 0;

// ---------------------------------------------------------------------------------------------
// Data

async function resolveTabId() {
  if (TAB_PARAM !== null) return TAB_PARAM;
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return Number.isInteger(tab?.id) && tab.id >= 0 ? tab.id : null;
  } catch {
    return null;
  }
}

async function fetchSnapshot() {
  const payload = { includeRimgo: true };
  if (tabId !== null) payload.tabId = tabId;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const s = await send(MSG.GET_STATE, payload, 8000);
      if (s && typeof s.effective === 'string') return s;
      lastErr = new Error(s?.detail || s?.reason || 'The background answered without a state');
    } catch (e) {
      lastErr = e;
    }
    await sleep(300);
  }
  throw lastErr ?? new Error('No answer from the background');
}

async function refresh() {
  const seq = ++refreshSeq;
  try {
    const [s, st] = await Promise.all([fetchSnapshot(), getSettings()]);
    if (seq !== refreshSeq) return;
    snap = s;
    settings = st;
    render();
  } catch (e) {
    if (seq !== refreshSeq) return;
    if (!snap) renderUnavailable(e);
    else setStatus(ui.msg, `Couldn't update the status: ${errText(e)}`, 'bad');
  }
}

function scheduleRefresh(delay = 300) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, delay);
}

// After our own writes the background re-applies its state with a short debounce. The storage
// listener normally catches the result; this second pass covers a missed or merged event.
function refreshSoon() {
  scheduleRefresh(250);
  setTimeout(() => scheduleRefresh(0), 1500);
}

function maybeRecheckCanary() {
  const at = Number(snap?.canary?.at) || 0;
  if (Date.now() - at <= CANARY_STALE_MS) return;
  send(MSG.RECHECK, { scope: 'canary' }, 20000).then(() => refresh(), () => { /* keep the old verdict */ });
}

// ---------------------------------------------------------------------------------------------
// Rendering

function render() {
  if (!snap || !settings) return;
  renderTop();
  renderBanner();
  renderSite();
  renderRoutes();
}

function isPaused(s) {
  return s.pausedUntil === -1 || Number(s.pausedUntil) > Date.now();
}

function renderTop() {
  const eff = snap.effective;
  setPill(ui.pill, eff, effectiveText(snap, settings.proxy));
  ui.pill.dataset.effective = eff;
  document.body.toggleAttribute('data-idle', !(eff === 'active' || eff === 'ownproxy'));

  const on = settings.mode !== 'off';
  ui.mainSwitch.checked = on;
  ui.mainSwitch.disabled = false;
  ui.mainSwitch.setAttribute('aria-label', on ? 'Imgur Unblock is on. Turn it off' : 'Imgur Unblock is off. Turn it on');

  const paused = isPaused(snap);
  ui.pauseBtn.disabled = !on;
  ui.pauseBtn.textContent = paused ? 'Paused' : 'Pause';
  for (const item of ui.pauseMenu.querySelectorAll('[data-pause]')) {
    item.disabled = item.dataset.pause === 'resume' ? !paused : false;
  }
  renderCanaryLine();
}

function renderCanaryLine() {
  const c = snap?.canary ?? {};
  ui.canaryLine.textContent = c.at
    ? `Imgur check: ${VERDICT_SHORT[c.verdict] ?? VERDICT_SHORT.unknown} · ${relTime(c.at)}`
    : 'Imgur check: not run yet';
}

function renderBanner() {
  const needed = snap.permissions?.tab === false;
  const existing = byId('ibx-grant');
  if (!needed) {
    if (existing) clear(ui.bannerSlot);
    return;
  }
  if (existing) return;
  const btn = h('button', { type: 'button', id: 'ibx-grant', class: 'btn btn-primary btn-small' }, 'Grant access');
  btn.addEventListener('click', onGrantClick);
  ui.bannerSlot.append(h('div', { class: 'banner', role: 'alert' },
    h('p', { class: 'banner-text' },
      h('strong', null, "Imgur Unblock can't see this site."),
      ' Without access it cannot fix imgur images here.'),
    btn));
}

function statsLine(st) {
  const n = k => Math.max(0, Number(st?.[k]) || 0);
  const fixed = n('fixed') + n('recovered');
  const relay = n('needsRelay');
  return `${fixed} fixed · ${relay} ${relay === 1 ? 'needs' : 'need'} a video relay · ${n('removed')} removed · ${n('failed')} failed`;
}

function hasActivity(t) {
  const st = t?.stats ?? {};
  return (Array.isArray(t?.items) && t.items.length > 0)
    || ['fixed', 'recovered', 'removed', 'failed', 'needsRelay'].some(k => Number(st[k]) > 0);
}

function renderItems(t) {
  const items = Array.isArray(t.items) ? t.items.slice(0, MAX_ITEMS) : [];
  ui.siteItems.hidden = items.length === 0;
  ui.siteItemsSummary.textContent = `Items on this page (${items.length})`;
  clear(ui.siteItemList).append(...items.map(itemRow));
}

function renderSite() {
  const t = snap.tab;
  ui.siteReload.hidden = ui.siteReload.hidden || !t?.host;
  if (t && !t.host && hasActivity(t)) {
    // Not a web site, but this tab has stats (the top-level Viewer reports what it showed) and the badge counts them.
    // Explain the badge: stats and items, but no site switch (there is no site to switch off).
    ui.siteHost.textContent = 'This page';
    ui.siteNote.textContent = 'Not a web site: there is no site switch here.';
    ui.siteSwitchWrap.hidden = true;
    ui.siteStats.hidden = false;
    ui.siteStats.textContent = statsLine(t.stats);
    renderItems(t);
    return;
  }
  if (!t || !t.host) {
    // getState returns a tab (host null) for every non-web tab, so only a hidden URL (no access) is a site here.
    const noAccess = snap.permissions?.tab === false;
    ui.siteHost.textContent = noAccess ? 'This site' : 'No web page in this tab';
    ui.siteNote.textContent = noAccess
      ? 'Grant access above to fix imgur content on this site.'
      : 'Imgur Unblock works on web pages (http and https).';
    ui.siteSwitchWrap.hidden = true;
    ui.siteStats.textContent = '';
    ui.siteStats.hidden = true;
    ui.siteItems.hidden = true;
    return;
  }
  ui.siteHost.textContent = t.host;
  ui.siteSwitchWrap.hidden = false;
  ui.siteSwitch.disabled = false;
  ui.siteSwitch.checked = !t.siteDisabled;
  ui.siteSwitch.setAttribute('aria-label', `Fix imgur on ${t.host}`);
  const via = (settings.disabledSites ?? []).filter(e => e !== t.host && isSiteDisabled(t.host, [e]));
  ui.siteNote.textContent = t.siteDisabled
    ? (via.length ? `Off on this site (through ${via[0]})` : 'Off on this site')
    : 'On for this site';

  ui.siteStats.hidden = false;
  ui.siteStats.textContent = statsLine(t.stats);
  renderItems(t);
}

function canOpenInViewer(url) {
  try { return !!url && parseImgurUrl(url) !== null; } catch { return false; }
}

function itemRow(it) {
  const url = typeof it?.url === 'string' ? it.url : '';
  const outcome = String(it?.outcome ?? '');
  const parts = [
    h('span', { class: 'item-outcome', dataset: { tone: OUTCOME_TONE[outcome] ?? 'muted' } },
      OUTCOME_LABEL[outcome] ?? outcome),
    h('span', { class: 'item-url', title: url }, shortUrl(url, 36))
  ];
  if (canOpenInViewer(url)) {
    parts.push(h('button', {
      type: 'button', class: 'btn btn-small btn-ghost',
      'aria-label': `Open ${shortUrl(url, 60)} in the viewer`,
      onclick: () => openTab(`${viewerUrl()}#${url}`)
    }, 'Open'));
  }
  return h('li', { class: 'item' }, parts);
}

function setRoute(link, value, tone, title) {
  link.querySelector('.route-value').textContent = value;
  link.querySelector('.route-dot').dataset.tone = tone;
  link.title = title;
}

function renderRoutes() {
  const backends = Array.isArray(snap.backends) ? snap.backends : [];
  const breakerOf = id => backends.find(b => b.id === id)?.breaker ?? 'closed';

  const img = snap.heads?.image;
  if (img) {
    const b = breakerOf(img.id);
    setRoute(ui.routeImages, img.label, BREAKER_TONE[b] ?? 'muted', `Images go through ${img.label} (${BREAKER_WORD[b] ?? b})`);
  } else {
    setRoute(ui.routeImages, 'No image relay available', 'bad', 'Every image relay is switched off. Open Options to choose one.');
  }

  const vid = snap.heads?.video;
  if (vid) {
    const b = breakerOf(vid.id);
    setRoute(ui.routeVideo, vid.label, BREAKER_TONE[b] ?? 'muted', `Videos go through ${vid.label} (${BREAKER_WORD[b] ?? b})`);
  } else {
    setRoute(ui.routeVideo, 'Not set up', 'muted', 'No video relay is switched on. Open Options to set one up.');
  }

  const origin = snap.rimgo?.active || snap.rimgo?.preferred || '';
  const host = hostOf(origin) || 'No mirror';
  const entry = Array.isArray(snap.rimgo?.list) ? snap.rimgo.list.find(i => i?.origin === origin) : null;
  // The background reports 'unknown' when it has no fresh health record for the mirror.
  const state = Object.hasOwn(RIMGO_WORD, entry?.state ?? '') ? entry.state : null;
  setRoute(ui.routePages, state ? `${host} · ${RIMGO_WORD[state] ?? state}` : host,
    RIMGO_TONE[state] ?? 'muted', state ? `Pages open on ${host} (${RIMGO_WORD[state] ?? state})` : `Pages open on ${host}`);

  const notes = {
    standby: 'Relays are not in use while imgur works directly.',
    ownproxy: 'Relays are not in use: imgur goes through your own proxy.',
    paused: 'Relays are not in use while paused.',
    off: 'Relays are not in use while Imgur Unblock is off.'
  };
  const note = notes[snap.effective] ?? '';
  ui.routesNote.textContent = note;
  ui.routesNote.hidden = !note;
  byId('routes').classList.toggle('is-idle', !!note);
}

function renderUnavailable(e) {
  setPill(ui.pill, 'error', "Can't reach the extension");
  delete ui.pill.dataset.effective;
  ui.canaryLine.textContent = `The background isn't answering (${errText(e)}). Try Recheck in a moment.`;
  ui.mainSwitch.disabled = true;
  ui.pauseBtn.disabled = true;
}

// ---------------------------------------------------------------------------------------------
// Actions

async function openTab(url) {
  try {
    await api.tabs.create({ url });
  } catch (e) {
    setStatus(ui.msg, `Couldn't open a tab: ${errText(e)}`, 'bad');
    return;
  }
  if (!AS_TAB) window.close();
}

async function openOptions(hash = '') {
  if (!hash) {
    try {
      await api.runtime.openOptionsPage();
      if (!AS_TAB) window.close();
      return;
    } catch { /* fall back to a plain tab */ }
  }
  await openTab(api.runtime.getURL(`pages/options.html${hash}`));
}

// §4.0: permissions.request must be the first statement of the click handler (Firefox user-input rule).
function onGrantClick() {
  const request = api.permissions.request({ origins: ['<all_urls>'] });
  const btn = byId('ibx-grant');
  setBusy(btn, true);
  request.then(
    granted => setStatus(ui.msg,
      granted ? 'Access granted. Reload the page to fix its imgur images.' : 'Access was not granted.',
      granted ? 'ok' : 'warn'),
    e => setStatus(ui.msg, `Couldn't ask for access: ${errText(e)}`, 'bad')
  ).finally(() => {
    setBusy(btn, false);
    refreshSoon();
  });
}

async function onMainSwitch() {
  const turnOn = ui.mainSwitch.checked;
  const cur = settings?.mode ?? 'auto';
  const last = RESTORABLE_MODES.includes(settings?.lastMode) ? settings.lastMode : 'auto';
  let patch;
  if (turnOn) {
    let mode = last;
    // Own proxy can only come back if a proxy is still configured.
    if (mode === 'ownproxy' && !(settings?.proxy?.host && settings?.proxy?.port > 0)) mode = 'auto';
    patch = { mode };
  } else {
    patch = { mode: 'off', lastMode: RESTORABLE_MODES.includes(cur) ? cur : last };
  }
  ui.mainSwitch.disabled = true;
  try {
    settings = await saveSettings(patch);
    setStatus(ui.msg, turnOn ? 'Imgur Unblock is on.' : 'Imgur Unblock is off.', 'ok', { clearAfter: 2500 });
  } catch (e) {
    ui.mainSwitch.checked = !turnOn;
    setStatus(ui.msg, errText(e), 'bad');
  } finally {
    ui.mainSwitch.disabled = false;
  }
  refreshSoon();
}

async function onSiteSwitch() {
  const host = snap?.tab?.host;
  if (!host || !settings) return;
  const enable = ui.siteSwitch.checked;
  const key = effectiveSiteKey(host);
  const current = Array.isArray(settings.disabledSites) ? settings.disabledSites : [];
  let next;
  if (enable) {
    // Remove the entry for this site and any parent-domain entry that covers it.
    next = current.filter(e => !isSiteDisabled(key, [e]));
  } else {
    if (!key || key.length > MAX_SITE_LEN || !SITE_KEY_RE.test(key)) {
      ui.siteSwitch.checked = true;
      setStatus(ui.msg, `Imgur Unblock can't be turned off for “${host}”. Use Options → Sites for named sites.`, 'bad');
      return;
    }
    if (isSiteDisabled(key, current)) next = current;
    else if (current.length >= MAX_DISABLED_SITES) {
      ui.siteSwitch.checked = true;
      setStatus(ui.msg, `You can turn it off on at most ${MAX_DISABLED_SITES} sites. Remove some in Options → Sites.`, 'bad');
      return;
    } else next = [...current, key];
  }
  ui.siteSwitch.disabled = true;
  try {
    settings = await saveSettings({ disabledSites: next });
    ui.siteReload.hidden = false;
    setStatus(ui.msg, enable ? `Imgur Unblock is on for ${key}.` : `Imgur Unblock is off for ${key}.`, 'ok', { clearAfter: 3000 });
  } catch (e) {
    ui.siteSwitch.checked = !enable;
    setStatus(ui.msg, errText(e), 'bad');
  } finally {
    ui.siteSwitch.disabled = false;
  }
  refreshSoon();
}

async function onReloadTab() {
  if (tabId === null) return;
  try {
    await api.tabs.reload(tabId);
    ui.siteReload.hidden = true;
    if (!AS_TAB) window.close();
  } catch (e) {
    setStatus(ui.msg, `Couldn't reload the page: ${errText(e)}`, 'bad');
  }
}

async function doPause(kind) {
  closeMenu(true);
  try {
    if (kind === 'hour') await setPause(Date.now() + HOUR_MS);
    else if (kind === 'restart') await setPause(-1);
    else await setPause(0);
    const msg = kind === 'resume' ? 'Resumed.' : (kind === 'hour' ? 'Paused for 1 hour.' : 'Paused until the browser restarts.');
    setStatus(ui.msg, msg, 'ok', { clearAfter: 2500 });
  } catch (e) {
    setStatus(ui.msg, errText(e), 'bad');
  }
  refreshSoon();
}

async function onRecheck() {
  setBusy(ui.recheck, true, 'Checking…');
  setStatus(ui.msg, 'Checking imgur and the relays…', 'muted');
  try {
    await send(MSG.RECHECK, { scope: 'all' }, 60000);
    setStatus(ui.msg, 'Check complete.', 'ok', { clearAfter: 2500 });
  } catch (e) {
    setStatus(ui.msg, `The check didn't finish: ${errText(e)}`, 'bad');
  } finally {
    setBusy(ui.recheck, false);
  }
  await refresh();
}

async function onCopyDiag() {
  if (!snap) {
    setStatus(ui.msg, 'Nothing to copy yet.', 'warn', { clearAfter: 2500 });
    return;
  }
  const ok = await copyText(JSON.stringify(snap, null, 2));
  setStatus(ui.msg, ok ? 'Diagnostic copied to the clipboard.' : "Couldn't copy to the clipboard.", ok ? 'ok' : 'bad', { clearAfter: 3000 });
}

// ---------------------------------------------------------------------------------------------
// Pause menu (keyboard: Esc closes, arrows move, Home/End jump)

function menuItems() {
  return Array.from(ui.pauseMenu.querySelectorAll('[role="menuitem"]')).filter(b => !b.disabled);
}

function openMenu() {
  ui.pauseMenu.hidden = false;
  ui.pauseBtn.setAttribute('aria-expanded', 'true');
  menuItems()[0]?.focus();
}

function closeMenu(focusButton = false) {
  if (ui.pauseMenu.hidden) return;
  ui.pauseMenu.hidden = true;
  ui.pauseBtn.setAttribute('aria-expanded', 'false');
  if (focusButton) ui.pauseBtn.focus();
}

function onMenuKey(e) {
  const items = menuItems();
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
  else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
  else if (e.key === 'Tab') closeMenu(false);
}

// ---------------------------------------------------------------------------------------------
// Wiring

function wire() {
  ui.mainSwitch.addEventListener('change', onMainSwitch);
  ui.siteSwitch.addEventListener('change', onSiteSwitch);
  ui.siteReloadBtn.addEventListener('click', onReloadTab);
  ui.recheck.addEventListener('click', onRecheck);
  ui.copyDiag.addEventListener('click', onCopyDiag);

  ui.pauseBtn.addEventListener('click', () => (ui.pauseMenu.hidden ? openMenu() : closeMenu(true)));
  ui.pauseMenu.addEventListener('keydown', onMenuKey);
  for (const item of ui.pauseMenu.querySelectorAll('[data-pause]')) {
    item.addEventListener('click', () => doPause(item.dataset.pause));
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !ui.pauseMenu.hidden) { e.preventDefault(); closeMenu(true); }
  });
  document.addEventListener('click', e => {
    if (!ui.pauseMenu.hidden && !e.target.closest?.('.menu-wrap')) closeMenu(false);
  });

  // Links open extension pages in a tab (inside the popup they would navigate the popup itself).
  ui.linkOptions.addEventListener('click', e => { e.preventDefault(); openOptions(''); });
  ui.linkPrivacy.addEventListener('click', e => { e.preventDefault(); openOptions('#privacy'); });
  for (const [link, hash] of [[ui.routeImages, '#images'], [ui.routeVideo, '#video'], [ui.routePages, '#pages']]) {
    link.addEventListener('click', e => { e.preventDefault(); openOptions(hash); });
  }
}

function subscribe() {
  api.storage.onChanged.addListener((changes, area) => {
    const keys = Object.keys(changes ?? {});
    const relevant =
      (area === 'sync' && keys.includes('settings')) ||
      (area === 'local' && keys.some(k => k === 'pause' || k === 'rimgoHealth')) ||
      (area === 'session' && keys.some(k => k === 'rt' || k === 'tabs' || k === 'breakers' || k === 'rimgoActive'));
    if (relevant) scheduleRefresh(300);
  });
  // Keep "… min ago" current without messaging the background.
  setInterval(() => { if (snap) renderCanaryLine(); }, 30000);
}

async function showPrivateHint() {
  if (FAMILY !== 'firefox') {
    // manifest.chromium.json declares "incognito": "not_allowed": say so instead of failing silently there.
    ui.privateHint.textContent = PRIVATE_HINT_CHROMIUM;
    ui.privateHint.hidden = false;
    return;
  }
  try {
    const allowed = await api.extension.isAllowedIncognitoAccess();
    ui.privateHint.hidden = allowed === true;
  } catch {
    ui.privateHint.hidden = true;
  }
}

async function init() {
  wire();
  tabId = await resolveTabId();
  await refresh();
  subscribe();
  if (snap) maybeRecheckCanary();
  showPrivateHint();
}

init().catch(e => renderUnavailable(e));
