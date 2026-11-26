#!/usr/bin/env node
/**
 * scripts/build.mjs: copy-only build for Imgur Unblock (UK) (SPEC §5 M1, §6). Node built-ins only.
 *
 *   node scripts/build.mjs [--browser=chromium|firefox] [--strict]
 *
 * For each target browser (both by default):
 *   1. Remove dist/<browser>. Only the targets being built are removed, so dist/artifacts survives.
 *   2. Copy src/ to dist/<browser>, leaving out the manifest sources (src/manifest.*.json) and hidden or
 *      OS/editor files (.DS_Store, Thumbs.db, *.swp, ...).
 *   3. Write dist/<browser>/manifest.json = deepMerge(src/manifest.base.json, src/manifest.<browser>.json):
 *      objects are merged, while arrays and scalars from the overlay replace the base. "version" is
 *      taken from package.json.
 *   4. Check that every file the manifest references exists in dist/<browser>, with exact letter case.
 *      A missing file fails the build (exit 1), and the report names the src/ path and its owning module.
 *   5. Print a summary.
 *
 * It also checks the copied tree for broken internal references: HTML src/href, JS import/export
 * specifiers, runtime.getURL('...') literals and CSS url()/@import. It flags JSON syntax errors and
 * import/export statements in content scripts, which run as classic scripts. These findings, like the
 * manifest warnings (icon sizes, description length), are warnings; --strict turns every warning into
 * an error.
 *
 * There is no minification or transformation: dist/<browser> is src/ plus manifest.json.
 * Exit codes: 0 built, 1 build failed (the report says why), 2 usage error.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
const PACKAGE_JSON = path.join(ROOT, 'package.json');
const TARGETS = Object.freeze(['chromium', 'firefox']);
const BASE_MANIFEST = 'manifest.base.json';
const overlayManifest = target => `manifest.${target}.json`;

const MANIFEST_SOURCE_RE = /^manifest\.[^/]+\.json$/; // src/manifest.*.json at the src/ root: inputs, never shipped
const JUNK_FILE_RE = /^(?:thumbs\.db|ehthumbs\.db|desktop\.ini|.*\.sw[a-p]|.*~|.*\.tmp)$/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CWS_DESCRIPTION_MAX = 132; // Chrome Web Store limit for the manifest description
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Who provides each src/ path (SPEC §3), so that a report of a missing file says whose it is.
const OWNERS = [
  [/^background\//, 'M2 Background'],
  [/^(?:lib|data)\//, 'M3 Shared library'],
  [/^content\//, 'M4 Content script'],
  [/^pages\/viewer\./, 'M5 Viewer'],
  [/^(?:pages|ui)\//, 'M6 Control UI'],
  [/^icons\//, 'M1 Packaging; run "npm run icons"'],
];
const ownerOf = rel => OWNERS.find(([re]) => re.test(rel))?.[1] ?? null;

const USAGE = `Usage: node scripts/build.mjs [--browser=chromium|firefox] [--strict]

Builds dist/chromium and dist/firefox from src/ (copy + manifest merge, no transformation).
  --browser=NAME   build only one target (chromium or firefox); the other dist/ folder is left alone
  --strict         treat every warning (broken HTML/JS/CSS references, invalid JSON, icon sizes, ...) as an error
  --help           show this help

Exit codes: 0 built, 1 build failed, 2 usage error.`;

class UsageError extends Error {}
class InputError extends Error {}

// ---------------------------------------------------------------------------------------------------
// Small helpers

const toPosix = p => p.split(path.sep).join('/');
const display = p => toPosix(path.relative(ROOT, p)) || '.';
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const kib = bytes => `${(bytes / 1024).toFixed(1)} KiB`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Reads a JSON file and returns its value; tolerates a UTF-8 BOM. Throws InputError with a readable message. */
function readJson(file, { owner = null } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const why = err.code === 'ENOENT' ? 'is missing' : `cannot be read (${err.code ?? err.message})`;
    throw new InputError(`${display(file)} ${why}${owner ? ` (owner: ${owner})` : ''}.`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new InputError(`${display(file)} is not valid JSON: ${err.message}`);
  }
}

function readJsonObject(file, options) {
  const value = readJson(file, options);
  if (!isPlainObject(value)) throw new InputError(`${display(file)} must contain a JSON object.`);
  return value;
}

/**
 * deepMerge(base, overlay): plain objects merge recursively; arrays, scalars and null from the overlay
 * replace the base value. Key order: base keys first (in place), then keys that only the overlay has.
 * Inputs are not mutated.
 */
function deepMerge(base, overlay, where = '') {
  const out = {};
  for (const [key, value] of Object.entries(base)) {
    guardKey(key, where);
    out[key] = structuredClone(value);
  }
  for (const [key, value] of Object.entries(overlay)) {
    guardKey(key, where);
    out[key] = isPlainObject(value) && isPlainObject(out[key])
      ? deepMerge(out[key], value, `${where}${key}.`)
      : structuredClone(value);
  }
  return out;
}

function guardKey(key, where) {
  if (FORBIDDEN_KEYS.has(key)) throw new InputError(`Manifest key "${where}${key}" is not allowed.`);
}

/** Chrome's rule for "version": 1-4 dot-separated integers 0..65535, no leading zeros, not all zero. */
function versionProblem(version) {
  if (typeof version !== 'string' || version === '') return 'it is missing';
  const parts = version.split('.');
  if (parts.length > 4) return 'Chrome allows at most four dot-separated numbers';
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d*)$/.test(part)) {
      return 'each part must be a whole number without leading zeros (no "-beta" or "+build" suffixes)';
    }
    if (Number(part) > 65535) return 'each part must be at most 65535';
  }
  if (parts.every(part => part === '0')) return 'an all-zero version is not allowed';
  return null;
}

/** Why a src/-relative path is left out of the build, or null to copy it. */
function exclusionReason(rel) {
  if (MANIFEST_SOURCE_RE.test(rel)) return 'manifest source';
  const segments = rel.split('/');
  if (segments.some(s => s.startsWith('.'))) return 'hidden';
  if (JUNK_FILE_RE.test(segments[segments.length - 1])) return 'junk';
  return null;
}

/** Recursively lists the files under dir as sorted posix paths relative to dir, with their total size. */
function listFiles(dir) {
  const files = [];
  let bytes = 0;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else {
        files.push(childRel);
        bytes += fs.statSync(childAbs).size;
      }
    }
  };
  walk(dir, '');
  files.sort();
  return { files, bytes };
}

/**
 * Looks up a root-relative posix path with exact letter case, which matters because Windows hides case
 * mistakes that break on Linux/macOS and in store packages.
 * Returns { status:'ok'|'case'|'missing', actual?, isDirectory? }.
 */
function lookupExact(root, rel) {
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return { status: 'missing' };
  let dir = root;
  const actual = [];
  let caseDiffers = false;
  for (let i = 0; i < segments.length; i++) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { status: 'missing' };
    }
    const exact = entries.find(e => e.name === segments[i]);
    const entry = exact ?? entries.find(e => e.name.toLowerCase() === segments[i].toLowerCase());
    if (!entry) return { status: 'missing' };
    if (!exact) caseDiffers = true;
    actual.push(entry.name);
    const last = i === segments.length - 1;
    if (!last && !entry.isDirectory()) return { status: 'missing' };
    if (last) return { status: caseDiffers ? 'case' : 'ok', actual: actual.join('/'), isDirectory: entry.isDirectory() };
    dir = path.join(dir, entry.name);
  }
  return { status: 'missing' };
}

/** Width and height from a PNG's IHDR, or null if the file is not a PNG. */
function pngDimensions(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(24);
    if (fs.readSync(fd, head, 0, 24, 0) < 24) return null;
    if (!head.subarray(0, 8).equals(PNG_SIGNATURE) || head.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const globToRegExp = glob =>
  new RegExp(`^${glob.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

// ---------------------------------------------------------------------------------------------------
// Issue collection (identical findings for both targets are reported once, tagged with both names)

class Issues {
  constructor() {
    this.items = [];
  }
  error(target, text) {
    this.items.push({ level: 'error', target, text });
  }
  warn(target, text) {
    this.items.push({ level: 'warning', target, text });
  }
  grouped(level) {
    const byText = new Map();
    for (const item of this.items) {
      if (item.level !== level) continue;
      if (!byText.has(item.text)) byText.set(item.text, []);
      const targets = byText.get(item.text);
      if (item.target && !targets.includes(item.target)) targets.push(item.target);
    }
    return [...byText].map(([text, targets]) => ({ text, targets }));
  }
}

// ---------------------------------------------------------------------------------------------------
// Manifest checks

/** Every file path the manifest points at: { value, key, icon?: number|null, pattern?: true }. */
function manifestReferences(m) {
  const refs = [];
  const add = (value, key, extra = {}) => refs.push({ value, key, ...extra });
  const addList = (value, key, extra) => {
    if (Array.isArray(value)) value.forEach((item, i) => add(item, `${key}[${i}]`, extra));
    else if (value !== undefined) add(value, key, extra);
  };
  const addIcons = (value, key) => {
    if (isPlainObject(value)) {
      for (const [size, p] of Object.entries(value)) add(p, `${key}.${size}`, { icon: /^\d+$/.test(size) ? Number(size) : null });
    } else if (value !== undefined) add(value, key, { icon: null });
  };

  if (isPlainObject(m.background)) {
    if (m.background.service_worker !== undefined) add(m.background.service_worker, 'background.service_worker');
    addList(m.background.scripts, 'background.scripts');
    if (m.background.page !== undefined) add(m.background.page, 'background.page');
  }
  if (Array.isArray(m.content_scripts)) {
    m.content_scripts.forEach((cs, i) => {
      if (!isPlainObject(cs)) return;
      addList(cs.js, `content_scripts[${i}].js`);
      addList(cs.css, `content_scripts[${i}].css`);
    });
  }
  if (Array.isArray(m.web_accessible_resources)) {
    m.web_accessible_resources.forEach((war, i) => {
      if (typeof war === 'string') add(war, `web_accessible_resources[${i}]`, { pattern: true });
      else if (isPlainObject(war)) addList(war.resources, `web_accessible_resources[${i}].resources`, { pattern: true });
    });
  }
  for (const key of ['action', 'browser_action', 'page_action']) {
    if (!isPlainObject(m[key])) continue;
    if (m[key].default_popup !== undefined) add(m[key].default_popup, `${key}.default_popup`);
    addIcons(m[key].default_icon, `${key}.default_icon`);
  }
  if (isPlainObject(m.options_ui) && m.options_ui.page !== undefined) add(m.options_ui.page, 'options_ui.page');
  if (m.options_page !== undefined) add(m.options_page, 'options_page');
  addIcons(m.icons, 'icons');
  if (m.devtools_page !== undefined) add(m.devtools_page, 'devtools_page');
  if (isPlainObject(m.sidebar_action)) {
    if (m.sidebar_action.default_panel !== undefined) add(m.sidebar_action.default_panel, 'sidebar_action.default_panel');
    addIcons(m.sidebar_action.default_icon, 'sidebar_action.default_icon');
  }
  if (isPlainObject(m.side_panel) && m.side_panel.default_path !== undefined) add(m.side_panel.default_path, 'side_panel.default_path');
  if (isPlainObject(m.chrome_url_overrides)) {
    for (const [name, page] of Object.entries(m.chrome_url_overrides)) add(page, `chrome_url_overrides.${name}`);
  }
  if (isPlainObject(m.declarative_net_request) && Array.isArray(m.declarative_net_request.rule_resources)) {
    m.declarative_net_request.rule_resources.forEach((r, i) => add(r?.path, `declarative_net_request.rule_resources[${i}].path`));
  }
  if (isPlainObject(m.sandbox)) addList(m.sandbox.pages, 'sandbox.pages');
  if (isPlainObject(m.storage) && m.storage.managed_schema !== undefined) add(m.storage.managed_schema, 'storage.managed_schema');
  if (m.default_locale !== undefined) add(`_locales/${m.default_locale}/messages.json`, 'default_locale');
  return refs;
}

function checkManifestReferences(target, manifest, outDir, files, issues) {
  for (const ref of manifestReferences(manifest)) {
    const { value, key } = ref;
    if (typeof value !== 'string' || value.trim() === '') {
      issues.error(target, `Manifest ${key} must be a path string, not ${JSON.stringify(value)}.`);
      continue;
    }
    if (SCHEME_RE.test(value) || value.startsWith('//')) {
      issues.error(target, `Manifest ${key} must be a path inside the extension, not ${JSON.stringify(value)}.`);
      continue;
    }
    const rel = path.posix.normalize(value.split(/[?#]/, 1)[0].replace(/^\/+/, ''));
    if (rel === '.' || rel === '') {
      issues.error(target, `Manifest ${key} is an empty path.`);
      continue;
    }
    if (rel === '..' || rel.startsWith('../')) {
      issues.error(target, `Manifest ${key} points outside the extension: ${JSON.stringify(value)}.`);
      continue;
    }
    if (ref.pattern && rel.includes('*')) {
      const re = globToRegExp(rel);
      if (!files.some(f => re.test(f))) issues.warn(target, `Manifest ${key} pattern "${value}" matches no file.`);
      continue;
    }
    const found = lookupExact(outDir, rel);
    if (found.status === 'missing') {
      const owner = ownerOf(rel);
      issues.error(target, `Missing ${rel}, referenced by manifest ${key}. Expected source: src/${rel}${owner ? ` (${owner})` : ''}.`);
      continue;
    }
    if (found.status === 'case') {
      issues.error(target, `Manifest ${key} says "${rel}" but the file is "${found.actual}". Letter case must match exactly: Windows ignores it, but Linux, macOS and the stores do not.`);
      continue;
    }
    if (found.isDirectory) {
      issues.error(target, `Manifest ${key} must name a file, but "${rel}" is a folder.`);
      continue;
    }
    if (ref.icon !== undefined) {
      const dims = pngDimensions(path.join(outDir, rel));
      if (!dims) issues.warn(target, `Manifest ${key}: ${rel} is not a PNG image.`);
      else if (ref.icon !== null && (dims.width !== ref.icon || dims.height !== ref.icon)) {
        issues.warn(target, `Manifest ${key}: ${rel} is ${dims.width}x${dims.height}, expected ${ref.icon}x${ref.icon}.`);
      }
    }
  }
}

/** Structural rules from SPEC §5 M1 / §6 that a broken overlay would violate. */
function checkManifestShape(target, m, issues) {
  if (m.manifest_version !== 3) issues.error(target, `manifest_version must be 3, not ${JSON.stringify(m.manifest_version)}.`);
  if (typeof m.name !== 'string' || m.name.trim() === '') issues.error(target, 'Manifest "name" must be a non-empty string.');
  if (typeof m.description === 'string' && m.description.length > CWS_DESCRIPTION_MAX) {
    issues.warn(target, `Manifest "description" has ${m.description.length} characters; the Chrome Web Store allows ${CWS_DESCRIPTION_MAX}.`);
  }
  const bg = isPlainObject(m.background) ? m.background : {};
  if (target === 'chromium') {
    if (typeof bg.service_worker !== 'string') issues.error(target, 'Chromium needs background.service_worker (SPEC §6).');
    if ('scripts' in bg || 'page' in bg) issues.warn(target, 'Chromium ignores background.scripts and background.page; keep them in the Firefox overlay.');
    if ('browser_specific_settings' in m) issues.warn(target, 'browser_specific_settings is Firefox-only; Chromium reports it as an unrecognized manifest key.');
  } else {
    if (!Array.isArray(bg.scripts) || bg.scripts.length === 0) issues.error(target, 'Firefox needs a non-empty background.scripts array (SPEC §6).');
    if ('service_worker' in bg) issues.warn(target, 'background.service_worker causes the BACKGROUND_SERVICE_WORKER_IGNORED lint warning in Firefox.');
    if (typeof m.browser_specific_settings?.gecko?.id !== 'string') {
      issues.warn(target, 'browser_specific_settings.gecko.id is missing; signing and storage.sync need a fixed add-on id.');
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Reference scan of the copied tree (warnings)

const STATIC_IMPORT_RE = /^[ \t]*(?:import|export)\s+(?:[\w$*{}\s,]+?\s+from\s*)?(['"])([^'"\r\n]+)\1/gm;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g;
const GET_URL_RE = /\bgetURL\s*\(\s*(['"])([^'"\r\n]*)\1\s*\)/g;
const MODULE_SYNTAX_RE = /^[ \t]*(?:import(?=[\s{*'"])|export(?=[\s{*]))/m;
const HTML_TAG_RE = /<(script|link|img|iframe|source|video|audio|a)\b([^>]*)>/gi;
const HTML_ATTR_RE = /\s(src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const CSS_IMPORT_RE = /@import\s+(['"])([^'"]+)\1/gi;
const CSS_URL_RE = /url\(\s*(?:(['"])([^'"]*)\1|([^'")\s]+))\s*\)/gi;

function referencesIn(rel, text) {
  const ext = path.posix.extname(rel).toLowerCase();
  const refs = [];
  if (ext === '.html' || ext === '.htm') {
    const html = text.replace(/<!--[\s\S]*?-->/g, '');
    for (const tag of html.matchAll(HTML_TAG_RE)) {
      for (const attr of tag[2].matchAll(HTML_ATTR_RE)) {
        refs.push({ what: `<${tag[1].toLowerCase()} ${attr[1].toLowerCase()}>`, spec: attr[2] ?? attr[3] ?? attr[4] });
      }
    }
  } else if (ext === '.css') {
    const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(CSS_IMPORT_RE)) refs.push({ what: '@import', spec: m[2] });
    for (const m of css.matchAll(CSS_URL_RE)) refs.push({ what: 'url()', spec: m[2] ?? m[3] });
  } else if (ext === '.js' || ext === '.mjs') {
    for (const m of text.matchAll(STATIC_IMPORT_RE)) refs.push({ what: 'import', spec: m[2], module: true });
    for (const m of text.matchAll(DYNAMIC_IMPORT_RE)) refs.push({ what: 'import()', spec: m[2], module: true });
    for (const m of text.matchAll(GET_URL_RE)) refs.push({ what: 'getURL()', spec: m[2], fromRoot: true });
  }
  return refs;
}

function scanTree(target, manifest, outDir, files, issues) {
  const contentScripts = new Set();
  for (const cs of Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []) {
    for (const js of Array.isArray(cs?.js) ? cs.js : []) {
      if (typeof js === 'string') contentScripts.add(path.posix.normalize(js.replace(/^\/+/, '')));
    }
  }
  for (const rel of files) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (!['.html', '.htm', '.js', '.mjs', '.css', '.json'].includes(ext)) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(outDir, rel), 'utf8');
    } catch (err) {
      issues.warn(target, `${rel} cannot be read (${err.code ?? err.message}).`);
      continue;
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (ext === '.json') {
      try {
        JSON.parse(text);
      } catch (err) {
        issues.warn(target, `${rel} is not valid JSON: ${err.message}`);
      }
      continue;
    }
    if (contentScripts.has(rel) && MODULE_SYNTAX_RE.test(text)) {
      issues.warn(target, `${rel} is a content script, which runs as a classic script, but it contains an import/export statement.`);
    }
    // Broken references are grouped per resolved path, so five links to one missing page give one warning.
    const broken = new Map(); // resolved path -> { problem, refs: string[] }
    const seen = new Set();
    for (const ref of referencesIn(rel, text)) {
      const raw = (ref.spec ?? '').trim();
      if (!raw || raw.startsWith('#') || raw.includes('${') || raw.includes('{{')) continue;
      const key = `${ref.what}|${raw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const isRelative = raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('/');
      if (ref.module && !isRelative) {
        issues.warn(target, `${rel}: ${ref.what} "${raw}" is not a relative path. Extension code has no bundler, and MV3 forbids remote code, so it cannot be resolved.`);
        continue;
      }
      if (raw.startsWith('//') || SCHEME_RE.test(raw)) continue;
      const pathPart = safeDecode(raw.split(/[?#]/, 1)[0]);
      if (!pathPart) continue;
      const joined = ref.fromRoot || pathPart.startsWith('/')
        ? pathPart.replace(/^\/+/, '')
        : path.posix.join(path.posix.dirname(rel), pathPart);
      const resolved = path.posix.normalize(joined);
      if (resolved === '..' || resolved.startsWith('../')) {
        issues.warn(target, `${rel}: ${ref.what} "${raw}" points outside the extension.`);
        continue;
      }
      if (resolved === '.' || resolved === '') continue;
      const found = lookupExact(outDir, resolved);
      let problem = null;
      if (found.status === 'missing') {
        const owner = ownerOf(resolved);
        problem = `not found (expected src/${resolved}${owner ? `, ${owner}` : ''})`;
      } else if (found.status === 'case') {
        problem = `letter case differs from the file "${found.actual}"`;
      } else if (found.isDirectory) {
        problem = 'is a folder, not a file';
      }
      if (!problem) continue;
      if (!broken.has(resolved)) broken.set(resolved, { problem, refs: [] });
      broken.get(resolved).refs.push(`${ref.what} "${raw}"`);
    }
    for (const [resolved, { problem, refs }] of broken) {
      const shown = refs.length > 3 ? `${refs.slice(0, 3).join(', ')} and ${refs.length - 3} more` : refs.join(', ');
      issues.warn(target, `${rel} -> ${resolved}: ${problem}; referenced by ${shown}.`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Build steps

function parseArgs(argv) {
  const opts = { targets: [...TARGETS], strict: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--browser' || arg.startsWith('--browser=')) {
      const value = arg === '--browser' ? argv[++i] : arg.slice('--browser='.length);
      if (!TARGETS.includes(value)) {
        throw new UsageError(`--browser must be ${TARGETS.join(' or ')}, not ${value === undefined ? 'empty' : JSON.stringify(value)}.`);
      }
      opts.targets = [value];
    } else {
      throw new UsageError(`Unknown argument ${JSON.stringify(arg)}.`);
    }
  }
  return opts;
}

/** Reads and validates every input before dist/ is touched. Returns { version, manifests } or null. */
function prepare(targets, issues) {
  let version = null;
  try {
    const pkg = readJsonObject(PACKAGE_JSON, { owner: 'M1 Packaging' });
    const problem = versionProblem(pkg.version);
    if (problem) issues.error(null, `package.json "version" ${JSON.stringify(pkg.version)} cannot be a manifest version: ${problem}.`);
    else version = pkg.version;
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    issues.error(null, err.message);
  }
  if (!isDirectory(SRC_DIR)) {
    issues.error(null, `The source folder ${display(SRC_DIR)}/ does not exist, so there is nothing to build.`);
    return null;
  }
  let base = null;
  try {
    base = readJsonObject(path.join(SRC_DIR, BASE_MANIFEST), { owner: 'M1 Packaging' });
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    issues.error(null, err.message);
  }
  const manifests = {};
  for (const target of targets) {
    try {
      const overlay = readJsonObject(path.join(SRC_DIR, overlayManifest(target)), { owner: 'M1 Packaging' });
      if (base && version) {
        const merged = deepMerge(base, overlay);
        merged.version = version;
        manifests[target] = merged;
      }
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      issues.error(target, err.message);
    }
  }
  return version && base && targets.every(t => manifests[t]) ? { version, manifests } : null;
}

function buildTarget(target, manifest, issues) {
  const outDir = path.join(DIST_DIR, target);
  const relToDist = path.relative(DIST_DIR, outDir);
  if (!relToDist || relToDist.startsWith('..') || path.isAbsolute(relToDist)) {
    throw new Error(`Refusing to clean ${outDir}: it is not inside ${DIST_DIR}.`);
  }

  try {
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    issues.error(target, `Cannot remove ${display(outDir)}/ (${err.code ?? err.message}). Close any program that has files open in it, then build again.`);
    return null;
  }

  const skipped = [];
  try {
    fs.mkdirSync(DIST_DIR, { recursive: true });
    fs.cpSync(SRC_DIR, outDir, {
      recursive: true,
      dereference: true,
      filter: source => {
        const rel = toPosix(path.relative(SRC_DIR, source));
        if (rel === '') return true;
        const reason = exclusionReason(rel);
        if (reason && reason !== 'manifest source') skipped.push(rel);
        return reason === null;
      },
    });
    fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (err) {
    issues.error(target, `Copying src/ to ${display(outDir)}/ failed: ${err.code ? `${err.code} ` : ''}${err.message}`);
    return null;
  }

  const { files, bytes } = listFiles(outDir);
  checkManifestShape(target, manifest, issues);
  checkManifestReferences(target, manifest, outDir, files, issues);
  scanTree(target, manifest, outDir, files, issues);
  return { target, outDir, manifest, fileCount: files.length, bytes, skipped };
}

function describeBuild(result) {
  const m = result.manifest;
  const indent = ' '.repeat(12);
  const bg = isPlainObject(m.background) ? m.background : {};
  const background = typeof bg.service_worker === 'string'
    ? `service_worker ${bg.service_worker}`
    : `scripts ${Array.isArray(bg.scripts) ? bg.scripts.join(', ') : '(none)'}`;
  const lines = [
    `  ${result.target.padEnd(9)} ${display(result.outDir)}/  ${plural(result.fileCount, 'file')}, ${kib(result.bytes)}, manifest version ${m.version}`,
    `${indent}background: ${background}${bg.type ? ` (type ${bg.type})` : ''}`,
    `${indent}permissions: ${(m.permissions ?? []).join(', ') || '(none)'}`,
    `${indent}optional permissions: ${(m.optional_permissions ?? []).join(', ') || '(none)'}`,
    `${indent}host permissions: ${(m.host_permissions ?? []).join(', ') || '(none)'}`,
  ];
  const gecko = m.browser_specific_settings?.gecko;
  if (gecko) {
    const collection = gecko.data_collection_permissions?.required;
    lines.push(`${indent}gecko: id ${gecko.id}, strict_min_version ${gecko.strict_min_version ?? '(none)'}, data collection ${Array.isArray(collection) ? collection.join(', ') : '(not declared)'}`);
  }
  if (m.minimum_chrome_version) lines.push(`${indent}minimum_chrome_version: ${m.minimum_chrome_version}`);
  if (result.skipped.length) lines.push(`${indent}left out (hidden or OS files): ${result.skipped.join(', ')}`);
  return lines.join('\n');
}

function printIssues(title, list) {
  if (!list.length) return;
  console.log(`\n${title} (${list.length}):`);
  for (const { text, targets } of list) {
    console.log(`  ${targets.length ? `[${targets.join(', ')}] ` : ''}${text}`);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`build: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const issues = new Issues();
  const inputs = prepare(opts.targets, issues);
  if (!inputs) {
    printIssues('Errors', issues.grouped('error'));
    console.error('\nBUILD FAILED before anything was written: fix the inputs above. dist/ is unchanged.');
    return 1;
  }

  console.log(`Imgur Unblock (UK) ${inputs.version}: building ${opts.targets.join(' and ')}`);
  const results = [];
  for (const target of opts.targets) {
    const result = buildTarget(target, inputs.manifests[target], issues);
    if (result) results.push(result);
  }
  for (const result of results) console.log(describeBuild(result));

  const errors = issues.grouped('error');
  const warnings = issues.grouped('warning');
  printIssues('Errors', errors);
  printIssues('Warnings', warnings);

  if (errors.length) {
    const missing = errors.filter(e => e.text.startsWith('Missing ')).length;
    console.error(`\nBUILD FAILED: ${plural(errors.length, 'error')}${missing ? `, including ${plural(missing, 'missing file')} that the manifest needs` : ''}. dist/ was written but is incomplete or invalid; fix the errors above and build again.`);
    return 1;
  }
  if (warnings.length && opts.strict) {
    console.error(`\nBUILD FAILED (--strict): ${plural(warnings.length, 'warning')}.`);
    return 1;
  }
  console.log(`\nBuild OK${warnings.length ? ` with ${plural(warnings.length, 'warning')}` : ''}: ${results.map(r => `${display(r.outDir)}/`).join(', ')}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`build: unexpected error: ${err?.stack ?? err}`);
  process.exitCode = 1;
}
