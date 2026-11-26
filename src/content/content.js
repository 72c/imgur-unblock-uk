/*
 * Imgur Unblock (UK) - content script (module M4, SPEC.md section 5 "M4").
 *
 * A single classic script: no imports, no exports. It runs at document_start in every frame,
 * including about:blank and srcdoc frames (match_about_blank). DNR does the real work on the hot
 * path; this script only recovers what DNR cannot fix (page CSP, placeholders, errors), replaces
 * imgur embeds and videos with Viewer iframes, routes imgur's 403 page to the Viewer and helps on
 * rimgo mirror pages. Its only configuration source is storage.local "csConfig" (section 4.1.2).
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------------------------
  // Constants (section 5 M4)
  // ---------------------------------------------------------------------------------------------
  const api = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;   // section 4.0 (clobbering guard)
  const alive = () => { try { return !!api.runtime?.id; } catch { return false; } };
  if (!api || !alive()) return;

  const MEDIA_RE = /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/[A-Za-z0-9]{5,8}(?:_d)?\.(?:jpe?g|png|gif|webp|mp4|webm|gifv)(?:[?#].*)?$/i;
  const VIDEO_ID_RE = /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$/i;
  const EMBED_FRAME_RE = /^https?:\/\/(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)\//i;
  const SAFE_PATH_RE = /^\/(?!\/)[A-Za-z0-9_.~%\/-]*$/;   // literal copy of lib/rimgo.js SAFE_PATH_RE
  const EXT = (() => {
    try { return { viewer: api.runtime.getURL('pages/viewer.html'), origin: new URL(api.runtime.getURL('')).origin }; }
    catch { return null; }
  })();
  if (!EXT) return;
  const VIEWER = EXT.viewer;
  const EXT_ORIGIN = EXT.origin;
  const DEFAULT_BACKEND_PREFIXES = ['https://proxy.duckduckgo.com/iu/?u=', 'https://external-content.duckduckgo.com/iu/?u=',
    'https://imgup.uk/proxy/?url='];      // used only until csConfig arrives; afterwards csConfig.backendPrefixes (includes custom relays)
  // about:blank and srcdoc frames (match_about_blank) have an empty location.hostname but inherit the parent's origin:
  const SITE_HOST = location.hostname || (self.origin && self.origin !== 'null' ? hostOf(self.origin) : '');

  // Media "key": the id stem of an imgur media URL. Used to match a CSP report that names a backend URL
  // (which carries the canonical imgur URL) against elements that still show the original imgur URL.
  const MEDIA_KEY_RE = /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/([A-Za-z0-9]{5,8}(?:_d)?)\./i;
  const EMBED_ID_RE = /^(?:(?:a|gallery)\/)?[A-Za-z0-9]{5,7}$/;
  const MARKER_RE = /[?&]ibx=1(?:&|$)/;
  // MEDIA_HOSTS and PAGE_HOSTS of lib/imgur-url.js (section 4.7.2)
  const IMGUR_HOSTS = new Set(['i.imgur.com', 'i.imgur.io', 'p.imgur.com', 'p.imgur.io', 'img.imgur.com', 'img.imgur.io',
    'imgur.com', 'www.imgur.com', 'm.imgur.com', 'imgur.io', 'www.imgur.io', 'm.imgur.io']);
  const DDG_PREFIX_RE = /^https:\/\/(?:proxy|external-content)\.duckduckgo\.com\//;   // the image-only built-ins
  // The only types a blob fallback may carry: the types lib/signatures.js sniffImageType gives (ibx:fetchMedia).
  const RASTER_MIME_RE = /^image\/(?:jpeg|png|gif|webp|avif)$/i;
  // lib/signatures.js (section 4.7.4): RIMGO_TITLES, SHUTDOWN_MARKER, CHALLENGE_MARKERS
  const RIMGO_NOT_FOUND = 'Not Found - rimgo';
  const RIMGO_RATE_LIMITED = 'Rate limited by Imgur - rimgo';
  const RIMGO_ERROR = 'Error - rimgo';
  const SHUTDOWN_MARKER = 'Service has been shutdown';
  const CHALLENGE_MARKERS = ["Making sure you're not a bot", 'Making sure you&#39;re not a bot', '/.within.website/',
    'Checking if wolf', '__goaway', 'go-away', '/.bunny-shield/', 'Establishing a secure connection', '/.gandalf/'];
  const EFFECTIVE_STATES = ['active', 'standby', 'ownproxy', 'paused', 'off'];
  // Section 7.4 limits
  const MAX_ATTEMPTS = 6;              // resolve attempts per element
  const MAX_RECOVERIES = 3;            // recoveries per element ...
  const RECOVERY_WINDOW_MS = 60000;    // ... per 60 s (loop guard against page re-renders)
  const BATCH_MAX = 50;                // ibx:report events per batch
  const BATCH_MS = 500;                // batch interval
  const PRECONFIG_QUEUE_MAX = 500;     // events queued before the config is known
  const BLOB_MAX_BYTES = 8388608;      // 8 MiB
  const PENDING_REPORTS_MAX = 1000;    // safety bound on undelivered report events
  const FIXED_SEEN_MAX = 10000;        // safety bound on the per-page 'fixed' de-duplication set
  const RESOLVE_TIMEOUT_MS = 20000;    // SW verification takes up to 8 s
  const FETCH_MEDIA_TIMEOUT_MS = 90000; // the SW walks the image chain at up to 20 s per backend
  const ERROR_GRACE_MS = 50;           // lets a CSP violation for the same element arrive before 'error'

  const IS_TOP = (() => { try { return window.top === window; } catch { return false; } })();
  const PAGE_HOST = String(location.hostname || '').toLowerCase();
  const IS_IMGUR_PAGE = IMGUR_HOSTS.has(PAGE_HOST);
  // The 403-page backup router owns a top-level imgur document that lacks the ibx=1 marker.
  const ROUTER_PAGE = IS_TOP && IS_IMGUR_PAGE && !MARKER_RE.test(location.search);

  // ---------------------------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------------------------
  function hostOf(u) {
    try { return new URL(u).hostname; } catch { return ''; }
  }

  function absUrl(v) {
    if (typeof v !== 'string' || !v) return '';
    try { return new URL(v.trim(), document.baseURI).href; } catch { return ''; }
  }

  function clamp(n, lo, hi) {
    return Math.min(hi, Math.max(lo, n));
  }

  function isMediaUrl(u) {
    return typeof u === 'string' && u.length > 0 && u.length <= 8192 && u.includes('imgur') && MEDIA_RE.test(u);
  }

  function mediaKey(u) {
    const m = typeof u === 'string' ? MEDIA_KEY_RE.exec(u) : null;
    return m ? m[1] : null;
  }

  // The canonical imgur URL carried inside a backend URL ({url} raw or {enc} encoded).
  function embeddedImgurUrl(u) {
    const i = u.search(/https?:\/\/(?:[a-z0-9-]+\.)*imgur\.(?:com|io)\//i);
    if (i > 0) return u.slice(i);
    const j = u.search(/https?%3A%2F%2F(?:[a-z0-9-]+\.)*imgur\.(?:com|io)%2F/i);
    if (j > 0) { try { return decodeURIComponent(u.slice(j)); } catch { return ''; } }
    return '';
  }

  // Same logic as lib/settings.js isSiteDisabled: exact or subdomain match.
  function siteDisabled(host, list) {
    if (!host || !list.length) return false;
    const h = host.toLowerCase().replace(/\.$/, '');
    for (const s of list) if (h === s || h.endsWith('.' + s)) return true;
    return false;
  }

  // 'https://Relay.example?u=' -> 'https://relay.example/?u=' (the form the browser serialises).
  function normPrefix(p) {
    if (typeof p !== 'string' || p.length < 10 || p.length > 300) return null;
    const m = /^(https?:\/\/)([^/?#\s]+)([^\s]*)$/i.exec(p);
    if (!m) return null;
    const rest = m[3].startsWith('/') ? m[3] : '/' + m[3];
    return m[1].toLowerCase() + m[2].toLowerCase() + rest;
  }

  function normOrigin(o) {
    if (typeof o !== 'string' || o.length > 300) return null;
    try {
      const u = new URL(o);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
    } catch { return null; }
  }

  function sameOrigin(path, origin) {
    try { return new URL(path, origin).origin === origin; } catch { return false; }
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Report URLs are imgur URLs; keep them bounded without corrupting them.
  function reportUrl(u) {
    const s = String(u || '');
    return s.length <= 2048 ? s : s.split(/[?#]/)[0].slice(0, 2048);
  }

  function dimsKind(w, h) {
    if (w === 336 && h === 478) return 'placeholder';   // imgur UK geoblock placeholder
    if (w === 260 && h === 180) return 'ddg-error';     // DDG 400 SVG (Edge fires load)
    if (w === 161 && h === 81) return 'removed';        // imgur "removed" image
    if (w === 256 && h === 256) return 'dummy';         // Misskey media-proxy dummy
    return 'ok';
  }

  // ---------------------------------------------------------------------------------------------
  // Runtime state
  // ---------------------------------------------------------------------------------------------
  let cfg = null;               // normalised csConfig; null until known
  let mode = 'pending';         // 'pending' | 'inert' | 'passive' | 'active' | 'dead'
  let dead = false;             // extension context invalidated: permanently inert
  let configFromChange = false; // a storage.onChanged value arrived before the initial get() resolved
  const queue = [];             // events captured before the config is known (max PRECONFIG_QUEUE_MAX)
  const timers = new Set();
  const states = new WeakMap(); // img -> element state (section 5 M4 "Element state")
  const handledVideos = new WeakSet();
  const ourFrames = new WeakSet();
  const fixedSeen = new Set();  // 'fixed' is de-duplicated per URL per page
  const pendingReports = [];
  let flushTimer = 0;
  let placeholderReported = false;   // passive mode and the router: one placeholder report per page
  let routerStarted = false;
  let helperStarted = false;
  let captureOn = false;
  let domListenerOn = false;
  let pageHideOn = false;
  let messageOn = false;
  let observer = null;
  let rootObserver = null;      // watches the document's own children (document.open(), see onRootMutations)
  let knownRoot = null;
  let moBuffer = [];
  let moRaf = 0;
  let moTimer = 0;
  let storageListener = null;
  let routerImgListener = null; // { img, onLoad } while the router waits for an image document to load
  let bannerHost = null;        // the rimgo helper's banner, removed if the context dies
  const lateInjection = document.readyState !== 'loading';   // e.g. Firefox injecting into tabs open at install

  // ---------------------------------------------------------------------------------------------
  // Timers and context invalidation
  // ---------------------------------------------------------------------------------------------
  function later(fn, ms) {
    const id = setTimeout(() => { timers.delete(id); if (!dead) fn(); }, ms);
    timers.add(id);
    return id;
  }

  function cancel(id) {
    if (id) { clearTimeout(id); timers.delete(id); }
  }

  // After an extension update or reload Chromium keeps this script running, and api.* calls throw
  // synchronously ("Extension context invalidated"). Become permanently inert: remove everything.
  function die() {
    if (dead) return;
    dead = true;
    mode = 'dead';
    removeCapture();
    removeDomListener();
    removePageHide();
    removeMessageListener();
    stopObserver();
    if (rootObserver) {
      try { rootObserver.disconnect(); } catch { /* ignore */ }
      rootObserver = null;
    }
    if (storageListener) {
      try { api.storage.onChanged.removeListener(storageListener); } catch { /* context already gone */ }
      storageListener = null;
    }
    if (routerImgListener) {
      routerImgListener.img.removeEventListener('load', routerImgListener.onLoad);
      routerImgListener = null;
    }
    if (bannerHost) {
      bannerHost.remove();                       // its buttons would act for a dead extension instance
      bannerHost = null;
    }
    for (const id of timers) clearTimeout(id);
    timers.clear();
    flushTimer = 0;
    queue.length = 0;
    pendingReports.length = 0;
  }

  // runtime.sendMessage wrapper: never throws, resolves to the reply or null.
  function send(msg, timeoutMs) {
    if (dead) return Promise.resolve(null);
    if (!alive()) { die(); return Promise.resolve(null); }
    let p;
    try { p = api.runtime.sendMessage(msg); } catch { die(); return Promise.resolve(null); }
    if (!p || typeof p.then !== 'function') return Promise.resolve(null);
    return new Promise(resolve => {
      let settled = false;
      const t = later(() => { if (!settled) { settled = true; resolve(null); } }, timeoutMs);
      p.then(reply => {
        if (settled) return;
        settled = true; cancel(t);
        resolve(reply === undefined ? null : reply);
      }, err => {
        if (settled) return;
        settled = true; cancel(t);
        if (!alive() || /context invalidated/i.test(String(err && err.message || err))) die();
        resolve(null);
      });
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Configuration and modes
  // ---------------------------------------------------------------------------------------------
  function normalizeConfig(raw) {
    const c = raw && typeof raw === 'object' ? raw : null;
    const strings = (a, maxLen, maxCount) => (Array.isArray(a)
      ? a.filter(s => typeof s === 'string' && s.length > 0 && s.length <= maxLen).slice(0, maxCount)
      : null);
    if (!c) {
      return { effective: 'active', mode: 'auto', disabledSites: [], rimgoOrigins: [],
        backendPrefixes: DEFAULT_BACKEND_PREFIXES.slice(), replaceEmbeds: true };
    }
    const prefixes = strings(c.backendPrefixes, 300, 100);
    return {
      effective: EFFECTIVE_STATES.includes(c.effective) ? c.effective : 'active',
      mode: typeof c.mode === 'string' ? c.mode : 'auto',
      disabledSites: (strings(c.disabledSites, 253, 200) || []).map(s => s.toLowerCase()),
      rimgoOrigins: (strings(c.rimgoOrigins, 300, 200) || []).map(normOrigin).filter(Boolean),
      backendPrefixes: (prefixes || DEFAULT_BACKEND_PREFIXES).map(normPrefix).filter(Boolean),
      replaceEmbeds: c.replaceEmbeds !== false
    };
  }

  function isRimgoPage(c) {
    return IS_TOP && !!c && c.rimgoOrigins.includes(location.origin);
  }

  function computeMode(c) {
    if (c.effective === 'off' || c.effective === 'paused') return 'inert';
    if (!SITE_HOST) return 'inert';                                   // opaque origin
    const special = IS_IMGUR_PAGE || c.rimgoOrigins.includes(location.origin);   // ignore the site list
    if (!special && siteDisabled(SITE_HOST, c.disabledSites)) return 'inert';
    if (c.effective === 'standby' || c.effective === 'ownproxy') return 'passive';
    return 'active';
  }

  function applyConfig(raw) {
    if (dead) return;
    const prevEmbeds = cfg ? cfg.replaceEmbeds : true;
    cfg = normalizeConfig(raw);
    const prev = mode;
    const next = computeMode(cfg);
    setMode(next);
    if (prev === 'pending') {
      const q = queue.splice(0);
      if (next === 'active' || next === 'passive') for (const ev of q) replay(ev);
      if (next === 'active' && lateInjection) sweep();
    } else if (prev === 'active' && next === 'active' && cfg.replaceEmbeds && !prevEmbeds) {
      sweepEmbeds();
    }
    runDomTasks();
  }

  function setMode(next) {
    const prev = mode;
    mode = next;
    if (next === 'inert') {
      // Keep only the storage.onChanged listener.
      removeCapture();
      removeDomListener();
      removePageHide();
      removeMessageListener();
      stopObserver();
      queue.length = 0;
      pendingReports.length = 0;
      cancel(flushTimer);
      flushTimer = 0;
      return;
    }
    addCapture();
    addPageHide();
    addMessageListener();
    if (document.readyState === 'loading') addDomListener();
    if (next === 'active' && cfg.replaceEmbeds) startObserver(); else stopObserver();
    if (next === 'active' && (prev === 'passive' || prev === 'inert')) sweep();
  }

  function onStorageChanged(changes, area) {
    if (dead || area !== 'local' || !changes || !changes.csConfig) return;
    configFromChange = true;
    applyConfig(changes.csConfig.newValue);
  }

  function readConfig() {
    let p;
    try { p = api.storage.local.get('csConfig'); } catch { die(); return; }
    if (!p || typeof p.then !== 'function') { applyConfig(undefined); return; }
    p.then(r => {
      if (dead || configFromChange) return;
      applyConfig(r && r.csConfig);
    }, () => {
      if (dead) return;
      if (!alive()) { die(); return; }
      if (!configFromChange) applyConfig(undefined);
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Listener plumbing
  // ---------------------------------------------------------------------------------------------
  function addCapture() {
    if (captureOn || dead) return;
    captureOn = true;
    document.addEventListener('load', onCapture, true);
    document.addEventListener('error', onCapture, true);
    document.addEventListener('securitypolicyviolation', onCsp, true);
  }

  function removeCapture() {
    if (!captureOn) return;
    captureOn = false;
    document.removeEventListener('load', onCapture, true);
    document.removeEventListener('error', onCapture, true);
    document.removeEventListener('securitypolicyviolation', onCsp, true);
  }

  function addDomListener() {
    if (domListenerOn || dead) return;
    domListenerOn = true;
    document.addEventListener('DOMContentLoaded', onDomReady, true);
  }

  function removeDomListener() {
    if (!domListenerOn) return;
    domListenerOn = false;
    document.removeEventListener('DOMContentLoaded', onDomReady, true);
  }

  function addPageHide() {
    if (pageHideOn || dead) return;
    pageHideOn = true;
    window.addEventListener('pagehide', onPageHide, true);
  }

  function removePageHide() {
    if (!pageHideOn) return;
    pageHideOn = false;
    window.removeEventListener('pagehide', onPageHide, true);
  }

  function addMessageListener() {
    if (messageOn || dead) return;
    messageOn = true;
    window.addEventListener('message', onWindowMessage, false);
  }

  function removeMessageListener() {
    if (!messageOn) return;
    messageOn = false;
    window.removeEventListener('message', onWindowMessage, false);
  }

  function onDomReady() {
    removeDomListener();
    runDomTasks();
  }

  // document.open() (script-built widget, editor and ad frames are often filled with document.write()) erases every
  // event listener on the document, its nodes and its window, but this script and its MutationObservers survive, and
  // the browser does not inject the script again. The sign is a new root element: register the listeners again
  // (addEventListener ignores a listener that is still registered, so a plain root swap costs nothing).
  function watchRoot() {
    if (rootObserver || dead) return;
    knownRoot = document.documentElement;
    try {
      rootObserver = new MutationObserver(onRootMutations);
      rootObserver.observe(document, { childList: true });
    } catch { rootObserver = null; }
  }

  function onRootMutations() {
    if (dead || document.documentElement === knownRoot) return;
    knownRoot = document.documentElement;
    const had = { capture: captureOn, pageHide: pageHideOn, message: messageOn };
    captureOn = false;
    domListenerOn = false;
    pageHideOn = false;
    messageOn = false;
    if (had.capture) addCapture();
    if (had.pageHide) addPageHide();
    if (had.message) addMessageListener();
    // The new document is being parsed again: DOMContentLoaded runs the DOM tasks (embeds) once more.
    if (mode !== 'inert' && document.readyState === 'loading') addDomListener();
  }

  function onPageHide() {
    // The 500 ms batch would be lost with the document; hand over what is pending now.
    cancel(flushTimer);
    flushTimer = 0;
    while (pendingReports.length && !dead) send({ type: 'ibx:report', events: pendingReports.splice(0, BATCH_MAX) }, 5000);
  }

  // Work that waits for DOMContentLoaded: the 403-page router, the rimgo helper and blockquote embeds.
  function runDomTasks() {
    if (dead || !cfg || (mode !== 'active' && mode !== 'passive')) return;
    if (document.readyState === 'loading') { addDomListener(); return; }
    if (ROUTER_PAGE && !routerStarted) { routerStarted = true; router(); }
    if (isRimgoPage(cfg) && !helperStarted) { helperStarted = true; rimgoHelper(); }
    if (mode === 'active' && cfg.replaceEmbeds) sweepEmbeds();
  }

  // ---------------------------------------------------------------------------------------------
  // Capture-phase events
  // ---------------------------------------------------------------------------------------------
  function srcOf(el) {
    return el.currentSrc || el.src || '';
  }

  // Cheap relevance test used before the config is known (and for video/source elements).
  function mentionsImgur(el, tag) {
    if (tag === 'img') return states.has(el) || srcOf(el).includes('imgur');
    if (tag === 'source') return String(el.src || '').includes('imgur') || (el.parentElement ? srcOf(el.parentElement).includes('imgur') : false);
    if (srcOf(el).includes('imgur')) return true;
    for (const s of el.getElementsByTagName('source')) if (String(s.src || '').includes('imgur')) return true;
    return false;
  }

  function onCapture(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    const tag = el.localName;
    if (tag !== 'img' && tag !== 'video' && tag !== 'source') return;
    if (mode === 'pending') {
      if (queue.length < PRECONFIG_QUEUE_MAX && mentionsImgur(el, tag)) queue.push({ t: e.type, el });
      return;
    }
    if (mode !== 'active' && mode !== 'passive') return;
    if (tag === 'img') {
      if (e.type === 'load') onImgLoad(el); else onImgError(el);
    } else if (e.type === 'error' && mode === 'active') {
      onVideoError(el, tag);
    }
  }

  function onCsp(e) {
    // A Content-Security-Policy-Report-Only policy blocks nothing: the load goes ahead, so there is nothing to recover.
    if (e.disposition === 'report') return;
    const uri = typeof e.blockedURI === 'string' ? e.blockedURI : '';
    if (!uri || uri.length > 8192 || !/^https?:/i.test(uri)) return;
    const dir = String(e.effectiveDirective || e.violatedDirective || '');
    if (mode === 'pending') {
      if (queue.length < PRECONFIG_QUEUE_MAX) queue.push({ t: 'csp', uri, dir });
      return;
    }
    if (mode === 'active') handleCsp(uri, dir);
  }

  function replay(ev) {
    if (ev.t === 'csp') { if (mode === 'active') handleCsp(ev.uri, ev.dir); return; }
    const el = ev.el;
    const tag = el.localName;
    if (tag === 'img') {
      if (!el.complete) return;                      // a newer request is in flight; its own events follow
      if (ev.t === 'load') onImgLoad(el); else if (el.naturalWidth === 0) onImgError(el);
    } else if (ev.t === 'error' && mode === 'active') {
      onVideoError(el, tag);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Images
  // ---------------------------------------------------------------------------------------------
  function newState(prev) {
    return { orig: null, tried: [], current: null, attempts: 0,
      recov: prev ? prev.recov : [],                // the loop guard is per element, across URL changes
      blobTried: false, done: false,
      busy: false, assigned: '', doneSrc: '', blobUrl: '', blobMade: '', dataUrl: '', blobBackend: null, b64: null, mime: '',
      deferTimer: 0,
      fallbackSrc: '' };                            // the page's onerror fallback for the failing load (see movedOn)
  }

  function ensureState(img) {
    let st = states.get(img);
    if (!st) { st = newState(null); states.set(img, st); }
    return st;
  }

  // The page pointed this element at a different imgur URL: start a new ladder.
  function resetState(img) {
    const old = states.get(img);
    if (old) { cancel(old.deferTimer); releaseBlob(old); }
    const st = newState(old);
    states.set(img, st);
    if (img.dataset.ibx) delete img.dataset.ibx;
    return st;
  }

  // Blob fallback URLs keep their bytes (up to 8 MiB) alive until the document unloads unless revoked. A URL is kept
  // while its element shows it, and released when the element moves on to another src or is garbage-collected.
  // (Never revoked in die(): elements still show them after an extension update.)
  const liveBlobs = new Set();
  const blobRegistry = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(url => revokeBlob(url)) : null;

  function revokeBlob(url) {
    if (!url || !liveBlobs.delete(url)) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }

  function releaseBlob(st) {
    if (!st || !st.blobMade) return;
    const url = st.blobMade;               // the URL as created (st.blobUrl is its serialised form, for comparisons)
    st.blobMade = '';
    st.blobUrl = '';
    if (blobRegistry) { try { blobRegistry.unregister(st); } catch { /* ignore */ } }
    revokeBlob(url);
  }

  function onImgLoad(img) {
    const src = srcOf(img);
    if (!src) return;
    let st = states.get(img);
    if (!st && (src.startsWith('data:') || !src.includes('imgur'))) return;
    if (ROUTER_PAGE) return;                       // imgur's own documents belong to the 403-page router
    const media = isMediaUrl(src);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (mode === 'passive') {
      if (media && w === 336 && h === 478 && !placeholderReported) {
        placeholderReported = true;
        report({ url: reportUrl(src), outcome: 'placeholder' });
      }
      return;
    }
    if (mode !== 'active') return;
    if (st) {
      if ((st.blobUrl && src === st.blobUrl) || (st.dataUrl && src === st.dataUrl)) { blobLoaded(img, st, src); return; }
      if (st.blobUrl) releaseBlob(st);             // the page moved the element off its recovered blob
      if (st.busy) return;                         // a resolve is in flight; its answer sets the src
      if (media && src !== st.orig && src !== st.doneSrc) st = resetState(img);
      else if (st.done && src === st.doneSrc) return;
    }
    if (media) {                                   // the DNR path, or a URL that wasn't redirected
      const kind = dimsKind(w, h);
      if (kind === 'placeholder') recover(img, 'placeholder', 'dnr', src);
      else if (kind === 'ddg-error') recover(img, 'ddg-error', 'dnr', src);
      else if (kind === 'removed') markRemoved(img, src, 'dnr', 'dnr');
      else if (kind === 'dummy') recover(img, 'dummy', 'dnr', src);
      else if (w > 0) markFixed(src);
      return;
    }
    if (st && st.current && src === st.assigned) { // we rewrote it to a backend URL
      const kind = dimsKind(w, h);
      if (kind === 'placeholder') recover(img, 'placeholder', st.current);
      else if (kind === 'ddg-error') recover(img, 'ddg-error', st.current);
      else if (kind === 'removed') markRemoved(img, src, st.current, 'src');
      else if (kind === 'dummy') recover(img, 'dummy', st.current);
      else if (w > 0) markRecovered(img, st, st.current, 'src');
    }
  }

  function onImgError(img) {
    if (mode !== 'active' || ROUTER_PAGE) return;
    const src = srcOf(img);
    let st = states.get(img);
    if (!st && !src.includes('imgur')) return;
    if (st) {
      if ((st.blobUrl && src === st.blobUrl) || (st.dataUrl && src === st.dataUrl)) { blobFailed(img, st, src); return; }
      if (st.blobUrl) releaseBlob(st);
      if (st.busy) { noteErrorFallback(img, st, src); return; }
    }
    const media = isMediaUrl(src);
    if (st && media && src !== st.orig && src !== st.doneSrc) st = resetState(img);
    if (st && st.done && src === st.doneSrc) return;
    if (st && st.current && src === st.assigned) { recover(img, 'error', st.current); return; }
    if (!media) return;
    // A redirect blocked by the page CSP fires both 'securitypolicyviolation' and 'error'. Give the
    // CSP path (isolated-world src, no verification, no blob) a moment to claim the element first.
    later(() => {
      if (mode !== 'active' || srcOf(img) !== src) return;
      const s2 = states.get(img);
      if (s2 && (s2.busy || (s2.done && s2.doneSrc === src))) return;
      recover(img, 'error', 'dnr', src);
    }, ERROR_GRACE_MS);
  }

  function handleCsp(uri, dir) {
    const prefixHit = cfg.backendPrefixes.some(p => uri.startsWith(p));
    if (!prefixHit && !isMediaUrl(uri)) return;
    const key = mediaKey(prefixHit ? embeddedImgurUrl(uri) : uri);
    const d = dir.split(' ')[0].toLowerCase();
    const doImages = d === '' || d === 'img-src' || d === 'default-src';
    const doMedia = d === '' || d === 'media-src' || d === 'default-src';
    const hit = s => typeof s === 'string' && s.length > 0 && (s.includes(uri) || (key !== null && mediaKey(s) === key));
    if (doImages) {
      for (const img of Array.from(document.images)) {
        const st = states.get(img);
        if (st && (st.busy || (st.done && srcOf(img) === st.doneSrc))) continue;
        if (hit(st && st.orig) || hit(img.currentSrc) || hit(img.src) || hit(img.getAttribute('srcset'))) recover(img, 'csp');
      }
    }
    if (doMedia && cfg.replaceEmbeds) {
      for (const v of Array.from(document.getElementsByTagName('video'))) {
        if (handledVideos.has(v)) continue;
        let match = hit(v.currentSrc) || hit(v.src);
        if (!match) for (const s of v.getElementsByTagName('source')) if (hit(s.src)) { match = true; break; }
        if (match) replaceVideo(v, 'csp');
      }
    }
  }

  // MEDIA_RE also accepts .mp4/.webm/.gifv. ibx:resolve gets the element's ORIGINAL URL (section 4.2) with
  // kind 'image', and the SW resolves the item's still for it. ibx:fetchMedia takes a still URL only, so the
  // blob fallback asks for the still an <img> can show. Reports keep the element's original URL.
  function imageUrlFor(orig) {
    const m = VIDEO_ID_RE.exec(orig);
    return m ? 'https://i.imgur.com/' + m[1] + '.jpg' : orig;
  }

  function origFor(img, hint) {
    const cands = [img.currentSrc, absUrl(img.getAttribute('src')), absUrl(img.getAttribute('data-src')), hint];
    for (const c of cands) if (isMediaUrl(c)) return c;
    return null;
  }

  async function recover(img, reason, failedBackend, hint) {
    if (mode !== 'active' || dead) return;
    const st = ensureState(img);
    if (st.busy) return;
    // Callers only get here on a new failure, so an earlier outcome (the page re-set the src) is over.
    st.done = false;
    st.doneSrc = '';
    if (!st.orig) st.orig = origFor(img, hint);
    if (!st.orig) return;
    const now = Date.now();
    st.recov = st.recov.filter(t => now - t < RECOVERY_WINDOW_MS);
    if (st.attempts >= MAX_ATTEMPTS) { markFailed(img, st, 'attempts'); return; }
    if (st.recov.length >= MAX_RECOVERIES) { deferRecover(img, st, reason, failedBackend); return; }
    st.attempts++;
    st.recov.push(now);
    st.busy = true;
    const before = srcOf(img);
    const msg = { type: 'ibx:resolve', url: st.orig, kind: 'image', tried: st.tried.slice(), reason };
    if (failedBackend) msg.failedBackend = failedBackend;
    const res = await send(msg, RESOLVE_TIMEOUT_MS);
    st.busy = false;
    if (dead || mode !== 'active' || states.get(img) !== st) return;
    if (movedOn(img, st, before)) return;
    if (!res || typeof res !== 'object') return;   // no answer: leave the element as it is
    if (res.ok === true) {
      if (typeof res.src === 'string' && /^https?:\/\//i.test(res.src) && typeof res.backendId === 'string' && res.backendId) {
        applyBackendSrc(img, st, res.src, res.backendId);
      } else {
        markFailed(img, st, 'bad-reply');
      }
      return;
    }
    const why = typeof res.reason === 'string' ? res.reason : 'error';
    if ((why === 'backend-ok' || why === 'exhausted') && !st.blobTried) { await blobFallback(img, st); return; }
    if (why === 'removed') { markRemoved(img, srcOf(img), st.current || 'dnr', st.current ? 'src' : 'dnr'); return; }
    if (why === 'genuine') { markGenuine(img, st); return; }
    if (why === 'inactive') return;                // the SW left 'active'; the next csConfig change updates the mode
    markFailed(img, st, why);
  }

  // While a message was in flight the page may have changed the element (carousels, slideshows, lazy loaders,
  // recycled rows). Then the old answer must not overwrite it (§4.0 rule 1): another imgur URL starts a new ladder
  // (its load/error was skipped while busy), and any other src is the page's own choice. The one exception is the
  // fallback a page onerror handler set for the failing load itself (noteErrorFallback): the recovered image replaces
  // it, as on a CSP-locked page whose error handler shows a placeholder.
  function movedOn(img, st, before) {
    const now = srcOf(img);
    if (now === before) return false;
    if (isMediaUrl(now)) {
      if (now === st.orig || mediaKey(now) === mediaKey(st.orig)) return false;
    } else if (st.fallbackSrc && (now === st.fallbackSrc || img.src === st.fallbackSrc)) {
      return false;
    }
    resetState(img);
    if (img.complete) { if (img.naturalWidth > 0) onImgLoad(img); else onImgError(img); }
    return true;
  }

  // An error while a recovery is in flight. The page's own error handlers run after this capture listener, in the
  // same dispatch; once it is over, a non-imgur src they assigned is that load's fallback. Only for a load we are
  // recovering (the imgur URL, or a backend src we assigned): a src the page set itself is not "our" failure.
  function noteErrorFallback(img, st, failedSrc) {
    if (!isMediaUrl(failedSrc) && failedSrc !== st.assigned) return;
    later(() => {
      if (states.get(img) !== st || !st.busy) return;
      const set = img.src;
      if (set && set !== failedSrc && !isMediaUrl(set)) st.fallbackSrc = set;
    }, 0);
  }

  function deferRecover(img, st, reason, failedBackend) {
    if (st.deferTimer) return;
    const srcAt = srcOf(img);
    const wait = Math.max(50, st.recov[0] + RECOVERY_WINDOW_MS - Date.now() + 25);
    st.deferTimer = later(() => {
      st.deferTimer = 0;
      if (mode !== 'active' || !img.isConnected || st.done || st.busy || states.get(img) !== st) return;
      if (srcOf(img) !== srcAt) return;            // the element changed meanwhile; its own events drive it
      recover(img, reason, failedBackend);
    }, wait);
  }

  function stripResponsive(img) {
    img.removeAttribute('srcset');
    img.removeAttribute('sizes');
    const pic = img.parentElement;
    if (pic && pic.localName === 'picture') {
      for (const s of Array.from(pic.children)) {
        if (s.localName === 'source' && String(s.getAttribute('srcset') || '').includes('imgur.')) s.remove();
      }
    }
  }

  function applyBackendSrc(img, st, url, backendId) {
    stripResponsive(img);
    img.referrerPolicy = 'no-referrer';
    st.tried.push(backendId);
    st.current = backendId;
    img.dataset.ibx = 'src:' + backendId;
    img.src = url;                                 // isolated-world write: not subject to the page's img-src
    st.assigned = img.src;                         // serialised form, compared with currentSrc later
  }

  async function blobFallback(img, st) {
    st.blobTried = true;
    st.busy = true;
    const before = srcOf(img);
    // tried stays empty: the SW fetches in its own context, where the page's CSP/CORP/ORB do not apply,
    // so the backends that failed inside the page (backend-ok, or every src attempt) are exactly the ones to use.
    const r = await send({ type: 'ibx:fetchMedia', url: imageUrlFor(st.orig), maxBytes: BLOB_MAX_BYTES, tried: [] }, FETCH_MEDIA_TIMEOUT_MS);
    st.busy = false;
    if (dead || mode !== 'active' || states.get(img) !== st) return;
    if (movedOn(img, st, before)) return;
    if (r && r.ok !== true && r.reason === 'inactive') { // the SW left 'active' meanwhile: stop quietly, as recover() does;
      st.blobTried = false;                         // sweep() can retry once the mode is active again
      return;
    }
    if (r && r.ok !== true && r.reason === 'removed') { // imgur's own "removed" image: the same outcome as resolve's 'removed'
      markRemoved(img, srcOf(img), r.backendId, 'blob');
      return;
    }
    // Raster types only: a blob: URL created here belongs to the page's origin, so an SVG (or HTML) answer from a relay
    // would become active content in this site's origin when opened in a tab. (The SW sniffs the bytes too.)
    if (!r || r.ok !== true || typeof r.b64 !== 'string' || !r.b64 || typeof r.mime !== 'string' || !RASTER_MIME_RE.test(r.mime)) {
      markFailed(img, st, r && typeof r.reason === 'string' ? r.reason : 'blob');
      return;
    }
    let bytes;
    try { bytes = b64ToBytes(r.b64); } catch { markFailed(img, st, 'blob-decode'); return; }
    if (!bytes.length || bytes.length > BLOB_MAX_BYTES) { markFailed(img, st, 'blob-size'); return; }
    releaseBlob(st);
    let url = '';
    try { url = URL.createObjectURL(new Blob([bytes], { type: r.mime.toLowerCase() })); } catch { url = ''; }
    if (url) {
      liveBlobs.add(url);
      st.blobMade = url;
      if (blobRegistry) { try { blobRegistry.register(img, url, st); } catch { /* ignore */ } }
    }
    st.blobBackend = typeof r.backendId === 'string' && r.backendId ? r.backendId : null;
    st.b64 = r.b64;
    st.mime = r.mime;
    st.current = null;
    stripResponsive(img);
    img.referrerPolicy = 'no-referrer';
    img.dataset.ibx = 'blob';
    if (url) {
      img.src = url;
      st.blobUrl = img.src;
    } else {
      useDataUrl(img, st);
    }
  }

  // Fallback when the blob: URL cannot be used by the page (bytes already in hand, no new request).
  function useDataUrl(img, st) {
    const b64 = st.b64;
    st.b64 = null;
    if (!b64) { markFailed(img, st, 'blob'); return; }
    img.src = 'data:' + st.mime + ';base64,' + b64;
    st.dataUrl = img.src;
  }

  function blobLoaded(img, st, src) {
    st.b64 = null;
    if (st.done) return;
    st.done = true;
    st.doneSrc = src;
    const ev = { url: reportUrl(st.orig), outcome: 'recovered', via: 'blob' };
    if (st.blobBackend) ev.backendId = st.blobBackend;
    report(ev);
  }

  function blobFailed(img, st, src) {
    if (st.done) return;
    if (st.blobUrl && src === st.blobUrl) {
      releaseBlob(st);
      if (st.b64) { useDataUrl(img, st); return; }
    }
    st.b64 = null;
    markFailed(img, st, 'blob');
  }

  function markFixed(src) {
    if (fixedSeen.has(src)) return;
    if (fixedSeen.size >= FIXED_SEEN_MAX) fixedSeen.clear();   // bound memory on endless feeds
    fixedSeen.add(src);
    report({ url: reportUrl(src), outcome: 'fixed', backendId: 'dnr', via: 'dnr' });
  }

  function markRecovered(img, st, backendId, via) {
    st.done = true;
    st.doneSrc = srcOf(img);
    report({ url: reportUrl(st.orig), outcome: 'recovered', backendId, via });
  }

  function markGenuine(img, st) {
    // A real image with unlucky dimensions: keep the current src.
    st.done = true;
    st.doneSrc = srcOf(img);
    if (st.current) report({ url: reportUrl(st.orig), outcome: 'recovered', backendId: st.current, via: 'src' });
    else markFixed(st.orig);
  }

  function markRemoved(img, src, backendId, via) {
    const st = ensureState(img);
    if (st.done && st.doneSrc === src) return;
    if (!st.orig) st.orig = isMediaUrl(src) ? src : origFor(img, null);
    st.done = true;
    st.doneSrc = src;
    img.dataset.ibx = 'removed';
    if (st.orig) report({ url: reportUrl(st.orig), outcome: 'removed', backendId, via });
  }

  function markFailed(img, st, why) {
    if (st.done) return;
    st.done = true;
    st.doneSrc = srcOf(img);
    img.dataset.ibx = 'failed';
    if (st.orig) report({ url: reportUrl(st.orig), outcome: 'failed', reason: String(why).slice(0, 100) });
  }

  // ---------------------------------------------------------------------------------------------
  // Videos
  // ---------------------------------------------------------------------------------------------
  function videoUrlOf(video) {
    if (VIDEO_ID_RE.test(video.currentSrc || '')) return video.currentSrc;
    if (VIDEO_ID_RE.test(video.src || '')) return video.src;
    for (const s of video.getElementsByTagName('source')) if (VIDEO_ID_RE.test(s.src || '')) return s.src;
    return '';
  }

  function hasLaterSource(source) {
    for (let n = source.nextElementSibling; n; n = n.nextElementSibling) if (n.localName === 'source') return true;
    return false;
  }

  function onVideoError(el, tag) {
    const video = tag === 'video' ? el : el.parentElement;
    if (!video || video.localName !== 'video' || handledVideos.has(video) || !video.isConnected) return;
    let url = '';
    if (tag === 'source') {
      // The browser goes on to the next <source>; act on the last one's error.
      if (hasLaterSource(el)) return;
      url = VIDEO_ID_RE.test(el.src || '') ? el.src : videoUrlOf(video);
    } else {
      url = VIDEO_ID_RE.test(video.currentSrc || '') ? video.currentSrc : (VIDEO_ID_RE.test(video.src || '') ? video.src : '');
    }
    if (url) replaceVideo(video, 'error', url);
  }

  // csConfig carries no per-kind flag; every eligible built-in other than DuckDuckGo carries video.
  function hasVideoRelay() {
    return cfg.backendPrefixes.some(p => !DDG_PREFIX_RE.test(p));
  }

  // `lazy`: the browser defers loading the frame until it nears the viewport, so an embed far down a long thread does
  // not load the Viewer (and its imgup/DuckDuckGo requests) before the user scrolls there. Set before src.
  function makeViewerFrame(src, width, height, lazy) {
    const f = document.createElement('iframe');
    f.width = String(width);
    f.height = String(height);
    f.style.border = '0';                          // CSSOM, so page style-src cannot block it
    f.style.maxWidth = '100%';
    f.setAttribute('allow', 'autoplay; fullscreen');
    f.allowFullscreen = true;
    if (lazy) f.setAttribute('loading', 'lazy');
    f.dataset.ibx = 'embed';
    f.src = src;
    ourFrames.add(f);
    return f;
  }

  function replaceVideo(video, reason, knownUrl) {
    if (mode !== 'active' || !cfg.replaceEmbeds) return;
    if (handledVideos.has(video) || !video.isConnected) return;
    const url = knownUrl || videoUrlOf(video);
    const m = url ? VIDEO_ID_RE.exec(url) : null;
    if (!m) return;
    if (!alive()) { die(); return; }
    handledVideos.add(video);
    const frame = makeViewerFrame(VIEWER + '?embed=1#https://i.imgur.com/' + m[1] + '.mp4',
      video.clientWidth || 540, video.clientHeight || 304);
    if (typeof video.className === 'string' && video.className) frame.className = video.className;
    try { video.replaceWith(frame); } catch { handledVideos.delete(video); return; }
    if (reason === 'error' && !hasVideoRelay()) report({ url: reportUrl(url), outcome: 'needs-relay' });
    else report({ url: reportUrl(url), outcome: 'recovered', via: 'iframe' });
  }

  // A failed video: MediaError 4 with a src attribute. With <source> children the browser leaves error null, fires
  // 'error' at each <source> and then waits in NETWORK_NO_SOURCE (3) for another one, with nothing loaded.
  function videoFailed(v) {
    if (v.error && v.error.code === 4) return true;
    return v.networkState === 3 && v.readyState === 0 && !v.hasAttribute('src') && v.getElementsByTagName('source').length > 0;
  }

  function checkVideo(v) {
    if (!handledVideos.has(v) && videoFailed(v) && videoUrlOf(v)) replaceVideo(v, 'error');
  }

  // ---------------------------------------------------------------------------------------------
  // Embeds (active and replaceEmbeds)
  // ---------------------------------------------------------------------------------------------
  function maybeReplaceBlockquote(bq) {
    if (mode !== 'active' || !cfg.replaceEmbeds || !bq.isConnected) return;
    if (!bq.classList || !bq.classList.contains('imgur-embed-pub')) return;
    const dataId = String(bq.getAttribute('data-id') || '').trim();
    if (!EMBED_ID_RE.test(dataId)) return;
    if (!alive()) { die(); return; }
    const parent = bq.parentElement;
    const pw = parent ? parent.clientWidth : 0;
    const frame = makeViewerFrame(VIEWER + '?embed=1#https://imgur.com/' + dataId, pw > 0 ? Math.min(540, pw) : 540, 480, true);
    try { bq.replaceWith(frame); } catch { /* detached meanwhile */ }
  }

  function sweepEmbeds() {
    if (mode !== 'active' || !cfg.replaceEmbeds) return;
    for (const bq of Array.from(document.getElementsByTagName('blockquote'))) maybeReplaceBlockquote(bq);
  }

  function startObserver() {
    if (observer || dead) return;
    try {
      observer = new MutationObserver(onMutations);
      observer.observe(document, { childList: true, subtree: true });
    } catch { observer = null; }
  }

  function stopObserver() {
    if (observer) { try { observer.disconnect(); } catch { /* ignore */ } observer = null; }
    moBuffer = [];
    if (moRaf) { try { cancelAnimationFrame(moRaf); } catch { /* ignore */ } moRaf = 0; }
    cancel(moTimer);
    moTimer = 0;
  }

  function onMutations(records) {
    if (mode !== 'active') return;
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        const ln = n.localName;
        if (ln === 'blockquote' || ln === 'video' || n.firstElementChild) moBuffer.push(n);
      }
    }
    if (moBuffer.length > 2000) moBuffer = [document];   // too much churn: one document scan instead
    if (moBuffer.length && !moRaf && !moTimer) {
      // Batched per animation frame; the timer covers frames where rAF is throttled (hidden or offscreen).
      try { moRaf = requestAnimationFrame(flushMutations); } catch { moRaf = 0; }
      moTimer = later(flushMutations, 500);
    }
  }

  function flushMutations() {
    if (moRaf) { try { cancelAnimationFrame(moRaf); } catch { /* ignore */ } moRaf = 0; }
    cancel(moTimer);
    moTimer = 0;
    const nodes = moBuffer;
    moBuffer = [];
    if (dead || mode !== 'active' || !cfg.replaceEmbeds) return;
    for (const n of nodes) {
      if (n !== document && !n.isConnected) continue;
      const ln = n.localName;
      if (ln === 'blockquote') maybeReplaceBlockquote(n);
      else if (ln === 'video') checkVideo(n);
      if (n === document || n.firstElementChild) {
        for (const bq of Array.from(n.getElementsByTagName('blockquote'))) maybeReplaceBlockquote(bq);
        for (const v of Array.from(n.getElementsByTagName('video'))) checkVideo(v);
      }
    }
  }

  // Embed sizing (section 4.3): only from the extension origin, only for our or rule-200 frames.
  function onWindowMessage(e) {
    if (e.origin !== EXT_ORIGIN) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d.type !== 'ibx:embedSize') return;
    const height = Number(d.height);
    if (!Number.isFinite(height) || !e.source) return;
    for (const f of Array.from(document.getElementsByTagName('iframe'))) {
      let match = false;
      try { match = f.contentWindow === e.source; } catch { match = false; }
      if (!match) continue;
      // The resolved URL, not the raw attribute: imgur's own snippets use protocol-relative srcs
      // ('//imgur.com/a/ID/embed'), and authors leave whitespace around them. Rule 200 redirects those too.
      const src = String(f.src || absUrl(f.getAttribute('src')) || '');
      if (ourFrames.has(f) || EMBED_FRAME_RE.test(src) || src.startsWith(VIEWER)) {
        f.style.height = clamp(Math.round(height), 80, 2400) + 'px';
      }
      return;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // sweep(): after entering active from passive or inert
  // ---------------------------------------------------------------------------------------------
  function sweep() {
    if (mode !== 'active') return;
    if (!ROUTER_PAGE) {
      for (const img of Array.from(document.images)) {
        if (!img.complete || img.naturalWidth !== 336 || img.naturalHeight !== 478) continue;
        const src = img.currentSrc;
        if (!isMediaUrl(src)) continue;
        const st = states.get(img);
        if (st && (st.busy || (st.done && st.doneSrc === src))) continue;
        if (st && st.orig !== src) resetState(img);
        // Loaded before any rule existed: no failedBackend, the SW answers with the head.
        recover(img, 'placeholder', undefined, src);
      }
    }
    if (cfg.replaceEmbeds) {
      for (const v of Array.from(document.getElementsByTagName('video'))) checkVideo(v);
      sweepEmbeds();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // 403-page backup router (top frame on an imgur host; active, standby or ownproxy)
  // ---------------------------------------------------------------------------------------------
  function router() {
    if (!ROUTER_PAGE) return;
    if (document.title === 'Content Not Available') { routeToViewer(); return; }
    if (!String(document.contentType || '').startsWith('image/')) return;
    const imgs = document.images;
    if (imgs.length !== 1) return;
    const img = imgs[0];
    const isPlaceholder = () => img.naturalWidth === 336 && img.naturalHeight === 478;
    if (img.complete) { if (isPlaceholder()) routeToViewer(); return; }
    const onLoad = () => {
      img.removeEventListener('load', onLoad);
      routerImgListener = null;
      if (!dead && (mode === 'active' || mode === 'passive') && isPlaceholder()) routeToViewer();
    };
    img.addEventListener('load', onLoad);
    routerImgListener = { img, onLoad };
  }

  function routeToViewer() {
    if (dead) return;
    const href = location.href;
    placeholderReported = true;
    // Sent immediately: the 500 ms batch would be discarded by the navigation.
    const sent = send({ type: 'ibx:report', events: [{ url: reportUrl(href), outcome: 'placeholder' }] }, 1500);
    let done = false;
    const go = () => {
      if (done || dead || (mode !== 'active' && mode !== 'passive')) return;
      done = true;
      location.replace(VIEWER + '#' + href);
    };
    sent.then(go);
    later(go, 300);                                 // do not hold the user on imgur's error page
  }

  // ---------------------------------------------------------------------------------------------
  // rimgo helper (top frame; location.origin in csConfig.rimgoOrigins; any mode except off/paused)
  // ---------------------------------------------------------------------------------------------
  function parseIbxNext() {
    const hash = location.hash;
    if (!hash.startsWith('#ibxnext=')) return [];
    let raw = '';
    try { raw = decodeURIComponent(hash.slice('#ibxnext='.length)); } catch { return []; }
    if (!raw || raw.length > 2000) return [];
    const entries = raw.split(',');
    // #ibxnext is attacker-controlled: '@evil.com' would turn origin + entry into an open redirect.
    const origin = location.origin;
    for (const entry of entries) if (!SAFE_PATH_RE.test(entry) || !sameOrigin(entry, origin)) return [];
    return entries;
  }

  function rimgoHelper() {
    const origin = location.origin;
    const next = parseIbxNext();
    const title = document.title;
    if (title === RIMGO_NOT_FOUND && next.length) {
      location.replace(new URL(next[0], origin).href +
        (next.length > 1 ? '#ibxnext=' + encodeURIComponent(next.slice(1).join(',')) : ''));
      return;
    }
    const bodyText = document.body ? String(document.body.textContent || '') : '';
    let reason = '';
    if (title === RIMGO_RATE_LIMITED) reason = 'rate-limited';
    else if (title === RIMGO_ERROR) reason = 'error';
    else if (bodyText.includes(SHUTDOWN_MARKER)) reason = 'shutdown';
    if (reason) {
      send({ type: 'ibx:report', rimgo: { origin, ok: false, reason } }, 10000);
      showMirrorBanner();
      return;
    }
    const html = document.documentElement ? String(document.documentElement.outerHTML || '') : '';
    if (CHALLENGE_MARKERS.some(m => title.includes(m) || html.includes(m))) return;   // the user passes the check
    send({ type: 'ibx:report', rimgo: { origin, ok: true } }, 10000);
    if (location.hash.startsWith('#ibxnext')) {
      try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
    }
  }

  function showMirrorBanner() {
    const parent = document.body || document.documentElement;
    if (!parent) return;
    const host = document.createElement('div');
    host.setAttribute('data-ibx', 'banner');
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    host.style.setProperty('left', '12px', 'important');
    host.style.setProperty('right', '12px', 'important');
    host.style.setProperty('bottom', '12px', 'important');
    host.style.setProperty('z-index', '2147483647', 'important');
    let root;
    try { root = host.attachShadow({ mode: 'closed' }); } catch { return; }
    const box = document.createElement('div');
    const s = box.style;
    s.display = 'flex'; s.flexWrap = 'wrap'; s.alignItems = 'center'; s.gap = '10px';
    s.maxWidth = '640px'; s.margin = '0 auto'; s.padding = '10px 14px'; s.borderRadius = '8px';
    s.background = '#1f2937'; s.color = '#f9fafb'; s.boxShadow = '0 4px 16px rgba(0,0,0,.35)';
    s.font = '14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const text = document.createElement('span');
    text.textContent = 'This rimgo mirror is having trouble.';
    text.style.flex = '1 1 auto';
    const tryBtn = document.createElement('button');
    tryBtn.type = 'button';
    tryBtn.textContent = 'Try another mirror';
    styleButton(tryBtn, '#2563eb');
    tryBtn.addEventListener('click', () => {
      location.assign(VIEWER + '#https://imgur.com' + location.pathname + location.search);
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '\u00d7';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    styleButton(closeBtn, '#4b5563');
    closeBtn.addEventListener('click', () => host.remove());
    box.append(text, tryBtn, closeBtn);
    root.append(box);
    parent.append(host);
    bannerHost = host;
  }

  function styleButton(b, bg) {
    const s = b.style;
    s.font = 'inherit'; s.color = '#fff'; s.background = bg; s.border = '0';
    s.borderRadius = '6px'; s.padding = '6px 12px'; s.cursor = 'pointer';
  }

  // ---------------------------------------------------------------------------------------------
  // Reporting: batched every 500 ms, at most 50 events per batch
  // ---------------------------------------------------------------------------------------------
  function report(ev) {
    if (dead || (mode !== 'active' && mode !== 'passive')) return;
    if (pendingReports.length >= PENDING_REPORTS_MAX) return;
    pendingReports.push(ev);
    if (!flushTimer) flushTimer = later(flushReports, BATCH_MS);
  }

  function flushReports() {
    flushTimer = 0;
    if (dead || !pendingReports.length) return;
    send({ type: 'ibx:report', events: pendingReports.splice(0, BATCH_MAX) }, 10000);
    if (pendingReports.length) flushTimer = later(flushReports, BATCH_MS);
  }

  // ---------------------------------------------------------------------------------------------
  // Startup (synchronous at document_start)
  // ---------------------------------------------------------------------------------------------
  addCapture();                                    // 1. capture-phase load/error/securitypolicyviolation
  if (document.readyState === 'loading') addDomListener();
  watchRoot();                                     //    and again after document.open() (onRootMutations)
  try {                                            // 4. csConfig changes recompute the mode
    storageListener = onStorageChanged;
    api.storage.onChanged.addListener(storageListener);
  } catch {
    storageListener = null;
    die();
    return;
  }
  readConfig();                                    // 2./3./5. events queue until the config is known
})();
