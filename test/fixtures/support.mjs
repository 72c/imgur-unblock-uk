// Shared, src-independent helpers for the unit tests (test/unit/*.test.mjs).
// Nothing here imports from src/, so a broken src module never breaks an unrelated test file.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(FIXTURES_DIR, '..', '..');

export function fixturePath(name) {
  return path.join(FIXTURES_DIR, name);
}

/** Fixture bytes. Fails with a hint when the fixture has not been captured yet. */
export function readFixture(name) {
  const p = fixturePath(name);
  if (!fs.existsSync(p)) {
    throw new Error(`fixture ${name} is missing: run "node test/fixtures/capture.mjs --missing" from a UK IP`);
  }
  return fs.readFileSync(p);
}

export function readFixtureText(name) {
  return readFixture(name).toString('utf8');
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Width/height from a PNG IHDR chunk, or null if `buf` is not a PNG. */
export function pngSize(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || !sig.every((b, i) => buf[i] === b) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

export function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep merge with arrays replaced (the saveSettings merge rule, §4.7.5). Never mutates its inputs. */
export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return clone(patch);
  const out = clone(base);
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}

/** SPEC §4.1.1 DEFAULT_SETTINGS, copied literally so tests do not depend on lib/settings.js. */
export const SPEC_DEFAULT_SETTINGS = deepFreeze({
  v: 1,
  mode: 'auto',
  lastMode: 'auto',
  disabledSites: [],
  backends: {
    disabled: [],
    allowRelay: true,
    allowCommunity: false,
    preferSeekable: false,
    custom: []
  },
  pages: {
    instance: 'https://r.opnxng.com',
    autoSwitch: true,
    preferNoDataCollection: true,
    customInstances: [],
    singlePosts: 'viewer',
    albums: 'rimgo'
  },
  embeds: { replace: true },
  ui: { badge: 'count' },
  proxy: { scheme: 'http', host: '', port: 0, hasAuth: false, rememberCreds: false },
  debug: false
});

/** A fresh, mutable settings object: SPEC defaults deep-merged with `patch` (arrays replaced). */
export function settingsWith(patch = {}) {
  return deepMerge(SPEC_DEFAULT_SETTINGS, patch);
}

/** The `rt` shape of §4.1.3 with neutral values, deep-merged with `patch`. */
export function rtWith(patch = {}) {
  return deepMerge({
    canary: { verdict: 'blocked', at: 1, streak: 1, detail: '' },
    effective: 'active',
    heads: { image: 'ddg-proxy', video: 'imgup' },
    rulesHash: '',
    proxy: { status: 'off', at: 0, detail: null, levelOfControl: null }
  }, patch);
}

// Extension-page URLs used as `viewerUrl` in rule-building tests (Chromium: 32-char id; Firefox: per-install UUID).
export const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const VIEWER_CHROMIUM = `chrome-extension://${EXT_ID}/pages/viewer.html`;
export const VIEWER_FIREFOX = 'moz-extension://0d6c1b3e-8a52-4c9e-9f1d-2b7a4e6c8d10/pages/viewer.html';

/** The 8 built-in backend ids of §4.6, in table order. */
export const BUILTIN_IDS = ['ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online', 'wayback'];
