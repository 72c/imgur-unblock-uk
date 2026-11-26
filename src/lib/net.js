// lib/net.js — network helpers shared by the background, extension pages and Node tests (SPEC §4.7.8).
//
// Every fetch by an extension context to an imgur host must go through internalFetch(), which adds the
// `ibx=1` marker. Without it the extension's own DNR redirect rules hijack the request (§4.0).
// This module uses only fetch/AbortController/btoa/crypto.subtle/TextDecoder (and navigator.locks when it
// exists), which exist in a Chromium service worker, the Firefox event page, extension pages and Node 24.
// It never touches `api`.

const IMGUR_HOST_RE = /(^|\.)imgur\.(com|io)$/i;
const MARKER_PARAM_RE = /(?:^|&)ibx=1(?:&|$)/;
const MAX_TIMER_MS = 0x7fffffff;

function toUrl(input) {
  if (input instanceof URL) return input;
  if (typeof input !== 'string') return null;
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

/** True when the URL's host is imgur.com, imgur.io or any subdomain of them. Never throws. */
export function isImgurUrl(url) {
  const u = toUrl(url);
  return !!u && IMGUR_HOST_RE.test(u.hostname);
}

/**
 * Appends the `ibx=1` allow marker to imgur URLs, keeping the existing query (and fragment).
 * Non-imgur or unparseable input is returned unchanged; a URL object is returned as its href string.
 */
export function addMarker(url) {
  const u = toUrl(url);
  if (!u || !IMGUR_HOST_RE.test(u.hostname)) return url instanceof URL ? url.href : url;
  const out = new URL(u.href);
  const query = out.search.length > 1 ? out.search.slice(1) : '';
  if (MARKER_PARAM_RE.test(query)) return out.href;
  out.search = query ? `?${query}&ibx=1` : '?ibx=1';
  return out.href;
}

/**
 * fetch() with a timeout. The timer covers the whole exchange, including reading the body, so a stalled
 * body is aborted too; an abort after completion is a no-op. A caller-supplied init.signal is honoured:
 * aborting it aborts the request and its body (§5 M3 edge cases). A timeout rejects with Error('timeout').
 */
export async function fetchWithTimeout(url, init = {}, ms = 8000) {
  const opts = { ...(init && typeof init === 'object' ? init : {}) };
  const outer = opts.signal && typeof opts.signal.addEventListener === 'function' ? opts.signal : null;
  const ctrl = new AbortController();
  const timeoutReason = new Error('timeout');
  const delay = Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), MAX_TIMER_MS) : 8000;
  // Not unref()'d in Node: a test whose stubbed fetch never settles must still see the timeout fire.
  const timer = setTimeout(() => ctrl.abort(timeoutReason), delay);

  let unlink = null;
  if (outer) {
    if (outer.aborted) {
      ctrl.abort(outer.reason);
    } else {
      const onAbort = () => ctrl.abort(outer.reason);
      outer.addEventListener('abort', onAbort, { once: true });
      unlink = () => outer.removeEventListener('abort', onAbort);
    }
  }
  opts.signal = ctrl.signal;

  try {
    return await fetch(url, opts);
  } catch (e) {
    clearTimeout(timer);
    if (unlink) unlink();
    if (ctrl.signal.aborted && ctrl.signal.reason === timeoutReason) throw new Error('timeout');
    throw e;
  }
}

/**
 * Fetch for extension-internal requests: adds the ibx=1 marker (imgur URLs only) and the privacy
 * defaults { credentials:'omit', cache:'no-store', referrerPolicy:'no-referrer' }, which init can override.
 */
export async function internalFetch(url, init = {}, ms = 8000) {
  return fetchWithTimeout(
    addMarker(url),
    { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', ...(init && typeof init === 'object' ? init : {}) },
    ms
  );
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]') return new Uint8Array(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw new TypeError('Expected bytes (ArrayBuffer or typed array)');
}

/** Base64 of a byte array, built in 0x8000-byte chunks so large buffers do not overflow the call stack. */
export function bytesToBase64(u8) {
  const bytes = toBytes(u8);
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** Lowercase hex SHA-256 of the given bytes (crypto.subtle). */
export async function sha256Hex(arrayBuffer) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', toBytes(arrayBuffer));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Runs fn() under the Web Locks API lock `name`, which every context of the extension origin shares (the
 * Chromium service worker or Firefox event page, extension pages and Viewer frames). It serialises
 * read-modify-writes of shared storage.local maps, which a per-context promise queue cannot. Robust by design:
 * - without navigator.locks (Node tests, old engines), or if the lock cannot be had within waitMs, fn runs
 *   unlocked, which is the old per-context behaviour;
 * - a holder never keeps the lock longer than holdMs, so one stuck storage call cannot block every context.
 * Resolves or rejects like fn().
 */
export async function withLock(name, fn, { waitMs = 10000, holdMs = 10000 } = {}) {
  let run = null;
  const start = () => (run ??= Promise.resolve().then(fn));
  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    try {
      const opts = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(waitMs) }
        : {};
      await locks.request(String(name), opts, () => {
        const p = start();
        let timer;
        const cap = new Promise(resolve => {
          timer = setTimeout(resolve, holdMs);
        });
        return Promise.race([p.then(() => {}, () => {}), cap]).finally(() => clearTimeout(timer));
      });
    } catch {
      /* lock unavailable or the wait timed out: run unlocked below */
    }
  }
  return start();
}

/**
 * Reads a Response body as text, stopping after maxBytes (the rest is cancelled). Used for HTML pages
 * from third parties so a misbehaving server cannot make the extension buffer an unbounded body.
 */
export async function readTextCapped(res, maxBytes = 1048576) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 1048576;
  const body = res?.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    return text.length > cap ? text.slice(0, cap) : text;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  let read = 0;
  let complete = false;
  try {
    while (read < cap) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      const chunk = value.byteLength > cap - read ? value.subarray(0, cap - read) : value;
      read += chunk.byteLength;
      out += decoder.decode(chunk, { stream: true });
    }
    out += decoder.decode();
  } finally {
    if (!complete) {
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* already released */
      }
    }
  }
  return out;
}
