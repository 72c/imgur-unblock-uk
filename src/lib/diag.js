// lib/diag.js — local diagnostic ring buffer in storage.local 'diag' (SPEC §4.1.2, §4.7.10).
//
// Entries are { at, kind, msg, data? }, at most 200, oldest dropped first. Nothing here is ever sent
// anywhere. Every URL in msg/data whose host is not imgur is replaced by '[url]', so page URLs never land
// in the log. diag() never throws.

import { api } from './api.js';
import { isImgurUrl, withLock } from './net.js';

const KEY = 'diag';
const MAX_ENTRIES = 200;
const MAX_STRING = 500;
const MAX_DEPTH = 4;
const MAX_ARRAY = 20;
const MAX_KEYS = 30;
// Scheme-qualified URLs (http, https, chrome-extension, moz-extension, ws, …). The scheme length is
// bounded so the scan stays linear on long alphanumeric runs.
const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>]*/gi;

let pending = [];
let flushing = null;

function clip(s, n) {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** Replaces every non-imgur URL in a string with '[url]'. */
function scrub(text) {
  return text.replace(URL_IN_TEXT_RE, m => (isImgurUrl(m) ? m : '[url]'));
}

function sanitize(value, depth) {
  if (value === null || value === undefined) return value ?? null;
  switch (typeof value) {
    case 'string': return scrub(clip(value, MAX_STRING));
    case 'number': return Number.isFinite(value) ? value : String(value);
    case 'boolean': return value;
    case 'bigint': return String(value);
    case 'symbol':
    case 'function': return `[${typeof value}]`;
    default: break;
  }
  if (depth >= MAX_DEPTH) return '[…]';
  if (value instanceof Error || (typeof value.message === 'string' && typeof value.name === 'string' && typeof value.stack === 'string')) {
    return { name: clip(String(value.name || 'Error'), 60), message: scrub(clip(String(value.message ?? ''), MAX_STRING)) };
  }
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map(v => sanitize(v, depth + 1));
  if (value instanceof URL) return scrub(value.href);
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(value)) {
    if (n++ >= MAX_KEYS) break;
    out[scrub(clip(k, 60))] = sanitize(v, depth + 1);
  }
  return out;
}

function flush() {
  if (!flushing) {
    flushing = (async () => {
      try {
        while (pending.length) {
          const batch = pending;
          pending = [];
          const local = api?.storage?.local;
          if (!local || typeof local.get !== 'function') return;
          // The SW and extension pages all append to the ring: a Web Lock shared by every extension context
          // keeps one context's read-modify-write from dropping another's entries.
          await withLock('ibx:' + KEY, async () => {
            const got = await local.get(KEY);
            const prev = Array.isArray(got?.[KEY]) ? got[KEY] : [];
            await local.set({ [KEY]: prev.concat(batch).slice(-MAX_ENTRIES) });
          }, { waitMs: 5000, holdMs: 5000 });
        }
      } catch {
        pending = [];
      } finally {
        flushing = null;
      }
    })();
  }
  return flushing;
}

/** Appends an entry to the diagnostic ring buffer. Swallows every error. */
export async function diag(kind, msg, data) {
  try {
    const entry = { at: Date.now(), kind: clip(String(kind ?? ''), 40), msg: scrub(clip(String(msg ?? ''), MAX_STRING)) };
    if (data !== undefined) entry.data = sanitize(data, 0);
    pending.push(entry);
    await flush();
  } catch {
    /* diagnostics must never break the caller */
  }
}

/** → the stored entries, oldest first ([] when unavailable). */
export async function readDiag() {
  try {
    if (flushing) await flushing;
    const got = await api.storage.local.get(KEY);
    return Array.isArray(got?.[KEY]) ? got[KEY] : [];
  } catch {
    return [];
  }
}

/** Removes every stored entry. Never throws. */
export async function clearDiag() {
  try {
    pending = [];
    if (flushing) await flushing;
    await api.storage.local.remove(KEY);
  } catch {
    /* nothing to clear */
  }
}
