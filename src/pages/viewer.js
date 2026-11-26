// pages/viewer.js: the Viewer page (module M5, SPEC §5 M5).
//
// Opened as  viewer.html#<imgur URL>          top level (DNR rule 300, the 403-page router, popup items,
//                                             the rimgo helper's "Try another mirror")
//       or   viewer.html?embed=1#<imgur URL>  embed (DNR rule 200 iframes, content-script iframes, Options)
// (§4.4). Stills and videos render through the backend chains (ibx:resolve); posts go through the .gifv
// oracle; albums and listings are forwarded to a rimgo mirror or listed through imgup.uk.
//
// Rules kept throughout: every string from the network, a URL or storage reaches the DOM through
// textContent/attributes only (never innerHTML); the §4.9 test hooks (body[data-state], body[data-backend],
// #ibx-media, #ibx-album[data-count], .ibx-item, #ibx-play-gif, #ibx-retry, #ibx-open-full) are kept on
// every transition; no error escapes to the console unhandled.

import { api, viewerUrl, family } from '../lib/api.js';
import { parseImgurUrl, directUrl } from '../lib/imgur-url.js';
import { BACKENDS, getBackend, buildBackendUrl } from '../lib/backends.js';
import { classifyDims } from '../lib/signatures.js';
import { getSettings } from '../lib/settings.js';
import { fetchMediaInfo, fetchAlbumItems } from '../lib/metadata.js';
import { rimgoPaths, forwardUrl, pickInstance, listInstances } from '../lib/rimgo.js';
import { MSG, EMBED_SIZE, send } from '../lib/messages.js';
import { diag } from '../lib/diag.js';

// ---- Constants ------------------------------------------------------------------------------------

const MAX_ATTEMPTS = 6;                    // §5 M5 renderImage: stop after 6 attempts
const DDG_LIMIT_BYTES = 10485760;          // info.size above this: DDG would answer 413, so skip it up front
const GIF_INLINE_MAX_BYTES = 8388608;      // renderSingle: GIF-origin items up to 8 MiB render as their GIF
const GIF_WARN_BYTES = 10485760;           // "Play as GIF": warn above 10 MB
const VIDEO_META_TIMEOUT_MS = 10000;       // §7.4 Viewer video metadata
const VIDEO_INFO_BUDGET_MS = 3000;         // §5 M5 video route: the info request is bounded to 3 s
const IMAGE_LOAD_TIMEOUT_MS = 60000;       // an <img> that neither loads nor errors counts as an error
const DOWNLOAD_TIMEOUT_MS = 120000;
const SNAPSHOT_TIMEOUT_MS = 5000;
const ALBUM_CAP = 200;                     // §5 M5: cap 200 items
const ALBUM_PAGE = 50;                     // §5 M5: "Load more" after 50
const ALBUM_LAZY_MARGIN = '800px 0px';     // items render within 800 px of the viewport
const ALBUM_CONCURRENCY = 4;               // album items resolved at the same time
const REPORT_INTERVAL_MS = 500;            // ibx:report batching (same cadence as the content script)
const REPORT_BATCH = 50;                   // §4.2: max 50 events per ibx:report
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const VIDEO_EXTS = new Set(['mp4', 'gifv', 'webm']);
const RIMGO_PICKER = 'https://rimgo.codeberg.page/#';
const WAYBACK_PAGE = 'https://web.archive.org/web/2/';
const WAYBACK = BACKENDS.find(b => b.id === 'wayback') ?? null;   // user-clicked buttons only (§1.2)
const STATES = new Set(['loading', 'image', 'video', 'album', 'forwarding', 'no-video', 'removed', 'error',
  'link-card', 'unsupported', 'no-mirror']);

const EMBED = new URLSearchParams(location.search).get('embed') === '1';
const IN_FRAME = (() => {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
})();

// ---- Small utilities ------------------------------------------------------------------------------

function onUnexpected(error) {
  console.debug('[Imgur Unblock viewer]', error);
}

/** Wraps an event listener so neither a throw nor a rejected promise escapes to the console. */
function guard(fn) {
  return function guarded(...args) {
    try {
      const r = fn.apply(this, args);
      if (r && typeof r.then === 'function') r.then(undefined, onUnexpected);
    } catch (e) {
      onUnexpected(e);
    }
  };
}

/** createElement helper. Strings become text nodes; `text` sets textContent; `on` adds guarded listeners. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = String(value);
      else if (key === 'text') el.textContent = String(value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'on') for (const [type, fn] of Object.entries(value)) el.addEventListener(type, guard(fn));
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  return appendAll(el, children);
}

function appendAll(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === '') continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function cls(...names) {
  return names.filter(Boolean).join(' ');
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5'],
  retry: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
  play: ['M8 5.5v13l10.5-6.5z'],
  archive: ['M3 4h18v5H3z', 'M5 9v11h14V9', 'M10 13h4'],
  sliders: ['M4 6h9', 'M17 6h3', 'M4 12h3', 'M11 12h9', 'M4 18h11', 'M19 18h1', 'M15 4v4', 'M9 10v4', 'M17 16v4'],
  chevron: ['M6 9l6 6 6-6'],
  globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3.5 9h17', 'M3.5 15h17',
    'M12 3c-2.5 2.5-3.5 5.5-3.5 9s1 6.5 3.5 9', 'M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9'],
  alert: ['M12 3.5l9.5 16.5h-19z', 'M12 10v4.5', 'M12 17.5v.01'],
  imageOff: ['M4 4l16 16', 'M9 5h11v11', 'M20 20H4V5', 'M4 16l5-5 3 3'],
  image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 2-2 5 5', 'M15.5 9.5h.01'],
  film: ['M4 4h16v16H4z', 'M8 4v16', 'M16 4v16', 'M4 8h4', 'M4 12h4', 'M4 16h4', 'M16 8h4', 'M16 12h4', 'M16 16h4'],
  album: ['M8 8h12v12H8z', 'M4 16V4h12'],
  link: ['M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1',
    'M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1'],
  lock: ['M5 11h14v10H5z', 'M8 11V7a4 4 0 0 1 8 0v4'],
  x: ['M6 6l12 12', 'M18 6L6 18']
};

function icon(name, className = 'v-ico') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ICON_PATHS[name] ?? []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** The extension's mark: a rounded square with an open frame and an arrow (not imgur's logo). */
function brandMark() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'v-mark');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const tile = document.createElementNS(SVG_NS, 'rect');
  for (const [k, v] of Object.entries({ x: 1, y: 1, width: 22, height: 22, rx: 6, fill: 'currentColor' })) tile.setAttribute(k, String(v));
  svg.append(tile);
  for (const d of ['M10.5 7H7.6A.6.6 0 0 0 7 7.6v8.8a.6.6 0 0 0 .6.6h8.8a.6.6 0 0 0 .6-.6v-2.9', 'M12 12l5-5', 'M13.5 7H17v3.5']) {
    const path = document.createElementNS(SVG_NS, 'path');
    for (const [k, v] of Object.entries({ d, fill: 'none', stroke: '#fff', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) {
      path.setAttribute(k, String(v));
    }
    svg.append(path);
  }
  return svg;
}

function errText(e) {
  if (e instanceof Error) return e.message || e.name;
  return String(e ?? 'error');
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Only http(s), extension and same-page fragment links ever become an href. */
function safeHref(value) {
  if (typeof value !== 'string' || !value) return '#';
  if (value.startsWith('#')) return value;
  try {
    const u = new URL(value);
    return ['https:', 'http:', 'chrome-extension:', 'moz-extension:', 'extension:'].includes(u.protocol) ? u.href : '#';
  } catch {
    return '#';
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url ?? '');
  }
}

function clip(value, max) {
  const s = String(value ?? '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function decodePath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** "imgur.com/gallery/…" style label of a parsed URL. */
function crumbText(p) {
  try {
    const u = new URL(p.original);
    return u.host + (u.pathname === '/' && !u.search ? '' : decodePath(u.pathname) + u.search);
  } catch {
    return String(p?.original ?? '');
  }
}

/** Resolves to the promise's value, or to `fallback` after `ms` or on rejection. */
function withTimeout(promise, ms, fallback = null) {
  let timer = 0;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() => clearTimeout(timer));
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back to execCommand below */
  }
  try {
    const area = h('textarea', { class: 'v-offscreen', readonly: true, 'aria-hidden': 'true', tabindex: '-1' });
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

let toastTimer = 0;
function toast(message, tone = 'info') {
  let el = document.getElementById('v-toast');
  if (!el) {
    el = h('div', { id: 'v-toast', class: 'v-toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.textContent = message;
  el.dataset.tone = tone;
  el.classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-shown'), 2800);
}

/** Absolute URL of an extension file (falls back to a relative URL outside the extension). */
function extUrl(path) {
  try {
    return api.runtime.getURL(path);
  } catch {
    return new URL('../' + path, location.href).href;
  }
}

function viewerBase() {
  try {
    return viewerUrl();
  } catch {
    return location.href.replace(/[?#].*$/, '');
  }
}

/** The top-level Viewer URL for an imgur URL (§4.4). */
function fullViewerUrl(original) {
  return `${viewerBase()}#${original}`;
}

/** Opens a tab with tabs.create (works from embedded frames and sandboxed hosts), else window.open. */
function openTab(url) {
  const fallback = () => {
    try {
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      onUnexpected(e);
    }
  };
  try {
    if (typeof api?.tabs?.create === 'function') {
      Promise.resolve(api.tabs.create({ url })).catch(fallback);
      return;
    }
  } catch {
    /* fall back */
  }
  fallback();
}

/** Makes a link open in a new tab; plain left clicks go through tabs.create when it exists. */
function asNewTab(a, rel = 'noopener noreferrer') {
  a.target = '_blank';
  a.rel = rel;
  a.addEventListener('click', guard(ev => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    if (typeof api?.tabs?.create !== 'function') return;
    ev.preventDefault();
    openTab(a.href);
  }));
  return a;
}

// ---- View lifecycle -------------------------------------------------------------------------------
// Each render owns a "view". Starting another (new hash, Retry, Play as GIF, built-in album) disposes the
// previous one: its timers stop, its media requests are cancelled, and its async steps notice !view.alive.

let currentView = null;

function beginView() {
  if (currentView) currentView.dispose();
  closeMenus();
  const view = {
    alive: true,
    cleanups: [],
    add(fn) {
      if (this.alive) this.cleanups.push(fn);
      else safeCall(fn);
    },
    dispose() {
      if (!this.alive) return;
      this.alive = false;
      for (const fn of this.cleanups.splice(0)) safeCall(fn);
    }
  };
  currentView = view;
  return view;
}

function safeCall(fn) {
  try {
    fn();
  } catch (e) {
    onUnexpected(e);
  }
}

// ---- §4.9 hooks: body[data-state] and body[data-backend] ------------------------------------------

function setState(state, backend = '') {
  const body = document.body;
  const next = STATES.has(state) ? state : 'error';
  body.dataset.state = next;
  body.dataset.backend = (next === 'image' || next === 'video') && typeof backend === 'string' ? backend : '';
  postEmbedSize();
}

function mainEl() {
  let el = document.getElementById('v-main');
  if (!el) {
    el = h('main', { id: 'v-main', class: 'v-main', tabindex: '-1' });
    document.body.append(el);
  }
  return el;
}

function setMain(...nodes) {
  const el = mainEl();
  el.replaceChildren();
  appendAll(el, nodes);
  postEmbedSize();
}

// ---- Embed sizing (§4.3) --------------------------------------------------------------------------
// parent.postMessage({ type:'ibx:embedSize', height }, '*') with height = documentElement.scrollHeight,
// after each render (queued to the end of the current task) and on ResizeObserver(document.body).
// A trailing re-check catches late layout (fonts, decoded media) even where the renderer throttles
// ResizeObserver for off-screen cross-origin frames.

let sizeQueued = false;
let sizeSettleTimer = 0;
let lastSentHeight = -1;

function sendEmbedSize(force) {
  if (!EMBED || !IN_FRAME) return;
  const height = Math.ceil(document.documentElement.scrollHeight);
  if (!Number.isFinite(height) || height <= 0) return;
  if (!force && height === lastSentHeight) return;
  lastSentHeight = height;
  try {
    window.parent.postMessage({ type: EMBED_SIZE, height }, '*');
  } catch (e) {
    onUnexpected(e);
  }
}

function postEmbedSize() {
  if (!EMBED || !IN_FRAME) return;
  if (!sizeQueued) {
    sizeQueued = true;
    queueMicrotask(() => {
      sizeQueued = false;
      sendEmbedSize(true);
    });
  }
  clearTimeout(sizeSettleTimer);
  sizeSettleTimer = setTimeout(() => sendEmbedSize(false), 400);
}

function startEmbedSizing() {
  if (!EMBED || !IN_FRAME) return;
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(guard(() => sendEmbedSize(false))).observe(document.body);
  }
  window.addEventListener('load', guard(() => sendEmbedSize(true)));
}

// ---- Outcome reports (ibx:report, batched like the content script) --------------------------------

const reportQueue = [];
let reportTimer = 0;

/** Queues a ReportEvent (§4.2). `url` is always the imgur media URL of the item, never a page URL. */
function report(url, outcome, { backendId = null, reason = null } = {}) {
  if (typeof url !== 'string' || !url) return;
  const event = { url, outcome, via: 'viewer' };
  if (typeof backendId === 'string' && backendId) event.backendId = backendId;
  if (typeof reason === 'string' && reason) event.reason = reason.slice(0, 80);
  reportQueue.push(event);
  if (reportQueue.length > 1000) reportQueue.splice(0, reportQueue.length - 1000);
  if (!reportTimer) reportTimer = setTimeout(() => flushReports(false), REPORT_INTERVAL_MS);
}

function flushReports(all) {
  clearTimeout(reportTimer);
  reportTimer = 0;
  do {
    if (!reportQueue.length) return;
    const events = reportQueue.splice(0, REPORT_BATCH);
    send(MSG.REPORT, { events }).catch(() => { /* best effort: the SW may be restarting */ });
  } while (all);
  if (reportQueue.length) reportTimer = setTimeout(() => flushReports(false), REPORT_INTERVAL_MS);
}

// ---- Diagnostics ----------------------------------------------------------------------------------

const attemptLog = [];

function logAttempt(entry) {
  attemptLog.push({ at: Date.now(), ...entry });
  if (attemptLog.length > 120) attemptLog.splice(0, attemptLog.length - 120);
}

/** Starts fetching a StateSnapshot so that "Copy diagnostic" can copy within the click's user activation. */
function prefetchSnapshot() {
  return send(MSG.GET_STATE, {}, SNAPSHOT_TIMEOUT_MS).catch(e => ({ error: errText(e) }));
}

async function copyDiagnostic(ctx, snapshotPromise) {
  const snapshot = await withTimeout(snapshotPromise ?? prefetchSnapshot(), 1500, { error: 'state not available' });
  let version = null;
  try {
    version = api.runtime.getManifest().version;
  } catch {
    version = null;
  }
  const p = ctx?.p ?? null;
  const data = {
    kind: 'imgur-unblock-viewer-diagnostic',
    at: new Date().toISOString(),
    version,
    family: family(),
    embed: EMBED,
    target: p ? p.original : clip(ctx?.target ?? '', 300),
    parsed: p ? { kind: p.kind, id: p.id, postHint: p.postHint, ext: p.ext, suffix: p.suffix, unsupported: p.unsupported } : null,
    state: document.body.dataset.state ?? null,
    backend: document.body.dataset.backend ?? null,
    attempts: attemptLog.slice(-60),
    snapshot
  };
  const ok = await copyText(JSON.stringify(data, null, 2));
  toast(ok ? 'Diagnostic copied' : "Couldn't copy the diagnostic", ok ? 'ok' : 'bad');
}

// ---- Page chrome: title, top bar (top level), footer (embed) --------------------------------------

/** §5 M5: document.title = (title ?? id ?? 'imgur') + ' · imgur'. */
function setTitle(title, id) {
  const t = typeof title === 'string' && title.trim() ? clip(title.trim(), 120) : null;
  document.title = (t ?? id ?? 'imgur') + ' · imgur';
}

function buildChrome() {
  document.documentElement.classList.toggle('embed', EMBED);
  document.body.classList.toggle('embed', EMBED);
  if (EMBED) {
    const link = h('a', { id: 'ibx-open-full', class: 'v-foot-link', href: viewerBase(), title: 'Open the full view in a new tab' },
      'imgur', icon('external', 'v-ico v-ico-sm'));
    asNewTab(link, 'noopener');
    document.body.append(h('footer', { class: 'v-foot', id: 'v-foot' }, link, h('span', { class: 'v-foot-text', text: '· via Imgur Unblock' })));
  } else {
    const options = h('a', { class: 'v-btn v-btn-sm v-toplink', href: extUrl('pages/options.html') }, icon('sliders'), h('span', { text: 'Options' }));
    asNewTab(options);
    document.body.prepend(h('header', { class: 'v-top' },
      h('div', { class: 'v-top-inner' },
        h('span', { class: 'v-brand' }, brandMark(), h('span', { class: 'v-brand-name', text: 'Imgur Unblock' })),
        h('span', { class: 'v-crumb', id: 'v-crumb' }),
        options)));
  }
}

function updateChrome(ctx) {
  if (EMBED) {
    const link = document.getElementById('ibx-open-full');
    if (link) link.href = safeHref(fullViewerUrl(ctx.p ? ctx.p.original : ctx.target));
    return;
  }
  const crumb = document.getElementById('v-crumb');
  if (crumb) {
    crumb.textContent = ctx.p ? crumbText(ctx.p) : 'Viewer';
    crumb.title = ctx.p ? ctx.p.original : '';
  }
}

// ---- Controls -------------------------------------------------------------------------------------

function btn(label, onClick, { icon: iconName = null, primary = false, small = false, id = null, title = null } = {}) {
  return h('button', { type: 'button', id, title, class: cls('v-btn', primary && 'v-btn-primary', small && 'v-btn-sm'), on: { click: onClick } },
    iconName ? icon(iconName) : null, h('span', { class: 'v-btn-label', text: label }));
}

function setBtnLabel(button, label) {
  const span = button.querySelector('.v-btn-label');
  if (span) span.textContent = label;
}

/** Runs an async action with the button disabled and a busy label, then restores the button. */
async function busy(button, label, task) {
  if (button.disabled) return undefined;
  const original = button.querySelector('.v-btn-label')?.textContent ?? '';
  button.disabled = true;
  button.classList.add('is-busy');
  if (label) setBtnLabel(button, label);
  try {
    return await task();
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.classList.remove('is-busy');
      setBtnLabel(button, original);
    }
  }
}

function linkBtn(label, href, { icon: iconName = null, primary = false, small = false, id = null, title = null, newTab = EMBED } = {}) {
  const a = h('a', { href: safeHref(href), id, title, class: cls('v-btn', primary && 'v-btn-primary', small && 'v-btn-sm') },
    iconName ? icon(iconName) : null, h('span', { class: 'v-btn-label', text: label }));
  return newTab ? asNewTab(a) : a;
}

/** Options always opens in its own tab (tabs.create), from the top level and from embeds alike. */
function optionsBtn(label, section, opts = {}) {
  return linkBtn(label, extUrl('pages/options.html' + (section ? '#' + section : '')), { icon: 'sliders', ...opts, newTab: true });
}

function actionsRow(...items) {
  const list = items.flat(Infinity).filter(Boolean);
  return list.length ? h('div', { class: 'v-actions' }, list) : null;
}

function panel({ tone = 'info', iconName = null, spinner = false, title, text = [], extra = [], actions = [], wide = false }) {
  const paragraphs = [].concat(text).filter(Boolean).map(t => (t instanceof Node ? t : h('p', { class: 'v-panel-text', text: t })));
  return h('section', { class: cls('v-panel', `v-tone-${tone}`, wide && 'v-panel-wide'), 'aria-busy': spinner ? 'true' : null },
    spinner ? h('span', { class: 'v-spinner', 'aria-hidden': 'true' })
      : iconName ? h('div', { class: 'v-panel-icon' }, icon(iconName)) : null,
    h('h1', { class: 'v-panel-title', text: title }),
    paragraphs,
    [].concat(extra).filter(Boolean),
    actionsRow(actions));
}

function statusLine() {
  return h('p', { class: 'v-status-line', role: 'status', 'aria-live': 'polite' });
}

function setStatusLine(el, text, tone = '') {
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
  postEmbedSize();
}

function showLoading(view, text) {
  setMain(h('section', { class: 'v-panel v-panel-loading', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'v-spinner', 'aria-hidden': 'true' }),
    h('p', { class: 'v-panel-text', id: 'v-loading-text', text })));
  setState('loading');
}

function setLoadingText(text) {
  const el = document.getElementById('v-loading-text');
  if (el) el.textContent = text;
}

// ---- Menus (Esc closes them; Tab and arrow keys reach every item) ----------------------------------

const openMenus = new Set();
let menuSeq = 0;

function closeMenus(except = null) {
  for (const m of [...openMenus]) if (m !== except) m.close(false);
}

/** A button with a popup list. loadItems() resolves to [{ label, detail?, href, onSelect? }]. */
function dropdown(label, loadItems, { icon: iconName = null, emptyText = 'Nothing to choose from.' } = {}) {
  const listId = `v-menu-${++menuSeq}`;
  const button = h('button', {
    type: 'button', class: 'v-btn', 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': listId
  }, iconName ? icon(iconName) : null, h('span', { class: 'v-btn-label', text: label }), icon('chevron', 'v-ico v-ico-sm v-caret'));
  const list = h('div', { class: 'v-menu-list', id: listId, role: 'menu', 'aria-label': label, hidden: true });
  const wrap = h('div', { class: 'v-menu' }, button, list);
  const items = () => [...list.querySelectorAll('.v-menu-item')];
  let loading = null;

  const addItem = (entry, menu) => {
    if (!entry || typeof entry.label !== 'string') return;
    const a = h('a', { class: 'v-menu-item', role: 'menuitem', href: safeHref(entry.href) },
      h('span', { class: 'v-menu-label', text: entry.label }),
      entry.detail ? h('span', { class: 'v-menu-detail', text: entry.detail }) : null);
    if (typeof entry.onSelect === 'function') {
      a.addEventListener('click', guard(ev => {
        if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        menu.close(false);
        entry.onSelect();
      }));
    }
    list.append(a);
  };

  const menu = {
    wrap,
    isOpen: () => !list.hidden,
    async open(focusFirst) {
      closeMenus(menu);
      list.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      openMenus.add(menu);
      if (!loading) {
        list.replaceChildren(h('div', { class: 'v-menu-note', text: 'Loading…' }));
        loading = Promise.resolve().then(loadItems).catch(() => []).then(entries => {
          list.replaceChildren();
          for (const entry of Array.isArray(entries) ? entries : []) addItem(entry, menu);
          if (!list.childElementCount) list.append(h('div', { class: 'v-menu-note', text: emptyText }));
        });
      }
      await loading;
      if (focusFirst && menu.isOpen()) items()[0]?.focus();
    },
    close(focusButton) {
      if (list.hidden) return;
      list.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      openMenus.delete(menu);
      if (focusButton) button.focus();
    }
  };

  button.addEventListener('click', guard(() => (menu.isOpen() ? menu.close(false) : menu.open(false))));
  button.addEventListener('keydown', guard(ev => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    ev.preventDefault();
    return menu.open(true);
  }));
  list.addEventListener('keydown', guard(ev => {
    const all = items();
    if (!all.length) return;
    const i = all.indexOf(document.activeElement);
    let next = null;
    if (ev.key === 'ArrowDown') next = all[(i + 1) % all.length];
    else if (ev.key === 'ArrowUp') next = all[(i - 1 + all.length) % all.length];
    else if (ev.key === 'Home') next = all[0];
    else if (ev.key === 'End') next = all[all.length - 1];
    if (next) {
      ev.preventDefault();
      next.focus();
    }
  }));
  wrap.addEventListener('focusout', guard(ev => {
    if (ev.relatedTarget && !wrap.contains(ev.relatedTarget)) menu.close(false);
  }));
  return wrap;
}

// ---- Shared actions -------------------------------------------------------------------------------

function copyLinkBtn(p) {
  return btn('Copy imgur link', async () => {
    const ok = await copyText(p.original);
    toast(ok ? 'imgur link copied' : "Couldn't copy the link", ok ? 'ok' : 'bad');
  }, { icon: 'copy' });
}

/** "Open on imgur.com (works only with a VPN)": directUrl(p) carries the ibx=1 marker (§4.7.2). Top level only. */
function directBtn(p) {
  if (EMBED || !p) return null;
  const url = directUrl(p);
  return url ? linkBtn('Open on imgur.com (works only with a VPN)', url, { icon: 'external', newTab: false }) : null;
}

/** Wayback page link for any imgur URL (user-clicked only). */
function archivePageBtn(p, label = 'Internet Archive') {
  return p ? linkBtn(label, WAYBACK_PAGE + p.original, { icon: 'archive' }) : null;
}

/** "Open on rimgo" / "View post on rimgo": forward(p) from a button (top level only). */
function rimgoBtn(view, ctx, p, { label = 'Open on rimgo', paths = null, primary = false } = {}) {
  if (EMBED || !p) return null;
  const b = btn(label, () => busy(b, 'Finding a mirror…', () => forward(view, ctx, p, { paths, fromAction: true })),
    { icon: 'globe', primary });
  return b;
}

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg', 'image/png': 'png', 'image/apng': 'png',
  'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov'
};

function extFromMime(mime) {
  return MIME_EXT[String(mime ?? '').split(';')[0].trim().toLowerCase()] ?? null;
}

/** Download: fetch(src) from the extension page, then a blob, then <a download="{id}.{ext-from-mime}">. */
async function downloadMedia(src, baseName, fallbackExt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const name = `${baseName}.${extFromMime(blob.type) ?? fallbackExt ?? 'bin'}`;
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name, class: 'v-offscreen', tabindex: '-1', 'aria-hidden': 'true' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return name;
  } catch (e) {
    throw controller.signal.aborted ? new Error('timed out') : e;
  } finally {
    clearTimeout(timer);
  }
}

function downloadBtn(getSrc, baseName, fallbackExt) {
  const b = btn('Download', () => busy(b, 'Downloading…', async () => {
    const src = getSrc();
    if (!isHttpUrl(src)) {
      toast('Nothing to download', 'bad');
      return;
    }
    try {
      toast(`Saved ${await downloadMedia(src, baseName, fallbackExt)}`, 'ok');
    } catch (e) {
      toast(`Download failed (${errText(e)})`, 'bad');
    }
  }), { icon: 'download' });
  return b;
}

// ---- Media helpers --------------------------------------------------------------------------------

/** ParsedImgur of https://i.imgur.com/{id}.{ext}. Unknown extensions use .jpg (imgur serves the real bytes). */
function stillOf(id, ext) {
  const e = typeof ext === 'string' && /^(jpe?g|png|gif|webp)$/i.test(ext) ? ext.toLowerCase() : 'jpg';
  return parseImgurUrl(`https://i.imgur.com/${id}.${e}`);
}

function videoUrlOf(id) {
  return `https://i.imgur.com/${id}.mp4`;
}

function singleInfo(info) {
  return info && info.status === 'single' ? info : null;
}

function metaLine(parts) {
  return parts.filter(Boolean).join(' · ');
}

/** TYPE of the meta line: the oracle's real extension when it describes this still, else the requested one. */
function typeFor(info, media) {
  const ext = info && info.kind !== 'video' && typeof info.ext === 'string' ? info.ext : media?.ext;
  return typeof ext === 'string' && ext ? ext.toUpperCase() : null;
}

/** The oracle's byte size applies only to the full-size original (no thumbnail suffix, no resize query). */
function sizeFor(info, media) {
  if (!info || info.kind === 'video' || !media || media.suffix !== '' || media.query) return null;
  return formatBytes(info.size);
}

function altFor(info, media) {
  if (info && typeof info.title === 'string' && info.title.trim()) return info.title.trim();
  return media?.id ? `imgur image ${media.id}` : 'imgur image';
}

// ---- Images (§5 M5 renderImage) -------------------------------------------------------------------

/** Loads src into a detached <img referrerpolicy="no-referrer">; → { ok, img, w, h }. */
function loadImage(view, src) {
  return new Promise(resolve => {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.decoding = 'async';
    let settled = false;
    let timer = 0;
    const settle = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
      if (!ok) img.removeAttribute('src');
      resolve(ok ? { ok: true, img, w: img.naturalWidth, h: img.naturalHeight } : { ok: false, img: null, w: 0, h: 0 });
    };
    const onLoad = () => settle(img.naturalWidth > 0 && img.naturalHeight > 0);
    const onError = () => settle(false);
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
    timer = setTimeout(() => settle(false), IMAGE_LOAD_TIMEOUT_MS);
    view.add(() => settle(false));
    img.src = src;
  });
}

/**
 * The attempt loop of §5 M5 renderImage for one imgur still. Loads that look like imgur's placeholder,
 * DDG's refusal or the Misskey dummy are never a success: they go back to the SW with failedBackend, and
 * only its 'genuine' verdict accepts the image. 'backend-ok' moves on to the next backend.
 * → { status:'ok', img, w, h, res, genuine? } | { status:'removed' } | { status:'failed', reason } | { status:'stale' }
 */
async function resolveImage(view, mediaUrl, { info = null, onServe = null } = {}) {
  const meta = singleInfo(info);
  const tried = meta && typeof meta.size === 'number' && meta.size > DDG_LIMIT_BYTES ? ['ddg-proxy', 'ddg-ext'] : [];
  let reason = 'initial';
  let failedBackend = null;
  let last = null; // the last suspicious load, kept in case the SW calls it genuine
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const payload = { url: mediaUrl, kind: 'image', tried: [...tried], reason };
    if (failedBackend) payload.failedBackend = failedBackend;
    let res;
    try {
      res = await send(MSG.RESOLVE, payload);
    } catch (e) {
      res = { ok: false, reason: 'error', detail: errText(e) };
    }
    if (!view.alive) return { status: 'stale' };

    if (res && res.ok === true && isHttpUrl(res.src)) {
      const backendId = typeof res.backendId === 'string' ? res.backendId : '';
      if (backendId && !tried.includes(backendId)) tried.push(backendId);
      if (onServe) safeCall(() => onServe(res));
      const loaded = await loadImage(view, res.src);
      if (!view.alive) return { status: 'stale' };
      if (!loaded.ok) {
        logAttempt({ kind: 'image', url: mediaUrl, backendId, reason, result: 'error' });
        reason = 'error';
        failedBackend = backendId || null;
        last = null;
        continue;
      }
      const dims = classifyDims(loaded.w, loaded.h);
      logAttempt({ kind: 'image', url: mediaUrl, backendId, reason, result: dims, w: loaded.w, h: loaded.h });
      if (dims === 'removed') return { status: 'removed', backendId };
      const retry = dims === 'ddg-error' ? 'ddg-error' : dims === 'misskey-dummy' ? 'dummy' : dims === 'placeholder' ? 'placeholder' : null;
      if (retry) {
        reason = retry;
        failedBackend = backendId || null;
        last = { img: loaded.img, w: loaded.w, h: loaded.h, res };
        continue;
      }
      return { status: 'ok', img: loaded.img, w: loaded.w, h: loaded.h, res };
    }

    const why = res && typeof res.reason === 'string' ? res.reason : 'error';
    logAttempt({ kind: 'image', url: mediaUrl, backendId: failedBackend, reason, result: why, detail: res?.detail });
    if (why === 'genuine' && last) return { status: 'ok', ...last, genuine: true };
    if (why === 'backend-ok') {
      if (failedBackend && !tried.includes(failedBackend)) tried.push(failedBackend);
      reason = 'initial';
      failedBackend = null;
      last = null;
      continue;
    }
    if (why === 'removed') return { status: 'removed' };
    return { status: 'failed', reason: why };
  }
  return { status: 'failed', reason: 'attempts' };
}

/** renderImage for the page's main media: #ibx-media, body[data-backend], meta line and actions. */
async function renderImage(view, ctx, media, { info = null, page = media, infoPromise = null, single = false } = {}) {
  if (!media || media.kind !== 'still') {
    showImageError(view, ctx, null, { page, reason: 'unsupported' });
    return;
  }
  showLoading(view, 'Loading the image…');
  const out = await resolveImage(view, media.original, {
    info,
    onServe: res => setLoadingText(`Loading the image via ${res.label || res.backendId}…`)
  });
  if (!view.alive || out.status === 'stale') return;
  if (out.status === 'ok') {
    showImage(view, ctx, media, out, { info, page, infoPromise, single });
    report(media.original, 'recovered', { backendId: out.res?.backendId });
  } else if (out.status === 'removed') {
    showRemoved(view, ctx, media, { page, kind: 'image' });
    report(media.original, 'removed');
  } else {
    showImageError(view, ctx, media, { page, reason: out.reason });
    report(media.original, 'failed', { reason: out.reason });
  }
}

function showImage(view, ctx, media, out, { info = null, page = media, infoPromise = null, single = false, archived = false } = {}) {
  const { img, res } = out;
  const backendId = typeof res?.backendId === 'string' ? res.backendId : '';
  const label = res?.label || getBackend(backendId, ctx.settings)?.label || backendId;
  let current = singleInfo(info);
  let playAdded = false;

  img.id = 'ibx-media';
  img.className = 'v-media';
  img.setAttribute('width', String(out.w));
  img.setAttribute('height', String(out.h));
  img.alt = altFor(current, media);

  const figure = h('figure', { class: 'v-figure' }, h('div', { class: 'v-stage' }, img));
  let titleEl = null;
  let metaEl = null;
  let actions = null;
  if (!EMBED) {
    titleEl = h('h1', { class: 'v-title' });
    metaEl = h('p', { class: 'v-meta' });
    actions = actionsRow(
      copyLinkBtn(page),
      downloadBtn(() => img.currentSrc || img.src, media.id || 'image', media.ext === 'jpeg' ? 'jpg' : media.ext),
      rimgoBtn(view, ctx, page, { label: single ? 'View post on rimgo' : 'Open on rimgo' }),
      directBtn(page));
    figure.append(h('figcaption', { class: 'v-caption' }, titleEl, metaEl,
      archived ? h('p', { class: 'v-note' }, icon('archive'),
        h('span', { text: 'Archived copy from the Internet Archive. imgur no longer serves this image.' })) : null,
      actions));
  }

  const refresh = () => {
    if (titleEl) {
      const title = current && typeof current.title === 'string' && current.title.trim() ? current.title.trim() : null;
      titleEl.textContent = title ?? media.id ?? 'imgur image';
      titleEl.classList.toggle('is-id', !title);
    }
    if (metaEl) metaEl.textContent = metaLine([`${out.w}×${out.h}`, typeFor(current, media), sizeFor(current, media), label ? `via ${label}` : null]);
  };

  // "If info.kind === 'video' (the user opened {id}.jpg of a video), still show the image but add a
  // 'Play video' button." The link changes the hash, which re-routes to the video.
  const addPlayVideo = () => {
    if (playAdded || !current || current.kind !== 'video' || !media.id) return;
    playAdded = true;
    const play = linkBtn('Play video', '#' + videoUrlOf(media.id), { icon: 'play', primary: true, newTab: false });
    if (actions) actions.prepend(play);
    else figure.append(h('div', { class: 'v-embed-actions' }, play));
    postEmbedSize();
  };

  refresh();
  setMain(figure);
  setState('image', backendId);
  addPlayVideo();

  if (infoPromise) {
    infoPromise.then(late => {
      if (!view.alive || !singleInfo(late)) return;
      current = late;
      setTitle(late.title, page?.id ?? media.id);
      img.alt = altFor(current, media);
      refresh();
      addPlayVideo();
    }, onUnexpected);
  }
}

function showRemoved(view, ctx, media, { page = media, kind = 'image' } = {}) {
  const isVideo = kind === 'video';
  const status = statusLine();
  let archive = null;
  if (WAYBACK && media?.originalMedia) {
    archive = btn('Try Internet Archive copy',
      () => busy(archive, 'Checking the archive…', () => tryArchive(view, ctx, media, { page, kind, status })),
      { icon: 'archive', primary: true });
  }
  setMain(panel({
    tone: 'warn',
    iconName: 'imageOff',
    title: isVideo ? 'This video was removed from imgur' : 'This image was removed from imgur',
    text: isVideo ? 'imgur no longer serves this video. The Internet Archive may have kept a copy.'
      : "imgur shows its 'removed' picture for this image. The Internet Archive may have kept a copy.",
    extra: status,
    actions: [archive, page ? copyLinkBtn(page) : null, rimgoBtn(view, ctx, page), directBtn(page)]
  }));
  setState('removed');
}

/** User-clicked Wayback attempt for one still or video (never automatic, §1.2). */
async function tryArchive(view, ctx, media, { page = media, kind = 'image', status = null } = {}) {
  const src = WAYBACK && media?.originalMedia ? buildBackendUrl(WAYBACK, media.originalMedia) : null;
  if (!isHttpUrl(src)) return;
  setStatusLine(status, 'Asking the Internet Archive for a saved copy…');
  const archivedRes = { backendId: 'wayback', label: WAYBACK.label };
  if (kind === 'video') {
    const probe = makeVideo(src, null);
    probe.classList.add('v-offscreen');
    document.body.append(probe);
    const ok = await waitVideo(view, probe, VIDEO_META_TIMEOUT_MS * 2);
    logAttempt({ kind: 'video', url: media.originalMedia, backendId: 'wayback', reason: 'user', result: ok ? 'ok' : 'error' });
    if (ok && view.alive) {
      probe.classList.remove('v-offscreen');
      const next = beginView();
      showVideo(next, ctx, media.id, null, { vid: probe, res: archivedRes }, { page, archived: true });
      return;
    }
    teardownVideo(probe);
  } else {
    const loaded = await loadImage(view, src);
    const dims = loaded.ok ? classifyDims(loaded.w, loaded.h) : 'error';
    logAttempt({ kind: 'image', url: media.originalMedia, backendId: 'wayback', reason: 'user', result: dims });
    if (loaded.ok && view.alive && !['placeholder', 'removed', 'ddg-error'].includes(dims)) {
      const next = beginView();
      showImage(next, ctx, media, { ...loaded, res: archivedRes }, { page, archived: true });
      return;
    }
  }
  if (view.alive) setStatusLine(status, `The Internet Archive has no usable copy of this ${kind === 'video' ? 'video' : 'image'}.`, 'bad');
}

function imageErrorText(reason) {
  switch (reason) {
    case 'exhausted':
      return 'Every image relay that is switched on failed for this image. Check the relays in Options, or try again in a moment.';
    case 'attempts':
      return `${MAX_ATTEMPTS} attempts through different relays all failed.`;
    case 'unsupported':
      return "The relays can't fetch this address as an image.";
    default:
      return "The extension's background didn't answer, so no relay could be chosen. Try again.";
  }
}

/** Error state of the main image: Retry (#ibx-retry), Internet Archive, Open on rimgo, Copy diagnostic. */
function showImageError(view, ctx, media, { page = media, reason = 'error' } = {}) {
  const status = statusLine();
  const snapshot = prefetchSnapshot();
  let archive = null;
  if (WAYBACK && media?.originalMedia) {
    archive = btn('Internet Archive',
      () => busy(archive, 'Checking the archive…', () => tryArchive(view, ctx, media, { page, kind: 'image', status })),
      { icon: 'archive' });
  }
  setMain(panel({
    tone: 'bad',
    iconName: 'alert',
    title: "Couldn't load this image",
    text: imageErrorText(reason),
    extra: status,
    actions: [
      btn('Retry', () => start(), { icon: 'retry', primary: true, id: 'ibx-retry' }),
      archive,
      rimgoBtn(view, ctx, page),
      btn('Copy diagnostic', () => copyDiagnostic(ctx, snapshot), { icon: 'copy' }),
      directBtn(page)
    ]
  }));
  setState('error');
}

// ---- Video (§5 M5 renderVideo) --------------------------------------------------------------------

/** <video controls loop muted autoplay playsinline preload="metadata" src=…> */
function makeVideo(src, poster) {
  const vid = document.createElement('video');
  for (const name of ['controls', 'loop', 'muted', 'autoplay', 'playsinline']) vid.setAttribute(name, '');
  vid.setAttribute('preload', 'metadata');
  vid.muted = true;
  vid.defaultMuted = true;
  vid.className = 'v-media';
  if (poster) vid.poster = poster;
  vid.src = src;
  return vid;
}

function teardownVideo(vid) {
  try {
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
  } catch {
    /* already detached */
  }
  vid.remove();
}

/**
 * Success = loadedmetadata within `ms` with videoWidth > 0. The time counts only while the document is
 * visible: Chromium defers media loading in a tab that has never been shown (a page or imgur link opened in a
 * background tab), so a hidden Viewer would otherwise time out on a working relay and end on the no-video
 * panel, which it keeps when the user switches to the tab. A real error still ends the wait at once.
 */
function waitVideo(view, vid, ms) {
  return new Promise(resolve => {
    let done = false;
    let timer = 0;
    let left = ms;
    let armedAt = 0;
    const isHidden = () => document.visibilityState === 'hidden';
    const disarm = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      left = Math.max(0, left - (Date.now() - armedAt));
    };
    const arm = () => {
      if (done || timer || isHidden()) return;
      armedAt = Date.now();
      timer = setTimeout(() => finish(false), left);
    };
    const onVisibility = () => (isHidden() ? disarm() : arm());
    const finish = ok => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      timer = 0;
      vid.removeEventListener('loadedmetadata', onMeta);
      vid.removeEventListener('error', onError);
      document.removeEventListener('visibilitychange', onVisibility);
      resolve(ok);
    };
    const onMeta = () => finish(vid.videoWidth > 0);
    const onError = () => finish(false);
    vid.addEventListener('loadedmetadata', onMeta);
    vid.addEventListener('error', onError);
    document.addEventListener('visibilitychange', onVisibility);
    arm();
    view.add(() => finish(false));
    if (vid.readyState >= 1) onMeta();
    else if (vid.error) onError();
  });
}

/** Resolves the poster https://i.imgur.com/{id}h.jpg in parallel; holder.src is set once known. */
function resolvePoster(view, id) {
  const holder = { src: null, promise: null };
  holder.promise = send(MSG.RESOLVE, { url: `https://i.imgur.com/${id}h.jpg`, kind: 'image', tried: [], reason: 'initial' })
    .then(res => (res && res.ok === true && isHttpUrl(res.src) ? res.src : null), () => null)
    .then(src => {
      if (!view.alive) return null;
      holder.src = src;
      return src;
    });
  return holder;
}

/**
 * The video loop of §5 M5: resolve → <video> → loadedmetadata within 10 s, else the next backend with
 * failedBackend (the SW verifies with Range and aborts after the headers). 'backend-ok' moves on.
 * → { status:'ok', vid, res } | { status:'removed' } | { status:'none', served, reason } | { status:'stale' }
 */
async function resolveVideo(view, id, { mount, onServe = null, poster = () => null } = {}) {
  const url = videoUrlOf(id);
  const tried = [];
  let reason = 'initial';
  let failedBackend = null;
  let served = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const payload = { url, kind: 'video', tried: [...tried], reason };
    if (failedBackend) payload.failedBackend = failedBackend;
    let res;
    try {
      res = await send(MSG.RESOLVE, payload);
    } catch (e) {
      res = { ok: false, reason: 'error', detail: errText(e) };
    }
    if (!view.alive) return { status: 'stale' };

    if (res && res.ok === true && isHttpUrl(res.src)) {
      served = true;
      const backendId = typeof res.backendId === 'string' ? res.backendId : '';
      if (backendId && !tried.includes(backendId)) tried.push(backendId);
      if (onServe) safeCall(() => onServe(res));
      const vid = makeVideo(res.src, poster());
      mount(vid);
      const ok = await waitVideo(view, vid, VIDEO_META_TIMEOUT_MS);
      logAttempt({ kind: 'video', url, backendId, reason, result: ok ? 'ok' : 'error' });
      if (!view.alive) {
        teardownVideo(vid);
        return { status: 'stale' };
      }
      if (ok) return { status: 'ok', vid, res };
      teardownVideo(vid);
      reason = 'error';
      failedBackend = backendId || null;
      continue;
    }

    const why = res && typeof res.reason === 'string' ? res.reason : 'error';
    logAttempt({ kind: 'video', url, backendId: failedBackend, reason, result: why, detail: res?.detail });
    if (why === 'backend-ok') {
      if (failedBackend && !tried.includes(failedBackend)) tried.push(failedBackend);
      reason = 'initial';
      failedBackend = null;
      continue;
    }
    if (why === 'removed') return { status: 'removed' };
    return { status: 'none', served, reason: why };
  }
  return { status: 'none', served, reason: 'attempts' };
}

async function renderVideo(view, ctx, id, info, { page = null, single = false } = {}) {
  const mediaUrl = videoUrlOf(id);
  const poster = resolvePoster(view, id);
  const overlayText = h('span', { text: 'Looking for a video relay…' });
  const stage = h('div', { class: 'v-stage v-stage-video is-pending' },
    h('div', { class: 'v-stage-overlay', role: 'status', 'aria-live': 'polite' },
      h('span', { class: 'v-spinner', 'aria-hidden': 'true' }), overlayText));
  const figure = h('figure', { class: 'v-figure' }, stage);
  setMain(figure);
  setState('loading');
  poster.promise.then(src => {
    if (!src || !view.alive) return;
    for (const v of stage.querySelectorAll('video')) if (!v.getAttribute('poster')) v.poster = src;
  }, onUnexpected);

  const out = await resolveVideo(view, id, {
    mount: vid => stage.prepend(vid),
    onServe: res => { overlayText.textContent = `Connecting to ${res.label || res.backendId}…`; },
    poster: () => poster.src
  });
  if (!view.alive || out.status === 'stale') return;
  if (out.status === 'ok') {
    showVideo(view, ctx, id, info, out, { page, single, stage, figure });
    report(mediaUrl, 'recovered', { backendId: out.res?.backendId });
    return;
  }
  for (const v of stage.querySelectorAll('video')) teardownVideo(v);
  if (out.status === 'removed') {
    const media = parseImgurUrl(mediaUrl);
    showRemoved(view, ctx, media, { page: page ?? media, kind: 'video' });
    report(mediaUrl, 'removed');
    return;
  }
  showNoVideo(view, ctx, id, info, { page });
  report(mediaUrl, out.served ? 'failed' : 'needs-relay', { reason: out.reason });
}

function showVideo(view, ctx, id, info, out, { page = null, single = false, stage = null, figure = null, archived = false } = {}) {
  const { vid, res } = out;
  const backendId = typeof res?.backendId === 'string' ? res.backendId : '';
  const backend = getBackend(backendId, ctx.settings);
  const label = res?.label || backend?.label || backendId;
  const pageP = page ?? parseImgurUrl(videoUrlOf(id));
  const meta = singleInfo(info);
  const box = stage ?? h('div', { class: 'v-stage v-stage-video' });
  const fig = figure ?? h('figure', { class: 'v-figure' }, box);

  box.classList.remove('is-pending');
  for (const el of [...box.children]) {
    if (el === vid) continue;
    if (el.tagName === 'VIDEO') teardownVideo(el);
    else el.remove();
  }
  if (vid.parentNode !== box) box.prepend(vid);
  vid.id = 'ibx-media';
  vid.classList.add('v-media');

  const seekNote = backend && backend.range === false ? `Seeking may not work via ${label}.` : null;
  if (EMBED) {
    if (seekNote) fig.append(h('p', { class: 'v-embed-note', text: seekNote }));
  } else {
    const title = meta && typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null;
    fig.append(h('figcaption', { class: 'v-caption' },
      h('h1', { class: cls('v-title', !title && 'is-id'), text: title ?? id }),
      h('p', { class: 'v-meta', text: metaLine([`${vid.videoWidth}×${vid.videoHeight}`, formatDuration(vid.duration), 'MP4',
        meta && meta.kind === 'video' ? formatBytes(meta.size) : null, label ? `via ${label}` : null]) }),
      archived ? h('p', { class: 'v-note' }, icon('archive'), h('span', { text: 'Archived copy from the Internet Archive.' })) : null,
      seekNote ? h('p', { class: 'v-note' }, icon('alert'), h('span', { text: seekNote })) : null,
      actionsRow(
        pageP ? copyLinkBtn(pageP) : null,
        downloadBtn(() => vid.currentSrc || vid.src, id, 'mp4'),
        rimgoBtn(view, ctx, pageP, { label: single ? 'View post on rimgo' : 'Open on rimgo' }),
        directBtn(pageP))));
  }
  if (fig.parentNode !== mainEl()) setMain(fig);
  setState('video', backendId);
  if (vid.paused) {
    try {
      Promise.resolve(vid.play()).catch(() => { /* autoplay refused: the controls are there */ });
    } catch {
      /* ignore */
    }
  }
}

/** The no-video panel (state 'no-video'): poster, Play as GIF, Set up video playback, rimgo, Wayback. */
function showNoVideo(view, ctx, id, info, { page = null } = {}) {
  const meta = singleInfo(info);
  const pageP = page ?? parseImgurUrl(videoUrlOf(id));
  const status = statusLine();
  const posterBox = h('div', { class: 'v-poster' }, h('span', { class: 'v-spinner', 'aria-hidden': 'true' }));
  resolveImage(view, `https://i.imgur.com/${id}h.jpg`).then(out => {
    if (!view.alive || out.status === 'stale') return;
    if (out.status === 'ok') {
      out.img.className = 'v-poster-img';
      out.img.alt = meta && meta.title ? `${meta.title} (poster)` : 'Video poster';
      posterBox.replaceChildren(out.img, h('span', { class: 'v-poster-tag', 'aria-hidden': 'true' }, icon('film'), 'Video'));
    } else {
      posterBox.replaceChildren();
    }
    postEmbedSize();
  }, onUnexpected);

  const actions = [];
  if (meta && meta.kind === 'animated') {
    const size = formatBytes(meta.size);
    actions.push(btn(size ? `Play as GIF (${size})` : 'Play as GIF', () => {
      const next = beginView();
      return renderImage(next, ctx, stillOf(id, 'gif'), { info: meta, page: pageP, single: true });
    }, { icon: 'play', primary: true, id: 'ibx-play-gif' }));
  }
  // runtime.openOptionsPage() takes no hash, so tabs.create opens options.html#video (§5 M5).
  actions.push(btn('Set up video playback', () => openTab(extUrl('pages/options.html#video')),
    { icon: 'sliders', primary: actions.length === 0 }));
  if (!EMBED) actions.push(rimgoBtn(view, ctx, parseImgurUrl(`https://imgur.com/${id}`) ?? pageP)); // rimgo /{id} plays it
  const archiveMedia = parseImgurUrl(videoUrlOf(id));
  if (WAYBACK && archiveMedia) {
    const archive = btn('Try Internet Archive',
      () => busy(archive, 'Checking the archive…', () => tryArchive(view, ctx, archiveMedia, { page: pageP, kind: 'video', status })),
      { icon: 'archive' });
    actions.push(archive);
  }
  actions.push(directBtn(pageP));

  const warn = meta && meta.kind === 'animated' && typeof meta.size === 'number' && meta.size > GIF_WARN_BYTES
    ? h('p', { class: 'v-warn-line' }, icon('alert'),
      h('span', { text: `The GIF is ${formatBytes(meta.size)}, so it can be slow to load and uses a lot of data.` }))
    : null;
  const box = panel({
    tone: 'warn',
    wide: true,
    title: "This video can't play here",
    text: 'Imgur blocks video files in the UK, and no video relay worked.',
    extra: [warn, status],
    actions
  });
  box.prepend(posterBox);
  setMain(box);
  setState('no-video');
}

// ---- Albums (§5 M5 renderAlbum) -------------------------------------------------------------------

/** Runs at most `limit` tasks at a time; dropped when the view ends. */
function createQueue(view, limit) {
  const pending = [];
  let running = 0;
  const pump = () => {
    while (view.alive && running < limit && pending.length) {
      const task = pending.shift();
      running++;
      Promise.resolve().then(task).catch(onUnexpected).finally(() => {
        running--;
        pump();
      });
    }
  };
  view.add(() => { pending.length = 0; });
  return {
    push(task) {
      if (!view.alive) return;
      pending.push(task);
      pump();
    }
  };
}

/** What one listed item renders: ext jpg/jpeg/png/webp/gif → image; mp4/gifv (and webm) → video. */
function albumItemTarget(item) {
  const ext = String(item?.ext ?? '').toLowerCase();
  const stem = String(item?.stem ?? '');
  if (VIDEO_EXTS.has(ext)) {
    const id = [item?.id, stem].find(x => typeof x === 'string' && /^[A-Za-z0-9]{5,7}$/.test(x));
    if (id) return { isVideo: true, id, url: videoUrlOf(id) };
  }
  if (!/^[A-Za-z0-9]{5,8}$/.test(stem)) return null;
  const media = stillOf(stem, IMAGE_EXTS.has(ext) ? ext : 'jpg');
  return media && media.kind === 'still' ? { isVideo: false, id: media.id, url: media.original } : null;
}

function itemTile(iconName, text, ...actions) {
  return h('div', { class: 'v-item-tile' }, icon(iconName), h('span', { text }), actionsRow(actions));
}

function makeAlbumSlot(item, index, count, queue) {
  const target = albumItemTarget(item);
  const box = h('div', { class: 'v-item-media' }, h('span', { class: 'v-spinner v-spinner-sm', 'aria-hidden': 'true' }));
  const el = h('article', { class: 'ibx-item v-item', 'aria-label': `Item ${index + 1} of ${count}` },
    box,
    h('div', { class: 'v-item-bar' },
      h('span', { class: 'v-item-index', text: `${index + 1} / ${count}` }),
      target ? linkBtn('Open', fullViewerUrl(target.url), { icon: 'external', small: true, newTab: true, title: 'Open this item on its own in a new tab' }) : null));
  el.dataset.index = String(index);
  return { el, box, target, index, count, queue };
}

async function renderAlbumItem(view, ctx, slot) {
  if (!view.alive) return;
  const { el, box, target } = slot;
  if (!target) {
    box.replaceChildren(itemTile('imageOff', "This item can't be shown."));
    postEmbedSize();
    return;
  }
  const label = `Album item ${slot.index + 1} of ${slot.count}`;
  const retry = () => btn('Retry', () => slot.queue.push(() => renderAlbumItem(view, ctx, slot)), { icon: 'retry', small: true });
  el.classList.add('is-loading');
  box.replaceChildren(h('span', { class: 'v-spinner v-spinner-sm', 'aria-hidden': 'true' }));

  if (target.isVideo) {
    const out = await resolveVideo(view, target.id, {
      mount: vid => {
        vid.className = '';
        vid.setAttribute('aria-label', label);
        box.prepend(vid);
      }
    });
    if (!view.alive || out.status === 'stale') return;
    box.querySelector('.v-spinner')?.remove();
    if (out.status === 'ok') {
      el.classList.add('is-rendered');
      report(target.url, 'recovered', { backendId: out.res?.backendId });
    } else {
      for (const v of box.querySelectorAll('video')) teardownVideo(v);
      if (out.status === 'removed') {
        box.replaceChildren(itemTile('imageOff', 'This video was removed from imgur.'));
        report(target.url, 'removed');
      } else {
        box.replaceChildren(itemTile('film', 'No video relay worked for this item.',
          btn('Set up video playback', () => openTab(extUrl('pages/options.html#video')), { icon: 'sliders', small: true }),
          retry()));
        report(target.url, out.served ? 'failed' : 'needs-relay', { reason: out.reason });
      }
    }
  } else {
    const out = await resolveImage(view, target.url);
    if (!view.alive || out.status === 'stale') return;
    if (out.status === 'ok') {
      out.img.className = 'v-item-img';
      out.img.alt = label;
      out.img.setAttribute('width', String(out.w));
      out.img.setAttribute('height', String(out.h));
      box.replaceChildren(out.img);
      el.classList.add('is-rendered');
      report(target.url, 'recovered', { backendId: out.res?.backendId });
    } else if (out.status === 'removed') {
      box.replaceChildren(itemTile('imageOff', 'This image was removed from imgur.'));
      report(target.url, 'removed');
    } else {
      box.replaceChildren(itemTile('alert', "Couldn't load this image.", retry()));
      report(target.url, 'failed', { reason: out.reason });
    }
  }
  el.classList.remove('is-loading');
  postEmbedSize();
}

function showAlbum(view, ctx, p, items) {
  const total = items.length;
  const listed = items.slice(0, ALBUM_CAP);
  const albumEl = h('section', { id: 'ibx-album', class: 'v-album', 'aria-label': `Album, ${plural(listed.length, 'item')}` });
  albumEl.dataset.count = String(listed.length);
  const head = EMBED
    ? h('p', { class: 'v-album-caption', text: `Album · ${plural(total, 'item')}` })
    : h('header', { class: 'v-album-head' },
      h('h1', { class: 'v-title', text: `Album · ${plural(total, 'item')}` }),
      h('p', { class: 'v-meta', text: metaLine(['listed via imgup.uk', total > ALBUM_CAP ? `showing the first ${ALBUM_CAP}` : null]) }),
      actionsRow(copyLinkBtn(p), rimgoBtn(view, ctx, p), directBtn(p)));
  const more = h('div', { class: 'v-more' });
  const queue = createQueue(view, ALBUM_CONCURRENCY);
  const slots = new Map();
  const hasIO = typeof IntersectionObserver === 'function';
  // Items render within 800 px of the viewport. Top level, that is the implicit root with a margin. In an embed the
  // implicit root is the top-level viewport and rootMargin is ignored for a cross-origin frame (the IntersectionObserver
  // spec), so the item observer uses the frame's own viewport (root: document) instead. That viewport ignores where
  // the frame sits in the page, and the frame grows to fit its content (up to 2400 px), so on its own it would render
  // the first ~3200 px of every album embed on the page at once, however far below the fold. So an embed first waits
  // until its document is on screen in the top-level viewport (the gate), then starts the item observer: from there
  // the look-ahead covers the frame's first screens.
  let io = null;
  const pending = [];
  const observeSlot = el => {
    if (io) io.observe(el);
    else pending.push(el);
  };
  const startItems = () => {
    if (io || !view.alive) return;
    io = new IntersectionObserver(guard(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        io.unobserve(entry.target);
        const slot = slots.get(entry.target);
        if (slot) queue.push(() => renderAlbumItem(view, ctx, slot));
      }
    }), EMBED ? { root: document, rootMargin: ALBUM_LAZY_MARGIN } : { rootMargin: ALBUM_LAZY_MARGIN });
    view.add(() => io.disconnect());
    for (const el of pending.splice(0)) io.observe(el);
  };
  if (hasIO && EMBED) {
    // rootMargin applies where the frame is same-origin with the top level (none of the usual embeds) and is ignored
    // otherwise; either way the gate opens no later than the moment the frame comes on screen.
    const gate = new IntersectionObserver(guard(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      gate.disconnect();
      startItems();
    }), { rootMargin: ALBUM_LAZY_MARGIN });
    view.add(() => gate.disconnect());
    gate.observe(document.documentElement);
  } else if (hasIO) {
    startItems();
  }

  let shown = 0;
  const addPage = () => {
    const from = shown;
    const to = Math.min(listed.length, shown + ALBUM_PAGE);
    for (let i = from; i < to; i++) {
      const slot = makeAlbumSlot(listed[i], i, listed.length, queue);
      slots.set(slot.el, slot);
      albumEl.append(slot.el);
      if (hasIO) observeSlot(slot.el);
      else queue.push(() => renderAlbumItem(view, ctx, slot));
    }
    shown = to;
    more.replaceChildren();
    if (shown < listed.length) {
      more.append(btn(`Load more (${shown} of ${listed.length} shown)`, () => {
        addPage();
        more.querySelector('button')?.focus();
      }, { icon: 'chevron' }));
    } else if (total > listed.length && !EMBED) {
      more.append(h('p', { class: 'v-meta', text: `This album has ${total} items; the built-in view lists the first ${ALBUM_CAP}. Open it on rimgo to see the rest.` }));
    }
    postEmbedSize();
  };

  setMain(h('div', { class: 'v-album-wrap' }, head, albumEl, more));
  setState('album');
  addPage();
}

/**
 * Built-in album view through imgup's listing. 'self-only' asks the oracle: a single post renders through
 * renderSingle; otherwise (also imgup's shell for a nonexistent album) it fails.
 * → true when something was rendered (or the view moved on), false on failure.
 */
async function renderAlbum(view, ctx, p) {
  showLoading(view, 'Listing the album through imgup.uk…');
  let r;
  try {
    r = await fetchAlbumItems(p.id, p.postHint === 'a' ? 'a' : 'gallery', ctx.settings);
  } catch (e) {
    r = { ok: false, reason: 'error', detail: errText(e) };
  }
  if (!view.alive) return true;
  if (r && r.ok === true && Array.isArray(r.items)) {
    const items = r.items.filter(it => it && typeof it.stem === 'string');
    if (items.length) {
      showAlbum(view, ctx, p, items);
      return true;
    }
  }
  if (r && r.reason === 'self-only') {
    setLoadingText('Checking whether this post is a single image…');
    let info = null;
    try {
      info = await fetchMediaInfo(p.id);
    } catch (e) {
      info = { status: 'error', id: p.id, error: errText(e) };
    }
    if (!view.alive) return true;
    if (singleInfo(info)) {
      await renderSingle(view, ctx, p, info);
      return true;
    }
  }
  logAttempt({ kind: 'album', url: p.original, result: r?.reason ?? 'error' });
  return false;
}

/** "Try built-in album view"; onFail(view) runs in the new view when the listing fails. */
function builtinAlbumBtn(ctx, p, onFail) {
  return btn('Try built-in album view', async () => {
    const next = beginView();
    const ok = await renderAlbum(next, ctx, p);
    if (!ok && next.alive) onFail(next);
  }, { icon: 'album' });
}

// ---- rimgo forwarding (§5 M5 forward) -------------------------------------------------------------

/** forwardUrl(), accepted only when it is an https URL on the instance's own origin. */
function safeForwardUrl(origin, paths) {
  try {
    const url = new URL(forwardUrl(origin, paths));
    return url.protocol === 'https:' && url.origin === new URL(origin).origin ? url.href : null;
  } catch {
    return null;
  }
}

function navigateAway(url) {
  flushReports(true);
  try {
    location.replace(url);
  } catch (e) {
    onUnexpected(e);
  }
}

/** [Use a different mirror ▾]: the other instances from listInstances(), each replacing the location. */
function mirrorMenu(ctx, paths, currentOrigin, onPick = null) {
  return dropdown('Use a different mirror', async () => {
    const list = await listInstances(ctx.settings);
    return (Array.isArray(list) ? list : [])
      .filter(i => i && typeof i.origin === 'string' && i.origin !== currentOrigin)
      .slice(0, 15)
      .map(i => {
        const url = safeForwardUrl(i.origin, paths);
        if (!url) return null;
        const detail = metaLine([
          typeof i.country === 'string' ? i.country : null,
          i.dataCollected === true ? 'collects data' : i.dataCollected === false ? 'no data collection' : null,
          i.source === 'custom' ? 'added by you' : null
        ]);
        return {
          label: hostOf(i.origin),
          detail,
          href: url,
          onSelect: () => {
            if (onPick) safeCall(() => onPick(i.origin));
            try {
              window.stop();
            } catch {
              /* nothing to stop */
            }
            navigateAway(url);
          }
        };
      })
      .filter(Boolean);
  }, { icon: 'globe', emptyText: 'No other mirrors are known.' });
}

/**
 * forward(p), top level only: pickInstance → the 'forwarding' interstitial → location.replace(forwardUrl)
 * with no artificial delay. No instance → renderAlbum (album routing with the relay allowed), then the
 * 'no-mirror' panel. From a button (fromAction), the current view stays up until an outcome is known.
 */
async function forward(view, ctx, p, { paths = null, albumFallback = false, builtinTried = false, fromAction = false } = {}) {
  if (!p) return;
  if (EMBED) {
    showLinkCard(view, ctx, p);
    return;
  }
  const list = (Array.isArray(paths) && paths.length ? paths : rimgoPaths(p)).filter(s => typeof s === 'string' && s.startsWith('/'));
  if (!list.length) {
    showLinkCard(view, ctx, p);
    return;
  }
  if (!fromAction) showLoading(view, 'Finding a working rimgo mirror…');
  let inst = null;
  try {
    inst = await pickInstance(ctx.settings);
  } catch (e) {
    onUnexpected(e);
    inst = null;
  }
  if (!view.alive) return;
  const target = inst && typeof inst.origin === 'string' ? safeForwardUrl(inst.origin, list) : null;
  const next = fromAction ? beginView() : view;
  if (target) {
    showForwarding(next, ctx, p, list, inst);
    navigateAway(target);
    return;
  }
  logAttempt({ kind: 'rimgo', url: p.original, result: 'no-mirror' });
  if (albumFallback && !builtinTried && ctx.relayOk && p.kind === 'post') {
    if (await renderAlbum(next, ctx, p)) return;
    if (!next.alive) return;
    builtinTried = true;
  }
  showNoMirror(next, ctx, p, list, { builtinTried, back: fromAction });
}

function showForwarding(view, ctx, p, paths, inst) {
  const host = hostOf(inst.origin);
  const title = h('h1', { class: 'v-panel-title', text: `Opening on ${host}…` });
  const texts = [h('p', { class: 'v-panel-text', text: "The first visit to a mirror may show a short 'not a bot' check." })];
  if (typeof inst.switchedFrom === 'string' && inst.switchedFrom && inst.switchedFrom !== inst.origin) {
    texts.push(h('p', { class: 'v-panel-text', text: `Using ${host} instead of ${hostOf(inst.switchedFrom)}.` }));
  }
  const menu = mirrorMenu(ctx, paths, inst.origin, origin => { title.textContent = `Opening on ${hostOf(origin)}…`; });
  const cancel = btn('Cancel', () => {
    try {
      window.stop();
    } catch {
      /* nothing to stop */
    }
    showLinkCard(beginView(), ctx, p, { cancelled: true, paths, origin: inst.origin });
  }, { icon: 'x' });
  setMain(h('section', { class: 'v-panel v-tone-info', 'aria-busy': 'true' },
    h('span', { class: 'v-spinner', 'aria-hidden': 'true' }), title, texts, actionsRow(menu, cancel, directBtn(p))));
  setState('forwarding');
}

function showNoMirror(view, ctx, p, paths, { builtinTried = false, back = false } = {}) {
  const actions = [
    btn(back ? 'Back' : 'Try again', () => start(), { icon: 'retry', primary: true }),
    paths.length ? linkBtn('Pick a rimgo mirror', RIMGO_PICKER + paths[0], { icon: 'globe' }) : null,
    p.kind === 'post' && ctx.relayOk && !builtinTried
      ? builtinAlbumBtn(ctx, p, next => showNoMirror(next, ctx, p, paths, { builtinTried: true, back }))
      : null,
    archivePageBtn(p),
    optionsBtn('Mirror settings', 'pages'),
    directBtn(p)
  ];
  setMain(panel({
    tone: 'warn',
    iconName: 'globe',
    title: 'No rimgo mirror is answering',
    text: [
      'Imgur Unblock opens imgur pages on rimgo mirrors (open-source imgur front-ends run by volunteers), and none of them answered just now.',
      builtinTried ? "The built-in album view couldn't list this post either." : null
    ],
    actions
  }));
  setState('no-mirror');
}

// ---- Other panels ---------------------------------------------------------------------------------

/** Link card: in embeds for posts/listings the Viewer cannot show in place; at the top level after Cancel. */
function showLinkCard(view, ctx, p, { cancelled = false, paths = null, origin = null, note = null } = {}) {
  const kindLabel = p.kind === 'listing' ? 'imgur page' : p.postHint === 'a' ? 'imgur album' : 'imgur post';
  if (EMBED) {
    setMain(h('section', { class: 'v-card-link' },
      h('div', { class: 'v-card-icon' }, icon(p.kind === 'listing' ? 'globe' : 'album')),
      h('div', { class: 'v-card-body' },
        h('p', { class: 'v-card-kind', text: kindLabel }),
        h('p', { class: 'v-card-path', text: crumbText(p), title: p.original })),
      linkBtn('Open', fullViewerUrl(p.original), { icon: 'external', primary: true, small: true, newTab: true, title: 'Open in a new tab' })));
    setState('link-card');
    return;
  }
  const list = Array.isArray(paths) && paths.length ? paths : rimgoPaths(p);
  const target = origin ? safeForwardUrl(origin, list) : null;
  const actions = [
    target
      ? linkBtn(`Open on ${hostOf(origin)}`, target, { icon: 'globe', primary: true, newTab: false })
      : btn('Open on rimgo', () => forward(beginView(), ctx, p, { paths: list }), { icon: 'globe', primary: true }),
    list.length ? mirrorMenu(ctx, list, origin) : null,
    p.kind === 'post' && ctx.relayOk
      ? builtinAlbumBtn(ctx, p, next => showLinkCard(next, ctx, p, { paths: list, origin, note: "The built-in album view couldn't list this post." }))
      : null,
    directBtn(p),
    archivePageBtn(p)
  ];
  setMain(panel({
    tone: 'info',
    iconName: 'link',
    title: cancelled ? 'Not opened on a mirror' : kindLabel,
    text: [h('code', { class: 'v-code', text: crumbText(p) }), note, 'Open it on a rimgo mirror, or try another way below.'],
    actions
  }));
  setState('link-card');
}

function showUnsupported(view, ctx, p) {
  setMain(panel({
    tone: 'info',
    iconName: 'lock',
    title: 'This imgur page has no mirror',
    text: 'This imgur page (login, upload, account or site information) has no mirror. Own-proxy mode shows the real imgur.com.',
    actions: [optionsBtn('Options', 'proxy', { primary: true }), directBtn(p), archivePageBtn(p)]
  }));
  setState('unsupported');
}

function showNotImgur(view, ctx) {
  const shown = clip(ctx.target, 300);
  setMain(panel({
    tone: 'bad',
    iconName: 'alert',
    title: 'Not an imgur link',
    text: ['The Viewer opens imgur.com and i.imgur.com addresses only.', shown ? h('code', { class: 'v-code', text: shown }) : null],
    actions: [EMBED ? null : optionsBtn('Options', '')]
  }));
  setState('error');
}

function showFatal(ctx, error) {
  beginView();
  onUnexpected(error);
  Promise.resolve(diag('viewer', 'unexpected error', { error: errText(error), url: ctx?.p?.original ?? null })).catch(onUnexpected);
  const snapshot = prefetchSnapshot();
  setMain(panel({
    tone: 'bad',
    iconName: 'alert',
    title: 'Something went wrong',
    text: 'The Viewer hit an unexpected error. Retry, or copy the diagnostic for a bug report.',
    actions: [
      btn('Retry', () => start(), { icon: 'retry', primary: true, id: 'ibx-retry' }),
      btn('Copy diagnostic', () => copyDiagnostic(ctx, snapshot), { icon: 'copy' }),
      ctx?.p ? directBtn(ctx.p) : null
    ]
  }));
  setState('error');
}

// ---- Routing (§5 M5) ------------------------------------------------------------------------------

/** renderSingle(p, info): an item the oracle reported as 'single'. */
function renderSingle(view, ctx, p, info) {
  setTitle(info.title, p.id);
  if (info.kind === 'still') return renderImage(view, ctx, stillOf(p.id, info.ext), { info, page: p, single: true });
  if (info.kind === 'animated' && typeof info.size === 'number' && info.size <= GIF_INLINE_MAX_BYTES) {
    return renderImage(view, ctx, stillOf(p.id, 'gif'), { info, page: p, single: true });
  }
  return renderVideo(view, ctx, p.id, info, { page: p, single: true });
}

/** album(p): built-in view for embeds or albums:'builtin'; otherwise rimgo, with the built-in view as fallback. */
async function album(view, ctx, p) {
  if (EMBED || ctx.settings.pages.albums === 'builtin') {
    if (await renderAlbum(view, ctx, p)) return;
    if (!view.alive) return;
    if (EMBED) showLinkCard(view, ctx, p);
    else await forward(view, ctx, p, { builtinTried: true });
    return;
  }
  await forward(view, ctx, p, { albumFallback: true });
}

async function routePost(view, ctx, p) {
  if (p.postHint === 'a') return album(view, ctx, p);
  // Legacy 5-character ids are shared by images and albums: the oracle would answer for the image (§5 M5).
  if ((p.postHint === 'gallery' || p.postHint === 'tag' || p.postHint === 'sub') && p.id.length === 5) return album(view, ctx, p);
  showLoading(view, 'Looking up this post…');
  let info = null;
  try {
    info = await fetchMediaInfo(p.id);
  } catch (e) {
    info = { status: 'error', id: p.id, error: errText(e) };
  }
  if (!view.alive) return undefined;
  if (singleInfo(info)) {
    if (!EMBED && ctx.settings.pages.singlePosts === 'rimgo') return forward(view, ctx, p);
    return renderSingle(view, ctx, p, info);
  }
  if (info && info.status === 'not-single') return album(view, ctx, p);
  logAttempt({ kind: 'oracle', url: p.original, result: info?.error ?? 'error' });
  if (EMBED) return showLinkCard(view, ctx, p);
  return forward(view, ctx, p);
}

async function route(view, ctx) {
  const { p } = ctx;
  if (p.kind === 'still') {
    const infoPromise = p.suffix === '' && p.id ? fetchMediaInfo(p.id).catch(() => null) : null;
    if (infoPromise) {
      infoPromise.then(info => {
        if (view.alive && singleInfo(info)) setTitle(info.title, p.id);
      }, onUnexpected);
    }
    return renderImage(view, ctx, p, { page: p, infoPromise });
  }
  if (p.kind === 'video') {
    showLoading(view, 'Loading the video…');
    const info = await withTimeout(fetchMediaInfo(p.id), VIDEO_INFO_BUDGET_MS, null);
    if (!view.alive) return undefined;
    if (singleInfo(info)) setTitle(info.title, p.id);
    return renderVideo(view, ctx, p.id, info, { page: p });
  }
  if (p.kind === 'post') return routePost(view, ctx, p);
  // listing
  if (EMBED) return showLinkCard(view, ctx, p);
  if (p.unsupported) return showUnsupported(view, ctx, p);
  return forward(view, ctx, p);
}

// ---- Startup --------------------------------------------------------------------------------------

/** §4.4: the hash is the raw URL; an http%3A / https%3A payload is decoded once. */
function readTarget() {
  let raw = location.hash.slice(1);
  if (/^https?%3A/i.test(raw)) {
    try {
      raw = decodeURIComponent(raw);
    } catch {
      /* keep the raw payload; parseImgurUrl rejects it if it is not a URL */
    }
  }
  return raw;
}

async function start() {
  const view = beginView();
  setState('loading'); // before any network call (§4.9)
  const target = readTarget();
  const p = parseImgurUrl(target);
  const ctx = { target, p, settings: null, relayOk: false };
  updateChrome(ctx);
  setTitle(null, p ? p.id : null);
  showLoading(view, 'Loading…');
  try {
    if (!p) {
      showNotImgur(view, ctx);
      return;
    }
    ctx.settings = await getSettings();
    if (!view.alive) return;
    const b = ctx.settings?.backends ?? {};
    ctx.relayOk = b.allowRelay === true && !(Array.isArray(b.disabled) && b.disabled.includes('imgup'));
    await route(view, ctx);
  } catch (e) {
    if (view.alive) showFatal(ctx, e);
    else onUnexpected(e);
  }
}

function init() {
  buildChrome();
  startEmbedSizing();
  window.addEventListener('hashchange', guard(() => start()));
  window.addEventListener('pagehide', guard(() => flushReports(true)));
  window.addEventListener('unhandledrejection', ev => {
    ev.preventDefault();
    onUnexpected(ev.reason);
  });
  document.addEventListener('keydown', guard(ev => {
    if (ev.key !== 'Escape' || !openMenus.size) return;
    [...openMenus].pop().close(true);
    ev.preventDefault();
  }));
  document.addEventListener('click', guard(ev => {
    for (const m of [...openMenus]) if (!m.wrap.contains(ev.target)) m.close(false);
  }), true);
  start();
}

init();
