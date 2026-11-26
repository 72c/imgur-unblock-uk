// Imgur Unblock (UK): DOM helpers for the M6 pages (popup, options, onboarding).
//
// Rules this module enforces:
//   - Strings always become text (textContent / text nodes). Nothing here ever assigns HTML,
//     so data that came from the network, a URL or storage cannot inject markup.
//   - URL-valued attributes (href, src, ...) only accept http(s), blob, extension and relative URLs.
//
// The module has no top-level side effects and imports nothing, so it can be loaded anywhere.

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'cite', 'data']);
const SAFE_SCHEMES = new Set(['http', 'https', 'blob', 'chrome-extension', 'moz-extension', 'mailto']);
const FORBIDDEN_KEYS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'srcdoc']);
// Keys assigned as DOM properties (their live state differs from the attribute).
const PROPS = { value: 'value', checked: 'checked', selected: 'selected', indeterminate: 'indeterminate',
  defaultChecked: 'defaultChecked', defaultValue: 'defaultValue', muted: 'muted' };
const ATTR_ALIASES = { className: 'class', htmlFor: 'for', tabIndex: 'tabindex', readOnly: 'readonly',
  maxLength: 'maxlength', allowFullscreen: 'allowfullscreen' };

/** True if `v` is safe to put in a URL-valued attribute. Relative URLs and fragments are allowed. */
export function isSafeUrl(v) {
  // The URL parser drops tabs/newlines anywhere and leading C0 controls/spaces, so do the same first.
  const s = String(v ?? '').replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (!m) return true;
  const scheme = m[1].toLowerCase();
  return SAFE_SCHEMES.has(scheme) || s.toLowerCase() === 'about:blank';
}

function setAttr(el, key, v) {
  if (FORBIDDEN_KEYS.has(key)) throw new Error(`h(): "${key}" is not allowed`);
  const k = ATTR_ALIASES[key] ?? key;
  if (k.startsWith('aria-')) { if (v != null) el.setAttribute(k, String(v)); return; }
  if (v == null || v === false) return;
  if (k === 'class') {
    el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v);
    return;
  }
  if (k === 'dataset') {
    for (const [dk, dv] of Object.entries(v)) if (dv != null) el.dataset[dk] = String(dv);
    return;
  }
  if (k === 'style') {
    if (typeof v === 'object') Object.assign(el.style, v);
    else el.style.cssText = String(v);
    return;
  }
  if (k === 'text') { el.textContent = String(v); return; }
  if (/^on/i.test(k)) {
    // Only real listeners; a string here would be an inline handler, which is never allowed.
    if (typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    return;
  }
  if (Object.hasOwn(PROPS, k)) { el[PROPS[k]] = v; return; }
  if (URL_ATTRS.has(k) && !isSafeUrl(v)) return;
  el.setAttribute(k, v === true ? '' : String(v));
}

function appendChildren(el, children) {
  const list = children.flat(Infinity).filter(c => c != null && c !== false && c !== true);
  if (list.length === 1 && !(list[0] instanceof Node)) {
    el.textContent = String(list[0]);
    return;
  }
  for (const c of list) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
}

/**
 * Create an element. `attrs` may hold: class (string or array), dataset (object), style (object),
 * text, on<event> functions (added with addEventListener), aria-* (stringified), boolean attributes
 * (true → present, false/null → absent), value/checked/selected (set as properties) and any other
 * attribute. Children may be strings, numbers, Nodes, arrays or null/false (skipped).
 * Strings are always inserted as text.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) setAttr(el, k, v);
  appendChildren(el, children);
  return el;
}

/** A DocumentFragment of the given children (strings become text nodes). */
export function frag(...children) {
  const f = document.createDocumentFragment();
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false || c === true) continue;
    f.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return f;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Remove every child of `el`. */
export function clear(el) {
  if (el) el.replaceChildren();
  return el;
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

let uid = 0;

/**
 * For `<label class="toggle">` switch rows and `<label class="choice">` radio cards (title + description +
 * input), name the input by its title and describe it by its description, instead of reading the whole
 * label as its name.
 */
export function labelToggles(root = document) {
  for (const row of root.querySelectorAll('label.toggle, label.choice')) {
    const input = row.querySelector('input');
    const title = row.querySelector('.toggle-title, .choice-title');
    const desc = row.querySelector('.toggle-desc, .choice-desc');
    if (!input || !title) continue;
    title.id ||= `ibx-t${++uid}`;
    input.setAttribute('aria-labelledby', title.id);
    if (desc && !input.hasAttribute('aria-describedby')) {
      desc.id ||= `ibx-d${++uid}`;
      input.setAttribute('aria-describedby', desc.id);
    }
  }
}

/** Human-readable message for any thrown value. */
export function errText(e) {
  const s = e instanceof Error ? e.message : (typeof e === 'string' ? e : (e?.message ?? String(e ?? '')));
  const t = String(s || 'Unknown error').trim();
  return t.length > 300 ? t.slice(0, 297) + '…' : t;
}

// ---------------------------------------------------------------------------------------------
// Status pills

const TONES = {
  // effective states (§2.1)
  active: 'ok', ownproxy: 'ok', standby: 'info', paused: 'warn', off: 'muted',
  // breaker states (§4.1.3)
  closed: 'ok', 'half-open': 'warn', open: 'bad', unused: 'muted',
  // rimgo health (§4.8)
  ok: 'ok', gated: 'warn', degraded: 'warn', down: 'bad', unchecked: 'muted',
  // canary verdicts (§7.1)
  blocked: 'info', clear: 'ok', 'vpn-blocked': 'warn', unknown: 'muted',
  // proxy status / test results
  working: 'ok', failed: 'bad', 'uk-exit': 'bad', 'imgur-blocks-ip': 'bad', 'auth-failed': 'bad',
  unreachable: 'bad', 'not-controllable': 'bad', 'needs-permission': 'warn', invalid: 'bad', error: 'bad',
  // misc
  loading: 'muted', checking: 'muted'
};

const PILL_TEXT = {
  active: 'Unblocking imgur', standby: 'Standing by: imgur works directly here', ownproxy: 'Own proxy',
  paused: 'Paused', off: 'Off',
  closed: 'Working', 'half-open': 'Retrying', open: 'Failing', unused: 'Not used yet',
  ok: 'Up', gated: 'Bot check', degraded: 'Struggling', down: 'Down', unchecked: 'Not checked',
  blocked: 'Blocked here', clear: 'Works directly', 'vpn-blocked': 'Refused', unknown: 'Unknown',
  loading: 'Loading…', checking: 'Checking…'
};

/** The colour tone ('ok' | 'warn' | 'bad' | 'info' | 'muted') used for a state string. */
export function toneFor(state) {
  return TONES[state] ?? 'muted';
}

/** A status pill: a rounded label with a coloured dot (drawn by CSS, so textContent is exactly `text`). */
export function pill(state, text) {
  const el = h('span', { class: 'ibx-pill' });
  setPill(el, state, text);
  return el;
}

/** Update an existing pill element in place. */
export function setPill(el, state, text) {
  if (!el) return el;
  const s = String(state ?? '');
  el.dataset.tone = toneFor(s);
  el.dataset.state = s;
  el.textContent = text ?? PILL_TEXT[s] ?? s;
  return el;
}

// ---------------------------------------------------------------------------------------------
// Formatting

/** Relative time for an epoch-ms timestamp: 'just now', '5 min ago', 'in 2 h', '3 days ago', or a date. */
export function relTime(ms, now = Date.now()) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return 'never';
  const d = now - t;
  const a = Math.abs(d);
  const future = d < 0;
  if (a < 45e3) return future ? 'in a few seconds' : 'just now';
  let n;
  let unit;
  if (a < 45 * 60e3) { n = Math.max(1, Math.round(a / 60e3)); unit = 'min'; }
  else if (a < 22 * 3600e3) { n = Math.max(1, Math.round(a / 3600e3)); unit = 'h'; }
  else if (a < 30 * 86400e3) { n = Math.max(1, Math.round(a / 86400e3)); unit = n === 1 ? 'day' : 'days'; }
  else return new Date(t).toLocaleDateString();
  return future ? `in ${n} ${unit}` : `${n} ${unit} ago`;
}

/** Wall-clock time ('14:05'), prefixed with the weekday when it is not today ('Fri 14:05'). */
export function fmtClock(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return time;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow ${time}`;
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

/** Bytes as '512 B', '12.3 KB', '4.0 MB'. */
export function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/** Host of a URL, or '' if it does not parse. */
export function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

/** Shorten a URL for display: host + path, middle-truncated to `max` characters. */
export function shortUrl(url, max = 48) {
  let s = String(url ?? '');
  try { const u = new URL(s); s = u.host + u.pathname + u.search; } catch { /* keep raw */ }
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) * 0.6);
  return s.slice(0, head) + '…' + s.slice(s.length - (max - 1 - head));
}

// ---------------------------------------------------------------------------------------------
// Shared wording for states (one source for popup, options and onboarding)

/** Pill text for a StateSnapshot (§5 M6 popup table). `proxy` is settings.proxy. */
export function effectiveText(snapshot, proxy) {
  const s = snapshot ?? {};
  switch (s.effective) {
    case 'active':
      return s.mode === 'ownproxy' ? 'Own proxy unavailable — using relays' : 'Unblocking imgur';
    case 'standby':
      return 'Standing by: imgur works directly here';
    case 'ownproxy':
      return proxy?.host ? `Own proxy: ${proxy.host}:${proxy.port}` : 'Own proxy';
    case 'paused':
      if (s.pausedUntil === -1) return 'Paused until restart';
      return s.pausedUntil > 0 ? `Paused until ${fmtClock(s.pausedUntil)}` : 'Paused';
    case 'off':
      return 'Off';
    default:
      return 'Unknown state';
  }
}

/** Short description of a canary verdict. */
export function verdictText(verdict) {
  switch (verdict) {
    case 'blocked': return 'Imgur is blocked here (UK geoblock detected)';
    case 'clear': return 'Imgur works directly right now — the extension will stand by';
    case 'vpn-blocked': return 'Imgur refuses this connection (it blocks some VPN and data-centre addresses), so the extension relays it';
    default: return "Couldn't check";
  }
}

/** Human wording for a breaker/backend failure classification (§4.7.4). */
export function failureText(code) {
  switch (code) {
    case 'down': return "didn't respond";
    case 'placeholder': return "passed imgur's “not available” image through";
    case 'bounced': return 'sent the request back to imgur';
    case 'refused': return 'refused the request';
    case 'dummy': return 'returned an error image';
    case 'not-media': return "didn't return an image or video";
    case 'too-large': return 'file was too large';
    case 'removed': return 'file was removed from imgur';
    default: return code ? String(code) : '';
  }
}

// ---------------------------------------------------------------------------------------------
// Feedback helpers

const statusTimers = new WeakMap();

/**
 * Show a message in a status element. tone: 'ok' | 'warn' | 'bad' | 'info' | 'muted' | ''.
 * With `clearAfter` (ms) the message fades out unless it was replaced meanwhile. It keeps its line
 * (data-faded + aria-hidden, styled with opacity 0) so that nothing below it jumps under the cursor;
 * the next message reuses the space.
 */
export function setStatus(el, msg, tone = '', { clearAfter = 0 } = {}) {
  if (!el) return;
  clearTimeout(statusTimers.get(el));
  el.textContent = msg ?? '';
  el.removeAttribute('data-faded');
  el.removeAttribute('aria-hidden');
  if (tone && msg) el.dataset.tone = tone;
  else delete el.dataset.tone;
  if (clearAfter > 0 && msg) {
    statusTimers.set(el, setTimeout(() => {
      if (el.textContent === msg) {
        el.dataset.faded = '';
        el.setAttribute('aria-hidden', 'true');
      }
    }, clearAfter));
  }
}

const busyState = new WeakMap();

/** Put a button into (or out of) a busy state: disabled, spinner class, optional temporary label. */
export function setBusy(btn, busy, busyLabel) {
  if (!btn) return;
  if (busy) {
    if (!busyState.has(btn)) busyState.set(btn, { label: btn.textContent, disabled: btn.disabled });
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.setAttribute('aria-busy', 'true');
    if (busyLabel) btn.textContent = busyLabel;
  } else {
    const prev = busyState.get(btn);
    busyState.delete(btn);
    btn.classList.remove('is-busy');
    btn.removeAttribute('aria-busy');
    if (prev) {
      btn.textContent = prev.label;
      btn.disabled = prev.disabled;
    } else {
      btn.disabled = false;
    }
  }
}

/** Copy text to the clipboard. Resolves true on success, false otherwise (never throws). */
export async function copyText(s) {
  const text = String(s ?? '');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall back below */ }
  let ta = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    Object.assign(ta.style, { position: 'fixed', top: '0', left: '-9999px', opacity: '0', pointerEvents: 'none' });
    document.body.append(ta);
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta?.remove();
  }
}

/** Save `text` as a file through a temporary blob link (no downloads permission needed). */
export function downloadText(filename, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: filename, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
