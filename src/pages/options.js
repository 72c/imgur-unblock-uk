// Imgur Unblock (UK): options page (module M6, SPEC §5 M6 "Options").
//
// Sections, anchored by id: #general #sites #images #video #pages #proxy #privacy #diagnostics.
// Test hooks (§4.9): #proxy-scheme #proxy-host #proxy-port #proxy-user #proxy-pass #proxy-remember
// #proxy-grant #proxy-test #proxy-save and #proxy-result[data-result] (the last ProxyTestResult.result).

import { api, family, viewerUrl } from '../lib/api.js';
import { MSG, EMBED_SIZE, send } from '../lib/messages.js';
import {
  DEFAULT_SETTINGS, getSettings, saveSettings, onSettingsChanged, getPause, setPause, onPauseChanged,
  validateRelayTemplate, canonicalRelayTemplate, validateProxyConfig, normalizeSite, isSiteDisabled
} from '../lib/settings.js';
import { allBackends, chainFor, isEligible } from '../lib/backends.js';
import { refreshRemoteList, checkInstance } from '../lib/rimgo.js';
import { readDiag, clearDiag } from '../lib/diag.js';
import { loadRememberedCreds, saveRememberedCreds, clearRememberedCreds } from '../lib/secrets.js';
import {
  h, clear, pill, setPill, toneFor, relTime, fmtClock, copyText, setStatus, setBusy, errText, sleep,
  effectiveText, failureText, hostOf, downloadText, labelToggles
} from '../ui/dom.js';

const FAMILY = family();
const HOUR_MS = 60 * 60 * 1000;
const RESTORABLE_MODES = ['auto', 'always', 'ownproxy'];
const MAX_SITES = 100;
const MAX_CUSTOM_RELAYS = 3;
const MAX_CUSTOM_INSTANCES = 10;
const CUSTOM_IDS = ['custom-1', 'custom-2', 'custom-3'];
const LABEL_MAX = 40;
const PROBE_GAP_MS = 5200;         // the background accepts one ibx:probeRelay per 5 s (§5 M2 health)
const TEST_VIDEO = 'https://i.imgur.com/1VkpwcL.mp4';
const TEST_VIDEO_TIMEOUT_MS = 30000;
const SCHEMES = ['http', 'https', 'socks5', 'socks4'];
const GROUP_LABEL = { core: 'Built-in', relay: 'Relay', community: 'Community', custom: 'Your relay', archive: 'Archive' };
const RIMGO_STATE_TEXT = { ok: 'Up', gated: 'Bot check', degraded: 'Struggling', down: 'Down' };
const MODE_SAVED = {
  auto: 'Auto: imgur is relayed while it is blocked here.',
  always: 'Always relay: imgur is relayed even when it seems to work directly.',
  ownproxy: 'Own proxy: imgur goes through your proxy.',
  off: 'Off: imgur is left alone.'
};
const PROXY_RESULT_TEXT = {
  'uk-exit': "Your proxy's exit is in the UK, or it isn't being used.",
  'imgur-blocks-ip': "Imgur blocks this server's IP — try another location.",
  'auth-failed': 'Wrong username or password.',
  unreachable: "Can't reach the proxy.",
  'not-controllable': 'Another extension (e.g. a VPN) controls proxy settings.',
  'needs-permission': 'Permission needed. Click “Allow proxy access” first.'
};

const byId = id => document.getElementById(id);
const ui = {
  statePill: byId('state-pill'),
  version: byId('version'),
  accessBanner: byId('access-banner'),
  accessGrant: byId('access-grant'),
  modeRadios: Array.from(document.querySelectorAll('input[name="mode"]')),
  modeStatus: byId('mode-status'),
  pauseState: byId('pause-state'),
  pauseHour: byId('pause-hour'),
  pauseRestart: byId('pause-restart'),
  pauseResume: byId('pause-resume'),
  pauseStatus: byId('pause-status'),
  optBadge: byId('opt-badge'),
  optEmbeds: byId('opt-embeds'),
  generalStatus: byId('general-status'),
  siteForm: byId('site-form'),
  siteInput: byId('site-input'),
  siteError: byId('site-error'),
  siteList: byId('site-list'),
  siteEmpty: byId('site-empty'),
  siteCount: byId('site-count'),
  imageChain: byId('image-chain'),
  imageChainNote: byId('image-chain-note'),
  imageStatus: byId('image-status'),
  relayFormImage: byId('relay-form-image'),
  relayFormVideo: byId('relay-form-video'),
  optAllowRelay: byId('opt-allow-relay'),
  optAllowCommunity: byId('opt-allow-community'),
  optPreferSeekable: byId('opt-prefer-seekable'),
  videoToggleStatus: byId('video-toggle-status'),
  videoChain: byId('video-chain'),
  videoChainNote: byId('video-chain-note'),
  videoStatus: byId('video-status'),
  videoTest: byId('video-test'),
  videoTestStatus: byId('video-test-status'),
  videoTestSlot: byId('video-test-slot'),
  instanceList: byId('instance-list'),
  instanceNote: byId('instance-note'),
  instanceRefresh: byId('instance-refresh'),
  instanceStatus: byId('instance-status'),
  instanceForm: byId('instance-form'),
  instanceInput: byId('instance-input'),
  instanceError: byId('instance-error'),
  customInstanceList: byId('custom-instance-list'),
  optAutoSwitch: byId('opt-auto-switch'),
  optPreferNoData: byId('opt-prefer-nodata'),
  singlePostRadios: Array.from(document.querySelectorAll('input[name="singlePosts"]')),
  albumRadios: Array.from(document.querySelectorAll('input[name="albums"]')),
  pagesStatus: byId('pages-status'),
  proxyCurrent: byId('proxy-current'),
  proxyCurrentPill: byId('proxy-current-pill'),
  proxyCurrentText: byId('proxy-current-text'),
  proxyStop: byId('proxy-stop'),
  pForm: byId('proxy-form'),
  pScheme: byId('proxy-scheme'),
  pHost: byId('proxy-host'),
  pHostErr: byId('proxy-host-err'),
  pPort: byId('proxy-port'),
  pPortErr: byId('proxy-port-err'),
  pUser: byId('proxy-user'),
  pUserErr: byId('proxy-user-err'),
  pPass: byId('proxy-pass'),
  pPassToggle: byId('proxy-pass-toggle'),
  pRemember: byId('proxy-remember'),
  pSocksNote: byId('proxy-socks-note'),
  pError: byId('proxy-error'),
  pGrantDesc: byId('proxy-grant-desc'),
  pGrant: byId('proxy-grant'),
  pPermState: byId('proxy-perm-state'),
  pTest: byId('proxy-test'),
  pSave: byId('proxy-save'),
  pForget: byId('proxy-forget'),
  pResult: byId('proxy-result'),
  pSaveStatus: byId('proxy-save-status'),
  caveatChromium: byId('caveat-chromium'),
  pv: {
    ddg: byId('pv-ddg'), imgup: byId('pv-imgup'), community: byId('pv-community'),
    custom: byId('pv-custom'), rimgo: byId('pv-rimgo'), proxy: byId('pv-proxy')
  },
  diagRecheck: byId('diag-recheck'),
  diagCopy: byId('diag-copy'),
  diagExport: byId('diag-export'),
  diagClear: byId('diag-clear'),
  diagStatus: byId('diag-status'),
  diagSummary: byId('diag-summary'),
  diagState: byId('diag-state'),
  diagEmpty: byId('diag-empty'),
  diagLog: byId('diag-log'),
  diagLogBody: byId('diag-log-body'),
  resetBtn: byId('reset-btn'),
  resetConfirm: byId('reset-confirm'),
  resetYes: byId('reset-yes'),
  resetNo: byId('reset-no'),
  resetStatus: byId('reset-status')
};

let settings = null;           // latest settings (§4.1.1)
let snap = null;               // latest StateSnapshot with includeRimgo (§4.2)
let snapError = null;
let pausedUntil = 0;
let snapTimer = 0;
let snapSeq = 0;
let diagTimer = 0;
let pauseTimer = 0;
let permSeq = 0;
let videoTestRun = 0;
let lastProxyTest = null;      // { result, cfgKey }
const rowMessages = new Map(); // backend id → { text, tone }, shown inside its relay row
const testingIds = new Set();  // custom relay ids whose probe gate is running
const dirty = new WeakSet();   // proxy form fields the user has edited (never overwritten)

// ---------------------------------------------------------------------------------------------
// Small helpers

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function fieldErr(input, el, msg) {
  if (input) {
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  setStatus(el, msg, msg ? 'bad' : '');
  return !msg;
}

// Re-render a container and keep keyboard focus on the "same" control (matched by data-fk).
function rerender(container, build, fallbackFocus = null) {
  const active = document.activeElement;
  const key = active && container.contains(active) ? active.dataset?.fk ?? null : null;
  build();
  if (!key) return;
  const next = Array.from(container.querySelectorAll('[data-fk]')).find(el => el.dataset.fk === key);
  if (next) next.focus({ preventScroll: true });
  else fallbackFocus?.focus({ preventScroll: true });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Validate a rimgo origin as §4.1.1 requires: https, no path/query/hash, no IP literal or localhost. */
function normalizeOrigin(input) {
  let s = String(input ?? '').trim();
  if (!s) return { error: 'Enter the address of a rimgo mirror, for example https://rimgo.example.org.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return { error: "That isn't a valid web address." }; }
  if (u.protocol !== 'https:') return { error: 'The mirror must use https://.' };
  if (u.username || u.password) return { error: "The address can't contain a user name or password." };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) {
    return { error: "Enter only the mirror's address, without a path (for example https://rimgo.example.org)." };
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
      || host.startsWith('[') || host.includes(':')) {
    return { error: "Use the mirror's domain name, not localhost or an IP address." };
  }
  return { origin: u.origin };
}

// ---------------------------------------------------------------------------------------------
// Background state

async function fetchSnapshot() {
  const s = await send(MSG.GET_STATE, { includeRimgo: true }, 10000);
  if (!s || typeof s.effective !== 'string') {
    throw new Error(s?.detail || s?.reason || 'The background answered without a state');
  }
  return s;
}

async function refreshSnapshot() {
  const seq = ++snapSeq;
  try {
    const s = await fetchSnapshot();
    if (seq !== snapSeq) return;
    snap = s;
    snapError = null;
  } catch (e) {
    if (seq !== snapSeq) return;
    snapError = e;
  }
  renderAll();
}

function scheduleSnapshot(delay = 300) {
  clearTimeout(snapTimer);
  snapTimer = setTimeout(refreshSnapshot, delay);
}

async function save(patch, statusEl, okMsg) {
  try {
    settings = await saveSettings(patch);
    if (statusEl) setStatus(statusEl, okMsg ?? '', okMsg ? 'ok' : '', { clearAfter: okMsg ? 5000 : 0 });
    renderAll();
    scheduleSnapshot(600);
    return true;
  } catch (e) {
    if (statusEl) setStatus(statusEl, errText(e), 'bad');
    renderAll(); // put every control back to the stored value
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering

function renderAll() {
  if (!settings) return;
  renderHeader();
  renderGeneral();
  renderPause();
  renderSites();
  renderChains();
  renderVideoToggles();
  renderInstances();
  renderPagesControls();
  renderProxyStatus();
  renderPrivacy();
  renderDiagState();
}

function renderHeader() {
  if (snap) setPill(ui.statePill, snap.effective, effectiveText(snap, settings.proxy));
  else if (snapError) setPill(ui.statePill, 'error', 'Background not answering');
  ui.accessBanner.hidden = !(snap?.permissions && snap.permissions.allUrls === false);
}

function renderGeneral() {
  for (const r of ui.modeRadios) r.checked = r.value === settings.mode;
  ui.optBadge.checked = settings.ui?.badge === 'count';
  ui.optEmbeds.checked = settings.embeds?.replace !== false;
}

function renderPause() {
  const now = Date.now();
  const paused = pausedUntil === -1 || pausedUntil > now;
  const off = settings?.mode === 'off';
  if (pausedUntil === -1) ui.pauseState.textContent = 'Paused until the browser restarts.';
  else if (pausedUntil > now) ui.pauseState.textContent = `Paused until ${fmtClock(pausedUntil)}.`;
  else ui.pauseState.textContent = off ? 'Imgur Unblock is off, so there is nothing to pause.' : 'Not paused.';
  ui.pauseResume.disabled = !paused;
  ui.pauseHour.disabled = off;
  ui.pauseRestart.disabled = off;
  clearTimeout(pauseTimer);
  if (pausedUntil > now && pausedUntil - now < 8 * 86400000) {
    pauseTimer = setTimeout(() => { renderPause(); scheduleSnapshot(0); }, pausedUntil - now + 1000);
  }
}

function renderSites() {
  const list = Array.isArray(settings.disabledSites) ? settings.disabledSites : [];
  rerender(ui.siteList, () => {
    clear(ui.siteList).append(...list.map(site => h('li', { class: 'simple-item' },
      h('span', { class: 'simple-text' }, site),
      h('button', {
        type: 'button', class: 'btn btn-small', dataset: { fk: `site:${site}` },
        'aria-label': `Turn Imgur Unblock back on for ${site}`, onclick: () => removeSite(site)
      }, 'Remove'))));
  }, ui.siteInput);
  ui.siteEmpty.hidden = list.length > 0;
  ui.siteCount.textContent = list.length ? `${list.length} of ${MAX_SITES} sites.` : '';
}

function realBackends() {
  return safe(() => allBackends(settings), []);
}

function findCustom(id) {
  return (settings.backends?.custom ?? []).find(c => c.id === id) ?? null;
}

// Every backend that can serve `kind`, in chain order, whether or not it is switched on.
function displayChain(kind) {
  const b = settings.backends ?? {};
  const everything = {
    ...settings,
    backends: {
      ...b,
      disabled: [],
      allowRelay: true,
      allowCommunity: true,
      preferSeekable: !!(b.preferSeekable && b.allowCommunity),
      custom: (b.custom ?? []).map(c => ({ ...c, enabled: true }))
    }
  };
  const chain = safe(() => chainFor(kind, everything), null);
  if (Array.isArray(chain)) return chain;
  return realBackends().filter(x => x.kinds?.includes(kind) && x.group !== 'archive');
}

function groupOffReason(b) {
  if (b.group === 'relay' && !settings.backends.allowRelay) return 'Off because “Use imgup.uk relay” is off (see Video).';
  if (b.group === 'community' && !settings.backends.allowCommunity) return 'Off because community relays are off (see Video).';
  return '';
}

function rowState(on, eligible, sb) {
  if (!on || !eligible) return ['off', 'Off'];
  if (!sb) return ['unchecked', snap ? 'Unknown' : '…'];
  if (sb.breaker === 'open') return ['open', 'Failing'];
  if (sb.breaker === 'half-open') return ['half-open', 'Retrying'];
  if (!sb.lastOkAt && !sb.lastFailAt) return ['unused', 'Not used yet'];
  return ['closed', 'Working'];
}

function rowDetail(sb, groupOff) {
  const parts = [];
  if (groupOff) parts.push(groupOff);
  if (sb?.lastOkAt) parts.push(`Last worked ${relTime(sb.lastOkAt)}`);
  if (sb?.lastFailAt) {
    const why = sb.lastError ? `: ${failureText(sb.lastError)}` : '';
    parts.push(`Last failed ${relTime(sb.lastFailAt)}${why}`);
  }
  return parts.join(' · ');
}

function chainRow(b, kind) {
  const isCustom = b.group === 'custom';
  const custom = isCustom ? findCustom(b.id) : null;
  const testing = isCustom && testingIds.has(b.id);
  const on = isCustom ? !!custom?.enabled : !(settings.backends.disabled ?? []).includes(b.id);
  const eligible = safe(() => isEligible(b, settings, kind), false);
  const sb = Array.isArray(snap?.backends) ? snap.backends.find(x => x.id === b.id) ?? null : null;
  const isHead = snap?.heads?.[kind]?.id === b.id;
  const groupOff = on && !eligible ? groupOffReason(b) : '';
  const [state, stateText] = testing ? ['checking', 'Testing…'] : rowState(on, eligible, sb);
  const msg = rowMessages.get(b.id);

  const toggle = h('input', {
    type: 'checkbox', role: 'switch', checked: testing || on, disabled: testing,
    'aria-label': b.label, dataset: { fk: `toggle:${kind}:${b.id}` }
  });
  toggle.addEventListener('change', () => onRelayToggle(b, toggle.checked, kind));

  const tags = [h('span', { class: 'tag' }, GROUP_LABEL[b.group] ?? b.group)];
  if (isHead) tags.push(h('span', { class: 'tag tag-accent' }, kind === 'image' ? 'In use for images' : 'In use for videos'));
  if (kind === 'video') tags.push(h('span', { class: 'tag' }, b.range ? 'Seekable' : 'No seeking'));
  if (!b.dnrSafe && isCustom) tags.push(h('span', { class: 'tag' }, 'Fallback only'));

  const detail = rowDetail(sb, groupOff);
  return h('li', { class: ['chain-row', on && eligible ? '' : 'is-off'], dataset: { backend: b.id } },
    h('div', { class: 'chain-main' },
      h('div', { class: 'chain-title' }, h('span', { class: 'chain-label' }, b.label), tags),
      isCustom ? h('code', { class: 'chain-template' }, b.template) : null,
      detail ? h('p', { class: 'chain-meta' }, detail) : null,
      msg ? h('p', { class: 'row-msg', dataset: { tone: msg.tone } }, msg.text) : null),
    h('div', { class: 'chain-side' },
      pill(state, stateText),
      h('label', { class: 'switch' }, toggle, h('span', { class: 'switch-track', 'aria-hidden': 'true' })),
      isCustom
        ? h('button', {
          type: 'button', class: 'btn btn-small btn-ghost', disabled: testing,
          'aria-label': `Remove ${b.label}`, dataset: { fk: `remove:${kind}:${b.id}` },
          onclick: () => removeCustomRelay(b.id, kind === 'image' ? ui.imageStatus : ui.videoStatus)
        }, 'Remove')
        : null));
}

function renderChain(kind, listEl, noteEl) {
  const real = new Map(realBackends().map(b => [b.id, b]));
  const chain = displayChain(kind);
  const fallback = kind === 'image' ? ui.relayFormImage.elements.label : ui.relayFormVideo.elements.label;
  rerender(listEl, () => {
    clear(listEl).append(...chain.map(b => chainRow(real.get(b.id) ?? b, kind)));
  }, fallback);

  let note = '';
  if (snap && !snap.heads?.[kind]) {
    const usable = safe(() => chainFor(kind, settings), []);
    if (Array.isArray(usable) && usable.length > 0) {
      note = 'The relays that are on can only be used after a direct load fails ({enc} templates), so every item takes a detour.';
    } else if (kind === 'image') {
      note = 'No image relay is switched on, so imgur images stay blocked. Switch one on above.';
    } else {
      note = "No video relay is switched on, so imgur videos won't play. Turn on imgup.uk or community relays, or add your own relay below.";
    }
  }
  noteEl.textContent = note;
  noteEl.hidden = !note;
}

function renderChains() {
  renderChain('image', ui.imageChain, ui.imageChainNote);
  renderChain('video', ui.videoChain, ui.videoChainNote);
}

function renderVideoToggles() {
  const b = settings.backends ?? {};
  ui.optAllowRelay.checked = !!b.allowRelay;
  ui.optAllowCommunity.checked = !!b.allowCommunity;
  ui.optPreferSeekable.checked = !!b.preferSeekable;
  ui.optPreferSeekable.disabled = !b.allowCommunity;
}

function instanceRow(i, pref, custom) {
  const host = hostOf(i.origin) || i.origin;
  // 'unknown' (no fresh health record) and anything unexpected show as "Not checked".
  const state = Object.hasOwn(RIMGO_STATE_TEXT, i.state ?? '') ? i.state : null;
  const radio = h('input', {
    type: 'radio', name: 'instance', value: i.origin, checked: i.origin === pref, dataset: { fk: `inst:${i.origin}` }
  });
  radio.addEventListener('change', () => {
    if (radio.checked) save({ pages: { instance: i.origin } }, ui.instanceStatus, `Pages will open on ${host}.`);
  });
  const meta = [];
  if (i.country) meta.push(h('span', { class: 'tag' }, String(i.country)));
  if (i.dataCollected === true) meta.push(h('span', { class: 'tag tag-warn' }, 'Collects data'));
  else if (i.dataCollected === false) meta.push(h('span', { class: 'tag tag-ok' }, 'No data collection'));
  else meta.push(h('span', { class: 'tag' }, 'Data use unknown'));
  if (custom.includes(i.origin)) meta.push(h('span', { class: 'tag' }, 'Yours'));
  if (snap?.rimgo?.active === i.origin) meta.push(h('span', { class: 'tag tag-accent' }, 'In use'));
  const latency = Number.isFinite(i.ms) && i.ms > 0 && state && state !== 'down'
    ? h('span', { class: 'latency' }, `${Math.round(i.ms)} ms`)
    : null;
  return h('label', { class: 'instance' },
    radio,
    h('span', { class: 'instance-main' },
      h('span', { class: 'instance-host' }, host),
      h('span', { class: 'instance-meta' }, meta)),
    h('span', { class: 'instance-health' },
      pill(state ?? 'unchecked', RIMGO_STATE_TEXT[state] ?? 'Not checked'),
      latency));
}

function renderInstances() {
  const pref = settings.pages?.instance ?? '';
  const custom = Array.isArray(settings.pages?.customInstances) ? settings.pages.customInstances : [];
  const list = Array.isArray(snap?.rimgo?.list) ? snap.rimgo.list.filter(i => i && typeof i.origin === 'string') : null;
  rerender(ui.instanceList, () => {
    clear(ui.instanceList);
    if (!list) {
      ui.instanceList.append(h('p', { class: 'muted' }, snapError ? "Couldn't load the mirror list." : 'Loading mirrors…'));
      return;
    }
    // Same order as listInstances (preferred, your mirrors, then the rest), built from the settings
    // right away so that the later snapshot refresh does not move anything on the page.
    const byOrigin = new Map(list.map(i => [i.origin, i]));
    const order = [];
    const push = o => { if (typeof o === 'string' && o && !order.includes(o)) order.push(o); };
    push(pref);
    custom.forEach(push);
    list.forEach(i => push(i.origin));
    ui.instanceList.append(...order.map(o => instanceRow(byOrigin.get(o) ?? { origin: o }, pref, custom)));
  }, ui.instanceRefresh);
  ui.instanceNote.textContent = settings.pages?.preferNoDataCollection
    ? 'Mirrors that say they collect data are hidden while “Prefer mirrors that don’t collect data” is on.'
    : '';

  rerender(ui.customInstanceList, () => {
    clear(ui.customInstanceList).append(...custom.map(origin => h('li', { class: 'simple-item' },
      h('span', { class: 'simple-text' }, origin),
      h('button', {
        type: 'button', class: 'btn btn-small', dataset: { fk: `cinst:${origin}` },
        'aria-label': `Remove ${hostOf(origin) || origin}`, onclick: () => removeInstance(origin)
      }, 'Remove'))));
  }, ui.instanceInput);
}

function renderPagesControls() {
  const p = settings.pages ?? {};
  ui.optAutoSwitch.checked = !!p.autoSwitch;
  ui.optPreferNoData.checked = !!p.preferNoDataCollection;
  for (const r of ui.singlePostRadios) r.checked = r.value === p.singlePosts;
  for (const r of ui.albumRadios) r.checked = r.value === p.albums;
}

function renderProxyStatus() {
  const own = settings.mode === 'ownproxy';
  ui.proxyCurrent.hidden = !own;
  if (!own) return;
  const where = `${settings.proxy.host}:${settings.proxy.port}`;
  const p = snap?.proxy;
  if (p?.status === 'ok') {
    setPill(ui.proxyCurrentPill, 'ok', 'Working');
    ui.proxyCurrentText.textContent = `Imgur goes through ${where}.`;
  } else if (p?.status === 'failed') {
    const why = p.detail === 'not-controllable'
      ? 'another extension controls the proxy settings'
      : (p.detail ? String(p.detail) : '');
    setPill(ui.proxyCurrentPill, 'down', 'Not working');
    ui.proxyCurrentText.textContent = `${where} isn't working${why ? ` (${why})` : ''}. Imgur goes through the relays meanwhile.`;
  } else {
    setPill(ui.proxyCurrentPill, 'checking', 'Checking…');
    ui.proxyCurrentText.textContent = `Own proxy ${where} is on.`;
  }
}

function setPv(el, text, on) {
  el.textContent = text;
  el.dataset.tone = on ? 'ok' : 'muted';
}

function renderPrivacy() {
  const b = settings.backends ?? {};
  const disabled = b.disabled ?? [];
  const ddgOn = !disabled.includes('ddg-proxy') || !disabled.includes('ddg-ext');
  setPv(ui.pv.ddg, ddgOn ? 'On' : 'Off', ddgOn);
  const imgupOn = !!b.allowRelay && !disabled.includes('imgup');
  setPv(ui.pv.imgup, imgupOn ? 'On' : 'Off', imgupOn);
  setPv(ui.pv.community, b.allowCommunity ? 'On' : 'Off', !!b.allowCommunity);
  const customOn = (b.custom ?? []).filter(c => c.enabled).length;
  setPv(ui.pv.custom, customOn ? `${customOn} on` : 'None', customOn > 0);
  const mirror = hostOf(snap?.rimgo?.active || settings.pages?.instance) || 'None';
  setPv(ui.pv.rimgo, mirror, true);
  const own = settings.mode === 'ownproxy' && settings.proxy?.host;
  setPv(ui.pv.proxy, own ? `${settings.proxy.host}:${settings.proxy.port}` : 'Not used', !!own);
}

function renderDiagState() {
  ui.diagState.textContent = snap
    ? JSON.stringify(snap, null, 2)
    : (snapError ? `Not available: ${errText(snapError)}` : 'Loading…');
  clear(ui.diagSummary);
  if (!snap) return;
  const c = snap.canary ?? {};
  const rows = [
    ['State', effectiveText(snap, settings.proxy)],
    ['Imgur check', `${c.verdict ?? 'unknown'}${c.at ? ` · ${relTime(c.at)}` : ''}`],
    ['Images via', snap.heads?.image?.label ?? 'none'],
    ['Videos via', snap.heads?.video?.label ?? 'none'],
    ['Mirror', hostOf(snap.rimgo?.active || snap.rimgo?.preferred) || 'none'],
    ['Own proxy', snap.proxy?.configured ? `${snap.proxy.status}${snap.proxy.detail ? ` (${snap.proxy.detail})` : ''}` : 'not set up'],
    ['Site access', snap.permissions?.allUrls ? 'all sites' : 'limited'],
    ['Version', `${snap.version ?? ''} (${snap.family ?? FAMILY})`]
  ];
  ui.diagSummary.append(...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
}

function dataText(d) {
  let s;
  try { s = typeof d === 'string' ? d : JSON.stringify(d); } catch { s = String(d); }
  s = String(s ?? '');
  return s.length > 400 ? `${s.slice(0, 399)}…` : s;
}

async function renderDiagLog() {
  let entries = [];
  try { entries = await readDiag(); } catch { entries = []; }
  if (!Array.isArray(entries)) entries = [];
  entries = entries.filter(e => e && typeof e === 'object').sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  ui.diagEmpty.hidden = entries.length > 0;
  ui.diagLog.hidden = entries.length === 0;
  clear(ui.diagLogBody).append(...entries.map(e => h('tr', null,
    h('td', { class: 'nowrap' }, Number(e.at) > 0 ? new Date(Number(e.at)).toLocaleString() : ''),
    h('td', null, String(e.kind ?? '')),
    h('td', null,
      h('span', null, String(e.msg ?? '')),
      e.data !== undefined && e.data !== null ? h('code', { class: 'log-data' }, dataText(e.data)) : null))));
}

function scheduleDiagLog() {
  clearTimeout(diagTimer);
  diagTimer = setTimeout(renderDiagLog, 500);
}

// ---------------------------------------------------------------------------------------------
// General

function proxyConfigured() {
  const p = settings.proxy;
  return !!p?.host && Number(p.port) > 0 && safe(() => validateProxyConfig(p, FAMILY).ok === true, false);
}

async function onModeChange(e) {
  const input = e.target;
  if (!input.checked) return;
  const mode = input.value;
  if (mode === settings.mode) return;
  if (mode === 'ownproxy') {
    if (!proxyConfigured()) {
      setStatus(ui.modeStatus, 'Set up your proxy under Own proxy first, then choose “Save & use own proxy”.', 'warn');
      renderGeneral();
      revealSection('proxy', ui.pHost);
      return;
    }
    const needed = [
      ...(FAMILY === 'firefox' ? ['proxy'] : []),
      ...(settings.proxy?.hasAuth ? ['webRequest', 'webRequestAuthProvider'] : [])
    ];
    if (needed.length) {
      const ok = await api.permissions.contains({ permissions: needed }).catch(() => false);
      if (!ok) {
        setStatus(ui.modeStatus, settings.proxy?.hasAuth
          ? 'Under Own proxy, enter your proxy login and click “Allow proxy access” first.'
          : 'Click “Allow proxy access” under Own proxy first.', 'warn');
        renderGeneral();
        revealSection('proxy', ui.pHost);
        return;
      }
    }
  }
  const last = RESTORABLE_MODES.includes(settings.lastMode) ? settings.lastMode : 'auto';
  const patch = mode === 'off'
    ? { mode, lastMode: RESTORABLE_MODES.includes(settings.mode) ? settings.mode : last }
    : { mode, lastMode: mode };
  await save(patch, ui.modeStatus, MODE_SAVED[mode]);
}

async function doPause(kind) {
  try {
    if (kind === 'hour') await setPause(Date.now() + HOUR_MS);
    else if (kind === 'restart') await setPause(-1);
    else await setPause(0);
    pausedUntil = await getPause();
    renderPause();
    const msg = kind === 'resume' ? 'Resumed.' : (kind === 'hour' ? 'Paused for 1 hour.' : 'Paused until the browser restarts.');
    setStatus(ui.pauseStatus, msg, 'ok', { clearAfter: 5000 });
  } catch (e) {
    setStatus(ui.pauseStatus, errText(e), 'bad');
  }
  scheduleSnapshot(600);
}

function bindToggle(input, patchFor, statusEl, messageFor) {
  input.addEventListener('change', () => {
    const on = input.checked;
    save(patchFor(on), statusEl, messageFor(on));
  });
}

// §4.0: permissions.request is the first statement of the click handler.
function onAccessGrant() {
  const request = api.permissions.request({ origins: ['<all_urls>'] });
  setBusy(ui.accessGrant, true);
  request.then(
    granted => setStatus(ui.modeStatus, granted ? 'Access granted. Reload open pages to fix their imgur content.' : 'Access was not granted.', granted ? 'ok' : 'warn'),
    e => setStatus(ui.modeStatus, `Couldn't ask for access: ${errText(e)}`, 'bad')
  ).finally(() => {
    setBusy(ui.accessGrant, false);
    scheduleSnapshot(300);
  });
}

// ---------------------------------------------------------------------------------------------
// Sites

async function onSiteSubmit(e) {
  e.preventDefault();
  fieldErr(ui.siteInput, ui.siteError, '');
  const raw = ui.siteInput.value.trim();
  if (!raw) return fieldErr(ui.siteInput, ui.siteError, 'Enter a site, for example reddit.com.');
  const key = safe(() => normalizeSite(raw), null);
  if (!key) {
    return fieldErr(ui.siteInput, ui.siteError, "That doesn't look like a site. Enter a name such as reddit.com (at most 100 characters).");
  }
  const list = Array.isArray(settings.disabledSites) ? settings.disabledSites : [];
  if (list.includes(key)) return fieldErr(ui.siteInput, ui.siteError, `${key} is already in the list.`);
  const covering = list.find(s => safe(() => isSiteDisabled(key, [s]), false));
  if (covering) return fieldErr(ui.siteInput, ui.siteError, `${key} is already covered by ${covering}.`);
  if (list.length >= MAX_SITES) {
    return fieldErr(ui.siteInput, ui.siteError, `You can turn Imgur Unblock off on at most ${MAX_SITES} sites. Remove one first.`);
  }
  const ok = await save({ disabledSites: [...list, key] }, ui.siteError, null);
  if (ok) {
    ui.siteInput.value = '';
    fieldErr(ui.siteInput, ui.siteError, '');
  } else {
    ui.siteInput.setAttribute('aria-invalid', 'true');
  }
  return ok;
}

async function removeSite(site) {
  const list = (settings.disabledSites ?? []).filter(s => s !== site);
  await save({ disabledSites: list }, ui.siteError, null);
}

// ---------------------------------------------------------------------------------------------
// Relays and the probe gate (§4.6, §5 M6)

let probeChain = Promise.resolve();
let lastProbeAt = 0;

// Serialised and spaced so that the background's one-per-5-s limit never rejects our own probes.
function probeRelay(template, kind) {
  const run = async () => {
    const wait = lastProbeAt + PROBE_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastProbeAt = Date.now();
    return send(MSG.PROBE_RELAY, { template, kind }, 30000);
  };
  const p = probeChain.then(run, run);
  probeChain = p.catch(() => {});
  return p;
}

function probeMessage(result, detail, kind, multi) {
  const prefix = multi ? (kind === 'video' ? 'Video test: ' : 'Image test: ') : '';
  switch (result) {
    case 'placeholder':
      return `${prefix}This relay reaches imgur from the UK (it returned imgur's 'not available' image). Use a server outside the UK.`;
    case 'bounced':
      return `${prefix}This relay sends requests back to imgur instead of fetching them.`;
    case 'invalid':
      return detail ? String(detail) : 'The relay template is not valid.';
    default: {
      const what = kind === 'video' ? 'test video' : 'test image';
      return `${prefix}The relay didn't return the ${what}${detail ? ` (${detail})` : ''}.`;
    }
  }
}

/** Known-answer probe for every declared kind. ok only if every result is 'ok'. */
async function probeGate(template, kinds, onProgress) {
  const v = safe(() => validateRelayTemplate(template), { ok: false, error: 'The relay template is not valid.' });
  if (!v.ok) return { ok: false, result: 'invalid', message: v.error || 'The relay template is not valid.' };
  for (const kind of kinds) {
    onProgress?.(kind === 'video' ? 'Testing the relay with a video…' : 'Testing the relay with an image…');
    let r;
    try {
      r = await probeRelay(template, kind);
    } catch (e) {
      return { ok: false, result: 'error', message: `Couldn't test the relay (${errText(e)}).` };
    }
    if (!r || r.ok !== true || r.result !== 'ok') {
      const result = typeof r?.result === 'string' ? r.result : 'fail';
      return { ok: false, result, message: probeMessage(result, r?.detail, kind, kinds.length > 1) };
    }
  }
  return { ok: true, result: 'ok', message: '' };
}

async function saveCustom(id, patch, statusEl, okMsg) {
  const custom = (settings.backends?.custom ?? []).map(c => (c.id === id ? { ...c, ...patch } : c));
  return save({ backends: { custom } }, statusEl, okMsg);
}

async function setCustomEnabled(id, on, statusEl) {
  const c = findCustom(id);
  if (!c) return;
  if (!on) {
    rowMessages.delete(id);
    await saveCustom(id, { enabled: false }, statusEl, `${c.label} switched off.`);
    return;
  }
  testingIds.add(id);
  rowMessages.set(id, { text: 'Testing the relay…', tone: 'muted' });
  renderChains();
  const gate = await probeGate(c.template, c.kinds, text => { rowMessages.set(id, { text, tone: 'muted' }); renderChains(); });
  testingIds.delete(id);
  if (gate.ok) {
    rowMessages.set(id, { text: 'Test passed.', tone: 'ok' });
    await saveCustom(id, { enabled: true }, statusEl, `${c.label} switched on.`);
  } else {
    rowMessages.set(id, { text: gate.message, tone: 'bad' });
    if (gate.result !== 'invalid') await saveCustom(id, { enabled: false }, null, null);
    renderChains();
    setStatus(statusEl, `${c.label} stays off: ${gate.message}`, 'bad');
  }
}

async function onRelayToggle(b, checked, kind) {
  const statusEl = kind === 'image' ? ui.imageStatus : ui.videoStatus;
  if (b.group === 'custom') {
    await setCustomEnabled(b.id, checked, statusEl);
    return;
  }
  const disabled = (settings.backends.disabled ?? []).filter(id => id !== b.id);
  if (!checked) disabled.push(b.id);
  rowMessages.delete(b.id);
  await save({ backends: { disabled } }, statusEl, checked ? `${b.label} switched on.` : `${b.label} switched off.`);
}

async function removeCustomRelay(id, statusEl) {
  const c = findCustom(id);
  const custom = (settings.backends?.custom ?? []).filter(x => x.id !== id);
  rowMessages.delete(id);
  await save({ backends: { custom } }, statusEl, c ? `Removed ${c.label}.` : 'Removed.');
}

function relayFormParts(form) {
  return {
    form,
    label: form.elements.label,
    template: form.elements.template,
    kinds: Array.from(form.querySelectorAll('input[name="kind"]')),
    labelErr: form.querySelector('[data-err="label"]'),
    templateMsg: form.querySelector('[data-err="template"]'),
    kindsErr: form.querySelector('[data-err="kinds"]'),
    status: form.querySelector('[data-status]'),
    submit: form.querySelector('button[type="submit"]'),
    defaults: Array.from(form.querySelectorAll('input[name="kind"]')).map(k => k.defaultChecked)
  };
}

function onTemplateInput(f) {
  const t = f.template.value.trim();
  if (!t) {
    f.template.removeAttribute('aria-invalid');
    setStatus(f.templateMsg, '');
    return;
  }
  const v = safe(() => validateRelayTemplate(t), { ok: false, error: 'The relay template is not valid.' });
  if (!v.ok) {
    f.template.setAttribute('aria-invalid', 'true');
    setStatus(f.templateMsg, v.error || 'The relay template is not valid.', 'bad');
  } else {
    f.template.removeAttribute('aria-invalid');
    setStatus(f.templateMsg, v.dnrSafe
      ? 'Looks valid.'
      : 'Looks valid. With {enc} the relay is only used after a direct load fails; use {url} if the relay accepts it.', 'ok');
  }
}

function setRelayFormBusy(f, busy) {
  for (const el of [f.label, f.template, ...f.kinds]) el.disabled = busy;
  setBusy(f.submit, busy, busy ? 'Testing…' : undefined);
}

async function onRelaySubmit(e, f) {
  e.preventDefault();
  fieldErr(f.label, f.labelErr, '');
  setStatus(f.kindsErr, '');
  setStatus(f.status, '');
  const label = f.label.value.trim();
  const template = f.template.value.trim();
  const kinds = f.kinds.filter(k => k.checked).map(k => k.value);
  const custom = settings.backends?.custom ?? [];
  let firstBad = null;

  if (!label) { fieldErr(f.label, f.labelErr, 'Enter a name for the relay.'); firstBad ??= f.label; }
  else if (label.length > LABEL_MAX) { fieldErr(f.label, f.labelErr, `The name can be at most ${LABEL_MAX} characters.`); firstBad ??= f.label; }

  const v = safe(() => validateRelayTemplate(template), { ok: false, error: 'The relay template is not valid.' });
  if (!template) { fieldErr(f.template, f.templateMsg, 'Enter the relay address template.'); firstBad ??= f.template; }
  else if (!v.ok) { fieldErr(f.template, f.templateMsg, v.error || 'The relay template is not valid.'); firstBad ??= f.template; }
  else if (custom.some(c => canonicalRelayTemplate(c.template) === canonicalRelayTemplate(template))) { fieldErr(f.template, f.templateMsg, 'This relay is already in your list.'); firstBad ??= f.template; }

  if (!kinds.length) { setStatus(f.kindsErr, 'Choose images, videos or both.', 'bad'); firstBad ??= f.kinds[0]; }
  if (!firstBad && custom.length >= MAX_CUSTOM_RELAYS) {
    setStatus(f.status, `You can add up to ${MAX_CUSTOM_RELAYS} custom relays. Remove one first.`, 'bad');
    return;
  }
  if (firstBad) { firstBad.focus(); return; }

  setRelayFormBusy(f, true);
  setStatus(f.status, 'Testing the relay…', 'muted');
  const gate = await probeGate(template, kinds, text => setStatus(f.status, text, 'muted'));
  setRelayFormBusy(f, false);
  if (gate.result === 'invalid') {
    fieldErr(f.template, f.templateMsg, gate.message);
    setStatus(f.status, '');
    f.template.focus();
    return;
  }

  // Settings may have changed while the probe ran: take a free id from the latest list.
  const current = settings.backends?.custom ?? [];
  const id = CUSTOM_IDS.find(x => !current.some(c => c.id === x));
  if (!id || current.length >= MAX_CUSTOM_RELAYS) {
    setStatus(f.status, `You can add up to ${MAX_CUSTOM_RELAYS} custom relays. Remove one first.`, 'bad');
    return;
  }
  const relay = { id, label, template, kinds, enabled: gate.ok };
  try {
    settings = await saveSettings({ backends: { custom: [...current, relay] } });
  } catch (err) {
    setStatus(f.status, errText(err), 'bad');
    return;
  }
  if (gate.ok) {
    rowMessages.set(id, { text: 'Test passed.', tone: 'ok' });
    setStatus(f.status, `Added “${label}” and switched it on.`, 'ok', { clearAfter: 8000 });
  } else {
    rowMessages.set(id, { text: gate.message, tone: 'bad' });
    setStatus(f.status, `Added “${label}”, but it stays switched off. ${gate.message}`, 'bad');
  }
  f.label.value = '';
  f.template.value = '';
  f.kinds.forEach((k, i) => { k.checked = f.defaults[i]; });
  onTemplateInput(f);
  renderAll();
  scheduleSnapshot(600);
}

function wireRelayForm(form) {
  const f = relayFormParts(form);
  f.template.addEventListener('input', () => onTemplateInput(f));
  f.label.addEventListener('input', () => {
    if (f.label.value.trim()) fieldErr(f.label, f.labelErr, '');
  });
  for (const k of f.kinds) k.addEventListener('change', () => setStatus(f.kindsErr, ''));
  form.addEventListener('submit', e => onRelaySubmit(e, f));
}

// ---------------------------------------------------------------------------------------------
// Test video (§5 M6 #video): the Viewer in embed mode, observed through its §4.9 hooks.

function backendLabel(id) {
  if (!id) return '';
  return (Array.isArray(snap?.backends) ? snap.backends.find(b => b.id === id)?.label : null) ?? id;
}

function onTestVideo() {
  const run = ++videoTestRun;
  clear(ui.videoTestSlot);
  const frame = h('iframe', {
    class: 'test-frame', title: 'Test video', src: `${viewerUrl()}?embed=1#${TEST_VIDEO}`,
    allow: 'autoplay; fullscreen', allowfullscreen: true
  });
  ui.videoTestSlot.append(frame);
  setBusy(ui.videoTest, true, 'Testing…');
  setStatus(ui.videoTestStatus, 'Loading the test video…', 'muted');
  const started = Date.now();
  const finish = (tone, text) => {
    setBusy(ui.videoTest, false);
    setStatus(ui.videoTestStatus, text, tone);
  };
  const tick = () => {
    if (run !== videoTestRun) return;
    let doc = null;
    try { doc = frame.contentDocument; } catch { doc = null; }
    const state = doc?.body?.dataset?.state;
    const media = doc?.getElementById('ibx-media');
    if (media && media.tagName === 'VIDEO' && media.readyState >= 1 && media.videoWidth > 0) {
      const label = backendLabel(doc.body.dataset.backend);
      finish('ok', label ? `Videos play. The test video came through ${label}.` : 'Videos play.');
      return;
    }
    if (state === 'no-video') {
      finish('bad', 'No video relay worked. Turn on community relays, or add your own relay below.');
      return;
    }
    if (state === 'error' || state === 'removed' || state === 'unsupported') {
      finish('bad', "The test video didn't load. Try again in a moment.");
      return;
    }
    if (Date.now() - started > TEST_VIDEO_TIMEOUT_MS) {
      finish('warn', 'The test video is taking too long. Try again in a moment.');
      return;
    }
    setTimeout(tick, 300);
  };
  setTimeout(tick, 300);
}

function onEmbedMessage(e) {
  const frame = ui.videoTestSlot.querySelector('iframe');
  if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
  if (!e.data || e.data.type !== EMBED_SIZE) return;
  const height = Math.round(Number(e.data.height));
  if (Number.isFinite(height)) frame.style.height = `${Math.min(Math.max(height, 80), 900)}px`;
}

// ---------------------------------------------------------------------------------------------
// Pages (rimgo)

async function onRefreshMirrors() {
  setBusy(ui.instanceRefresh, true, 'Refreshing…');
  setStatus(ui.instanceStatus, 'Updating the list of mirrors…', 'muted');
  try {
    const listResult = await refreshRemoteList(); // never throws (§4.7.7)
    await refreshSnapshot();
    const origins = (Array.isArray(snap?.rimgo?.list) ? snap.rimgo.list : []).map(i => i?.origin).filter(o => typeof o === 'string');
    if (origins.length) {
      setStatus(ui.instanceStatus, `Checking ${origins.length} mirrors…`, 'muted');
      // checkInstance caches each answer for 10 min, so repeated clicks do not hit the mirrors again.
      await mapLimit(origins, 3, o => checkInstance(o).catch(() => null));
      await refreshSnapshot();
    }
    if (listResult && listResult.ok === false) {
      setStatus(ui.instanceStatus, "Mirrors checked, but the latest list couldn't be downloaded, so the saved list is shown.", 'warn');
    } else {
      setStatus(ui.instanceStatus, 'Mirror list updated.', 'ok', { clearAfter: 5000 });
    }
  } catch (e) {
    setStatus(ui.instanceStatus, `Couldn't refresh the mirrors: ${errText(e)}`, 'bad');
  } finally {
    setBusy(ui.instanceRefresh, false);
  }
}

async function onInstanceSubmit(e) {
  e.preventDefault();
  fieldErr(ui.instanceInput, ui.instanceError, '');
  const r = normalizeOrigin(ui.instanceInput.value);
  if (r.error) return fieldErr(ui.instanceInput, ui.instanceError, r.error);
  const list = Array.isArray(settings.pages?.customInstances) ? settings.pages.customInstances : [];
  if (list.includes(r.origin)) return fieldErr(ui.instanceInput, ui.instanceError, 'This mirror is already in your list.');
  if (list.length >= MAX_CUSTOM_INSTANCES) {
    return fieldErr(ui.instanceInput, ui.instanceError, `You can add up to ${MAX_CUSTOM_INSTANCES} mirrors. Remove one first.`);
  }
  const ok = await save({ pages: { customInstances: [...list, r.origin] } }, ui.instanceError, null);
  if (ok) {
    ui.instanceInput.value = '';
    fieldErr(ui.instanceInput, ui.instanceError, '');
    setStatus(ui.instanceStatus, `Added ${hostOf(r.origin)}. Choose it in the list above to use it.`, 'ok', { clearAfter: 8000 });
  }
  return ok;
}

async function removeInstance(origin) {
  const list = (settings.pages?.customInstances ?? []).filter(o => o !== origin);
  await save({ pages: { customInstances: list } }, ui.instanceStatus, `Removed ${hostOf(origin) || origin}.`);
}

// ---------------------------------------------------------------------------------------------
// Own proxy (§5 M6 #proxy)

function authSupported(scheme) {
  return scheme !== 'socks4' && !(FAMILY === 'chromium' && scheme === 'socks5');
}

function hasAuthNow() {
  return authSupported(ui.pScheme.value) && (ui.pUser.value.trim() !== '' || ui.pPass.value !== '');
}

// What Test and Save need right now.
function requiredProxyPerms() {
  const auth = hasAuthNow();
  if (FAMILY === 'firefox') return auth ? ['proxy', 'webRequest', 'webRequestAuthProvider'] : ['proxy'];
  return auth ? ['webRequest', 'webRequestAuthProvider'] : [];
}

// What #proxy-grant asks for (§5 M6 #proxy step 3). Reads the form synchronously.
function grantRequestPerms() {
  if (FAMILY === 'firefox') return ['proxy', ...(hasAuthNow() ? ['webRequest', 'webRequestAuthProvider'] : [])];
  return ['webRequest', 'webRequestAuthProvider'];
}

function fillIfPristine(input, value) {
  if (dirty.has(input) || value === '' || value == null) return;
  if (input.value === '') input.value = String(value);
}

// Fill the form from settings. Fields the user (or a test) already edited are never overwritten,
// unless `force` (after Reset).
function fillProxyForm(force) {
  const p = settings.proxy ?? {};
  const scheme = SCHEMES.includes(p.scheme) ? p.scheme : 'http';
  if (force) {
    ui.pScheme.value = scheme;
    ui.pHost.value = p.host || '';
    ui.pPort.value = Number(p.port) > 0 ? String(p.port) : '';
    ui.pRemember.checked = !!p.rememberCreds;
    for (const el of [ui.pScheme, ui.pHost, ui.pPort, ui.pUser, ui.pPass, ui.pRemember]) dirty.delete(el);
  } else {
    if (!dirty.has(ui.pScheme)) ui.pScheme.value = scheme;
    fillIfPristine(ui.pHost, p.host || '');
    fillIfPristine(ui.pPort, Number(p.port) > 0 ? String(p.port) : '');
    if (!dirty.has(ui.pRemember)) ui.pRemember.checked = !!p.rememberCreds;
  }
}

async function loadProxyCreds() {
  let creds = null;
  try {
    const r = await api.storage.session.get('proxyCreds');
    creds = r?.proxyCreds ?? null;
  } catch {
    creds = null;
  }
  if (!creds && settings.proxy?.rememberCreds) creds = await loadRememberedCreds();
  if (creds && typeof creds.username === 'string') {
    fillIfPristine(ui.pUser, creds.username);
    if (typeof creds.password === 'string') fillIfPristine(ui.pPass, creds.password);
  }
}

async function checkProxyPerms() {
  const seq = ++permSeq;
  const perms = requiredProxyPerms();
  let granted = true;
  if (perms.length) {
    try { granted = await api.permissions.contains({ permissions: perms }); } catch { granted = false; }
  }
  if (seq !== permSeq) return;
  if (!ui.pTest.classList.contains('is-busy')) ui.pTest.disabled = perms.length > 0 && !granted;
  if (!perms.length) setStatus(ui.pPermState, '');
  else setStatus(ui.pPermState, granted ? 'Allowed.' : 'Not allowed yet.', granted ? 'ok' : 'warn');
}

function syncProxyForm() {
  const scheme = SCHEMES.includes(ui.pScheme.value) ? ui.pScheme.value : 'http';
  const supported = authSupported(scheme);
  ui.pUser.disabled = !supported;
  ui.pPass.disabled = !supported;
  ui.pPassToggle.disabled = !supported;
  ui.pRemember.disabled = !supported;
  ui.pSocksNote.hidden = supported;
  ui.pSocksNote.textContent = supported ? '' : (scheme === 'socks4'
    ? "SOCKS4 proxies can't use a username or password."
    : "Chrome/Edge can't log in to SOCKS5 proxies. Use an HTTP(S) proxy with a password, or a no-login SOCKS5 proxy.");
  ui.pGrantDesc.textContent = FAMILY === 'firefox'
    ? (hasAuthNow()
      ? 'Firefox asks before an extension may use a proxy and answer its password prompt.'
      : 'Firefox asks before an extension may use a proxy.')
    : 'To log in to your proxy, Imgur Unblock needs permission to answer its password prompt.';
  checkProxyPerms();
}

function readProxyForm() {
  const scheme = SCHEMES.includes(ui.pScheme.value) ? ui.pScheme.value : 'http';
  const host = ui.pHost.value.trim();
  const portRaw = ui.pPort.value.trim();
  const port = /^\d{1,5}$/.test(portRaw) ? Number(portRaw) : NaN;
  const supported = authSupported(scheme);
  const username = supported ? ui.pUser.value.trim() : '';
  const password = supported ? ui.pPass.value : '';
  const hasAuth = username !== '' || password !== '';
  const errors = {};
  if (!host) errors.host = 'Enter the proxy host name or IP address.';
  if (!portRaw) errors.port = 'Enter the port number.';
  else if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'The port must be a number from 1 to 65535.';
  if (hasAuth && !username) errors.user = 'Enter the username that goes with the password.';
  else if (hasAuth && (scheme === 'http' || scheme === 'https') && username.includes(':')) {
    errors.user = 'Usernames for HTTP proxies can\'t contain “:”.';
  }
  const cfg = { scheme, host, port: Number.isInteger(port) ? port : 0 };
  if (!errors.host && !errors.port) {
    const v = safe(() => validateProxyConfig({ ...cfg, hasAuth }, FAMILY), { ok: false, error: 'These proxy settings are not valid.' });
    if (!v.ok) errors.form = v.error || 'These proxy settings are not valid.';
  }
  const message = errors.form || errors.host || errors.port || errors.user || '';
  return { ok: !message, errors, message, cfg, hasAuth, creds: hasAuth ? { username, password } : null };
}

function showProxyErrors(v) {
  fieldErr(ui.pHost, ui.pHostErr, v.errors.host ?? '');
  fieldErr(ui.pPort, ui.pPortErr, v.errors.port ?? '');
  fieldErr(ui.pUser, ui.pUserErr, v.errors.user ?? '');
  setStatus(ui.pError, v.errors.form ?? '', v.errors.form ? 'bad' : '');
  if (v.errors.form) ui.pHost.setAttribute('aria-invalid', 'true');
}

// §4.0: permissions.request is the first statement of the click handler; nothing is awaited before it.
// §5 M6 #proxy steps 3–4: validation and saving of the login come after the request.
function onProxyGrant() {
  const request = api.permissions.request({ permissions: grantRequestPerms() });
  permSeq++; // checks that started before the grant are stale now
  setStatus(ui.pPermState, 'Waiting for your answer…', 'muted');
  request.then(async granted => {
    if (granted) {
      if (!ui.pTest.classList.contains('is-busy')) ui.pTest.disabled = false;
      setStatus(ui.pPermState, 'Allowed.', 'ok');
    } else {
      setStatus(ui.pPermState, 'Permission was not granted.', 'warn');
    }
    checkProxyPerms();
    const v = readProxyForm();
    fieldErr(ui.pUser, ui.pUserErr, v.errors.user ?? '');
    if (v.hasAuth && !v.errors.user) {
      // Only the session copy here (§5 M6 #proxy step 4). The IndexedDB copy is written or cleared by
      // "Save & use own proxy" together with settings.proxy.rememberCreds, so the record exists only while
      // that setting is true (§4.1.2a), even if the user leaves without saving.
      try {
        await api.storage.session.set({ proxyCreds: v.creds });
      } catch (e) {
        setStatus(ui.pSaveStatus, `Couldn't keep the proxy login for this session: ${errText(e)}`, 'bad');
      }
    }
  }, e => {
    setStatus(ui.pPermState, `Couldn't ask for permission: ${errText(e)}`, 'bad');
    checkProxyPerms();
  });
}

function proxyResultText(r) {
  const result = r?.result;
  if (result === 'working') {
    return Number.isFinite(r.latencyMs) ? `Working (${Math.round(r.latencyMs)} ms)` : 'Working';
  }
  if (PROXY_RESULT_TEXT[result]) return PROXY_RESULT_TEXT[result];
  if (result === 'invalid') return r?.detail ? `Invalid proxy settings: ${r.detail}` : 'Invalid proxy settings.';
  return r?.detail ? `The test failed: ${r.detail}` : 'The test failed.';
}

async function onProxyTest() {
  const v = readProxyForm();
  showProxyErrors(v);
  delete ui.pResult.dataset.result;
  if (!v.ok) {
    ui.pResult.dataset.result = 'invalid';
    setStatus(ui.pResult, v.message, 'bad');
    return;
  }
  setBusy(ui.pTest, true, 'Testing…');
  setStatus(ui.pResult, 'Testing the connection through your proxy…', 'muted');
  let r;
  try {
    r = await send(MSG.PROXY_TEST, v.creds ? { cfg: v.cfg, creds: v.creds } : { cfg: v.cfg }, 45000);
  } catch (e) {
    r = { ok: false, result: 'error', detail: errText(e) };
  } finally {
    setBusy(ui.pTest, false);
  }
  const result = typeof r?.result === 'string' ? r.result : 'error';
  ui.pResult.dataset.result = result;
  setStatus(ui.pResult, proxyResultText({ ...r, result }), result === 'working' ? 'ok' : (toneFor(result) === 'warn' ? 'warn' : 'bad'));
  lastProxyTest = { result, cfgKey: JSON.stringify(v.cfg) };
  checkProxyPerms();
}

async function storeProxyCreds(v, remember) {
  const keep = v.hasAuth && remember;
  // The background copies the remembered record back into an empty session (after an update, reload or re-enable),
  // so a record that is going away goes first.
  if (!keep) await clearRememberedCreds();
  if (v.hasAuth) await api.storage.session.set({ proxyCreds: v.creds });
  else await api.storage.session.remove('proxyCreds');
  if (keep) {
    try {
      await saveRememberedCreds(v.creds);
    } catch (e) {
      return errText(e);
    }
  }
  return null;
}

async function onProxySave() {
  const v = readProxyForm();
  showProxyErrors(v);
  if (!v.ok) {
    setStatus(ui.pSaveStatus, 'Fix the highlighted fields first.', 'bad');
    return;
  }
  const perms = requiredProxyPerms();
  if (perms.length) {
    const granted = await api.permissions.contains({ permissions: perms }).catch(() => false);
    if (!granted) {
      setStatus(ui.pSaveStatus, 'Click “Allow proxy access” first.', 'warn');
      ui.pGrant.focus();
      return;
    }
  }
  setBusy(ui.pSave, true, 'Saving…');
  try {
    const remember = v.hasAuth && ui.pRemember.checked;
    const wasRemembered = !!settings.proxy?.rememberCreds;
    // Credentials first: applying own-proxy mode makes the background prime the proxy login.
    const rememberError = await storeProxyCreds(v, remember);
    try {
      settings = await saveSettings({
        mode: 'ownproxy',
        lastMode: 'ownproxy',
        proxy: { scheme: v.cfg.scheme, host: v.cfg.host, port: v.cfg.port, hasAuth: v.hasAuth, rememberCreds: remember && !rememberError }
      });
    } catch (e) {
      // §4.1.2a: the remembered record exists only while settings.proxy.rememberCreds is true.
      if (remember && !rememberError && !wasRemembered) await clearRememberedCreds();
      throw e;
    }
    renderAll();
    const tested = lastProxyTest?.cfgKey === JSON.stringify(v.cfg) && lastProxyTest.result === 'working';
    if (rememberError) {
      setStatus(ui.pSaveStatus, `Own proxy is on. ${rememberError}`, 'warn');
    } else {
      setStatus(ui.pSaveStatus, tested ? 'Own proxy is on.' : 'Own proxy is on. Use “Test connection” to check that it works.', 'ok');
    }
  } catch (e) {
    setStatus(ui.pSaveStatus, errText(e), 'bad');
  } finally {
    setBusy(ui.pSave, false);
  }
  scheduleSnapshot(800);
}

async function onForgetPassword() {
  try {
    await clearRememberedCreds();
    await api.storage.session.remove('proxyCreds');
    ui.pPass.value = '';
    ui.pRemember.checked = false;
    dirty.add(ui.pPass);
    if (settings.proxy?.rememberCreds) settings = await saveSettings({ proxy: { rememberCreds: false } });
    syncProxyForm();
    renderAll();
    setStatus(ui.pSaveStatus, 'The proxy password is forgotten on this device.', 'ok', { clearAfter: 6000 });
  } catch (e) {
    setStatus(ui.pSaveStatus, errText(e), 'bad');
  }
}

async function onStopProxy() {
  await save({ mode: 'auto', lastMode: 'auto' }, ui.pSaveStatus, 'Own proxy is off. Imgur Unblock is back on Auto.');
}

function onTogglePassword() {
  const show = ui.pPass.type === 'password';
  ui.pPass.type = show ? 'text' : 'password';
  ui.pPassToggle.textContent = show ? 'Hide' : 'Show';
  ui.pPassToggle.setAttribute('aria-pressed', String(show));
}

// ---------------------------------------------------------------------------------------------
// Diagnostics

async function onRecheckAll() {
  setBusy(ui.diagRecheck, true, 'Checking…');
  setStatus(ui.diagStatus, 'Checking imgur and the relays…', 'muted');
  try {
    await send(MSG.RECHECK, { scope: 'all' }, 60000);
    setStatus(ui.diagStatus, 'Check complete.', 'ok', { clearAfter: 5000 });
  } catch (e) {
    setStatus(ui.diagStatus, `The check didn't finish: ${errText(e)}`, 'bad');
  } finally {
    setBusy(ui.diagRecheck, false);
  }
  await refreshSnapshot();
  renderDiagLog();
}

async function onCopyState() {
  if (!snap) {
    setStatus(ui.diagStatus, 'The state is not available yet.', 'warn', { clearAfter: 4000 });
    return;
  }
  const ok = await copyText(JSON.stringify(snap, null, 2));
  setStatus(ui.diagStatus, ok ? 'State copied to the clipboard.' : "Couldn't copy to the clipboard.", ok ? 'ok' : 'bad', { clearAfter: 4000 });
}

async function onExport() {
  let log = [];
  try { log = await readDiag(); } catch { log = []; }
  let version = snap?.version ?? '';
  if (!version) version = safe(() => api.runtime.getManifest().version, '');
  const data = {
    exportedAt: new Date().toISOString(),
    version,
    family: FAMILY,
    state: snap,
    settings,
    pausedUntil,
    diag: Array.isArray(log) ? log : []
  };
  downloadText(`imgur-unblock-diagnostics-${stamp()}.json`, JSON.stringify(data, null, 2));
  setStatus(ui.diagStatus, 'Diagnostics exported.', 'ok', { clearAfter: 4000 });
}

async function onClearLog() {
  try {
    await clearDiag();
    setStatus(ui.diagStatus, 'Log cleared.', 'ok', { clearAfter: 4000 });
  } catch (e) {
    setStatus(ui.diagStatus, errText(e), 'bad');
  }
  renderDiagLog();
}

function showResetConfirm(show) {
  ui.resetConfirm.hidden = !show;
  ui.resetBtn.hidden = show;
  (show ? ui.resetNo : ui.resetBtn).focus();
}

async function onReset() {
  setBusy(ui.resetYes, true, 'Resetting…');
  const problems = [];
  try {
    settings = await saveSettings(structuredClone(DEFAULT_SETTINGS));
  } catch (e) {
    problems.push(errText(e));
  }
  try {
    await setPause(0);
    pausedUntil = 0;
  } catch (e) {
    problems.push(errText(e));
  }
  await clearRememberedCreds();
  try { await api.storage.session.remove('proxyCreds'); } catch (e) { problems.push(errText(e)); }
  rowMessages.clear();
  lastProxyTest = null;
  ui.pUser.value = '';
  ui.pPass.value = '';
  fillProxyForm(true);
  syncProxyForm();
  showProxyErrors({ errors: {} });
  delete ui.pResult.dataset.result;
  setStatus(ui.pResult, '');
  setBusy(ui.resetYes, false);
  showResetConfirm(false);
  renderAll();
  scheduleSnapshot(600);
  setStatus(ui.resetStatus,
    problems.length ? `The reset finished with problems: ${problems.join('; ')}` : 'All settings are back to their defaults.',
    problems.length ? 'bad' : 'ok');
}

// ---------------------------------------------------------------------------------------------
// Navigation

function flash(el) {
  el.classList.remove('flash');
  void el.offsetWidth; // restart the highlight animation
  el.classList.add('flash');
}

function revealSection(id, focusEl = null) {
  const el = byId(id);
  if (!el) return;
  el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  flash(el);
  focusEl?.focus({ preventScroll: true });
}

function revealHash() {
  const id = safe(() => decodeURIComponent(location.hash.slice(1)), '');
  if (!id || !/^[a-z]+$/.test(id)) return;
  const el = byId(id);
  if (!el?.classList.contains('card')) return;
  el.scrollIntoView({ block: 'start' });
  flash(el);
}

function setupToc() {
  const links = Array.from(document.querySelectorAll('.toc a'));
  const sections = links.map(a => byId(a.hash.slice(1))).filter(Boolean);
  let raf = 0;
  const update = () => {
    raf = 0;
    let current = sections[0];
    for (const s of sections) if (s.getBoundingClientRect().top <= 140) current = s;
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = sections[sections.length - 1];
    for (const a of links) {
      const on = a.hash === `#${current?.id}`;
      a.classList.toggle('current', on);
      if (on) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    }
  };
  window.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(update); }, { passive: true });
  window.addEventListener('resize', () => { if (!raf) raf = requestAnimationFrame(update); });
  update();
}

// ---------------------------------------------------------------------------------------------
// Wiring

function wire() {
  ui.accessGrant.addEventListener('click', onAccessGrant);
  for (const r of ui.modeRadios) r.addEventListener('change', onModeChange);
  ui.pauseHour.addEventListener('click', () => doPause('hour'));
  ui.pauseRestart.addEventListener('click', () => doPause('restart'));
  ui.pauseResume.addEventListener('click', () => doPause('resume'));
  bindToggle(ui.optBadge, on => ({ ui: { badge: on ? 'count' : 'none' } }), ui.generalStatus,
    on => (on ? 'The toolbar icon shows a count.' : 'The toolbar icon shows no count.'));
  bindToggle(ui.optEmbeds, on => ({ embeds: { replace: on } }), ui.generalStatus,
    on => (on ? 'Imgur embeds on other sites are replaced.' : 'Imgur embeds on other sites are left alone.'));

  ui.siteForm.addEventListener('submit', onSiteSubmit);
  ui.siteInput.addEventListener('input', () => fieldErr(ui.siteInput, ui.siteError, ''));

  wireRelayForm(ui.relayFormImage);
  wireRelayForm(ui.relayFormVideo);
  bindToggle(ui.optAllowRelay, on => ({ backends: { allowRelay: on } }), ui.videoToggleStatus,
    on => (on ? 'imgup.uk relay is on.' : 'imgup.uk relay is off.'));
  bindToggle(ui.optAllowCommunity, on => ({ backends: { allowCommunity: on } }), ui.videoToggleStatus,
    on => (on ? 'Community relays are on.' : 'Community relays are off.'));
  bindToggle(ui.optPreferSeekable, on => ({ backends: { preferSeekable: on } }), ui.videoToggleStatus,
    on => (on ? 'Seekable relays are tried first.' : 'imgup.uk is tried first.'));
  ui.videoTest.addEventListener('click', onTestVideo);
  window.addEventListener('message', onEmbedMessage);

  ui.instanceRefresh.addEventListener('click', onRefreshMirrors);
  ui.instanceForm.addEventListener('submit', onInstanceSubmit);
  ui.instanceInput.addEventListener('input', () => fieldErr(ui.instanceInput, ui.instanceError, ''));
  bindToggle(ui.optAutoSwitch, on => ({ pages: { autoSwitch: on } }), ui.pagesStatus,
    on => (on ? 'Mirrors switch automatically.' : 'Your chosen mirror is always used.'));
  bindToggle(ui.optPreferNoData, on => ({ pages: { preferNoDataCollection: on } }), ui.pagesStatus,
    on => (on ? "Mirrors that collect data are skipped." : 'All mirrors are used.'));
  for (const r of ui.singlePostRadios) {
    r.addEventListener('change', () => {
      if (r.checked) save({ pages: { singlePosts: r.value } }, ui.pagesStatus,
        r.value === 'rimgo' ? 'Single posts open on the mirror.' : 'Single posts open in the viewer.');
    });
  }
  for (const r of ui.albumRadios) {
    r.addEventListener('change', () => {
      if (r.checked) save({ pages: { albums: r.value } }, ui.pagesStatus,
        r.value === 'builtin' ? 'Albums open in the built-in album view.' : 'Albums open on the mirror.');
    });
  }

  // Own proxy. Field edits are tracked so that late initial loads never overwrite them.
  for (const el of [ui.pScheme, ui.pHost, ui.pPort, ui.pUser, ui.pPass, ui.pRemember]) {
    el.addEventListener('input', () => dirty.add(el));
    el.addEventListener('change', () => dirty.add(el));
  }
  ui.pScheme.addEventListener('change', syncProxyForm);
  ui.pUser.addEventListener('input', syncProxyForm);
  ui.pPass.addEventListener('input', syncProxyForm);
  ui.pHost.addEventListener('input', () => fieldErr(ui.pHost, ui.pHostErr, ''));
  ui.pPort.addEventListener('input', () => fieldErr(ui.pPort, ui.pPortErr, ''));
  ui.pUser.addEventListener('input', () => fieldErr(ui.pUser, ui.pUserErr, ''));
  ui.pGrant.addEventListener('click', onProxyGrant);
  ui.pTest.addEventListener('click', onProxyTest);
  ui.pSave.addEventListener('click', onProxySave);
  ui.pForget.addEventListener('click', onForgetPassword);
  ui.proxyStop.addEventListener('click', onStopProxy);
  ui.pPassToggle.addEventListener('click', onTogglePassword);
  ui.pForm.addEventListener('submit', e => e.preventDefault());

  ui.diagRecheck.addEventListener('click', onRecheckAll);
  ui.diagCopy.addEventListener('click', onCopyState);
  ui.diagExport.addEventListener('click', onExport);
  ui.diagClear.addEventListener('click', onClearLog);
  ui.resetBtn.addEventListener('click', () => showResetConfirm(true));
  ui.resetNo.addEventListener('click', () => showResetConfirm(false));
  ui.resetYes.addEventListener('click', onReset);

  window.addEventListener('hashchange', revealHash);
}

function subscribe() {
  onSettingsChanged(next => {
    if (!next) return;
    settings = next;
    renderAll();
    scheduleSnapshot(500);
  });
  onPauseChanged(until => {
    pausedUntil = Number(until) || 0;
    renderPause();
    scheduleSnapshot(500);
  });
  api.storage.onChanged.addListener((changes, area) => {
    const keys = Object.keys(changes ?? {});
    if (area === 'session' && keys.some(k => k === 'rt' || k === 'breakers' || k === 'rimgoActive')) scheduleSnapshot(400);
    if (area === 'local' && keys.some(k => k === 'rimgoHealth' || k === 'rimgoRemote')) scheduleSnapshot(400);
    if (area === 'local' && keys.includes('diag')) scheduleDiagLog();
  });
  const onPermChange = () => {
    checkProxyPerms();
    scheduleSnapshot(300);
  };
  api.permissions.onAdded?.addListener(onPermChange);
  api.permissions.onRemoved?.addListener(onPermChange);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { scheduleSnapshot(0); checkProxyPerms(); }
  });
  // Live changes arrive through storage.onChanged above. This timer only keeps "… ago" texts current
  // and sends no message, so an open options page does not keep waking the service worker.
  setInterval(() => { if (!document.hidden && settings) renderAll(); }, 30000);
}

async function init() {
  document.body.classList.add(`fam-${FAMILY}`);
  labelToggles();
  wire();
  setupToc();
  ui.caveatChromium.hidden = FAMILY !== 'chromium';
  const version = safe(() => api.runtime.getManifest().version, '');
  if (version) ui.version.textContent = `v${version}`;

  const seq = ++snapSeq;
  const firstSnap = fetchSnapshot().then(
    s => { if (seq === snapSeq) { snap = s; snapError = null; } },
    e => { if (seq === snapSeq) snapError = e; });
  [settings, pausedUntil] = await Promise.all([getSettings(), getPause()]);
  fillProxyForm(false);
  await loadProxyCreds();
  syncProxyForm();
  await Promise.race([firstSnap, sleep(1500)]);
  renderAll();
  renderDiagLog();
  subscribe();
  revealHash();
  firstSnap.then(() => renderAll());
}

init().catch(e => {
  setPill(ui.statePill, 'error', 'Something went wrong');
  setStatus(ui.modeStatus, `The options page couldn't load: ${errText(e)}`, 'bad');
});
