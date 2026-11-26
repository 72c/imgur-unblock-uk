// E2E harness for Imgur Unblock (UK), SPEC §8.1.
//
// Launches Edge (Chromium flag mode) or Firefox (WebDriver BiDi) with the built extension from dist/,
// talks to the extension only through one of its own pages, stubs rimgo mirrors with request
// interception, and guarantees that every browser process and temporary profile is removed, also on
// failure and on Ctrl-C. This module never builds and never writes dist/.
//
// Environment:
//   IBX_EDGE     path to msedge.exe (default: the standard Edge install path)
//   IBX_FIREFOX  path to firefox.exe (default: .cache/browsers/firefox/*/core/firefox.exe from `npm run browsers`)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.resolve(HERE, '..', '..');
export const SITE_DIR = path.join(HERE, 'site');
export const DIST = Object.freeze({
  edge: path.join(ROOT, 'dist', 'chromium'),
  firefox: path.join(ROOT, 'dist', 'firefox'),
});
export const GECKO_ID = 'imgur-unblock-uk@extension.local';
// Pinned moz-extension UUID so tests can address extension pages (otherwise random per profile).
export const FIREFOX_UUID = 'b7c3a1e2-5d4f-4e6a-9b8c-0d1e2f3a4b5c';
export const EDGE_DEFAULT_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
export const SW_SUFFIX = '/background/index.js';
// Rule IDs that every `active` rule set contains (SPEC §4.5; 400+ fixups vary with the eligible backends).
export const ACTIVE_RULE_IDS = Object.freeze([1, 2, 100, 110, 200, 300]);
export const PROXY_RESULTS = Object.freeze(['working', 'uk-exit', 'imgur-blocks-ip', 'auth-failed', 'unreachable',
  'not-controllable', 'needs-permission', 'invalid', 'error']);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------
// Small async utilities
// ---------------------------------------------------------------------------------------------------

/** Rejects with Error(`${label} timed out after ${ms} ms`) unless `promise` settles first. */
export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Polls `getter` until `predicate(value)` is truthy or `timeout` ms pass.
 * Never throws: returns { ok, value, error } with the last observed value (for failure messages).
 */
export async function waitFor(getter, predicate = Boolean, { timeout = 10000, interval = 250 } = {}) {
  const deadline = Date.now() + timeout;
  let value;
  let error;
  for (;;) {
    try {
      value = await getter();
      error = undefined;
      if (predicate(value)) return { ok: true, value };
    } catch (e) {
      error = e;
    }
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, value, error };
    await sleep(Math.min(interval, left));
  }
}

/** page/frame.evaluate that never throws (undefined on error, closed target, navigation or timeout). */
export async function evalSafe(target, fn, ms = 5000, ...args) {
  try {
    return await withTimeout(target.evaluate(fn, ...args), ms, 'evaluate');
  } catch {
    return undefined;
  }
}

/** location.href of a page or frame. Firefox/BiDi reports stale URLs for extension pages, so always ask the document. */
export function readHref(target) {
  return evalSafe(target, () => location.href, 3000);
}

/** Short JSON for failure messages. */
export function short(value, max = 400) {
  let s;
  try {
    s = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (s === undefined) s = String(value);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// ---------------------------------------------------------------------------------------------------
// Browser and dist discovery
// ---------------------------------------------------------------------------------------------------

/** Environment for the browser process. The Bash/Claude environment sets __COMPAT_LAYER=RunAsInvoker, which makes
 *  Edge relaunch itself so puppeteer loses the process ("Code: 0"); it is removed case-insensitively.
 *  With `tempDir`, the browser's own temp files (Edge writes importer folders and logs to %TEMP%) go to the session's
 *  private directory, which is deleted with the profile. */
export function browserEnv(tempDir = null) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const k = key.toUpperCase();
    if (k === '__COMPAT_LAYER' || (tempDir && (k === 'TEMP' || k === 'TMP' || k === 'TMPDIR'))) delete env[key];
  }
  if (tempDir) {
    if (process.platform === 'win32') {
      env.TEMP = tempDir;
      env.TMP = tempDir;
    } else {
      env.TMPDIR = tempDir;
    }
  }
  return env;
}

export function normalizeBrowserName(name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (n === 'edge' || n === 'msedge' || n === 'chromium' || n === 'chrome') return 'edge';
  if (n === 'firefox' || n === 'ff') return 'firefox';
  return null;
}

function findCachedFirefox() {
  const dir = path.join(ROOT, '.cache', 'browsers', 'firefox');
  let builds;
  try {
    builds = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return null;
  }
  builds.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const rel = process.platform === 'win32' ? ['core/firefox.exe', 'firefox/firefox.exe']
    : process.platform === 'darwin' ? ['Firefox.app/Contents/MacOS/firefox', 'Firefox Nightly.app/Contents/MacOS/firefox']
      : ['firefox/firefox'];
  for (const b of builds) {
    for (const r of rel) {
      const p = path.join(dir, b, r);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

/** Executable for 'edge' | 'firefox'. Throws an Error with setup instructions when it cannot be found. */
export function resolveBrowserPath(browserName) {
  if (browserName === 'edge') {
    const p = process.env.IBX_EDGE || EDGE_DEFAULT_PATH;
    if (!fs.existsSync(p)) throw new Error(`Edge not found at ${p}. Set IBX_EDGE to the msedge.exe (or another Chromium) path.`);
    return p;
  }
  if (browserName === 'firefox') {
    if (process.env.IBX_FIREFOX) {
      if (!fs.existsSync(process.env.IBX_FIREFOX)) throw new Error(`IBX_FIREFOX points to a missing file: ${process.env.IBX_FIREFOX}`);
      return process.env.IBX_FIREFOX;
    }
    const cached = findCachedFirefox();
    if (cached) return cached;
    throw new Error('Firefox not found. Run "npm run browsers" (installs into .cache/browsers) or set IBX_FIREFOX.');
  }
  throw new Error(`Unknown browser "${browserName}" (expected edge or firefox).`);
}

function newestMtime(dir) {
  let newest = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    try {
      newest = Math.max(newest, fs.statSync(path.join(e.parentPath ?? e.path, e.name)).mtimeMs);
    } catch {
      // ignore files that vanish while scanning
    }
  }
  return newest;
}

/**
 * Read-only check of dist/<chromium|firefox> (never builds, never writes).
 * → { ok:true, dir, manifest, geckoId, version, stale } | { ok:false, dir, error }
 */
export function inspectDist(browserName) {
  const dir = DIST[browserName];
  if (!dir) return { ok: false, dir: null, error: `Unknown browser "${browserName}"` };
  const mfPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(mfPath)) {
    return { ok: false, dir, error: `${mfPath} not found. Build first with "npm run build" (the E2E runner never builds or writes dist/).` };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  } catch (e) {
    return { ok: false, dir, error: `${mfPath} is not valid JSON: ${e.message}` };
  }
  const problems = [];
  if (manifest.manifest_version !== 3) problems.push(`manifest_version is ${manifest.manifest_version}, expected 3`);
  if (browserName === 'edge' && manifest.background?.service_worker !== 'background/index.js') {
    problems.push(`background.service_worker is ${JSON.stringify(manifest.background?.service_worker)}, expected "background/index.js"`);
  }
  if (browserName === 'firefox' && !(manifest.background?.scripts ?? []).includes('background/index.js')) {
    problems.push(`background.scripts is ${JSON.stringify(manifest.background?.scripts)}, expected ["background/index.js"]`);
  }
  const geckoId = manifest.browser_specific_settings?.gecko?.id ?? null;
  if (browserName === 'firefox' && !geckoId) problems.push('browser_specific_settings.gecko.id is missing');
  if (problems.length) return { ok: false, dir, error: `${mfPath}: ${problems.join('; ')}` };
  const stale = newestMtime(path.join(ROOT, 'src')) > fs.statSync(mfPath).mtimeMs;
  return { ok: true, dir, manifest, geckoId: geckoId ?? GECKO_ID, version: manifest.version ?? null, stale };
}

let puppeteerPromise = null;
/** puppeteer-core is loaded lazily so a missing `npm install` gives a clear message instead of an import crash. */
export function loadPuppeteer() {
  puppeteerPromise ??= import('puppeteer-core').then(
    (m) => m.default ?? m,
    (e) => {
      throw new Error(`puppeteer-core is not installed (${e.code ?? e.message}). Run "npm install" in the project root.`);
    },
  );
  return puppeteerPromise;
}

// ---------------------------------------------------------------------------------------------------
// Process and profile bookkeeping (cleanup on success, failure, Ctrl-C and crashes)
// ---------------------------------------------------------------------------------------------------

const sessions = new Set(); // every Session not yet closed
const browserProcs = new Set(); // ChildProcess of every launched browser not yet confirmed dead
const tempProfiles = new Set(); // every temp profile directory not yet removed
const cleanupFns = new Set(); // extra async cleanups (servers) registered by the runner
let handlersInstalled = false;
let shuttingDown = false;

// Edge writes "<profile>\Default\DNR Extension Rules\<32-char id>\rules.fbs.<uuid>.tmp" (profile + 112 characters)
// and is not long-path aware: past MAX_PATH (260) updateDynamicRules fails with "Internal error while updating dynamic
// rules", i.e. no redirects at all. Verified with Edge 155: a 147-character profile path works, 148 fails.
const EDGE_MAX_PROFILE_PATH = 259 - 112;

/**
 * One private directory per browser: <tmp>/<prefix>XXXXXX is the profile (user data dir, as in SPEC §8.1), and its
 * `ibx-tmp` subfolder is the browser's TEMP. Removing the directory removes both.
 */
function makeSessionDir(prefix, { maxPath = Infinity } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempProfiles.add(root);
  if (root.length > maxPath) {
    removeDirSync(root);
    throw new Error(`temporary profile path is ${root.length} characters (${root}); Edge needs at most ${maxPath} because `
      + 'its DNR rule files would exceed the Windows MAX_PATH and every redirect would silently fail. '
      + 'Point TEMP/TMP at a shorter directory.');
  }
  const dirs = { root, profile: root, temp: path.join(root, 'ibx-tmp') };
  fs.mkdirSync(dirs.temp);
  return dirs;
}

function procAlive(proc) {
  return !!proc && proc.exitCode === null && proc.signalCode === null;
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    } else {
      try {
        process.kill(-pid, 'SIGKILL'); // puppeteer starts POSIX browsers detached, as a process group
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // already gone
  }
}

async function removeDir(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // retried below
    }
    if (!fs.existsSync(dir)) {
      tempProfiles.delete(dir);
      return true;
    }
    await sleep(500);
  }
  return false;
}

function removeDirSync(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // reported by the caller
  }
  const gone = !fs.existsSync(dir);
  if (gone) tempProfiles.delete(dir);
  return gone;
}

/** Synchronous last-resort cleanup: kills leftover browser trees and deletes leftover profiles. Runs on 'exit'. */
function cleanupSync() {
  for (const proc of browserProcs) {
    if (procAlive(proc)) killTree(proc.pid);
    browserProcs.delete(proc);
  }
  for (const dir of [...tempProfiles]) {
    if (!removeDirSync(dir)) process.stderr.write(`[e2e] warning: could not remove temporary profile ${dir}\n`);
  }
}

/** Registers an async cleanup (e.g. closing a server) that closeAll() and the signal handlers run. */
export function onCleanup(fn) {
  cleanupFns.add(fn);
  return () => cleanupFns.delete(fn);
}

/** Closes every open session, runs registered cleanups, then removes anything left over. */
export async function closeAll() {
  await Promise.allSettled([...sessions].map((s) => s.close()));
  for (const fn of [...cleanupFns]) {
    cleanupFns.delete(fn);
    try {
      await withTimeout(Promise.resolve().then(fn), 5000, 'cleanup');
    } catch {
      // best effort
    }
  }
  cleanupSync();
}

export function isShuttingDown() {
  return shuttingDown;
}

/** Idempotent. Ctrl-C/SIGTERM/SIGHUP/SIGBREAK close all browsers and profiles, then exit; a second signal forces it. */
export function installCleanupHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  const onSignal = (sig) => {
    const code = sig === 'SIGTERM' ? 143 : sig === 'SIGHUP' ? 129 : 130;
    if (shuttingDown) {
      process.stderr.write(`\n[e2e] ${sig} again: killing browsers now\n`);
      cleanupSync();
      process.exit(code);
    }
    shuttingDown = true;
    process.stderr.write(`\n[e2e] ${sig}: closing browsers and removing temporary profiles…\n`);
    const force = setTimeout(() => {
      cleanupSync();
      process.exit(code);
    }, 20000);
    closeAll().catch(() => {}).finally(() => {
      clearTimeout(force);
      cleanupSync();
      process.exit(code);
    });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, onSignal);
    } catch {
      // signal not supported on this platform
    }
  }
  process.on('exit', cleanupSync);
}

// ---------------------------------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------------------------------

function samePath(a, b) {
  const n = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

const isOnboardingUrl = (href) => typeof href === 'string' && /\/pages\/onboarding\.html(?:[?#]|$)/.test(href);

async function isOnboardingPage(page) {
  if (page.isClosed()) return false;
  if (isOnboardingUrl(page.url())) return true;
  return isOnboardingUrl(await readHref(page));
}

/**
 * Launches a browser. With `withExtension` (default) the built extension is loaded, onboarding tabs are closed,
 * a control page is opened and the extension is awaited. Returns a Session; always close it (or call closeAll()).
 * Per-case browser setup (a case that needs it gets a browser of its own):
 *   extraArgs           Edge command-line switches (e.g. --host-resolver-rules=…, --ignore-certificate-errors)
 *   extraPrefsFirefox   Firefox prefs (e.g. network.dns.localDomains)
 *   acceptInsecureCerts Firefox: the WebDriver capability (any TLS certificate is accepted, browser-wide)
 */
export async function launch({
  browserName, withExtension = true, headless = true, log = () => {}, extraArgs = [], extraPrefsFirefox = {},
  acceptInsecureCerts = false,
} = {}) {
  installCleanupHandlers();
  if (shuttingDown) throw new Error('shutting down');
  const name = normalizeBrowserName(browserName);
  if (!name) throw new Error(`Unknown browser "${browserName}" (expected edge or firefox).`);
  const puppeteer = await loadPuppeteer();
  const executablePath = resolveBrowserPath(name);
  let dist = null;
  if (withExtension) {
    dist = inspectDist(name);
    if (!dist.ok) throw new Error(dist.error);
  }
  const session = name === 'edge'
    ? await launchEdge(puppeteer, { executablePath, dist, headless, log, extraArgs })
    : await launchFirefox(puppeteer, { executablePath, dist, headless, log, extraPrefsFirefox, acceptInsecureCerts });
  if (withExtension) {
    try {
      await session.closeOnboarding({ timeout: 5000 });
      await session.openControlPage();
      await session.waitReady(log);
    } catch (e) {
      await session.close();
      throw e;
    }
  }
  return session;
}

async function startBrowser(puppeteer, opts, dirs) {
  let browser;
  try {
    browser = await puppeteer.launch({
      ...opts,
      userDataDir: dirs.profile,
      env: browserEnv(dirs.temp),
      handleSIGINT: false, // the harness handles signals itself, so it can delete the profiles too
      handleSIGTERM: false,
      handleSIGHUP: false,
      protocolTimeout: 120000,
    });
  } catch (e) {
    await removeDir(dirs.root);
    throw e;
  }
  const proc = browser.process();
  if (proc) browserProcs.add(proc);
  return browser;
}

async function launchEdge(puppeteer, { executablePath, dist, headless, log, extraArgs = [] }) {
  const modes = dist ? ['flags', 'cdp'] : ['plain'];
  let lastError = null;
  for (const mode of modes) {
    const dirs = makeSessionDir('ibx-edge-', { maxPath: process.platform === 'win32' ? EDGE_MAX_PROFILE_PATH : Infinity });
    const opts = { executablePath, headless, args: [...extraArgs] };
    if (mode === 'flags') {
      opts.enableExtensions = true; // drops puppeteer's --disable-extensions
      opts.args.push(`--disable-extensions-except=${dist.dir}`, `--load-extension=${dist.dir}`);
    } else if (mode === 'cdp') {
      // SPEC §8.1 fallback if --load-extension stops working: CDP Extensions.loadUnpacked over a pipe.
      opts.enableExtensions = [dist.dir];
      opts.pipe = true;
      opts.args.push('--enable-unsafe-extension-debugging');
    }
    const browser = await startBrowser(puppeteer, opts, dirs);
    const session = new Session({ browserName: 'edge', browser, dirs, dist, headless, mode });
    if (!dist) return session;
    // Never match another extension's worker (SPEC §8.1, §11.1 #15).
    const sw = await browser.waitForTarget(
      (t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://') && t.url().endsWith(SW_SUFFIX),
      { timeout: 15000 },
    ).catch(() => null);
    if (sw) {
      session.extensionId = new URL(sw.url()).host;
      session.base = `chrome-extension://${session.extensionId}`;
      log(`edge: extension ${session.extensionId} loaded (${mode} mode)`);
      return session;
    }
    let loaded = null;
    try {
      const all = await withTimeout(browser.extensions(), 10000, 'browser.extensions()');
      for (const ext of all.values()) if (ext.path && samePath(ext.path, dist.dir)) loaded = ext;
    } catch {
      // Extensions domain unavailable: treat as not loaded
    }
    await session.close();
    if (loaded) {
      throw new Error(`Edge loaded the extension (${loaded.id}) but its service worker ${SW_SUFFIX} did not start within 15 s. `
        + 'Check background/index.js for a startup error (static imports only, no DOM APIs).');
    }
    lastError = new Error(`Edge did not load ${dist.dir} in ${mode} mode`);
    log(`edge: ${lastError.message}; trying the next mode`);
  }
  throw lastError;
}

async function launchFirefox(puppeteer, { executablePath, dist, headless, log, extraPrefsFirefox = {}, acceptInsecureCerts = false }) {
  const dirs = makeSessionDir('ibx-ff-');
  const geckoId = dist?.geckoId ?? GECKO_ID;
  const browser = await startBrowser(puppeteer, {
    browser: 'firefox',
    executablePath,
    headless,
    // Without it BiDi refuses moz-extension:// navigation and evaluation in extension pages (and about:addons, which
    // the Firefox variant of E26 uses to disable and re-enable the add-on).
    args: ['-remote-allow-system-access'],
    ...(acceptInsecureCerts ? { acceptInsecureCerts: true } : {}),
    extraPrefsFirefox: {
      'extensions.webextensions.uuids': JSON.stringify({ [geckoId]: FIREFOX_UUID }),
      // Optional permissions (#proxy-grant: proxy, webRequest, webRequestAuthProvider) are granted without the
      // doorhanger, which headless Firefox cannot show; permissions.request() still needs the click's user gesture.
      'extensions.webextOptionalPermissionPrompts': false,
      ...extraPrefsFirefox,
    },
  }, dirs);
  const session = new Session({ browserName: 'firefox', browser, dirs, dist, headless, mode: 'bidi' });
  if (!dist) return session;
  try {
    const id = await browser.installExtension(dist.dir); // BiDi webExtension.install → temporary add-on
    if (id && id !== geckoId) log(`firefox: installed add-on id ${id} differs from manifest id ${geckoId}`);
    session.extensionId = id ?? geckoId;
  } catch (e) {
    await session.close();
    throw new Error(`Firefox could not install ${dist.dir}: ${e.message}`);
  }
  await sleep(1500); // background start + onInstalled (SPEC §8.1)
  session.base = `moz-extension://${FIREFOX_UUID}`;
  log(`firefox: add-on ${session.extensionId} installed at ${session.base}`);
  return session;
}

// ---------------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------------

export class Session {
  constructor({ browserName, browser, dirs, dist, headless, mode }) {
    this.browserName = browserName;
    this.isFirefox = browserName === 'firefox';
    this.browser = browser;
    this.sessionDir = dirs.root; // removed on close (the profile, including the browser's private TEMP)
    this.profileDir = dirs.profile;
    this.dist = dist;
    this.headless = headless;
    this.mode = mode;
    this.base = null; // chrome-extension://<id> | moz-extension://<uuid>
    this.extensionId = null;
    this.control = null; // extension page used for state/settings (SPEC §8.1 "Other harness rules")
    this.pages = new Set(); // pages opened through newPage()
    this.defaultSettings = undefined; // storage.sync 'settings' right after install (restored before each case)
    this.closed = false;
    this.interceptCapability = undefined; // { ok, detail } once probed
    this.pageListeners = []; // functions (page) → void attached to every new page (logging)
    this.onboardingClosed = 0; // onboarding tabs closed so far (by closeOnboarding or the targetcreated watcher)
    sessions.add(this);
    browser.on('targetcreated', (target) => {
      if (target.type() !== 'page') return;
      for (const delay of [1000, 3000]) {
        setTimeout(() => {
          this.#closeIfOnboarding(target).catch(() => {});
        }, delay);
      }
    });
  }

  get viewerUrl() {
    return `${this.base}/pages/viewer.html`;
  }

  get connected() {
    return !this.closed && this.browser.connected;
  }

  async version() {
    try {
      return await this.browser.version();
    } catch {
      return 'unknown';
    }
  }

  async #closeIfOnboarding(target) {
    if (this.closed) return;
    const page = await target.page();
    if (!page || page.isClosed() || page === this.control || this.pages.has(page)) return;
    if (await isOnboardingPage(page)) {
      await page.close().catch(() => {});
      this.onboardingClosed++;
    }
  }

  /**
   * onInstalled opens pages/onboarding.html in every fresh profile; close it, polling for up to `timeout` until one
   * has been closed (here or by the targetcreated watcher, which also catches late ones). Never uses pages()[0].
   */
  async closeOnboarding({ timeout = 5000 } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && this.onboardingClosed === 0) {
      for (const page of await this.browser.pages()) {
        if (page === this.control || this.pages.has(page) || page.isClosed()) continue;
        if (await isOnboardingPage(page)) {
          await page.close().catch(() => {});
          this.onboardingClosed++;
        }
      }
      if (this.onboardingClosed === 0) await sleep(250);
    }
    return this.onboardingClosed;
  }

  /** New tab in the foreground (IntersectionObserver and rAF need a visible page). Dialogs are dismissed. */
  async newPage() {
    if (this.closed) throw new Error('session is closed');
    const page = await this.browser.newPage();
    this.pages.add(page);
    page.once('close', () => this.pages.delete(page));
    page.on('dialog', (d) => {
      d.dismiss().catch(() => {});
    });
    for (const attach of this.pageListeners) attach(page);
    await page.bringToFront().catch(() => {});
    return page;
  }

  async closePage(page) {
    this.pages.delete(page);
    if (page && !page.isClosed()) await withTimeout(page.close(), 5000, 'page.close').catch(() => {});
  }

  /** Closes every page opened through newPage() (the control page stays open). */
  async closeTestPages() {
    for (const page of [...this.pages]) await this.closePage(page);
  }

  /**
   * Navigates without trusting puppeteer's load tracking where it is known to fail: in Firefox the load event of a
   * moz-extension page is never reported over BiDi (SPEC §8.1), so for `landsOnExtension` the navigation is started,
   * given a moment, and left to finish on its own (its eventual timeout is swallowed).
   * Never throws; returns the HTTP response or null. Callers poll location/DOM afterwards.
   */
  async goto(page, url, { landsOnExtension = false, timeout = 30000, waitUntil = 'domcontentloaded' } = {}) {
    if (this.isFirefox && landsOnExtension) {
      const nav = page.goto(url, { waitUntil, timeout: Math.min(timeout, 5000) }).catch(() => null);
      return Promise.race([nav, sleep(300).then(() => null)]);
    }
    try {
      return await page.goto(url, { waitUntil, timeout });
    } catch {
      return null;
    }
  }

  /** Opens `${base}/pages/options.html` (fallbacks: popup, viewer) and keeps it as the control page. */
  async openControlPage() {
    if (!this.base) throw new Error('extension base URL unknown');
    if (this.control && !this.control.isClosed()) return this.control;
    const page = await this.browser.newPage();
    page.on('dialog', (d) => {
      d.dismiss().catch(() => {});
    });
    for (const rel of ['pages/options.html', 'pages/popup.html', 'pages/viewer.html']) {
      await this.goto(page, `${this.base}/${rel}`, { landsOnExtension: true, timeout: 15000 });
      const r = await waitFor(
        () => evalSafe(page, () => /-extension:$/.test(location.protocol)
          && typeof (globalThis.browser ?? globalThis.chrome)?.runtime?.sendMessage === 'function', 2000),
        Boolean, { timeout: 8000 });
      if (r.ok) {
        this.control = page;
        return page;
      }
    }
    await page.close().catch(() => {});
    throw new Error(`could not open an extension page under ${this.base} (tried pages/options.html, popup.html, viewer.html)`);
  }

  async closeControlPage() {
    const page = this.control;
    this.control = null;
    if (page && !page.isClosed()) await withTimeout(page.close(), 5000, 'page.close').catch(() => {});
  }

  /** Evaluates `fn(...args)` in the control page (an extension page with full extension API access). */
  async extEval(fn, ...args) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = this.control && !this.control.isClosed() ? this.control : await this.openControlPage();
      try {
        return await withTimeout(page.evaluate(fn, ...args), 60000, 'extension-page evaluate');
      } catch (e) {
        lastError = e;
        if (this.closed) break;
        await this.closeControlPage();
      }
    }
    throw lastError;
  }

  /** runtime.sendMessage from the control page. Resolves with the reply; throws on error, timeout or no reply. */
  async send(msg, { timeout = 15000 } = {}) {
    const raw = await this.extEval((m, ms) => new Promise((resolve) => {
      const api = globalThis.browser ?? globalThis.chrome;
      const timer = setTimeout(() => resolve(JSON.stringify({ ok: false, error: `no reply within ${ms} ms` })), ms);
      let p;
      try {
        p = api.runtime.sendMessage(m);
      } catch (e) {
        clearTimeout(timer);
        resolve(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
        return;
      }
      Promise.resolve(p).then(
        (reply) => {
          clearTimeout(timer);
          resolve(JSON.stringify({ ok: true, undef: reply === undefined, reply: reply === undefined ? null : reply }));
        },
        (e) => {
          clearTimeout(timer);
          resolve(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
        });
    }), msg, timeout);
    const r = JSON.parse(raw);
    if (!r.ok) throw new Error(`sendMessage(${msg.type}) failed: ${r.error}`);
    if (r.undef) throw new Error(`sendMessage(${msg.type}) got no reply (undefined)`);
    return r.reply;
  }

  /** ibx:getState → StateSnapshot (§4.2). */
  async getState(opts = {}) {
    const st = await this.send({ type: 'ibx:getState', ...opts });
    if (!st || typeof st !== 'object' || typeof st.effective !== 'string') {
      throw new Error(`ibx:getState returned ${short(st)}`);
    }
    return st;
  }

  async dynamicRules() {
    const raw = await this.extEval(async () => JSON.stringify(
      await (globalThis.browser ?? globalThis.chrome).declarativeNetRequest.getDynamicRules()));
    return JSON.parse(raw) ?? [];
  }

  async ruleIds() {
    return (await this.dynamicRules()).map((r) => r.id).sort((a, b) => a - b);
  }

  async waitForRuleIds(predicate, timeout = 10000) {
    return waitFor(() => this.ruleIds(), predicate, { timeout, interval: 300 });
  }

  async csConfig() {
    const raw = await this.extEval(async () => JSON.stringify(
      (await (globalThis.browser ?? globalThis.chrome).storage.local.get('csConfig')).csConfig ?? null));
    return JSON.parse(raw);
  }

  async storedSettings() {
    const raw = await this.extEval(async () => JSON.stringify(
      (await (globalThis.browser ?? globalThis.chrome).storage.sync.get('settings')).settings ?? null));
    return JSON.parse(raw);
  }

  /**
   * Changes settings the way SPEC §8.1 prescribes: storage.sync.set({settings}) from an extension page, then 500 ms.
   * `patch` is deep-merged into the stored settings (arrays replaced, like saveSettings). Returns the written object.
   */
  async patchSettings(patch) {
    const raw = await this.extEval(async (p) => {
      const api = globalThis.browser ?? globalThis.chrome;
      const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
      const merge = (a, b) => {
        const out = isObj(a) ? { ...a } : {};
        for (const [k, v] of Object.entries(b)) out[k] = isObj(v) ? merge(out[k], v) : v;
        return out;
      };
      const next = merge((await api.storage.sync.get('settings')).settings ?? {}, p);
      await api.storage.sync.set({ settings: next });
      return JSON.stringify(next);
    }, patch);
    await sleep(500);
    return JSON.parse(raw);
  }

  /** storage.local 'pause' (SPEC §4.1.2). Writing it is equivalent to settings.setPause(until). */
  async setPause(until) {
    await this.extEval(async (u) => {
      await (globalThis.browser ?? globalThis.chrome).storage.local.set({ pause: { until: u } });
    }, until);
  }

  /** Tab id of the tab showing exactly `url` (tabs.query; the URL is visible thanks to <all_urls> host access). */
  async tabIdFor(url) {
    const want = new URL(url).href;
    const r = await waitFor(() => this.extEval(async (u) => {
      const tabs = await (globalThis.browser ?? globalThis.chrome).tabs.query({});
      const t = tabs.find((x) => x.url === u || x.pendingUrl === u);
      return t ? t.id : null;
    }, want), (id) => Number.isInteger(id), { timeout: 8000, interval: 300 });
    if (!r.ok) throw new Error(`no tab with URL ${want} (tabs.query)`);
    return r.value;
  }

  /** Waits until the extension answers ibx:getState and records the post-install settings for reset(). */
  async waitReady(log = () => {}) {
    const st = await waitFor(() => this.getState(), Boolean, { timeout: 20000, interval: 500 });
    if (!st.ok) throw new Error(`extension did not answer ibx:getState within 20 s (${st.error?.message ?? short(st.value)})`);
    const rules = await this.waitForRuleIds((ids) => ACTIVE_RULE_IDS.every((id) => ids.includes(id)), 15000);
    if (!rules.ok) log(`warning: active rule set not installed yet (rules ${short(rules.value)}, effective ${st.value.effective})`);
    this.defaultSettings = await this.storedSettings();
    return st.value;
  }

  /** Cheap liveness check used between cases. */
  async healthy() {
    if (!this.connected) return false;
    try {
      await withTimeout(this.getState(), 12000, 'health check');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Restores the shared session before a case: test pages closed, post-install settings, no pause, effective
   * `active` with the active rule set. A canary left at 'clear' by E9/E23 is re-probed with ibx:recheck.
   */
  async reset() {
    await this.closeTestPages();
    const changed = await this.extEval(async (defaults) => {
      const api = globalThis.browser ?? globalThis.chrome;
      let wrote = false;
      const cur = (await api.storage.sync.get('settings')).settings;
      if (defaults == null) {
        if (cur !== undefined) {
          await api.storage.sync.remove('settings');
          wrote = true;
        }
      } else if (JSON.stringify(cur) !== JSON.stringify(defaults)) {
        await api.storage.sync.set({ settings: defaults });
        wrote = true;
      }
      const pause = (await api.storage.local.get('pause')).pause;
      if (pause && pause.until !== 0) {
        await api.storage.local.set({ pause: { until: 0 } });
        wrote = true;
      }
      return wrote;
    }, this.defaultSettings ?? null);
    if (changed) await sleep(500);
    let st = await waitFor(() => this.getState(), (s) => s.effective === 'active', { timeout: 10000, interval: 300 });
    if (!st.ok && st.value && st.value.effective === 'standby') {
      await this.send({ type: 'ibx:recheck', scope: 'canary' }, { timeout: 25000 }).catch(() => {});
      st = await waitFor(() => this.getState(), (s) => s.effective === 'active', { timeout: 15000, interval: 500 });
    }
    if (!st.ok) {
      throw new Error(`precondition: extension is not "active" (effective=${st.value?.effective ?? '?'}, `
        + `canary=${short(st.value?.canary)}${st.error ? `, ${st.error.message}` : ''})`);
    }
    const rules = await this.waitForRuleIds((ids) => ACTIVE_RULE_IDS.every((id) => ids.includes(id)), 10000);
    if (!rules.ok) throw new Error(`precondition: active rule set missing (rule ids ${short(rules.value)})`);
  }

  /**
   * Disables or enables the extension as the browser's own add-on manager does: edge://extensions calls
   * chrome.management.setEnabled (Edge); about:addons, a privileged page that -remote-allow-system-access lets the harness
   * script, calls AddonManager (Firefox, whose management.setEnabled only handles themes). Disabling closes the
   * extension's pages, the control page included. → 'ok' or what went wrong.
   */
  async setExtensionEnabled(enabled) {
    if (this.isFirefox) {
      try {
        return await this.privilegedEval(async (id, on) => {
          try {
            const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
            const addon = await AddonManager.getAddonByID(id);
            if (!addon) return `no add-on ${id}`;
            if (on) await addon.enable();
            else await addon.disable();
            return addon.isActive === on ? 'ok' : `isActive is ${addon.isActive}`;
          } catch (e) {
            return String(e && e.message ? e.message : e);
          }
        }, this.extensionId, enabled);
      } catch (e) {
        return e.message;
      }
    }
    const page = await this.newPage();
    try {
      await this.goto(page, 'edge://extensions/', { timeout: 15000 });
      return (await evalSafe(page, (id, v) => new Promise((done) => {
        chrome.management.setEnabled(id, v, () => done(chrome.runtime.lastError?.message ?? 'ok'));
      }), 10000, this.extensionId, enabled)) ?? 'edge://extensions evaluate failed';
    } finally {
      await this.closePage(page);
    }
  }

  /**
   * Firefox only: evaluates fn(...args) in about:addons, a privileged (system-principal) page that the harness may
   * script thanks to -remote-allow-system-access (ChromeUtils, Cc, Ci and Services are globals there). Throws on error.
   */
  async privilegedEval(fn, ...args) {
    if (!this.isFirefox) throw new Error('privilegedEval is Firefox-only');
    const page = await this.newPage();
    try {
      await this.goto(page, 'about:addons', { timeout: 15000 });
      const ready = await waitFor(() => evalSafe(page, () => typeof ChromeUtils === 'object', 2000), Boolean, { timeout: 8000 });
      if (!ready.ok) throw new Error('about:addons cannot be scripted (needs -remote-allow-system-access)');
      return await withTimeout(page.evaluate(fn, ...args), 20000, 'about:addons evaluate');
    } finally {
      await this.closePage(page);
    }
  }

  /**
   * After a disable/enable or runtime.reload(): waits until the extension answers from a fresh control page again.
   * Chromium: the old worker target goes and a new one comes; Firefox has no worker target, so it polls.
   */
  async waitExtensionBack({ timeout = 30000 } = {}) {
    await this.closeControlPage();
    if (!this.isFirefox) {
      await waitFor(() => this.swTargets().length, (n) => n > 0, { timeout, interval: 200 });
    } else {
      await sleep(1500); // the add-on restarts; a moz-extension page opened before that would fail to load
    }
    const r = await waitFor(async () => {
      try {
        return !!(await withTimeout(this.getState(), 8000, 'getState'));
      } catch {
        await this.closeControlPage();
        return false;
      }
    }, Boolean, { timeout, interval: 1000 });
    return r.ok;
  }

  /** Service-worker targets of this extension (Chromium only). */
  swTargets() {
    if (this.isFirefox || !this.base) return [];
    return this.browser.targets().filter((t) => t.type() === 'service_worker'
      && t.url().startsWith(this.base + '/') && t.url().endsWith(SW_SUFFIX));
  }

  /**
   * Whether puppeteer request interception (setRequestInterception + respond) works in this browser (SPEC §8.1 [U]
   * for Firefox/BiDi). Probed once against the local site server, so it sends no external traffic.
   */
  async canIntercept(probeUrl) {
    if (this.interceptCapability) return this.interceptCapability.ok;
    const page = await this.newPage();
    let ok = false;
    let detail = '';
    try {
      const origin = new URL(probeUrl).origin;
      const stub = await stubRimgo(page, [origin]);
      if (!stub.intercepting) {
        detail = `setRequestInterception failed: ${stub.error?.message ?? stub.error}`;
      } else {
        await this.goto(page, probeUrl, { timeout: 10000 });
        const title = await waitFor(() => evalSafe(page, () => document.title, 2000), (t) => t === 'stub - rimgo', { timeout: 6000 });
        ok = title.ok;
        detail = ok ? 'request interception works' : `stubbed page not served (title ${short(title.value)}${stub.respondErrors ? `, respond errors: ${stub.respondErrors}` : ''})`;
      }
      await stub.dispose();
    } catch (e) {
      detail = `probe error: ${e.message}`;
    } finally {
      await this.closePage(page);
    }
    this.interceptCapability = { ok, detail };
    return ok;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const proc = this.browser.process();
    try {
      await withTimeout(this.browser.close(), 15000, 'browser.close');
    } catch {
      // killed below
    }
    if (procAlive(proc)) {
      killTree(proc.pid);
      await waitFor(() => !procAlive(proc), Boolean, { timeout: 5000, interval: 100 });
    }
    if (proc && !procAlive(proc)) browserProcs.delete(proc);
    if (!(await removeDir(this.sessionDir))) {
      process.stderr.write(`[e2e] warning: temporary profile still present after close: ${this.sessionDir}\n`);
    }
    sessions.delete(this);
  }
}

// ---------------------------------------------------------------------------------------------------
// rimgo stub (SPEC §8.1): mirrors are stubbed, never visited; no User-Agent changes anywhere.
// ---------------------------------------------------------------------------------------------------

const stubHtml = (title, text) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>`
  + `<body><p>${text}</p></body></html>`;

/**
 * Stubs requests to `origins` on `page`:
 *   GET /                 → 200 text/html <title>rimgo</title>       (checkInstance sees `ok`)
 *   a path in `missing`   → 404 text/html <title>Not Found - rimgo</title>
 *   a path in `titles`    → 200 text/html with that <title> (e.g. 'Rate limited by Imgur - rimgo'), on `titlesOrigin`
 *                           only when it is given
 *   any other path        → 200 text/html <title>stub - rimgo</title>
 * and continues everything else. Records every request and every navigation request to a mirror.
 * With `intercept:false` (Firefox without working interception) it only observes, as SPEC §8.1 allows.
 * Returns a live object: { intercepting, error, respondErrors, requests[] (mirror requests), navigations[] (mirror
 * navigation requests, in order; URLs include the #fragment), all[] (every request URL seen on the page), dispose() }.
 */
export async function stubRimgo(page, origins, { missing = [], titles = {}, titlesOrigin = null, intercept = true } = {}) {
  const originSet = new Set();
  for (const o of origins ?? []) {
    try {
      originSet.add(new URL(o).origin);
    } catch {
      // ignore malformed origins
    }
  }
  const missingSet = new Set(missing);
  const state = {
    intercepting: false,
    error: null,
    respondErrors: 0,
    requests: [], // every request to a mirror origin
    navigations: [], // navigation requests to a mirror origin, in order (first = the forward)
    all: [], // every request URL seen on the page (bounded)
    dispose: async () => {},
  };
  const handler = (req) => {
    let url = null;
    try {
      url = new URL(req.url());
    } catch {
      url = null;
    }
    if (state.all.length < 2000) state.all.push(req.url());
    const isMirror = !!url && originSet.has(url.origin);
    if (isMirror) {
      state.requests.push(req.url());
      let nav = false;
      try {
        nav = req.isNavigationRequest();
      } catch {
        nav = false;
      }
      if (nav) state.navigations.push(req.url());
    }
    if (!state.intercepting) return;
    let handled = false;
    try {
      handled = req.isInterceptResolutionHandled();
    } catch {
      handled = false;
    }
    if (handled) return;
    if (!isMirror) {
      req.continue().catch(() => {});
      return;
    }
    let response;
    if (req.method() === 'GET' && url.pathname === '/') {
      response = { status: 200, body: stubHtml('rimgo', 'rimgo (ibx e2e stub)') };
    } else if (missingSet.has(url.pathname)) {
      response = { status: 404, body: stubHtml('Not Found - rimgo', 'not found (ibx e2e stub)') };
    } else if (Object.hasOwn(titles, url.pathname) && (!titlesOrigin || url.origin === titlesOrigin)) {
      response = { status: 200, body: stubHtml(titles[url.pathname], 'rimgo page (ibx e2e stub)') };
    } else {
      response = { status: 200, body: stubHtml('stub - rimgo', 'rimgo page (ibx e2e stub)') };
    }
    req.respond({
      status: response.status,
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store' },
      body: response.body,
    }).catch(() => {
      state.respondErrors++;
      req.continue().catch(() => {});
    });
  };
  page.on('request', handler);
  if (intercept) {
    try {
      await page.setRequestInterception(true);
      state.intercepting = true;
    } catch (e) {
      state.error = e;
    }
  }
  state.dispose = async () => {
    page.off('request', handler);
    if (state.intercepting && !page.isClosed()) {
      state.intercepting = false;
      await page.setRequestInterception(false).catch(() => {});
    }
  };
  return state;
}

// ---------------------------------------------------------------------------------------------------
// DOM probes shared by the cases (they read only naturalWidth/Height, dataset and the §4.9 hooks)
// ---------------------------------------------------------------------------------------------------

/** Snapshot of one <img>/<video>/<iframe> (null when absent). Never uses currentSrc for assertions (SPEC §8.1). */
export function elementInfo(target, selector) {
  return evalSafe(target, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    return {
      tag: el.tagName,
      complete: typeof el.complete === 'boolean' ? el.complete : null,
      w: typeof el.naturalWidth === 'number' ? el.naturalWidth : null,
      h: typeof el.naturalHeight === 'number' ? el.naturalHeight : null,
      vw: typeof el.videoWidth === 'number' ? el.videoWidth : null,
      vh: typeof el.videoHeight === 'number' ? el.videoHeight : null,
      err: el.error ? el.error.code : null,
      src: el.getAttribute('src'),
      srcProp: typeof el.src === 'string' ? el.src : null,
      ibx: el.dataset ? (el.dataset.ibx ?? null) : null,
      height: Math.round(el.getBoundingClientRect().height),
    };
  }, 5000, selector);
}

/** Viewer state through the §4.9 hooks only. */
export function viewerInfo(target) {
  return evalSafe(target, () => {
    const body = document.body;
    const m = document.getElementById('ibx-media');
    const album = document.getElementById('ibx-album');
    return {
      href: location.href,
      state: body ? (body.dataset.state ?? null) : null,
      backend: body ? (body.dataset.backend ?? null) : null,
      media: m ? {
        tag: m.tagName,
        complete: typeof m.complete === 'boolean' ? m.complete : null,
        w: typeof m.naturalWidth === 'number' ? m.naturalWidth : null,
        h: typeof m.naturalHeight === 'number' ? m.naturalHeight : null,
        vw: typeof m.videoWidth === 'number' ? m.videoWidth : null,
        vh: typeof m.videoHeight === 'number' ? m.videoHeight : null,
      } : null,
      album: album ? { count: album.dataset.count ?? null, items: album.querySelectorAll('.ibx-item').length } : null,
      playGif: !!document.getElementById('ibx-play-gif'),
      retry: !!document.getElementById('ibx-retry'),
    };
  }, 5000);
}

/** First child frame whose document location satisfies `predicate` (works for OOPIFs and BiDi child contexts). */
export async function findFrame(page, predicate, { timeout = 15000 } = {}) {
  const r = await waitFor(async () => {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      let href = frame.url();
      if (!predicate(href)) href = await readHref(frame);
      if (typeof href === 'string' && predicate(href)) return frame;
    }
    return null;
  }, Boolean, { timeout, interval: 400 });
  return r.ok ? r.value : null;
}

// ---------------------------------------------------------------------------------------------------
// Third-party health checks. The suite is network-dependent (SPEC §8.1); after a case has failed twice the runner
// checks the services it relies on, to tell FAIL (the extension) from EXTERNAL (an outage). Node fetch with its own
// User-Agent, one request per dependency per process, known-answer values from SPEC §4.6/§7.1/§8.2.
// ---------------------------------------------------------------------------------------------------

async function probeHttp(url, { headers = {}, readBody = true, timeout = 15000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url, { headers, signal: ac.signal, redirect: 'manual' });
    const type = res.headers.get('content-type') ?? '';
    let bytes = null;
    let text = null;
    if (readBody) {
      const buf = new Uint8Array(await res.arrayBuffer());
      bytes = buf.byteLength;
      if (/text|html|json/i.test(type)) text = new TextDecoder().decode(buf.subarray(0, 300000));
    } else {
      ac.abort(); // headers are enough (imgup ignores Range and would send the whole file)
    }
    return { status: res.status, type, bytes, text };
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'timeout' : String(e.cause?.code ?? e.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

/** name → async () => { ok, detail }. 'imgur-geoblock' is healthy when imgur serves the UK placeholder. */
export const DEPENDENCY_CHECKS = Object.freeze({
  'imgur-geoblock': async () => {
    const r = await probeHttp(`https://i.imgur.com/J5LVHEL.jpg?t=${Date.now()}`);
    const ok = r.status === 200 && /^image\/png/i.test(r.type) && r.bytes === 34641;
    return { ok, detail: ok ? 'imgur serves the UK placeholder (geoblocked, as the suite expects)' : `imgur is not geoblocking as expected: ${short(r)}` };
  },
  ddg: async () => {
    const r = await probeHttp('https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/J5LVHEL.jpg');
    const ok = r.status === 200 && /^image\//i.test(r.type) && r.bytes === 12609;
    return { ok, detail: ok ? 'DuckDuckGo image proxy OK' : `DuckDuckGo image proxy unhealthy: ${short(r)}` };
  },
  imgup: async () => {
    const r = await probeHttp('https://imgup.uk/proxy/?url=https://i.imgur.com/J5LVHEL.jpg');
    const ok = r.status === 200 && /^image\//i.test(r.type) && r.bytes === 12609;
    return { ok, detail: ok ? 'imgup.uk relay OK' : `imgup.uk relay unhealthy: ${short(r)}` };
  },
  'imgup-video': async () => {
    const r = await probeHttp('https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4',
      { headers: { Range: 'bytes=0-1023' }, readBody: false });
    const ok = (r.status === 200 || r.status === 206) && /^video\//i.test(r.type);
    return { ok, detail: ok ? 'imgup.uk video relay OK' : `imgup.uk video relay unhealthy: ${short(r)}` };
  },
  'imgup-album': async () => {
    const r = await probeHttp(`https://imgup.uk/proxy/?url=${encodeURIComponent('https://imgur.com/a/0gqRnTf')}`);
    const ok = r.status === 200 && typeof r.text === 'string' && r.text.includes('i.imgur.com%2FQThGni8');
    return { ok, detail: ok ? 'imgup.uk album listing OK' : `imgup.uk album listing unhealthy: ${short({ ...r, text: r.text?.slice(0, 120) })}` };
  },
  'imgur-oracle': async () => {
    const r = await probeHttp('https://i.imgur.com/0XP5I4z.gifv?ibx=1', { headers: { Accept: '*/*' } });
    const ok = r.status === 200 && /html/i.test(r.type) && typeof r.text === 'string' && /videoItem|image_size/.test(r.text);
    return { ok, detail: ok ? 'imgur .gifv oracle OK' : `imgur .gifv oracle unhealthy: ${short({ ...r, text: r.text?.slice(0, 120) })}` };
  },
});

const dependencyCache = new Map();
/** Cached per process: → Promise<{ name, ok, detail }>. Unknown names count as healthy. */
export function checkDependency(name) {
  if (!dependencyCache.has(name)) {
    const fn = DEPENDENCY_CHECKS[name];
    dependencyCache.set(name, fn
      ? fn().then((r) => ({ name, ...r }), (e) => ({ name, ok: false, detail: `check error: ${e.message}` }))
      : Promise.resolve({ name, ok: true, detail: 'no check defined' }));
  }
  return dependencyCache.get(name);
}

/**
 * Sets a form control the way a user would: <select> via page.select, text-like inputs by typing (input + change
 * events fire), radio groups by clicking the radio with the given value.
 */
export async function setField(page, selector, value) {
  const kind = await evalSafe(page, (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    if (el.tagName === 'SELECT') return 'select';
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return el.type;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return 'text';
    if (el.querySelector('input[type="radio"]')) return 'radios';
    return `unsupported ${el.tagName}`;
  }, 5000, selector);
  if (!kind) throw new Error(`${selector} not found`);
  if (kind === 'select') {
    const picked = await page.select(selector, String(value));
    if (!picked.includes(String(value))) throw new Error(`${selector} has no option "${value}"`);
  } else if (kind === 'text') {
    await page.$eval(selector, (el) => {
      el.focus();
      el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.type(selector, String(value));
    await page.$eval(selector, (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
  } else if (kind === 'radios') {
    await page.click(`${selector} input[type="radio"][value="${String(value).replace(/["\\]/g, '\\$&')}"]`);
  } else if (kind === 'checkbox') {
    const want = value === true || value === 'true' || value === 'on';
    const isChecked = await page.$eval(selector, (el) => el.checked);
    if (isChecked !== want) await page.click(selector);
  } else {
    throw new Error(`${selector}: ${kind} cannot be set`);
  }
}
