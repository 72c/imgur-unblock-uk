# Imgur Unblock (UK) — Definitive Implementation Spec

Status: FINAL v1.1 (2026-10-16). Author: lead architect. v1.1 applies the MV3-correctness and coverage/buildability reviews; §11 lists every change.
Audience: builder agents working **in parallel**, one per module (M1–M7). This document is the contract.

**Rules for builders**
1. Create or edit only the files your module owns (§3). If you need something from another module, code against the contract in §4. Do not wait for it, and do not edit it.
2. If the contract is ambiguous, apply §4.0 "Resolution rules". If the contract is wrong, implement it as written anyway and list the problem under "Contract issues" in your final report.
3. There are no runtime dependencies, no bundler and no TypeScript. Use plain ES2022 modules (`import`/`export`). The only exception is the content script, which is a single classic script (§5.4).
4. Extension pages may not use inline `<script>` or inline event handlers (MV3 CSP). Never use `innerHTML` with data that came from the network, a URL or storage. Use `textContent` and `createElement`.
5. Do not write to any directory outside your files. Use your own scratch folder for experiments. Serve test pages from `http://localhost:PORT`, **never** `127.0.0.1`: imgur returns 403 when the Referer is an IP literal.

Evidence tags used below:
- **[V]** means verified live today from this GB machine, either by a researcher or by the architect.
- **[A]** means verified by the architect while writing this spec (see §10).
- **[U]** means unverified. Builders must code defensively around [U] items.

---

## 1. Goals, non-goals, proposal scoring

### 1.1 Goals
- **G1. Images.** Show real imgur stills and GIFs to a UK user everywhere they appear, with zero configuration: `<img>`, srcset/`<picture>`, CSS backgrounds, `fetch()`, and new tabs. This covers `i.imgur.com`, `i.imgur.io`, `p.`, `img.` and `imgur.com/{id}.{ext}`.
- **G2. Links.** Make every imgur navigation land somewhere useful: images, videos, posts, albums, galleries, users, tags and the home page. Use the built-in **Viewer** extension page, and forward to a **rimgo** mirror for full post and listing pages.
- **G3. Video.** `.gifv`, `.mp4` and `.webm` play through a video-capable relay, which is imgup.uk by default. Volunteer relays with seeking are opt-in. When no relay works, show the poster and fall back to a GIF.
- **G4. Embeds.** imgur blockquote widgets, imgur iframes and imgur `<video>` on third-party sites render through the Viewer in embed mode.
- **G5. Robustness.** Each kind of content has a chain of backends. Circuit breakers fed by real outcomes and known-answer probes switch the network-level head automatically.
- **G6. Stand down when not needed.** A geoblock canary detects when imgur works directly (VPN, travel) and removes all redirects.
- **G7. Own-proxy mode (opt-in).** Route only imgur through the user's non-UK proxy, which gives native imgur including the API, comments and login.
- **G8. One source tree.** Chromium (Edge 155+/Chrome) and Firefox (142+) build from one source tree with a copy-only build step.

### 1.2 Non-goals (v1)
- Relaying `api.imgur.com` / `s.imgur.com` for third-party pages. No acceptable relay exists. These hosts are left untouched except in own-proxy mode.
- Login, upload, voting and comments, except natively in own-proxy mode or on the rimgo mirror.
- Mobile Chrome, non-browser clients, Safari and Firefox Android. Firefox Android may work but is untested.
- Evading anyone's bot protection. No User-Agent spoofing, no Anubis, go-away or BunnyShield bypass, no Photon `i.imgur.io` trick, no translate.goog scraping, no r.jina.ai.
- Automatic use of the Wayback Machine. It is available only as a user-clicked button.
- Telemetry of any kind. Nothing is sent to the developer.

### 1.3 Scoring of the three proposals (1 = weak, 5 = strong)

| Criterion | Robustness-first | Simplicity-first | UX-first |
|---|---|---|---|
| Coverage of (a)–(e) | 5 | 3 (iframes broken, no CSP recovery) | 5 |
| Self-healing when backends die | 5 | 1 (user must switch manually) | 3 |
| Implementation complexity (5 = simplest) | 2 | 5 | 3 |
| Verified-live basis | 4 | 5 (22/22 E2E in both engines) | 4 |
| Respect for third parties | 4 | 5 | 5 |
| Parallel-build friendliness | 3 | 5 | 3 |

**What was taken from each, and why:**
- **Core from Simplicity.** Network-level DNR does the work in the hot path. There is no detection on the normal path and no bundler. The exact verified DNR regexes are kept: `.jpg` normalisation (imgur ignores the extension, which fixes DDG's uppercase and `.jpeg` 400s), first-query-parameter capture `(\?[^&#]*|)`, and **omitting `resourceTypes`** (using `excludedResourceTypes: ['main_frame','sub_frame']` instead) so Firefox's `imageset` is covered. imgup.uk is the zero-config video relay. Priority bands are kept, the remaining ethical exclusions are kept, and `.gifv` is mapped to `.mp4` so imgup never serves imgur's tracker-laden HTML.
- **Grafted from Robustness:**
  - Backend descriptors and chains.
  - Per-backend circuit breakers with known-answer probes that repoint the dynamic DNR head.
  - Geoblock canary with standby.
  - Extension-owned pages (viewer/player) for video, albums and embeds, verified to survive hostile page CSP.
  - imgup album-listing parser.
  - Fixup scoping to proxy URLs that carry imgur.
  - The `260x180` and `256x256` error-image signatures.
  - The 403-page backup router.
- **Grafted from UX:**
  - **The Viewer as the single navigation entry point** (DNR `main_frame` → `viewer.html#<url>`).
  - `.gifv` oracle routing (single item vs album).
  - The **`ibx=1` allow marker**, needed because the extension's own DNR rules hit its own fetches [V].
  - Per-site off via `excludedInitiatorDomains`, which keeps links working [V].
  - **`proxy` cannot be optional in Chromium** [V], so the build emits two manifests.
  - Popup, onboarding and options design.
  - The rule of always rebuilding rules from settings, never round-tripping `getDynamicRules()` (Firefox returns null-filled conditions [V]).
- **Rejected:**
  - From Robustness: translate.goog metadata tier (rate-limited, scraping), automatic Wayback, the 20 MB promotion heuristic, in-page chips, blob video.
  - From Simplicity: having no background script (canary, failover and the viewer need one), direct rimgo/imgup navigation (no gallery→`/a/` fallback, imgup tracker pass-through), and leaving iframes broken.
  - From UX: video off by default, and the three-way "scope" modes. Replaced by "everywhere" plus a per-site off list.

**New findings made while writing this spec [A], which change the research:**
- **`prefer_video` in the `.gifv` page is NOT a reliable "native video vs GIF-origin" signal.** X4HOGfd, a GIF-origin item, now shows `prefer_video: true`. Use the presence of `<meta property="og:video"` instead (§4.7.6).
- **imgup's album viewer for a nonexistent album lists `{albumId}.jpg`.** It does not return an empty list. The parser contract handles this (§4.7.6).
- **A DNR `sub_frame` redirect to the web-accessible Viewer works in both Edge 155 and Firefox 158**, even when the page CSP says `frame-src https://imgur.com https://i.imgur.com`. Rule 200 is therefore a verified mechanism.
- **ES-module backgrounds work in both browsers:** Chromium uses `"service_worker"` with `"type":"module"`, Firefox uses `"scripts"` with `"type":"module"`. A web-accessible page loaded in a third-party iframe can load its **non**-web-accessible module scripts and CSS.
- **Dynamic `modifyHeaders` fixups work.** No static ruleset is needed.

---

## 2. Architecture

```
            ┌───────────────────────────── background (SW on Chromium, event page on Firefox) ─────────────────────────────┐
            │ state.applyState(): settings + runtime → effective state → buildRules() → updateDynamicRules → csConfig      │
            │ canary (geoblock probe)  health (breakers + known-answer probes)  resolve (next backend)  media (blob bytes) │
            │ tabs (badge/counts)  ownproxy (PAC / proxy.onRequest + auth)  rimgo list refresh  message router             │
            └──────▲────────────────────────────────┬────────────────────────────────────────────────▲──────────────────┘
       reports,    │                                │ dynamic DNR rules (persist while SW sleeps)     │ ibx:resolve / ibx:report
       resolve     │                                ▼                                                 │
 third-party page ─┼── <img>/srcset/css/fetch ─► rule 100 ─► image head (DDG)                         │
   │               ├── <video>/mp4/gifv ───────► rule 110 ─► video head (imgup / community / custom)  │
   │               ├── <iframe imgur…> ────────► rule 200 ─► viewer.html?embed=1#<url>  [A]          │
   │  content.js ──┘ (classic; all frames + about:blank): placeholder/error/CSP recovery, embeds,     │
   │                 video→viewer iframe, 403-page backup router, rimgo-page helper                   │
   └── navigation to imgur.com/*, i.imgur.com/* ─► rule 300 ─► viewer.html#<url>  [V]                 │
                                                       │                                              │
                     Viewer (pages/viewer.*) ──────────┴── still/video: renders via chains ───────────┘
                                                           post: .gifv oracle → single (render) | album (rimgo or built-in via imgup listing)
                                                           listing: forward to rimgo mirror (location.replace)
```

### 2.1 Effective states
These are computed by `computeEffective()` (M2, `src/background/rules.js`):

| effective | Meaning | DNR rules installed | Content script |
|---|---|---|---|
| `active` | Geoblocked; relaying | all (§4.5) | active |
| `standby` | Auto mode, and the canary says imgur works directly | marker allow rules 1–2 only | passive (only reports placeholders; 403-page router on) |
| `ownproxy` | Own proxy configured and healthy | rules 1–2 only | passive |
| `paused` | User paused (`pause.until`, §4.1.2) | rules 1–2 only | inert (no reports, no router) |
| `off` | User switched off | rules 1–2 only | inert (no reports, no router) |

---

## 3. File tree and module ownership

Project root: this repository. `src/` mirrors the built extension root. `dist/` and `.cache/` are generated and must never be edited by hand.

| Path | Module |
|---|---|
| `SPEC.md` | architect (read-only for everyone) |
| `README.md` | M1 |
| `package.json` | M1 |
| `.gitignore` | M1 |
| `scripts/build.mjs` | M1 |
| `scripts/make-icons.mjs` | M1 |
| `src/manifest.base.json` | M1 |
| `src/manifest.chromium.json` | M1 |
| `src/manifest.firefox.json` | M1 |
| `src/icons/active-16.png`, `active-32.png`, `active-48.png`, `active-128.png`, `idle-16.png`, `idle-32.png`, `idle-48.png`, `idle-128.png` | M1 (generated by `make-icons.mjs`, committed) |
| `src/background/index.js` | M2 |
| `src/background/state.js` | M2 |
| `src/background/rules.js` | M2 (pure; unit-tested by M7) |
| `src/background/breaker.js` | M2 (pure; unit-tested by M7) |
| `src/background/canary.js` | M2 |
| `src/background/health.js` | M2 |
| `src/background/resolve.js` | M2 |
| `src/background/media.js` | M2 |
| `src/background/tabs.js` | M2 |
| `src/background/messages.js` | M2 |
| `src/background/ownproxy.js` | M2 |
| `src/lib/api.js` | M3 |
| `src/lib/imgur-url.js` | M3 |
| `src/lib/backends.js` | M3 |
| `src/lib/signatures.js` | M3 |
| `src/lib/settings.js` | M3 |
| `src/lib/metadata.js` | M3 |
| `src/lib/rimgo.js` | M3 |
| `src/lib/net.js` | M3 |
| `src/lib/messages.js` | M3 |
| `src/lib/diag.js` | M3 |
| `src/lib/secrets.js` | M3 |
| `src/data/rimgo-instances.json` | M3 |
| `src/content/content.js` | M4 |
| `src/pages/viewer.html`, `viewer.js`, `viewer.css` | M5 |
| `src/pages/popup.html`, `popup.js`, `popup.css` | M6 |
| `src/pages/options.html`, `options.js`, `options.css` | M6 |
| `src/pages/onboarding.html`, `onboarding.js`, `onboarding.css` | M6 |
| `src/ui/tokens.css` | M6 (also linked by the Viewer) |
| `src/ui/dom.js` | M6 (helpers for M6 pages only) |
| `test/unit/*.test.mjs`, `test/unit/dnr-sim.mjs` | M7 |
| `test/fixtures/*` (including `capture.mjs`) | M7 |
| `test/e2e/harness.mjs`, `run.mjs`, `server.mjs`, `proxy-server.mjs` | M7 |
| `test/e2e/site/*.html` | M7 |

Modules:
- **M1, Packaging & build:** manifests, build, icons, README, root config.
- **M2, Background:** all of `src/background/`.
- **M3, Shared library:** `src/lib/`, `src/data/`. Pure or near-pure modules usable from the SW, extension pages and Node.
- **M4, Content script.**
- **M5, Viewer page.**
- **M6, Control UI:** popup, options (including own-proxy UI), onboarding, UI tokens.
- **M7, Tests:** unit, fixtures, E2E harness and cases.

Import graph (allowed directions only):
- `background/*` → `lib/*`
- `pages/*` → `lib/*` (+ `ui/dom.js` for M6 pages)
- `lib/*` → `lib/*` and `data/*.json` (loaded via `fetch(api.runtime.getURL(...))` in extension contexts, or passed in. JSON import attributes are NOT used.)
- `content/content.js` imports nothing.
- `test/*` → `src/lib/*`, `src/background/rules.js` and `src/background/breaker.js` only. Both background files are pure: `rules.js` exports `buildRules` and `computeEffective`, `breaker.js` exports the breaker state machine (§5 M2). They import only from `lib/` and never touch `api`.

---

## 4. Shared contracts

### 4.0 Conventions and resolution rules
- `import { api } from '../lib/api.js'`. Never reference `chrome.` or `browser.` directly outside `lib/api.js`, except in `content/content.js`, which defines its own `const api = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;`. The `runtime.id` check (the same guard webextension-polyfill uses) stops a page element with `id="browser"` from replacing the namespace through the window's named-property lookup. That can happen on Chromium 121–147, which has no native `browser` [U: Edge 155 has a native `browser`, so it could not be reproduced here].
- **No lib module may touch `api` at module top level.** Every lib module must be importable in Node 24 with no browser globals; M7 unit-tests them.
- Promise-based APIs only (MV3). Async message replies use `sendResponse` + `return true`, which works in both engines [V].
- **`runtime.onMessage` listeners MUST be plain, non-`async` functions that never return a Promise.** If a listener returns a Promise, the sender's `sendMessage` resolves to the Promise's value (for example `true`), not to what was passed to `sendResponse`. This was verified in both engines [V]. With an `async` listener, `getState`, `resolve` and `fetchMedia` would all answer `true`. Use exactly this shape; the rule also applies to any extension page that registers `onMessage`:
  ```js
  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('ibx:')) return false;
    (async () => { await ready; return dispatch(msg, sender); })()
      .then(sendResponse, e => sendResponse({ ok: false, reason: 'error', detail: String(e) }));
    return true;
  });
  ```
  Listeners for other events (alarms, storage, tabs, permissions) may be `async`, because their return values are ignored.
- **Background code** means `background/*` and every `lib/*` module it imports. It runs in a Chromium service worker, so it may use static `import` only (no `import()`) and no DOM APIs (`document`, `DOMParser`, `Image`, `XMLHttpRequest`, `localStorage`). Parse HTML with regexes and string code, as §4.7.6 does. The Firefox event page does have these APIs, so testing only in Firefox hides the failure.
- **`api.permissions.request(...)` must be the first statement of its click handler**, with no `await` before it. Firefox accepts the call only while it is handling user input, and an earlier `await` (validation, `send`, `saveSettings`) loses that context. Validate and save after the request resolves. In Firefox the permission prompt can close the popup, so the background reacts through `permissions.onAdded`, and the page re-reads state the next time it opens.
- Every fetch by any extension context to an imgur host (`*.imgur.com`, `*.imgur.io`) **must** go through `lib/net.js internalFetch()`, which adds `ibx=1`. Without it, the extension's own redirect rules hijack the request: Edge fails with CORS, and Firefox silently redirects to DDG [V].
- Times are epoch milliseconds (`Date.now()`). Sizes are bytes.
- Logging: `diag(kind, msg, data?)` from `lib/diag.js`. No `console.log` spam in production paths; `console.debug` is fine.
- **Resolution rules**, for when the spec is silent:
  - (1) Prefer doing nothing visible over doing something wrong.
  - (2) Never send a URL to a backend the user has not allowed (§4.6 eligibility).
  - (3) Never retry more than the limits in §7.4.
  - (4) Keep the hot path (page loads with no imgur content) free of messages and storage writes.

### 4.1 Storage schema

#### 4.1.1 `storage.sync`, key `settings` (owned by `lib/settings.js`; written only via `saveSettings`)
```js
export const DEFAULT_SETTINGS = {
  v: 1,
  mode: 'auto',               // 'auto' | 'always' | 'ownproxy' | 'off'
  lastMode: 'auto',           // mode restored when the main toggle turns 'off' -> on
                              // (the pause is per device and lives in storage.local 'pause', §4.1.2)
  disabledSites: [],          // hostnames, lowercase punycode, no leading 'www.'; max 100 entries of ≤ 100 chars
  backends: {
    disabled: [],             // ids of built-in backends the user switched off
    allowRelay: true,         // group 'relay' (imgup.uk): image fallback, video, album listing
    allowCommunity: false,    // group 'community' (Misskey volunteer media proxies)
    preferSeekable: false,    // with allowCommunity: Range-capable relays before imgup in the video chain
    custom: []                // max 3: { id:'custom-1'|'custom-2'|'custom-3', label:string(1..40),
                              //          template:string, kinds:('image'|'video')[] (non-empty), enabled:boolean }
  },
  pages: {
    instance: 'https://r.opnxng.com', // preferred rimgo origin (must be https origin)
    autoSwitch: true,                 // switch to the next healthy instance when the preferred one is down
    preferNoDataCollection: true,     // skip instances whose list note says "Data collected"
    customInstances: [],              // https origins added by the user; max 10
    singlePosts: 'viewer',            // 'viewer' | 'rimgo'  (single-image/video posts)
    albums: 'rimgo'                   // 'rimgo' | 'builtin' (top-level album/gallery-album pages)
  },
  embeds: { replace: true },          // rule 200 + content-script blockquote/video replacement
  ui: { badge: 'count' },             // 'count' | 'none'
  proxy: { scheme: 'http', host: '', port: 0, hasAuth: false, rememberCreds: false }, // scheme: 'http'|'https'|'socks5'|'socks4'
  debug: false                        // enables ibx:debugSetCanary (tests only); hidden in UI
};
```
Validation, which `migrate()` coerces back to defaults:
- Enums must be exact.
- `disabledSites` entries match `/^[a-z0-9-]+(\.[a-z0-9-]+)*$/` and are at most 100 characters; at most 100 entries.
- **Size.** `storage.sync` allows 8,192 bytes per item, counted as key plus JSON value, in both engines. `saveSettings` throws `Error('Too many entries: remove some disabled sites, custom relays or mirrors')` when `new TextEncoder().encode('settings' + JSON.stringify(s)).length > 8000`, so the user sees why the save failed instead of an opaque quota rejection.
- `pages.instance` and `customInstances`:
  - must parse with `new URL()` as `https:`;
  - must have no path, query or hash;
  - the host must not be an IP literal or `localhost`;
  - they are stored as `url.origin`.
- Custom relay templates: see `validateRelayTemplate` (§4.7.5).
- Proxy:
  - `host` must match the HOST_OK regex in §4.7.5;
  - `port` must be an integer from 1 to 65535, or 0 when not configured.

#### 4.1.2 `storage.local`
| Key | Writer | Shape |
|---|---|---|
| `csConfig` | M2 | `{ v:1, effective, mode, disabledSites:string[], rimgoOrigins:string[], backendPrefixes:string[], replaceEmbeds:boolean, updatedAt }`. `backendPrefixes` holds, for every backend eligible for image or video (built-in and custom), the template text before `{url}`/`{enc}`. This is the content script's only config source. |
| `pause` | M6 (via `setPause`), M2 | `{ until:number }`: 0 = not paused, epoch ms = paused until then, -1 = paused until the browser restarts. It is per device, so it is kept out of `storage.sync`. |
| `oracleCache` | M3 metadata | `{ [id]: { at, info: MediaInfo } }`: LRU 500, TTL 24 h. `status:'error'` is never cached. |
| `albumCache` | M3 metadata | `{ [kindAndId]: { at, items: AlbumItem[] } }` where the key is `'a:'+id` or `'gallery:'+id`: LRU 200, TTL 7 d |
| `rimgoRemote` | M3 rimgo | `{ fetchedAt, entries: RimgoInstance[] }` |
| `rimgoHealth` | M3 rimgo | `{ [origin]: { state:'ok'\|'gated'\|'degraded'\|'down', at, ms, fails } }`: TTL 10 min |
| `onboarding` | M6 | `{ done:boolean, at }` |
| `diag` | M3 diag | ring buffer, max 200 `{ at, kind, msg, data? }`. Never contains page URLs, only imgur URLs. |

Content scripts can read `storage.local` and `storage.sync` in both engines, and that access cannot be removed here, because the content script reads `csConfig`. **Secrets therefore never go into `storage.local` or `storage.sync`.**

#### 4.1.2a IndexedDB (extension origin; written only via `lib/secrets.js`)
Database `ibx`, object store `secrets`, key `proxyCreds` → `{ username, password }`. It exists only while `settings.proxy.rememberCreds` is true. Content scripts run in the page's origin and cannot open the extension origin's IndexedDB. The SW copies the record into `storage.session.proxyCreds` at startup.

#### 4.1.3 `storage.session` (extension contexts only; survives SW suspension and is cleared on browser restart)
| Key | Writer | Shape |
|---|---|---|
| `rt` | M2 | `{ canary:{ verdict:'blocked'\|'clear'\|'vpn-blocked'\|'unknown', at, streak, detail }, effective, heads:{ image:string\|null, video:string\|null }, rulesHash, proxy:{ status:'off'\|'ok'\|'failed'\|'unknown', at, detail, levelOfControl:string\|null } }` |
| `breakers` | M2 | `{ [backendId]: { state:'closed'\|'open', fails:number[], openedAt, cooldownMs, lastError, lastOkAt, lastFailAt, lastProbeAt } }`. `'half-open'` is never stored; `breaker.js breakerState()` derives it from `openedAt + cooldownMs` |
| `urlMemo` | M2 | `{ [canonicalUrl]: { backendId, at } }`: LRU 500, TTL 30 min |
| `tabs` | M2 | `{ [tabId]: { fixed, recovered, removed, failed, needsRelay, items: TabItem[] (max 50, newest first) } }` |
| `proxyCreds` | M6/M2 | `{ username, password }`: the runtime copy (trusted contexts only, which is the `storage.session` default) |
| `rimgoActive` | M3 rimgo | origin string currently used this session (sticky) |

`TabItem = { url, outcome, backendId?, at }`.

### 4.2 Runtime messages
All messages are `{ type, ...payload }`. Type strings are exported from `lib/messages.js` as `MSG.*`; the content script uses the literals.

**Sender rules**, enforced in `background/messages.js`:
- `sender.id` must equal `api.runtime.id`.
- **Content scripts** (`sender.tab` set and `sender.url` not starting with `api.runtime.getURL('')`) may send only `ibx:resolve`, `ibx:fetchMedia` and `ibx:report`.
- **Everything else** requires an extension-page sender.

| type | From → To | Payload | Response |
|---|---|---|---|
| `ibx:resolve` | CS, Viewer → SW | `{ url:string (ORIGINAL imgur media URL), kind?:'image'\|'video', tried:string[], reason:'initial'\|'placeholder'\|'error'\|'csp'\|'ddg-error'\|'dummy', failedBackend?:string\|'dnr' }` | `{ ok:true, backendId, label, src }` or `{ ok:false, reason:'removed'\|'genuine'\|'backend-ok'\|'exhausted'\|'unsupported'\|'inactive' }` |
| `ibx:fetchMedia` | CS → SW | `{ url:string (original imgur still URL), maxBytes?:number (default 8388608), tried?:string[] }` | `{ ok:true, mime, b64, bytes, backendId }` or `{ ok:false, reason }` |
| `ibx:report` | CS, Viewer → SW | `{ events?: ReportEvent[] (max 50), rimgo?: { origin, ok:boolean, reason?:string } }` | `{ ok:true }` |
| `ibx:getState` | Popup, Options, Onboarding, Viewer → SW | `{ tabId?:number, includeRimgo?:boolean }` | `StateSnapshot` |
| `ibx:recheck` | Popup, Options, Onboarding → SW | `{ scope:'canary'\|'all' }` | `StateSnapshot` (after the canary, and for `'all'` also the head probes) |
| `ibx:proxyTest` | Options → SW | `{ cfg:{scheme,host,port}, creds?:{username,password} }` | `ProxyTestResult` |
| `ibx:probeRelay` | Options → SW | `{ template:string, kind:'image'\|'video' }` | `{ ok:boolean, result:'ok'\|'placeholder'\|'bounced'\|'fail'\|'invalid', detail?:string }`: the §4.6 known-answer probe run against an unsaved custom template |
| `ibx:debugSetCanary` | test pages → SW | `{ verdict, streak }` | `{ ok }`. Ignored unless `settings.debug === true` |

```ts
ReportEvent = { url:string,            // ORIGINAL imgur URL of the element (never a page URL)
                outcome:'fixed'|'recovered'|'removed'|'failed'|'needs-relay'|'placeholder'|'genuine',
                backendId?:string,      // backend that served it; 'dnr' = served by the DNR head
                via?:'dnr'|'src'|'blob'|'iframe'|'viewer', reason?:string }

StateSnapshot = {
  version:string, family:'chromium'|'firefox',
  effective:'active'|'standby'|'ownproxy'|'paused'|'off', mode:string, pausedUntil:number /* storage.local pause.until */,
  canary:{ verdict, at, streak, detail },
  heads:{ image:{id,label}|null, video:{id,label}|null },
  backends: [{ id, label, group, kinds, eligible:boolean, breaker:'closed'|'open'|'half-open', lastError:string|null, lastOkAt:number|null, lastFailAt:number|null }],
  rimgo:{ preferred:string, active:string|null, list?: [{ origin, country, dataCollected, state, ms, at }] },
  proxy:{ configured:boolean, status:'off'|'ok'|'failed'|'unknown', detail:string|null, levelOfControl:string|null },
  permissions:{ allUrls:boolean,
                tab:boolean|null },   // host access to the requested tab's origin; null when no tabId was given or the tab URL is not http(s)
  tab: null | { id, host:string|null, siteDisabled:boolean, stats:{fixed,recovered,removed,failed,needsRelay}, items:TabItem[] }
}

ProxyTestResult = { ok:boolean,
  result:'working'|'uk-exit'|'imgur-blocks-ip'|'auth-failed'|'unreachable'|'not-controllable'|'needs-permission'|'invalid'|'error',
  latencyMs?:number, detail?:string }
```

### 4.3 `window.postMessage` contract (Viewer embed → content script)
- **Viewer in embed mode** posts `parent.postMessage({ type:'ibx:embedSize', height:<int px> }, '*')` after each render and on `ResizeObserver(document.body)`. The height is `document.documentElement.scrollHeight`. The message carries nothing but the height.
- **Content script:**
  - accepts the message only if `event.origin === new URL(api.runtime.getURL('')).origin`;
  - accepts it only if `event.source` is the `contentWindow` of an iframe the content script created or one that DNR rule 200 redirected (any `iframe` whose `src` is imgur or the viewer);
  - sets `iframe.style.height = clamp(height, 80, 2400) + 'px'`.

### 4.4 Viewer URL contract
- `viewerUrl = api.runtime.getURL('pages/viewer.html')`.
- **Top-level:** `${viewerUrl}#${originalImgurUrl}` (the DNR main_frame rule produces exactly this).
- **Embed:** `${viewerUrl}?embed=1#${originalImgurUrl}`.
- The hash payload is the raw URL. If it starts with `http%3A` or `https%3A`, decode it once with `decodeURIComponent`.
- The Viewer must reject any payload where `parseImgurUrl()` returns null.

### 4.5 DNR rules (dynamic only; built by `background/rules.js`; there is no static ruleset)

**Regex constants.** These are exported by `lib/imgur-url.js` as `String.raw` strings and are RE2-compatible (no lookarounds) [V in both engines].
```js
export const DNR_MARKER_RE = String.raw`^https?://(?:[a-z0-9-]+\.)*imgur\.(?:com|io)/[^#]*[?&]ibx=1(?:[&#].*)?$`;
export const DNR_IMAGE_RE  = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,8}(?:_d)?)\.(?:jpe?g|png|gif|webp)(\?[^&#]*|)(?:[&#].*)?$`;
export const DNR_VIDEO_RE  = String.raw`^https?://(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$`;
export const DNR_PAGE_RE   = String.raw`^https?://(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)(?:[/?#].*)?$`;
export const DNR_REQUEST_DOMAINS = ['imgur.com', 'imgur.io'];
```
- Host anchoring means that `i.stack.imgur.com`, `api.`, `s.`, `help.` and similar hosts, and any proxy URL that merely contains `i.imgur.com`, **never** match.
- `(\?[^&#]*|)` always participates, so `\2` is never unmatched [V].

**Substitutions** (from `lib/backends.js dnrSubstitution()`; `{url}` in a backend template is replaced by):
- image: `https://i.imgur.com/\1.jpg\2`. imgur serves the real bytes whatever the extension, so `.jpg` works for PNG, GIF and WebP originals and fixes uppercase and `.jpeg` [V].
- video: `https://i.imgur.com/\1.mp4`. `.gifv` is HTML and `.webm` is gone [V].

**Rule set emitted by `buildRules()`:**
| ID | Prio | When | Action | Condition |
|---|---|---|---|---|
| 1 | 1000 | always (every effective) | `allow` | `regexFilter: DNR_MARKER_RE, requestDomains` (no resourceTypes) |
| 2 | 1000 | always | `allow` | `regexFilter: DNR_MARKER_RE, requestDomains, resourceTypes:['main_frame']` |
| 100 | 10 | active and image head ≠ null | redirect `regexSubstitution: dnrSubstitution(imageHead,'image')` | `regexFilter: DNR_IMAGE_RE, isUrlFilterCaseSensitive:false, requestDomains, excludedResourceTypes:['main_frame','sub_frame']` + EXCL. **No `resourceTypes`**, which covers Firefox `imageset` [V]. Once `excludedResourceTypes` is set, `main_frame` is no longer excluded implicitly, so it must be listed. `sub_frame` is excluded because every image head refuses framing (DDG and imgup both send `X-Frame-Options: SAMEORIGIN` [V]); with `embeds.replace=false` an image iframe is left alone instead of becoming "refused to connect". Verified in both engines with `testMatchOutcome`: image, imageset, xhr, media and other give 100; sub_frame gives none; main_frame gives 300 [V] |
| 110 | 10 | active and video head ≠ null | redirect `dnrSubstitution(videoHead,'video')` | `regexFilter: DNR_VIDEO_RE, isUrlFilterCaseSensitive:false, requestDomains, resourceTypes:['media','xmlhttprequest','other']` + EXCL |
| 200 | 11 | active and `settings.embeds.replace` | redirect `regexSubstitution: viewerUrl + '?embed=1#\\0'` | `regexFilter: DNR_PAGE_RE, isUrlFilterCaseSensitive:false, requestDomains, resourceTypes:['sub_frame']` + EXCL [A] |
| 300 | 10 | active | redirect `regexSubstitution: viewerUrl + '#\\0'` | `regexFilter: DNR_PAGE_RE, isUrlFilterCaseSensitive:false, requestDomains, resourceTypes:['main_frame']` (no EXCL: links from disabled sites still route) [V] |
| 400+i | 1 | active; one per fixup backend `i` (max 20) | `modifyHeaders responseHeaders: [{header:'access-control-allow-origin',operation:'set',value:'*'},{header:'cross-origin-resource-policy',operation:'set',value:'cross-origin'}]` | `regexFilter: fixupRegexFor(b)` |
| 420+i | 1 | same | `modifyHeaders requestHeaders: [{header:'referer',operation:'remove'}]` | `regexFilter: fixupRegexFor(b)` |

- **EXCL:** `excludedInitiatorDomains: settings.disabledSites` when the list is non-empty. Omit the key when it is empty.
- **Fixup backends:** every backend that is eligible for `image` or `video` (`isEligible`) and has a non-null `fixupRegexFor`, in `allBackends()` order.
- **Reserved ID ranges:**
  - 1–9 allow/marker
  - 100–199 media redirects
  - 200–299 frame redirects
  - 300–399 navigation
  - 400–439 header fixups
  - 500–999 reserved for future use
- **Application** (M2 `state.js`):
  - Compute `rules`, then `hash = JSON.stringify(rules)`. If it equals `rt.rulesHash`, skip.
  - Otherwise `const old = await api.declarativeNetRequest.getDynamicRules();` then `updateDynamicRules({ removeRuleIds: old.map(r => r.id), addRules: rules })`. This is atomic.
  - Before adding, if `typeof api.declarativeNetRequest.isRegexSupported === 'function'`, check every distinct regexFilter with `{regex, requireCapturing:false}`. Drop any unsupported rule and `diag` it.
  - On a thrown error (for example a bad custom template), retry once without custom-backend-derived rules and record `diag('rules','fallback',err)`.

### 4.6 Backend registry (`lib/backends.js`)

```js
/** @typedef {{ id:string, label:string, operator:string, group:'core'|'relay'|'community'|'archive'|'custom',
 *   kinds:('image'|'video')[], template:string, dnrSafe:boolean, range:boolean, cors:boolean,
 *   exact:boolean, maxBytes:number|null, homepage:string, privacy:string }} Backend */
```
`{url}` is replaced by the canonical imgur URL, **unencoded**. `{enc}` is replaced by `encodeURIComponent(canonical)`. Every built-in uses `{url}`; unencoded forms are verified for all of them [V].

| id | label | group | kinds | template (exact) | dnrSafe | range | cors | exact | maxBytes | evidence |
|---|---|---|---|---|---|---|---|---|---|---|
| `ddg-proxy` | DuckDuckGo image proxy | core | image | `https://proxy.duckduckgo.com/iu/?u={url}` | true | false | false | true | 10485760 | [V] byte-exact; 10,049,617 B OK, 11,229,823 B gives 413; video gives 400 SVG |
| `ddg-ext` | DuckDuckGo image proxy (alt host) | core | image | `https://external-content.duckduckgo.com/iu/?u={url}` | true | false | false | true | 10485760 | [V] |
| `imgup` | imgup.uk relay | relay | image, video | `https://imgup.uk/proxy/?url={url}` | true | false | true | true | null | [V] jpg 146515 B and mp4 255567 B exact, unencoded OK, Range ignored (200), plays in `<video>` in both engines |
| `jiskey` | jiskey.dev media proxy (Misskey, volunteer) | community | image, video | `https://media-proxy.jiskey.dev/?url={url}` | true | true | true | true | null | [V] 206, seek in Edge; PNG wider than 2048 px becomes JPEG; error dummy 256x256 |
| `pari` | pari.network media proxy (volunteer) | community | image, video | `https://resp.pari.network/image.webp?url={url}` | true | true | true | false | null | [V] mp4 exact, 206; stills transcoded to WebP |
| `nekonet` | nekonet media proxy (volunteer) | community | image, video | `https://proxy.nekonet.cyou/image.webp?url={url}` | true | true | true | false | null | [V] same as pari |
| `misskey-online` | misskey.online media proxy (volunteer) | community | image, video | `https://proxy.misskey.online/image.webp?url={url}` | true | false | true | true | null | [V] exact; ~1.7 s cold |
| `wayback` | Internet Archive (archived copies) | archive | image, video | `https://web.archive.org/web/2id_/{url}` | false | true | false | true | null | [V] archived files only; user-clicked button only; `{url}` = `originalMedia` (§4.7.2) |

- Custom relays (`settings.backends.custom`) become Backends with `group:'custom'`, `operator:'custom'`, `dnrSafe` from `validateRelayTemplate`, `range:false`, `cors:false`, `exact:true`, `maxBytes:null`, `homepage: new URL(template).origin`.
- **Eligibility** (`isEligible(b, settings, kind)`) requires all of:
  - `b.kinds.includes(kind)`
  - `b.group !== 'archive'`
  - `!settings.backends.disabled.includes(b.id)`
  - `group==='core' || (group==='relay' && allowRelay) || (group==='community' && allowCommunity) || (group==='custom' && b.enabled)`
- **Chains** (`chainFor(kind, settings)`: ordered, eligible only):
  - image: `[...customs(image), 'ddg-proxy', 'ddg-ext', 'imgup', 'jiskey', 'misskey-online', 'pari', 'nekonet']`
  - video, when `preferSeekable && allowCommunity`: `[...customs(video), 'jiskey', 'pari', 'nekonet', 'imgup', 'misskey-online']`
  - video otherwise: `[...customs(video), 'imgup', 'jiskey', 'pari', 'nekonet', 'misskey-online']`
- **Head** (`selectHead(kind, settings, breakers)`):
  - The first backend in `chainFor(kind)` with `dnrSafe` and `breakers[id]?.state !== 'open'`.
  - If every dnrSafe backend is open, the head is the one with the oldest `openedAt`.
  - If the chain has no dnrSafe backend, the head is null.
- **Breaker views.** Every `breakers` argument passed to `selectHead`/`nextBackend` must carry the **derived** state, built with `breakersView(breakers, now)` from `background/breaker.js`. A stored `'open'` record whose cooldown has elapsed is `'half-open'`, and lib functions only read `.state`.
- **Custom relay gate.** A custom relay can be saved with `enabled:true` only after `ibx:probeRelay` returns `ok` for every kind it declares. This catches a relay on a UK server, which passes imgur's placeholder through and, sitting first in the chain, would break every image. Any other result saves it with `enabled:false` and shows the result inline (§5 M6).
- **Album listing source** (constant in `lib/metadata.js`): `https://imgup.uk/proxy/?url={enc}`, where the URL is `https://imgur.com/a/{id}` or `https://imgur.com/gallery/{id}` [A]. It is allowed only when `allowRelay`.
- **Known-answer probes** (used by M2 health):
  - Image probe: canonical `https://i.imgur.com/J5LVHEL.jpg`.
    - `exact:true` backends must return 200, `content-type` starting `image/`, and body length 12609.
    - `exact:false` backends must return 200 and `image/*`, with a body length >1000 that is not 34641, 2224 or 503.
  - Video probe: canonical `https://i.imgur.com/1VkpwcL.mp4` with header `Range: bytes=0-1023`. Pass on either:
    - 206 with `content-range` ending `/255567`;
    - 200 with `content-type` starting `video/` (then abort the body with `AbortController`).

### 4.7 Shared library APIs (M3). Exact exports.

#### 4.7.1 `lib/api.js`
```js
export const api;                       // = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome (undefined in Node)
export function family();               // 'firefox' if api.runtime.getURL('').startsWith('moz-extension:') else 'chromium'
export function viewerUrl();            // api.runtime.getURL('pages/viewer.html')
export function extOrigin();            // new URL(api.runtime.getURL('')).origin
```

#### 4.7.2 `lib/imgur-url.js`
```js
export const DNR_MARKER_RE, DNR_IMAGE_RE, DNR_VIDEO_RE, DNR_PAGE_RE, DNR_REQUEST_DOMAINS; // §4.5
export const MEDIA_HOSTS = ['i.imgur.com','i.imgur.io','p.imgur.com','p.imgur.io','img.imgur.com','img.imgur.io']; // = every media host DNR_IMAGE_RE/DNR_VIDEO_RE accept
export const PAGE_HOSTS  = ['imgur.com','www.imgur.com','m.imgur.com','imgur.io','www.imgur.io','m.imgur.io'];
export const ID_RE = /^[A-Za-z0-9]{5,7}$/;
export const RESERVED_SINGLE = ['upload','signin','signup','login','register','logout','account','settings','emails',
  'notifications','messages','search','random','rising','trending','about','privacy','rules','tos','apps','blog','jobs',
  'help','contact','store','upgrade','emerald','memegen','vidgif','gallery','discover','removalrequest','oauth2','sitemap'];
export const UNSUPPORTED_FIRST = RESERVED_SINGLE.filter(w => !['search','gallery','trending','rising','discover'].includes(w));
// i.e. login/upload/account pages and imgur's own info pages (about, privacy, rules, …). rimgo has no equivalent;
// forwarding /about or /privacy would show the mirror's OWN page, which is misleading.
export function isImgurHost(hostname);  // MEDIA_HOSTS ∪ PAGE_HOSTS (case-insensitive). False for i.stack.imgur.com, api., s., help., imgur.net, …
export function parseImgurUrl(input);   // → ParsedImgur | null (null if not parseable or host not isImgurHost)
export function directUrl(parsed);      // "Open on imgur.com" link with the ibx=1 marker (lib/net.js addMarker); see below
```
```ts
ParsedImgur = {
  kind: 'still'|'video'|'post'|'listing',
  original: string,              // new URL(input).href
  host: string,                  // lowercase
  id: string|null,               // 5–7 char id (post or media); for stems with suffix, the id without suffix
  stem: string|null,             // still: id + suffix ; video: id
  suffix: ''|'s'|'b'|'t'|'m'|'l'|'h'|'_d',
  ext: string|null,              // lowercase requested ext: jpg|jpeg|png|gif|webp|mp4|webm|gifv
  query: string,                 // still only: first query param incl. '?', else '' (e.g. '?maxwidth=760')
  canonical: string|null,        // still: `https://i.imgur.com/${stem}.jpg${query}` ; video: `https://i.imgur.com/${id}.mp4`
  originalMedia: string|null,    // still: `https://i.imgur.com/${stem}.${ext}` ; video: `https://i.imgur.com/${id}.${ext==='gifv'?'mp4':ext}` (Wayback)
  postHint: 'a'|'gallery'|'media'|'tag'|'sub'|null,
  tag: string|null, sub: string|null,
  path: string,                  // pathname+search of the original (for listing forwarding)
  unsupported: boolean           // listing paths rimgo can't serve (§4.8)
}
```
Classification algorithm. Work on `pathname`. Segments are decoded with `decodeURIComponent` and compared case-sensitively, except where noted.
1. Last segment matches `/^([A-Za-z0-9]{5,8}(?:_d)?)\.(jpe?g|png|gif|webp)$/i` → **still**.
   - stem = group 1. Suffix parsing:
     - if stem ends `_d` → suffix `_d`, id = stem without `_d`;
     - else if length ∈ {6,8} and the last char ∈ `sbtmlh` → suffix = last char, id = stem minus it;
     - else id = stem.
   - query = `''` if there is no search; otherwise the first `&`-separated param of `search`, with `?`.
   - This rule applies on media hosts and page hosts alike, but **only when the path has exactly one segment**.
2. Single segment matches `/^([A-Za-z0-9]{5,7})\.(mp4|webm|gifv)$/i` → **video**.
3. The path is `/{x}` or `/{x}/embed` and `x.toLowerCase()` is in `RESERVED_SINGLE` → **listing**. Many imgur routes (`upload`, `signin`, `about`, `random`, `gallery`, …) are 5–7 characters and would otherwise match `ID_RE` and be read as a media post. imgur.com itself routes these words to its pages, so this matches imgur's own behaviour. (`/gallery/{x}` has two segments and stays a post.)
4. `/a/{x}[/…]` → post `'a'`. `/gallery/{x}[/…]` → post `'gallery'`. `/t/{tag}/{x}` → post `'tag'`. `/r/{sub}/{x}` → post `'sub'`. `/{x}`, `/{x}/embed` or `/download/{x}` → post `'media'`.
   - For every post: `x` → id = the text after the last `-` in `x`. It must match `ID_RE`; otherwise the URL is **listing**.
5. Anything else on an imgur host → **listing**.
   - `unsupported = true` when the first segment (case-insensitive) ∈ `UNSUPPORTED_FIRST`.
   - The same rules apply to MEDIA_HOSTS paths that are not media (for example `i.imgur.com/a/x`), because imgur 302s them to imgur.com [V].

**`directUrl(p)`** builds the "Open on imgur.com (works only with a VPN)" link. The marker must survive imgur's own redirects: `i.imgur.com/{id}.gifv?ibx=1`, requested as a navigation, 302s to `https://imgur.com/{id}` and **drops the query**, so rule 300 would catch the hop and bounce back to the Viewer. Extensionless hops keep it: `i.imgur.com/{id}?ibx=1` → `imgur.com/{id}?ibx=1`, and `m.imgur.com/a/{id}?ibx=1` → `imgur.com/a/{id}?ibx=1` [V, curl with a navigation `Accept`].
| `p.kind` | Result |
|---|---|
| still | `addMarker(p.original)` |
| video, post `media`, post `sub` | `addMarker('https://imgur.com/' + p.id)` |
| post `a` | `addMarker('https://imgur.com/a/' + p.id)` |
| post `gallery`, post `tag` | `addMarker('https://imgur.com/gallery/' + p.id)` |
| listing | `addMarker(p.original)` |

Required parse results (M7 asserts these):
| Input | Result |
|---|---|
| `https://i.imgur.com/z4d4kWk.jpg` | still, id `z4d4kWk`, canonical `https://i.imgur.com/z4d4kWk.jpg` |
| `https://i.imgur.com/J5LVHEL.JPG` | still, ext `jpg`, canonical `…/J5LVHEL.jpg` |
| `https://i.imgur.com/z4d4kWkm.jpg` | still, stem `z4d4kWkm`, id `z4d4kWk`, suffix `m` |
| `https://i.imgur.com/ymFAVs.jpg` | id `ymFAV`, suffix `s` |
| `https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand` | canonical `https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760` |
| `https://imgur.com/z4d4kWk.png` | still, canonical `https://i.imgur.com/z4d4kWk.jpg` |
| `https://i.imgur.io/J5LVHEL.jpg` | still |
| `https://i.imgur.com/1VkpwcL.gifv` | video, canonical `https://i.imgur.com/1VkpwcL.mp4` |
| `https://i.imgur.com/0005Ubj.webm` | video, canonical `…/0005Ubj.mp4` |
| `https://imgur.com/a/0gqRnTf` | post `a`, id `0gqRnTf` |
| `https://imgur.com/gallery/2019-hs-produkt-acquired-license-local-production-of-fn-minimi-croatia-to-replace-rpk-croatian-military-Rg9nY72` | post `gallery`, id `Rg9nY72` |
| `https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw` | post `gallery`, id `GlHuw` |
| `https://imgur.com/t/funny/omERorP` | post `tag`, tag `funny` |
| `https://m.imgur.com/a/bfISLFo` | post `a` |
| `https://i.imgur.com/z4d4kWk` | post `media` |
| `https://imgur.com/user/ThatOtherGirlYouKnow` | listing |
| `https://imgur.com/` | listing, path `/` |
| `https://imgur.com/upload` | listing, unsupported |
| `https://imgur.com/signin`, `https://imgur.com/about`, `https://imgur.com/random` | listing, unsupported |
| `https://imgur.com/gallery`, `https://imgur.com/search?q=cat` | listing, not unsupported |
| `https://imgur.com/upload/abcdefg` | listing, unsupported (`/upload/{x}` is not one of the step-4 shapes) |
| `https://p.imgur.io/J5LVHEL.jpg`, `https://img.imgur.io/J5LVHEL.jpg` | still, canonical `https://i.imgur.com/J5LVHEL.jpg` |
| `https://p.imgur.io/1VkpwcL.mp4` | video |
| `https://i.stack.imgur.com/abc.png`, `https://api.imgur.com/3/image/x`, `https://imgur.net/x.jpg`, `https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg` | `null` |

`directUrl` rows (M7 asserts these): `i.imgur.com/z4d4kWk.jpg` → `https://i.imgur.com/z4d4kWk.jpg?ibx=1`; `i.imgur.com/1VkpwcL.gifv` → `https://imgur.com/1VkpwcL?ibx=1`; `imgur.com/gallery/please-photoshop-away-the-kid-GlHuw` → `https://imgur.com/gallery/GlHuw?ibx=1`; `m.imgur.com/a/bfISLFo` → `https://imgur.com/a/bfISLFo?ibx=1`.

#### 4.7.3 `lib/backends.js`
```js
export const BACKENDS;                                  // frozen array of the 8 built-ins (§4.6), in table order
export function allBackends(settings);                  // [...customs, ...BACKENDS]
export function getBackend(id, settings);               // Backend|null
export function isEligible(backend, settings, kind);
export function chainFor(kind, settings);               // §4.6
export function selectHead(kind, settings, breakers);   // §4.6
export function nextBackend({ kind, settings, tried=[], breakers={}, memoId=null, tooLarge=false }); // Backend|null
//   candidates = chainFor(kind).filter(b => !tried.includes(b.id) && breakers[b.id]?.state !== 'open' && !(tooLarge && b.maxBytes!=null));
//   if memoId is a candidate → return it first; else candidates[0] ?? null
export function buildBackendUrl(backend, canonicalOrOriginal); // replaces {url} (raw) or {enc} (encodeURIComponent)
export function dnrSubstitution(backend, kind);         // null if !dnrSafe; else template with {url} → §4.5 substitution
export function fixupRegexFor(backend);                 // null for archive; '^' + escapeRe(prefixBefore{url|enc}) + ('https://i\\.imgur\\.com/' | 'https%3A%2F%2Fi\\.imgur\\.com%2F')
export function backendForUrl(url, settings);           // Backend whose template prefix matches url, else null
export function wouldBeDnrSafe(template);               // true iff template contains '{url}' (not '{enc}')
```
For example, `fixupRegexFor(ddg-proxy)` returns `^https://proxy\.duckduckgo\.com/iu/\?u=https://i\.imgur\.com/` [V].

#### 4.7.4 `lib/signatures.js`
```js
export const SIG = {
  PLACEHOLDER:   { w:336, h:478, bytes:34641, mime:'image/png',
                   sha256:'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187' },
  REMOVED:       { w:161, h:81, bytes:503, mime:'image/png',
                   sha256:'9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9' },
  DDG_ERROR:     { status:400, mime:'image/svg+xml', bytes:1913, w:260, h:180 }, // Edge: <img> load 260x180; Firefox: error
  DDG_TOO_LARGE: { status:413 },
  MISSKEY_DUMMY: { w:256, h:256, bytes:2224, mime:'image/png' },
  RIMGO_ERROR_PNG: { w:512, h:512 },
  PAGE_BLOCK:    { status:403, bytes:759, mime:'text/html', title:'Content Not Available', marker:'Content not available in your region.' },
  API_BLOCK:     { status:403, bytes:87, mime:'application/json', marker:'Content not available in your region.' },
  OVER_CAPACITY: { status:403, marker:'over capacity' }
};
export const RIMGO_TITLES = { notFound:'Not Found - rimgo', rateLimited:'Rate limited by Imgur - rimgo', error:'Error - rimgo' };
export const CHALLENGE_MARKERS = ["Making sure you're not a bot", 'Making sure you&#39;re not a bot', '/.within.website/',
  'Checking if wolf', '__goaway', 'go-away', '/.bunny-shield/', 'Establishing a secure connection', '/.gandalf/'];
export const SHUTDOWN_MARKER = 'Service has been shutdown';

export function classifyDims(w, h);  // 'placeholder'|'removed'|'ddg-error'|'misskey-dummy'|'rimgo-error'|'ok'
export function isPlaceholderResponse({ status, contentType, contentLength, contentRange, bodyLength }); // boolean (§7.1)
export function classifyMediaResponse({ status, contentType, contentLength, contentRange, bodyLength, redirected, finalUrl },
                                      { kind, foreignPrefixes = [] });
//   → 'ok'|'placeholder'|'removed'|'refused'|'too-large'|'dummy'|'not-media'|'bounced'|'down'
//   rules in order: network error handled by caller ('down'); status 413 → 'too-large'; status 400 & svg → 'refused';
//   redirected && finalUrl && (isImgurHost(new URL(finalUrl).hostname) || foreignPrefixes.some(p => finalUrl.startsWith(p))) → 'bounced';
//   isPlaceholderResponse → 'placeholder';
//   image/png & (bodyLength ?? contentLength) 503 → 'removed'; image/png & (bodyLength ?? contentLength) 2224 → 'dummy'; status>=500||status===429 → 'down';
//   content-type text/html or application/json → 'not-media'; kind image & image/* → 'ok'; kind video & (video/* || 206 non-png) → 'ok'; else 'not-media'
//   foreignPrefixes = the template prefixes (text before {url}/{enc}) of every known backend except the one under test.
//   Why: the SW follows redirects, and a backend that bounces to i.imgur.com has that hop caught by the extension's own
//   rule 100. Firefox then lands on the image head, so the final URL is another backend's; Edge fails the fetch ('down').
//   Either way the bouncing backend must not be credited as 'ok'.
export function classifyCanary({ status, contentType, bodyLength, bodyText });  // 'blocked'|'clear'|'vpn-blocked'|'unknown' (§7.1)
export function classifyRimgoHome({ status, contentType, bodyText });           // 'ok'|'gated'|'degraded'|'down' (§4.8)
```

#### 4.7.5 `lib/settings.js`
```js
export const SETTINGS_VERSION = 1;
export const DEFAULT_SETTINGS;                 // §4.1.1 (deep-frozen)
export function migrate(raw);                  // → valid settings: fill defaults, drop unknown keys, coerce invalid to default
export function validateSettings(s);           // → { ok:boolean, errors:[{path, msg}] }
export async function getSettings();           // storage.sync 'settings' → migrate(); never throws (defaults on error)
export async function saveSettings(patch);     // deep-merge (arrays replaced) into current, validate, size-check (§4.1.1), write; throws Error(msg) on invalid or too large; returns new settings
export function onSettingsChanged(cb);         // storage.onChanged ('sync','settings') → cb(newSettings); returns unsubscribe
export async function getPause();              // storage.local 'pause'.until → number (0 if absent or invalid); never throws
export async function setPause(until);         // until ∈ {0, -1} or an integer epoch ms in (now, now + 7 d]; writes storage.local 'pause'; throws on invalid
export function onPauseChanged(cb);            // storage.onChanged ('local','pause') → cb(until); returns unsubscribe
export function validateRelayTemplate(t);      // → { ok, dnrSafe, error? }
export function validateProxyConfig(cfg, family); // → { ok, error? }
export function normalizeSite(input);          // 'https://www.Reddit.com/r/x' | 'www.reddit.com' → 'reddit.com'; invalid or > 100 chars → null
export function isSiteDisabled(hostname, disabledSites); // exact or subdomain match
export function effectiveSiteKey(hostname);    // hostname minus leading 'www.' (lowercase)
```
- **`validateRelayTemplate`** is ok iff:
  - the template is a string of 12–300 characters;
  - it starts with `https://`;
  - it contains exactly one of `{url}` / `{enc}`, exactly once;
  - it contains no `\`, `#`, whitespace or `"`;
  - `new URL(t.replace(/\{url\}|\{enc\}/, 'https%3A%2F%2Fi.imgur.com%2Fx.jpg'))` parses;
  - the host is not an IP literal or `localhost`.

  `dnrSafe = t.includes('{url}')`.
- **`validateProxyConfig`:**
  - `scheme ∈ {http, https, socks5, socks4}`;
  - `host` matches HOST_OK `/^(?:[A-Za-z0-9-]{1,63}\.)*[A-Za-z0-9-]{1,63}$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9A-Fa-f:]+\]$/`;
  - `port` is an integer from 1 to 65535;
  - on Chromium, `socks5` and `socks4` with `hasAuth` are rejected with "Chrome/Edge cannot log in to SOCKS proxies".

#### 4.7.6 `lib/metadata.js`
```js
export const ORACLE_URL = id => `https://i.imgur.com/${id}.gifv`;   // fetched via internalFetch (adds ibx=1)
export const ALBUM_LISTING_URL = (hint, id) => `https://imgup.uk/proxy/?url=${encodeURIComponent(`https://imgur.com/${hint==='a'?'a':'gallery'}/${id}`)}`;
export function parseGifvHtml(html, id);       // → MediaInfo (status 'single')
export async function fetchMediaInfo(id, { force=false } = {}); // → MediaInfo (cached §4.1.2); timeout 6 s
export function parseImgupAlbumHtml(html, albumId); // → { items: AlbumItem[], shape:'list'|'self-only'|'empty' }
export async function fetchAlbumItems(id, hint, settings); // → { ok:true, items, source:'imgup' } | { ok:false, reason:'relay-disabled'|'self-only'|'not-found'|'error' }
```
```ts
MediaInfo = { status:'single', id, kind:'still'|'animated'|'video', ext:string, title:string|null,
              width:number|null, height:number|null, size:number|null, poster:string|null }
          | { status:'not-single', id }        // .gifv answered 3xx (album id, gallery-album id, or dead id) [V]
          | { status:'error', id, error:string }
AlbumItem = { id:string, stem:string, ext:string }  // ext lowercase as listed by imgup
```
- **`fetchMediaInfo`:** `internalFetch(ORACLE_URL(id), { redirect:'manual' })`.
  - A response with `type === 'opaqueredirect'`, or a status from 300 to 399, gives `not-single` [V].
  - 200 gives `parseGifvHtml`.
  - Anything else gives `error`.
- **`parseGifvHtml` rules.** These were verified against today's pages for z4d4kWk, 1VkpwcL and X4HOGfd [A].
  - `size` = `/window\.image_size\s*=\s*'(\d+)'/`. `width` and `height` use the same pattern with `image_width` and `image_height`.
  - `title` = `/<title>([^<]*)<\/title>/`. Decode `&amp; &lt; &gt; &quot; &#39;` and trim. The result is null if it is empty or equals `Imgur`.
  - `kind`:
    - `/var\s+videoItem\s*=/` absent → `'still'`, with `ext` taken from `new RegExp('<img src="//i\\.imgur\\.com/' + id + '\\.([a-z0-9]{3,4})"')` (default `'jpg'`). The regex is anchored to the id because every `.gifv` page also contains `<img src="//i.imgur.com/favicon.ico">`, which a generic `[A-Za-z0-9]{5,7}` pattern matches (`favicon` is 7 characters) [V: present in the z4d4kWk, X4HOGfd and 1VkpwcL pages]. `id` is `ID_RE`-validated, so it needs no escaping.
    - Present together with `/<meta property="og:video"/` → `'video'`, ext `'mp4'`. This is a native upload, and `.gif` of it is a still JPEG [V].
    - Present without og:video → `'animated'`, ext `'gif'`. This is GIF-origin; `size` is the GIF size.
    - Do **not** use `prefer_video` [A].
  - `poster` = `https://i.imgur.com/${id}h.jpg` for `animated` and `video`, otherwise null.
  - Examples: z4d4kWk is still/jpg/683x1024/146515/"Eyes of Sauron". 1VkpwcL is video/854x854/255567/"Arrows colliding [OC]". X4HOGfd is animated/720x404/3019111/title null. 0XP5I4z is animated/500x251/483093/"MHW" [V].
  - **Legacy 5-character IDs are shared by images and albums.** `GlHuw.gifv` answers 200 for an unrelated animated GIF (172x216, 48538 B, Italian title), while `imgur.com/gallery/GlHuw` is an 18-image album [V]. The oracle therefore says nothing about a 5-character **gallery/tag/sub** post; the Viewer skips it for those (§5 M5).
- **`parseImgupAlbumHtml`:**
  - Collect, in document order, all matches of `/i\.imgur\.com%2F([A-Za-z0-9]{5,8})\.([a-z0-9]{3,4})/g`. Dedupe by stem.
  - Drop a stem of length 6 or 8 whose last char ∈ `sbtmlh` when `stem.slice(0,-1)` is also present (posters).
  - Set `id = stem` for 5- and 7-char stems.
  - `shape`:
    - `'empty'` if there are no items;
    - `'self-only'` if there is exactly one item and its id === albumId. This is ambiguous: it is either a single-item post or imgup's fallback for a nonexistent album [A];
    - otherwise `'list'`.
  - Fixtures: `a/0gqRnTf` gives 5 PNGs `QThGni8, DaSNSiR, xis0QGP, yDw3aCY, BySYiG9` in that order. `gallery/1LklDUr` gives 7 items, ending `r8KqkG2.gif`. `gallery/0XP5I4z` gives `[0XP5I4z.gif]`. `gallery/GlHuw` gives 18 JPEGs, first `jSMXcyr`, last `TOlmafl`, shape `list` [V]. `a/zzzzzzz` gives `[zzzzzzz.jpg]`, shape `self-only`.
- **`fetchAlbumItems`:**
  - Returns `relay-disabled` if `!allowRelay`.
  - Otherwise it uses a cache, then a plain `fetchWithTimeout`, because this is not an imgur host, with a 10 s timeout.
  - `shape 'empty'` → `not-found`. `'self-only'` → `self-only`: either a single-item post or imgup's shell for a nonexistent album, and the Viewer decides with the oracle (§5 M5).

#### 4.7.7 `lib/rimgo.js`
```js
export const RIMGO_LIST_URL = 'https://rimgo.codeberg.page/api.json';
export const SAFE_PATH_RE = /^\/(?!\/)[A-Za-z0-9_.~%\/-]*$/; // every #ibxnext entry must match (the M4 helper keeps a literal copy)
export function rimgoPaths(parsed);            // → string[] ordered candidate paths (§4.8); every segment encodeURIComponent-ed
export function forwardUrl(origin, paths);     // origin + paths[0] + (paths.length>1 ? '#ibxnext=' + encodeURIComponent(paths.slice(1).join(',')) : '')
export async function loadBundledInstances();  // fetch(api.runtime.getURL('data/rimgo-instances.json')).json()
export async function listInstances(settings); // RimgoInstance[] ordered (§4.8)
export async function checkInstance(origin, { timeoutMs = 6000, force = false } = {}); // → { state, ms } (cached 10 min)
export async function pickInstance(settings, { exclude = [] } = {}); // → { origin, switchedFrom:string|null } | null ; budget ≤ 6 s
export async function refreshRemoteList();     // fetch RIMGO_LIST_URL, validate, store rimgoRemote; never throws
export async function reportRimgo(origin, ok, reason); // update rimgoHealth
```
`RimgoInstance = { origin, country:string|null, provider:string|null, dataCollected:boolean|null, source:'bundled'|'remote'|'custom', verified:string|null }`.

#### 4.7.8 `lib/net.js`
```js
export function isImgurUrl(url);                         // host matches /(^|\.)imgur\.(com|io)$/i
export function addMarker(url);                          // imgur URLs only: append ibx=1 (keeps existing query)
export async function fetchWithTimeout(url, init = {}, ms = 8000); // AbortController; also aborts when init.signal aborts; rejects Error('timeout')
export async function internalFetch(url, init = {}, ms = 8000);    // addMarker + { credentials:'omit', cache:'no-store', referrerPolicy:'no-referrer', ...init }
export function bytesToBase64(u8);                       // chunked String.fromCharCode (0x8000) + btoa
export async function sha256Hex(arrayBuffer);            // crypto.subtle
```

#### 4.7.9 `lib/messages.js`
```js
export const MSG = { RESOLVE:'ibx:resolve', FETCH_MEDIA:'ibx:fetchMedia', REPORT:'ibx:report', GET_STATE:'ibx:getState',
                     RECHECK:'ibx:recheck', PROXY_TEST:'ibx:proxyTest', PROBE_RELAY:'ibx:probeRelay',
                     DEBUG_SET_CANARY:'ibx:debugSetCanary' };
export const EMBED_SIZE = 'ibx:embedSize';
export async function send(type, payload = {}, timeoutMs = 15000); // api.runtime.sendMessage({type,...payload}); rejects on timeout/undefined response
```

#### 4.7.10 `lib/diag.js`
```js
export async function diag(kind, msg, data);  // append to storage.local 'diag' (ring 200); swallow errors; strip non-imgur URLs from data
export async function readDiag();             // → array
export async function clearDiag();
```

#### 4.7.11 `lib/secrets.js`
```js
export async function loadRememberedCreds();   // IndexedDB §4.1.2a → { username, password } | null; never throws
export async function saveRememberedCreds(c);  // put; throws Error on IndexedDB failure (Options shows it)
export async function clearRememberedCreds();  // delete; never throws
```
`indexedDB` is touched only inside these functions, never at module top level, so the module still imports in Node. Callers: Options (save when "Remember" is ticked, clear when it is unticked, on "Forget password" and on Reset all settings) and the SW (`onStartup` copies the record into `storage.session.proxyCreds`).

### 4.8 rimgo: bundled list, ordering, path mapping, health

**`src/data/rimgo-instances.json`** (M3). The bundled order is: non-data-collecting first, then by Edge-verified quality. All 9 loaded album, gallery, user and tag pages in real Edge today [V]. Data-collection notes are from `api.json` today [A].
```json
[
  {"origin":"https://r.opnxng.com","country":"DE","provider":"Datalix","dataCollected":false,"verified":"2026-10-16"},
  {"origin":"https://imgur.artemislena.eu","country":"DE","provider":"Vodafone Deutschland","dataCollected":false,"verified":"2026-10-16"},
  {"origin":"https://rimgo.bloat.cat","country":"DE","provider":"Datalix","dataCollected":false,"verified":"2026-10-16"},
  {"origin":"https://anaimg.starbeamrainbowlabs.com","country":"FR","provider":"OVH","dataCollected":false,"verified":"2026-10-16"},
  {"origin":"https://ri.nadeko.net","country":"CL","provider":"Movistar","dataCollected":false,"verified":"2026-10-16"},
  {"origin":"https://rimgo.4o1x5.dev","country":"HU","provider":"Telekom","dataCollected":true,"verified":"2026-10-16"},
  {"origin":"https://rimgo.catsarch.com","country":"US","provider":"OVH","dataCollected":true,"verified":"2026-10-16"},
  {"origin":"https://ri.bcow.xyz","country":"CA","provider":"BunnyCDN","dataCollected":true,"verified":"2026-10-16"},
  {"origin":"https://rimgo.canine.tools","country":"US","provider":"OVH","dataCollected":true,"verified":"2026-10-16"}
]
```

**Remote list.** `api.json` has the shape `{clearnet:[{domain,url,country,provider,note}], …}`. Keep an entry iff all of these hold:
- `url` parses;
- the protocol is `https:`;
- there is no path beyond `/`;
- the host is not an IP or `localhost`.

Then `dataCollected = /Data collected/.test(note) && !/Data not collected/.test(note)`.
- Skip known-dead or known-throttled hosts: `rimgo.hostux.net, imgur.nerdvpn.de, rimgo.pussthecat.org, rimgo.privacyredirect.com, rimgo.reallyaweso.me, rmgur.com, imgur.fsky.io, rimgo.darkness.services, rg.kuuro.net, rimgo.proxik.cloud, rimgo.ducks.party, rimgo.wuemeli.com, rimgo.manerakai.com` [V].
- Refresh weekly (alarm `ibx-rimgo-list`) and on install.

**`listInstances` order:**
1. `settings.pages.instance`.
2. `customInstances`.
3. Bundled entries.
4. Remote entries not already present.
5. If `preferNoDataCollection`, drop `dataCollected === true` entries, except the preferred instance and custom ones.

Deduplicate by origin.

**`checkInstance(origin)`:** `GET origin + '/'` with `credentials:'omit'` and a timeout, using the browser's own UA (**never change the UA**). The result is `classifyRimgoHome`, with rules applied in order:
1. Network error, timeout or status ≥ 500 → `down`.
2. Body includes `SHUTDOWN_MARKER` → `down`.
3. `<title>` equal to `RIMGO_TITLES.rateLimited` or `RIMGO_TITLES.error` → `degraded`.
4. Any `CHALLENGE_MARKERS` present, whatever the status (Anubis 200/429, go-away 418, BunnyShield 403) → `gated`. The instance is up; the user passes the check in a top-level visit.
5. Status 200 and (`<title>` trimmed equals `rimgo`, or the body includes `rimgo`) → `ok`. Live instances answer 200 with `<title>rimgo` [V: r.opnxng.com, imgur.artemislena.eu].
6. Anything else → `down`. This covers any 4xx without a challenge marker, such as the dead `rimgo.darkness.services`, which answers 404 `text/plain` with 19 B (`404 page not found`) [V], and parked or unrelated pages.

**`pickInstance`:**
1. Start with `storage.session.rimgoActive`, or else `settings.pages.instance`.
2. If its cached or fresh state is `ok` or `gated` (or the check times out after it previously succeeded), return it.
3. If `!autoSwitch`, return it anyway.
4. Otherwise check the next 3 candidates from `listInstances()` **in parallel**, and return the first in list order that is `ok` or `gated`.
5. Store it as `rimgoActive`.

The total budget is 6 s. Return null if nothing is up.

**Path mapping (`rimgoPaths`):** the ID is always extracted by us; never pass slugs. rimgo keeps the last 7 characters, which breaks 5-char IDs [V].
| Parsed | Candidates (in order) |
|---|---|
| post `a` | `/a/{id}`, `/gallery/{id}`, `/{id}` |
| post `gallery` | `/gallery/{id}`, `/a/{id}`, `/{id}` (`/gallery` returns 404 for albums never shared to the gallery [V]) |
| post `media` | `/{id}`, `/gallery/{id}`, `/a/{id}` |
| post `tag` | `/t/{tag}/{id}`, `/gallery/{id}`, `/a/{id}` |
| post `sub` | `/r/{sub}/{id}`, `/{id}`, `/a/{id}` |
| still | `/{stem}.{ext}` (lowercased) |
| video | `/{id}.mp4` |
| listing `/user/{n}/posts` | `/user/{n}` |
| listing `/hot*`, `/new*`, `/top*`, `/gallery`, `/rising`, `/discover` | `/trending` |
| listing `/search/{anything}?q=X` | `/search?q=X` |
| listing `/r/{sub}` | `/t/{sub}` |
| listing `/gallery/{id}/comment/{cid}` | treated as post `gallery` (the comment is dropped) |
| any other listing | the same `path` (pathname + search) |

### 4.9 Test hooks (DOM contract between M5/M6 and M7)
These ids and data attributes are part of the contract. M7's E2E cases select **only** these, so M5 and M6 must emit them exactly; any other markup is free.

**Viewer** (`pages/viewer.html`):
| Hook | Meaning |
|---|---|
| `document.body.dataset.state` | One of `loading`, `image`, `video`, `album`, `forwarding`, `no-video`, `removed`, `error`, `link-card`, `unsupported`, `no-mirror`. Set before any network call and updated on every transition |
| `document.body.dataset.backend` | id of the backend serving the main media in the `image`/`video` states (`''` otherwise) |
| `#ibx-media` | the main `<img>` or `<video>` in the `image`/`video` states |
| `#ibx-album` with `data-count` | album container; `data-count` = number of listed items |
| `#ibx-album .ibx-item` | one per listed item, each holding an `<img>` or `<video>` once rendered; unrendered items keep `min-height: 200px` |
| `#ibx-play-gif`, `#ibx-retry`, `#ibx-open-full` | Play-as-GIF button (no-video panel), Retry button (error state), embed footer link |

**Popup** (`pages/popup.html`): `#ibx-pill` with `data-effective` = the effective state (`ownproxy` failed → `active`); `#ibx-grant` (permission banner button); `#ibx-recheck`.

**Options** (`pages/options.html`): `#proxy-scheme`, `#proxy-host`, `#proxy-port`, `#proxy-user`, `#proxy-pass`, `#proxy-remember`, `#proxy-grant` (requests `webRequest` + `webRequestAuthProvider`, and `proxy` on Firefox, as its first statement), `#proxy-test`, `#proxy-save`, and `#proxy-result` whose `data-result` is the last `ProxyTestResult.result`.

**Onboarding** (`pages/onboarding.html`): `#ibx-onb-verdict` with `data-verdict` = the canary verdict.

---

## 5. Module specs

### M1. Packaging & build
**Owns:** `package.json`, `.gitignore`, `README.md`, `scripts/build.mjs`, `scripts/make-icons.mjs`, `src/manifest.base.json`, `src/manifest.chromium.json`, `src/manifest.firefox.json`, `src/icons/*`.

**`package.json`:**
```json
{
  "name": "imgur-unblock-uk", "version": "1.0.0", "private": true, "type": "module",
  "engines": { "node": ">=24" },
  "scripts": {
    "build": "node scripts/build.mjs",
    "icons": "node scripts/make-icons.mjs",
    "test": "node --test \"test/unit/**/*.test.mjs\"",
    "lint": "node scripts/build.mjs && web-ext lint --source-dir dist/firefox",
    "browsers": "npx @puppeteer/browsers install firefox@stable --path .cache/browsers",
    "e2e:edge": "node scripts/build.mjs && node test/e2e/run.mjs --browser=edge",
    "e2e:firefox": "node scripts/build.mjs && node test/e2e/run.mjs --browser=firefox",
    "package": "node scripts/build.mjs && web-ext build -s dist/firefox -a dist/artifacts -n imgur-unblock-firefox-{version}.zip --overwrite-dest && web-ext build -s dist/chromium -a dist/artifacts -n imgur-unblock-chromium-{version}.zip --overwrite-dest"
  },
  "devDependencies": { "puppeteer-core": "25.14.0", "web-ext": "10.8.0", "@puppeteer/browsers": "3.2.5" }
}
```

**`scripts/build.mjs`** (Node built-ins only):
1. `rm -rf dist/chromium dist/firefox`.
2. For each of `chromium` and `firefox`, `fs.cpSync('src', 'dist/<b>', {recursive:true, filter})`, excluding `manifest.*.json`.
3. Write `dist/<b>/manifest.json` = `deepMerge(base, overlay)`, with arrays replaced, objects merged and `version` set from package.json.
4. Validate that every path referenced in the manifest exists in `dist/<b>`; exit 1 otherwise.
5. Print a summary.

It supports `--browser=chromium|firefox` to build one. There is no minification and no transformation.

**Manifests** (exact content; the merge result must equal these):

`src/manifest.base.json`
```json
{
  "manifest_version": 3,
  "name": "Imgur Unblock (UK)",
  "short_name": "Imgur Unblock",
  "version": "0.0.0",
  "description": "Shows imgur images, videos and albums in the UK by routing them through DuckDuckGo's image proxy, imgup.uk and rimgo mirrors.",
  "permissions": ["declarativeNetRequestWithHostAccess", "storage", "alarms"],
  "host_permissions": ["<all_urls>"],
  "content_scripts": [ { "matches": ["<all_urls>"], "js": ["content/content.js"], "run_at": "document_start", "all_frames": true, "match_about_blank": true } ],
  "web_accessible_resources": [ { "resources": ["pages/viewer.html"], "matches": ["<all_urls>"] } ],
  "action": { "default_popup": "pages/popup.html", "default_title": "Imgur Unblock",
              "default_icon": { "16": "icons/active-16.png", "32": "icons/active-32.png" } },
  "options_ui": { "page": "pages/options.html", "open_in_tab": true },
  "icons": { "16": "icons/active-16.png", "32": "icons/active-32.png", "48": "icons/active-48.png", "128": "icons/active-128.png" }
}
```
`src/manifest.chromium.json`
```json
{
  "minimum_chrome_version": "121",
  "permissions": ["declarativeNetRequestWithHostAccess", "storage", "alarms", "proxy"],
  "optional_permissions": ["webRequest", "webRequestAuthProvider"],
  "background": { "service_worker": "background/index.js", "type": "module" }
}
```
`src/manifest.firefox.json`
```json
{
  "optional_permissions": ["proxy", "webRequest", "webRequestAuthProvider"],
  "background": { "scripts": ["background/index.js"], "type": "module" },
  "browser_specific_settings": { "gecko": {
    "id": "imgur-unblock-uk@extension.local",
    "strict_min_version": "142.0",
    "data_collection_permissions": { "required": ["browsingActivity"] } } }
}
```
- `browsingActivity` is accepted. `web-ext lint` on this Firefox manifest (with `"type":"module"`) reports 0 errors and 0 warnings, a separate lint run with `match_about_blank` added also reports 0 warnings, and Firefox 158 lists `browsingActivity` in `permissions.getAll().data_collection` [V]. Do **not** use `"none"`: imgur URLs are sent to third parties.
- `match_about_blank` lets the content script run in `about:blank` and `srcdoc` frames, which ad and preview widgets use. DNR already redirects their requests; this adds recovery and embed replacement there. Such frames inherit the parent's origin, so the content script takes its site from `self.origin` when `location.hostname` is empty (§5 M4).
- **Icons:** `make-icons.mjs` writes 8 PNGs using `node:zlib` and a hand-written CRC32 (no dependencies).
  - Design: a rounded square with a simple white glyph (an open frame plus an arrow).
  - Active background `#2563eb`; idle background `#9ca3af`.
  - Do **not** reproduce imgur's logo or colours.
- **`README.md`** covers:
  - what the extension does;
  - installation (Edge/Chrome: `npm run build`, then "Load unpacked" `dist/chromium`; Firefox: `npx web-ext run -s dist/firefox` for development, or `web-ext sign --channel=unlisted` for a permanent install);
  - "What's sent where" (privacy);
  - limitations (§9);
  - how to self-host `misskey-dev/media-proxy` (AGPL-3.0) on a non-UK VPS and add it as a custom relay;
  - troubleshooting.
- **`.gitignore`:** `node_modules/`, `dist/`, `.cache/`, `*.zip`, `test/e2e/.profiles/`.

**Acceptance:**
- `npm run build` produces both `dist/` trees, and the manifests equal the merge above.
- `npx web-ext lint --source-dir dist/firefox` reports 0 errors.
- Edge loads `dist/chromium` unpacked with no manifest errors.

### M2. Background (`src/background/*`)
**Responsibilities:** state machine, DNR rules, canary, health and breakers, resolve, blob media fetch, tab stats and badge, message router, own-proxy controller, alarms.

**`index.js`.** It is the entry for both the SW and the Firefox event page. It must register **all listeners synchronously at top level**, with no top-level `await` before registration.
- **`runtime.onInstalled({reason})`:**
  - `migrate` settings and write defaults if they are absent;
  - `applyState('install')` (which calls `ensureAlarms`);
  - `runCanary('install')`;
  - `refreshRemoteList()`;
  - if `reason === 'install'`, `api.tabs.create({ url: api.runtime.getURL('pages/onboarding.html') })`.
- **`runtime.onStartup`:**
  - if `getPause()` is -1, `setPause(0)` (the "until restart" pause has ended);
  - `loadRememberedCreds()` (§4.7.11) → if non-null, write `storage.session.proxyCreds`;
  - `applyState('startup')` (which calls `ensureAlarms`);
  - `runCanary('startup')`;
  - if the mode is `ownproxy`, `primeProxyAuth()`.
- **`alarms.onAlarm`:**

  | Alarm | Schedule | Action |
  |---|---|---|
  | `ibx-canary` | `periodInMinutes: 30` | `runCanary('alarm')` |
  | `ibx-canary-confirm` | one-shot, `delayInMinutes: 0.5` | `runCanary('confirm')` |
  | `ibx-health` | `periodInMinutes: 5` | `runHealthTick()` (half-open probes) |
  | `ibx-rimgo-list` | `periodInMinutes: 10080` | `refreshRemoteList()` |
  | `ibx-unpause` | `when: pause.until` | `setPause(0)`; the `local.pause` change listener then runs `applyState('pause')` |

- **`ensureAlarms(pausedUntil)`** (in `state.js`). Alarms are not durable. Chrome documents that they "may be cleared upon browser restart". Firefox keeps them in memory only, so they are lost on restart and on add-on disable [U: a temporary add-on cannot survive a restart, so this was not tested]. Edge 155 reports `persistAcrossSessions:true` [V], but older Chromium and Firefox give no such guarantee. Without this function, a 1-hour pause that spans a restart would never end, and the canary, health and list alarms would stop after the first restart.
  - For each periodic alarm (`ibx-canary` 30, `ibx-health` 5, `ibx-rimgo-list` 10080): `if (!(await api.alarms.get(name))) api.alarms.create(name, { periodInMinutes })`. Never re-create an existing periodic alarm, because that resets its schedule.
  - If `pausedUntil > Date.now()`, create `ibx-unpause` with `{ when: pausedUntil }`; otherwise clear it.
  - It is called from `applyState` (after loading settings and the pause), and once at top level as `ready.then(async () => ensureAlarms(await getPause()))`. Through `applyState` it therefore also runs on install and startup.
- **Other listeners:**
  - `storage.onChanged`: a `sync.settings` change → `applyState('settings')`; a `local.pause` change → `applyState('pause')`.
  - `runtime.onMessage` → `messages.js`, using exactly the plain-function listener shape in §4.0. **Never an `async` listener.**
  - `tabs.onUpdated` and `tabs.onRemoved` → `tabs.js` (see there; no storage writes for tabs without stats).
  - `permissions.onAdded` / `onRemoved` → `ownproxy.onPermissionsChanged()` + `applyState('permissions')`.
  - `ownproxy.registerTopLevelListeners()`, called at top level.
- **Readiness:** a module-level `const ready = loadRuntimeFromSession();`, which loads `rt`, `breakers`, `urlMemo` and `tabs` into memory. Every handler awaits `ready` before doing anything else; in the message listener that happens inside the inner async IIFE (§4.0).

**`state.js`** imports `computeEffective` and `buildRules` from `rules.js`:
```js
// rules.js: export function computeEffective(settings, rt, pausedUntil, now = Date.now()) // pure; pausedUntil = getPause()
//  'off'      if settings.mode === 'off'
//  'paused'   if pausedUntil === -1 || pausedUntil > now      (-1 is reset to 0 by onStartup)
//  'ownproxy' if settings.mode === 'ownproxy' && rt.proxy.status !== 'failed'
//  'active'   if settings.mode === 'always' || settings.mode === 'ownproxy' /* proxy failed → relay fallback */
//  'standby'  if settings.mode === 'auto' && rt.canary.verdict === 'clear' && rt.canary.streak >= 2
//  'active'   otherwise
export async function applyState(reason)  // serialized (promise queue) + 250 ms debounce
```
`applyState` steps:
1. Load settings, `rt` and `pausedUntil = await getPause()`.
2. `ensureAlarms(pausedUntil)`.
3. Compute `effective`.
4. Compute heads with `selectHead(kind, settings, breakersView(breakers, now))`.
5. `buildRules({ effective, settings, heads, viewerUrl: viewerUrl() })` and apply (§4.5).
6. Own proxy: `ownproxy.apply(settings, effective)`.
7. Write `csConfig`: `{ v:1, effective, mode, disabledSites, rimgoOrigins: (await listInstances(settings)).map(i=>i.origin).slice(0,40), backendPrefixes, replaceEmbeds: settings.embeds.replace, updatedAt }`. `backendPrefixes` = the template prefix of every backend in `allBackends(settings)` that `isEligible` for `image` or `video`.
8. Set the global icon: `active` icons when effective ∈ {active, ownproxy}, `idle` otherwise. Use `api.action.setIcon({ path: { 16:'/icons/active-16.png', 32:'/icons/active-32.png' } })`.
9. Save `rt`.
10. If the effective state changed, `diag`.

**`rules.js`** (pure; imports only from lib; no `api` use):
```js
export function computeEffective(settings, rt, pausedUntil, now = Date.now()) // as specified under state.js above
export function buildRules({ effective, settings, heads /* {image:Backend|null, video:Backend|null} */, viewerUrl }) // → Rule[] exactly per §4.5
```

**`breaker.js`** (pure; imports nothing that touches `api`; unit-tested by M7). It holds the whole breaker state machine, so that `health.js` only does I/O:
```js
export const BREAKER = { windowMs: 300000, threshold: 3, baseCooldownMs: 120000, maxCooldownMs: 21600000 };
export function breakerState(rec, now);          // rec undefined → 'closed'; rec.state 'open' && now - rec.openedAt >= rec.cooldownMs → 'half-open'; else rec.state
export function applyOutcome(rec, outcome, now, detail); // → new record (never mutates). Rules:
//   'neutral' → rec unchanged
//   'ok'      → { state:'closed', fails:[], openedAt:0, cooldownMs: BREAKER.baseCooldownMs, lastOkAt: now, ... }
//   'fail' when breakerState is 'half-open' → re-open: openedAt = now, cooldownMs = min(2 × cooldownMs, maxCooldownMs)
//   'fail' when 'closed' → fails = [...fails within windowMs of now, now]; ≥ threshold → open with the current cooldownMs (base after any 'ok')
//   'fail' when 'open' → only lastFailAt/lastError change
//   every 'fail' sets lastFailAt = now and lastError = detail
export function outcomeFor(classification, kind); // 'ok' → 'ok'; 'down'|'placeholder'|'dummy'|'not-media'|'bounced' → 'fail';
//   'refused' → kind === 'image' ? 'fail' : 'neutral'; 'removed'|'too-large' → 'neutral'
export function breakersView(breakers, now);      // → { [id]: { ...rec, state: breakerState(rec, now) } } (what lib/backends.js reads)
```
`refused` (DDG's 400 SVG) counts as a failure for images because every image request goes out as the canonical `https://i.imgur.com/{stem}.jpg`, which a healthy DDG never refuses. Treating it as neutral would mean a DDG-wide refusal never opens the breaker, and every image would take two or three extra hops.

**`canary.js`:**
```js
export async function runCanary(reason) // → verdict
```
- **Debounce** uses the in-memory `lastProbeAt`, which is the time of the last *real* probe. `ibx:debugSetCanary` does not change it.
  - Skip if `now - lastProbeAt < 60 s`, unless `reason ∈ {'user','install','proxy','startup','confirm'}`. `'confirm'` must be exempt: `ibx-canary-confirm` fires 30 s after a probe, so under the 60 s rule it would always be skipped, and standby would wait for the next 30-minute alarm.
  - When `reason === 'placeholder'` and the effective state is `standby`, the probe is exempt from the 60 s rule but limited to once per 15 s. A wrong standby verdict must correct itself quickly.
- Request: `internalFetch('https://i.imgur.com/J5LVHEL.jpg?t=' + Date.now(), {}, 10000)` (the marker is added). Read the body as an ArrayBuffer; for HTML/JSON also read it as text.
- The verdict is `classifyCanary`.
- Update `rt.canary`: `streak` is incremented when the verdict is unchanged, and reset to 1 otherwise.
- If the verdict is `clear` while effective is `active` and the streak is 1, schedule `ibx-canary-confirm`.
- In own-proxy mode:
  - `clear` → `rt.proxy.status = 'ok'`;
  - `blocked`, `vpn-blocked`, a network error or a timeout → `'failed'`, with detail.
- Call `applyState('canary')` if anything changed.

**`health.js`:**
```js
export async function recordOutcome(backendId, outcome /* 'ok'|'fail'|'neutral' */, detail) // breaker.applyOutcome + persist + head-change check
export async function fetchAndClassify(backend, canonical, kind, { settings, needBody = false, maxBytes = 65536, timeoutMs = 8000 } = {});
//   → { classification, status?, contentType?, bytes?:Uint8Array }   (the only way M2 fetches a backend)
export async function probeBackend(backend, kind, { force = false } = {}) // known-answer probe §4.6 → 'ok'|'placeholder'|'bounced'|'fail'; budgets unless force
export async function runHealthTick()             // for each half-open eligible backend: probeBackend (budget)
```
- **Breaker:** the state machine is `breaker.js` (above). Open after 3 `fail`s within 5 min. `cooldownMs` starts at 120000 and doubles on each re-open, up to 21600000. `ok` closes the breaker, clears fails and resets `cooldownMs`. In half-open, the next outcome or probe decides. `neutral` does not count.
- **`fetchAndClassify`.** It is shared by verification (`resolve.js`), probes and `media.js`.
  - Request: `fetchWithTimeout(buildBackendUrl(backend, canonical), { credentials:'omit', referrerPolicy:'no-referrer', signal, headers: kind === 'video' ? { Range:'bytes=0-1023' } : {} }, timeoutMs)`. Redirects are followed.
  - Body: read it only when `needBody` is set (up to `maxBytes`), or when it is small and the classification needs it (`content-length` < 64 KB, or an unknown length with `image/png` or `svg`). Otherwise abort through the `AbortController` as soon as the headers arrive, so a verification never downloads a whole video or large image. imgup ignores `Range` and answers 200 with the full file, which makes the abort essential.
  - Classification: `classifyMediaResponse({ …headers, bodyLength, redirected: res.redirected, finalUrl: res.url }, { kind, foreignPrefixes })`. `foreignPrefixes` holds the template prefixes of every other backend in `allBackends(settings)`, so a bounce through our own rule 100 is classified `bounced`. A network error or timeout is `down`.
- **Budgets:** at most 1 probe per backend per 30 min, except `ibx:recheck` with `'all'`; at most 20 probes per hour in total. `force` (explicit Recheck, `ibx:probeRelay`) bypasses both budgets, but `ibx:probeRelay` is limited to one call per 5 s. Probe timeout 8 s. Healthy (closed) heads are **not** probed in the background: verification of every DNR-path failure (resolve step 4) already catches a broken head on first use.
- **Head change:** if a recorded outcome changes the head for any kind (compare `selectHead` before and after), call `applyState('health')`.
- **Outcome mapping:** `breaker.outcomeFor(classification, kind)`, so `ok` → ok; `down`/`placeholder`/`dummy`/`not-media`/`bounced` → fail; `refused` → fail for images, neutral for video; `removed`/`too-large` → neutral.
  - `ReportEvent`s with outcome `fixed`/`recovered` and a `backendId` → `'ok'`, sampled at most 1 write per backend per 10 s. `'dnr'` maps to the current head of the event's kind. A `recovered` event with a concrete `backendId` also writes `urlMemo[canonical(url)]`.
  - CS `failed` events **never** feed breakers. Only SW-side fetches (verification, probes, `fetchMedia`) and Viewer reports do.
- **`ibx:probeRelay`** (`messages.js` → here): validate with `validateRelayTemplate` (`invalid` on failure), build a temporary Backend (`group:'custom'`, `exact:true`, the requested kind), run the §4.6 known-answer probe with `force`, and return `ok`, `placeholder`, `bounced` or `fail` (with the classification as `detail`). The result is never recorded in `breakers`.

**`resolve.js`:**
```js
export async function resolve(msg, sender) // implements ibx:resolve
```
1. If `sender` is a content script and `rt.effective !== 'active'`, return `{ok:false, reason:'inactive'}`.
2. `p = parseImgurUrl(msg.url)`. If `p` is null or `p.kind` ∉ {still, video}, return `unsupported`. Set `kind = msg.kind ?? (p.kind==='video' ? 'video' : 'image')`.
3. `failed = msg.failedBackend === 'dnr' ? rt.heads[kind] : msg.failedBackend`. Set `excludeFailed = true`.
4. If `failed` is set and `msg.reason ∈ {'error','ddg-error','dummy','placeholder'}`, **verify** with `fetchAndClassify(failedBackend, p.canonical, kind, { settings })` and `recordOutcome(failed, outcomeFor(cls, kind), cls)`.
   - **Verify memo** (in memory): the key is `failed + '|' + p.canonical`, or `failed + '|*'` for reason `placeholder`, because the geoblock placeholder does not depend on the URL. Reuse a classification younger than 60 s (15 s for `placeholder`) instead of fetching, and do not record it again. This bounds the cost when a page shows many placeholders at once.
   - Then, by classification:
     - `ok` and reason `error` → `{ok:false, reason:'backend-ok'}`. The CS then escalates to blob, because the failure was CSP, ORB or decoding.
     - `ok` and reason `ddg-error` or `dummy` → `{ok:false, reason:'genuine'}`.
     - `ok` and reason `placeholder`:
       - If `msg.failedBackend === 'dnr'`, the head is healthy and the DNR redirect simply did not apply to this element (the request raced a rule change, or was served from the renderer's memory cache). Set `excludeFailed = false` and continue to step 5, which returns the head.
       - Otherwise → `{ok:false, reason:'genuine'}`: the backend serves a real image that happens to be 336×478.
     - `placeholder` → the backend passes imgur's geoblock image through (for example a relay with a UK egress). That is a `fail`, already recorded; continue to step 5.
     - `removed` → `{ok:false, reason:'removed'}`.
     - `too-large` → set `tooLarge = true`.
     - anything else → continue to step 5.
5. `b = nextBackend({ kind, settings, tried: [...msg.tried, excludeFailed ? failed : null].filter(Boolean), breakers: breakersView(breakers, now), memoId: urlMemo[p.canonical]?.backendId, tooLarge })`.
6. If `b` is null → `{ok:false, reason:'exhausted'}`. Otherwise `{ ok:true, backendId:b.id, label:b.label, src: buildBackendUrl(b, p.canonical) }`.

A `placeholder` request **without** `failedBackend` (the content script's `sweep()` after a standby → active switch, when the images were loaded before any rule existed) skips step 4 and simply gets the head.

**`media.js`:**
```js
export async function fetchMedia(msg) // implements ibx:fetchMedia (images only)
```
- `p = parseImgurUrl(msg.url)`; if `p?.kind !== 'still'`, return `{ok:false, reason:'unsupported'}`.
- Walk `chainFor('image')` minus `tried`, skipping open breakers (`breakersView`).
- For each backend: `fetchAndClassify(b, p.canonical, 'image', { settings, needBody:true, maxBytes, timeoutMs:20000 })`, then `recordOutcome`. On `ok`: if `bytes ≤ maxBytes`, return `{ok, mime, b64: bytesToBase64, bytes, backendId}`; otherwise `{ok:false, reason:'too-big-for-blob'}` (abort the body as soon as `content-length` or the bytes read exceed `maxBytes`).
- After all backends, return `{ok:false, reason:'exhausted'}`.

**`tabs.js`:** apply `ibx:report` events to the in-memory stats of `sender.tab.id`, and flush dirty tabs to `storage.session.tabs` at most every 1 s.

Outcomes map to counters:
- `fixed` → `fixed`
- `recovered` and `genuine` → `recovered`
- `removed` → `removed`
- `failed` → `failed`
- `needs-relay` → `needsRelay`
- `placeholder` → no counter. Instead, if `mode === 'auto'` and `rt.effective === 'standby'`, call `runCanary('placeholder')`. In `active` the verdict is already acted on, so nothing is probed.

Badge (per tab), when `settings.ui.badge === 'count'`:
- effective ∉ {active, ownproxy} → `''`.
- The site is disabled (`isSiteDisabled(tabHost)`) → `'off'`, colour `#6b7280`.
- `failed + needsRelay > 0` → `'!'`, colour `#b45309`.
- `fixed + recovered > 0` → that count (`'999+'` cap), colour `#15803d`.
- Otherwise `''`.

Use `api.action.setBadgeText({tabId,text})` and `setBadgeBackgroundColor`.

**Badge timing and tab events.** Both engines reset per-tab badge text and colour when the tab navigates. Chromium does it at navigation commit, which can come after `status:'loading'` [U: ordering not verified], so a badge set on `'loading'` can be wiped. Also, a `storage.session` write on every `'loading'` event of every tab would break resolution rule 4.
- `tabs.onUpdated`, `changeInfo.status === 'loading'`: if the tab has stats, clear them **in memory** and mark the tab dirty, so the next flush deletes its session entry. Tabs without stats cause no write.
- `tabs.onUpdated`, `changeInfo.status === 'complete'`: if the badge rules give `'off'` for the tab's host (from `tab.url`), set it now; otherwise, if the tab has stats, re-apply its count badge.
- On each flush: set the count badge for every flushed tab.
- `tabs.onRemoved` → drop the tab's stats (in memory, and from session on the next flush).

**`messages.js`:** exports `dispatch(msg, sender)`, which validates senders (§4.2) and routes; `index.js` wraps it in the plain-function listener from §4.0. `getState` builds a `StateSnapshot`:
- If `pausedUntil > 0 && pausedUntil <= now` (an `ibx-unpause` alarm was lost or is late), it first awaits `setPause(0)` and `applyState('unpause')`, so the snapshot never reports a pause that has already ended.
- `permissions.allUrls = await api.permissions.contains({origins:['<all_urls>']})`.
- `permissions.tab`: `null` when no `tabId` was given or the tab URL is not `http(s)`. `false` when `tab.url` is undefined, because without host access to the tab the URL is hidden. Otherwise `await api.permissions.contains({ origins: [new URL(tab.url).origin + '/*'] })`. When a Chromium user limits site access to chosen sites, `allUrls` is false even on granted sites, so the popup banner keys off `tab`.
- `tab.host` comes from `api.tabs.get(tabId)` (`tab.url` is available thanks to host access), via `effectiveSiteKey`.
- `includeRimgo` attaches `listInstances` plus the cached health.
- `ibx:probeRelay` → `health.js` (above).

`ibx:debugSetCanary` sets `rt.canary = {verdict, streak, at:now, detail:'debug'}`, then `applyState`. It works only if `settings.debug`.

**`ownproxy.js`:**
```js
export function registerTopLevelListeners()     // called synchronously at top level of index.js
export async function onPermissionsChanged()    // (re)register listeners that became available
export async function apply(settings, effective) // set/clear PAC (Chromium) or in-memory config (Firefox)
export async function testProxy(cfg, creds)     // implements ibx:proxyTest
export async function primeProxyAuth()          // internalFetch('https://i.imgur.com/favicon.ico?prime='+Date.now())
```
- **Chromium.** Code from the research harness [V].
  - Apply whenever `settings.mode === 'ownproxy'` and the config is valid. This includes when the effective state has fallen back to `active` because the proxy failed: the PAC stays in place so the canary can detect recovery, and the DNR relays work on top of it. First check `api.proxy.settings.get({incognito:false})`. If `levelOfControl` ∉ {`controllable_by_this_extension`, `controlled_by_this_extension`}, set `rt.proxy = {status:'failed', detail:'not-controllable', levelOfControl}`.
  - Set the PAC:
    ```js
    {mode:'pac_script', pacScript:{data:pac, mandatory:false}}, scope:'regular'
    ```
    with the PAC body:
    ```
    function FindProxyForURL(url, host) {
      if (host === "i.stack.imgur.com") return "DIRECT";
      if (host === "imgur.com" || dnsDomainIs(host, ".imgur.com") || host === "imgur.io" || dnsDomainIs(host, ".imgur.io"))
        return "<KW> <host>:<port>";
      return "DIRECT";
    }
    ```
    `KW` is PROXY, HTTPS, SOCKS5 or SOCKS. Build the string only from a validated config, because PAC is code.
  - When leaving own-proxy mode, `api.proxy.settings.clear({scope:'regular'})` if `controlled_by_this_extension`.
  - `api.proxy.onProxyError` → set `rt.proxy.status = 'failed'`, then `applyState`.
  - If `webRequest` and `webRequestAuthProvider` are granted:
    ```js
    api.webRequest.onAuthRequired.addListener(handler, {urls:['*://*.imgur.com/*','*://*.imgur.io/*']}, ['asyncBlocking'])
    ```
    - Answer only when `details.isProxy`.
    - Allow one attempt per `requestId`; a second attempt gets `{cancel:true}`, which avoids a 407 loop.
    - Credentials come from `storage.session.proxyCreds` (filled at startup from `lib/secrets.js` when remembered, §4.1.2a).
  - **Priming:** call `primeProxyAuth()` after apply and at startup. The first cross-site subresource fails with `ERR_TUNNEL_CONNECTION_FAILED` without it [V].
- **Firefox** [V]:
  - Use `api.proxy.onRequest.addListener(fn, {urls:['*://*.imgur.com/*','*://*.imgur.io/*']})` when `proxy` is granted.
  - `fn` returns `{type:'direct'}` unless own proxy is active or under test. Otherwise it returns `[info, null]` where
    ```
    info = {type: scheme==='socks5'?'socks':scheme, host, port, failoverTimeout:5,
            ...(socks5 && creds ? {username, password, proxyDNS:true} : {})}
    ```
  - `fn` may return a Promise (lazily load the config after event-page wake).
  - HTTP proxy authentication goes through `api.webRequest.onAuthRequired` with `['blocking']`.
  - `api.proxy.onError` → failed.
- **`testProxy`:**
  1. Validate (`invalid`).
  2. Check permissions: when creds are present, `webRequest` and `webRequestAuthProvider` must be granted, else `needs-permission`; on Firefox, `proxy` must be granted.
  3. Temporarily apply the cfg and creds.
  4. Run a canary-style fetch of `J5LVHEL.jpg` with a 12 s timeout and map the outcome:

     | Outcome | Result |
     |---|---|
     | `clear` | `working` (with `latencyMs`) |
     | `blocked` | `uk-exit` |
     | `vpn-blocked` | `imgur-blocks-ip` |
     | network error after 2 auth challenges | `auth-failed` |
     | other network error or timeout | `unreachable` |
     | Chromium `levelOfControl` not controllable | `not-controllable` |

  5. Restore the previous proxy config unless `settings.mode === 'ownproxy'` with an identical config.

**Acceptance (M2):**
- **Unit (M7):** `buildRules` output matches §4.5 for these inputs: active with DDG+imgup heads; active with disabled sites; standby; ownproxy; video head null. `breaker.js` and `computeEffective` pass their tables.
- **E2E:** the canary verdict is `blocked` on this machine. After install, `getDynamicRules()` has IDs `[1,2,100,110,200,300,400…]`. All E2E cases in §8 pass.
- The SW survives termination (E21): after `ServiceWorker.stopAllWorkers` (or a 40 s idle period), a page load is still redirected (the rules persist) and `ibx:getState` answers.
- After every `applyState`, `api.alarms.getAll()` contains `ibx-canary`, `ibx-health` and `ibx-rimgo-list`, and contains `ibx-unpause` exactly when a timed pause is in effect.

### M3. Shared library (`src/lib/*`, `src/data/*`)
**Responsibilities:** everything in §4.6–4.8, exactly as specified.
- Pure functions must be deterministic.
- I/O functions catch their own errors and return the documented failure shapes. Only `saveSettings`, `setPause` and `saveRememberedCreds` throw: the first two on invalid or oversized input, the last on an IndexedDB failure.
- Every lib module imported by the background obeys the §4.0 background constraints (static imports, no DOM APIs).

**Edge cases:**
- `parseImgurUrl` must not throw on garbage input (it returns null).
- Hosts are matched case-insensitively.
- IDs keep their case.
- `%`-encoded path segments are decoded once.
- `normalizeSite('localhost')` returns `'localhost'`, which tests need.
- `fetchWithTimeout` honours a caller-supplied `init.signal`: aborting it aborts the request (combine it with the timeout controller). `fetchAndClassify` relies on this to abort bodies after the headers.
- LRU eviction drops the oldest `at`.
- `fetchMediaInfo` deduplicates concurrent calls per id with an in-memory promise map.

**Acceptance:**
- All M7 unit tests for lib pass.
- `node -e "import('./src/lib/imgur-url.js')"` (and the same for every lib file) succeeds in Node 24 with no browser globals.

### M4. Content script (`src/content/content.js`, classic, no imports)
**Constants:**
```js
const api = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;   // §4.0 (clobbering guard)
const MEDIA_RE = /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/[A-Za-z0-9]{5,8}(?:_d)?\.(?:jpe?g|png|gif|webp|mp4|webm|gifv)(?:[?#].*)?$/i;
const VIDEO_ID_RE = /^https?:\/\/(?:(?:i|p|img|www|m)\.)?imgur\.(?:com|io)\/([A-Za-z0-9]{5,7})\.(?:mp4|webm|gifv)(?:[?#].*)?$/i;
const EMBED_FRAME_RE = /^https?:\/\/(?:(?:www|m|i|p|img)\.)?imgur\.(?:com|io)\//i;
const SAFE_PATH_RE = /^\/(?!\/)[A-Za-z0-9_.~%\/-]*$/;   // literal copy of lib/rimgo.js SAFE_PATH_RE
const VIEWER = api.runtime.getURL('pages/viewer.html');
const EXT_ORIGIN = new URL(api.runtime.getURL('')).origin;
const DEFAULT_BACKEND_PREFIXES = ['https://proxy.duckduckgo.com/iu/?u=', 'https://external-content.duckduckgo.com/iu/?u=',
  'https://imgup.uk/proxy/?url='];      // used only until csConfig arrives; afterwards csConfig.backendPrefixes (includes custom relays)
// about:blank and srcdoc frames (match_about_blank) have an empty location.hostname but inherit the parent's origin:
const SITE_HOST = location.hostname || (self.origin && self.origin !== 'null' ? new URL(self.origin).hostname : '');
```

**Startup** (synchronous at `document_start`):
1. Register capture-phase listeners on `document` for `load`, `error` and `securitypolicyviolation`.
2. Queue events, up to 500, until the config is known.
3. `api.storage.local.get('csConfig')`. With no config, assume `{effective:'active', mode:'auto', disabledSites:[], rimgoOrigins:[], backendPrefixes:DEFAULT_BACKEND_PREFIXES, replaceEmbeds:true}`.
4. Listen to `storage.onChanged` for `csConfig`.
5. Compute the mode (below). Every `csConfig` change recomputes it.

**Modes:**
- **inert:** effective `off` or `paused`; or `SITE_HOST` is empty (an opaque origin); or `isSiteDisabled(SITE_HOST)` (same logic as lib), except on rimgo and imgur pages, which ignore the site list. Remove the capture listeners, disconnect the observer and drop the queue. Keep only the `storage.onChanged` listener.
- **passive:** `standby` or `ownproxy`. The only actions are the 403-page router, the rimgo helper, and this: when an IMG whose `currentSrc` matches MEDIA_RE loads at exactly 336x478, send one `{outcome:'placeholder'}` report per page (the SW re-probes).
- **active:** everything below.
- **Transitions:** leaving inert re-registers the capture listeners. Entering active from passive or inert runs `sweep()`.

**Context invalidation.** After an extension update or reload, Chromium leaves the old content scripts running. Their `api.runtime.sendMessage` and `api.storage.local.get` then throw **synchronously** ("Extension context invalidated"); they do not return a rejected promise.
- Wrap every `api.*` call in `try/catch`, and add `.catch` to the promises they return.
- `alive = () => { try { return !!api.runtime?.id; } catch { return false; } }`.
- When a call throws, or `!alive()`, become permanently inert: remove **all** listeners (including `storage.onChanged`), disconnect the observer and clear the timers. The new extension instance does not inject into already-open tabs in Chromium (§9); DNR still applies there.

**Element state:** `WeakMap el → { orig, tried:[], current:null, attempts:0, recov:[timestamps], blobTried:false, done:false }`. Set `el.dataset.ibx` to a stage string (`'src:<id>'`, `'blob'`, `'removed'`, `'failed'`, `'embed'`) so processing is idempotent.

**Image algorithm (active):**
- On `load` of an IMG:
  - `src = img.currentSrc || img.src`. Use `w=img.naturalWidth`, `h=img.naturalHeight`.
  - If MEDIA_RE matches `src` (the DNR path, or a URL that wasn't redirected):

    | Size | Action |
    |---|---|
    | 336x478 | `recover(img,'placeholder','dnr')`. Either the redirect did not apply, or the head passes imgur's placeholder through; the SW verifies the head and tells the two apart (§5 M2 resolve step 4) |
    | 260x180 | `recover(img,'ddg-error','dnr')` |
    | 161x81 | report `removed` |
    | 256x256 | `recover(img,'dummy','dnr')` |
    | otherwise | report `fixed` (`backendId:'dnr'`, `via:'dnr'`) |

  - Else if the element has state with `current` set (we rewrote it to a backend URL):

    | Size | Action |
    |---|---|
    | 336x478 | `recover(img,'placeholder',current)`. The SW verifies `current`; only a verified real image comes back as `genuine` |
    | 260x180 | `recover(img,'ddg-error',current)` |
    | 161x81 | report `removed` |
    | 256x256 | `recover(img,'dummy',current)` |
    | otherwise | report `recovered` with `backendId:current`, `via:'src'` |

- On `error` of an IMG:
  - If the state exists, or `src` matches MEDIA_RE, call `recover(img,'error', current ?? 'dnr')`.
  - If `dataset.ibx === 'blob'`, report `failed` instead.
- On `securitypolicyviolation` whose `blockedURI` matches MEDIA_RE or starts with any of `csConfig.backendPrefixes`:
  - For each `img` whose state `orig`, `currentSrc`, `src` or `srcset` contains the blockedURI, `recover(img,'csp')`. Isolated-world writes bypass page `img-src` [V].
  - For each `video` or `source`, call `replaceVideo`.

**`recover(img, reason, failedBackend)`:**
1. Guards: `attempts < 6`; fewer than 3 recoveries in the last 60 s (loop guard against page re-renders).
2. `orig ??= first MEDIA_RE match among img.currentSrc, img.getAttribute('src'), data-src`.
3. `res = await sendMessage({type:'ibx:resolve', url:orig, kind:'image', tried, reason, failedBackend})`.
4. If `res.ok`:
   - remove `srcset` and `sizes`;
   - in a parent `<picture>`, remove `<source>` children whose `srcset` contains `imgur.`;
   - `img.referrerPolicy='no-referrer'`;
   - `img.src = res.src`;
   - `tried.push(res.backendId)`; `current = res.backendId`.
5. `backend-ok` or `exhausted`, with `!blobTried` → `ibx:fetchMedia` → `URL.createObjectURL(new Blob([bytes], {type:mime}))` → `img.src = blobUrl`; report `recovered` with `via:'blob'`.
6. The remaining answers:
   - `removed` → `dataset.ibx='removed'`, report `removed`.
   - `genuine` → keep the current `src` (it is a real image with unlucky dimensions). Report `recovered` with `backendId:current`, or `fixed` with `backendId:'dnr'` when there is no `current`.
   - `inactive` → stop quietly. The SW has left `active`, and the next `csConfig` change updates the mode.
   - Anything else → `dataset.ibx='failed'`, report `failed`.

The DNR-path 161x81 case (load handler) also sets `dataset.ibx='removed'` and never calls `recover`.

**Video algorithm (active):**
- Trigger: `error` on a VIDEO, or on a SOURCE (whose parent is a VIDEO), where any of `video.currentSrc`, `video.src` or `source.src` matches VIDEO_ID_RE. Also `securitypolicyviolation` for media. In either case, `replaceVideo(video, reason)`.
- **`replaceVideo`** (skip if `!replaceEmbeds`):
  1. `id` = VIDEO_ID_RE group 1.
  2. Create an iframe with:
     - `src = VIEWER + '?embed=1#https://i.imgur.com/' + id + '.mp4'`;
     - `width = video.clientWidth || 540` and `height = video.clientHeight || 304`;
     - `style="border:0;max-width:100%"`, `allow="autoplay; fullscreen"`, `allowFullscreen = true`, `dataset.ibx = 'embed'`;
     - the video's `className` copied over.
  3. `video.replaceWith(iframe)`.
  4. Report `needs-relay` if the reason was `error` and there was no relay; otherwise report `recovered` with `via:'iframe'`.

  Under a hostile page CSP, extension iframes injected by a content script load in both engines [V].

**Embeds (active and `replaceEmbeds`):**
- At `DOMContentLoaded`, and through a `MutationObserver` (childList + subtree, batched per `requestAnimationFrame`, inspecting added elements and their descendants only for `blockquote.imgur-embed-pub` and `video`), find:
  - `blockquote.imgur-embed-pub[data-id]` where `data-id` matches `/^(?:(?:a|gallery)\/)?[A-Za-z0-9]{5,7}$/`;
  - replace it with an iframe of `src = VIEWER + '?embed=1#https://imgur.com/' + dataId`, width `min(540, parent width)`, initial height 480.
- Imgur iframes are **not** touched. DNR rule 200 redirects them [A].
- **Embed sizing:** follow §4.3.

**`sweep()`:**
- Every `img` that is `complete`, `naturalWidth===336 && naturalHeight===478`, and whose `currentSrc` matches MEDIA_RE → `recover(img,'placeholder')` **without** `failedBackend`. These loaded before any rule existed, so the SW returns the head without verifying it.
- Every `video` with `error?.code===4` and an imgur source → `replaceVideo`.
- Every blockquote → replace.

**403-page backup router** (top frame only; runs when the effective state is `active`, `standby` or `ownproxy`; never when `paused` or `off`):
- If `location.hostname` ∈ page or media imgur hosts, and `location.search` lacks `ibx=1`:
  - At `DOMContentLoaded`, if `document.title === 'Content Not Available'`, **or** (`document.contentType.startsWith('image/')` and the single `img` is 336x478):
    - send the `placeholder` report **immediately**, not through the 500 ms batch, which the navigation would discard;
    - `location.replace(VIEWER + '#' + location.href)`.

**rimgo helper** (top frame; `location.origin` ∈ `csConfig.rimgoOrigins`; any mode except `off` and `paused`). At `DOMContentLoaded`:
- `next = parse '#ibxnext=' from location.hash` (`decodeURIComponent`, then split on `,`).
- **Validate first.** Any page can link to a rimgo URL with a crafted hash, so `#ibxnext` is attacker-controlled. An entry such as `@evil.com` would turn `location.origin + entry` into `https://r.opnxng.com@evil.com`, an open redirect. Keep `next` only if **every** entry matches `SAFE_PATH_RE` (it starts with a single `/`), and `new URL(entry, location.origin).origin === location.origin`. Otherwise treat `next` as empty.
- If `document.title === 'Not Found - rimgo'` and `next.length`:
  - `location.replace(new URL(next[0], location.origin).href + (next.length>1 ? '#ibxnext=' + encodeURIComponent(next.slice(1).join(',')) : ''))`.
- Else if the title is `Rate limited by Imgur - rimgo` or `Error - rimgo`, or the body contains `Service has been shutdown`:
  - report `rimgo:{origin, ok:false, reason}`;
  - inject a fixed-position banner in a closed shadow root: "This rimgo mirror is having trouble. [Try another mirror]". The button navigates to `VIEWER + '#https://imgur.com' + location.pathname + location.search`. The Viewer picks another instance because the failure was reported.
- Else if a challenge page is showing (CHALLENGE_MARKERS in the title or HTML) → do nothing.
- Else → report `rimgo:{origin, ok:true}` and `history.replaceState(null,'',location.pathname+location.search)` to drop `#ibxnext`.

**Reporting:**
- Batch `ibx:report` events every 500 ms, at most 50 per batch.
- `fixed` events are de-duplicated per URL per page.
- Messaging errors are caught and dropped, as described under "Context invalidation". A synchronous throw makes the script inert.

**Performance rules:**
- Every handler starts with a cheap `tagName` check, then `src.includes('imgur')` or a prefix check.
- No `getComputedStyle`, no attribute observers, no polling.
- Pages without imgur content cause zero messages.

**Out of scope: shadow DOM.** Capture listeners on `document` do not receive `load`/`error` from elements inside shadow roots, because those events are not composed, and the MutationObserver does not see shadow trees. DNR still redirects such elements, but CSP/placeholder recovery and embed/video replacement do not reach them. Do not half-implement this (§9).

**Acceptance:** E2E cases E2, E6, E7, E8, E9, E10, E14, E17, E20, E22 and E23 (§8).

### M5. Viewer (`src/pages/viewer.html`, `viewer.js`, `viewer.css`)
**`viewer.html`:** links `../ui/tokens.css` and `./viewer.css`, and loads `<script type="module" src="./viewer.js">`. Always use fallbacks of the form `var(--ibx-bg, #fff)`, because tokens.css is built in parallel.

**Inputs:** §4.4. `embed = new URLSearchParams(location.search).get('embed') === '1'`.

**Routing** (`p = parseImgurUrl(target)`):
- **null** → error state: "Not an imgur link".
- **still** → `renderImage(p)`.
  - In parallel, when `p.suffix === ''`, `fetchMediaInfo(p.id)` supplies the title, dimensions and size line.
  - If `info.kind === 'video'` (the user opened `{id}.jpg` of a video), still show the image but add a "Play video" button.
- **video** → `renderVideo(p.id, await fetchMediaInfo(p.id))`, with the info request bounded to 3 s.
- **post** with `postHint === 'a'` → `album(p)`.
- **post** with `postHint ∈ {'gallery','tag','sub'}` and `p.id.length === 5` → `album(p)`, **without** the oracle. Legacy 5-character IDs are shared by images and albums, so the oracle answers for whichever image owns the ID. `GlHuw.gifv` is an unrelated 172x216 GIF, while `gallery/GlHuw` is an 18-image album [V]. rimgo's `/gallery/{id}` asks imgur's posts endpoint, which knows what the post really is, and `#ibxnext` falls through to `/a/{id}` on 404. The built-in view uses the imgup listing, which handles the single-image case through `self-only` (below). (`postHint 'media'` stays on the oracle: `imgur.com/{id}` is the image page.)
- **post** otherwise → `info = await fetchMediaInfo(p.id)`:
  - `single`:
    - top-level with `settings.pages.singlePosts === 'rimgo'` → `forward(p)`;
    - otherwise `renderSingle(p, info)`.
  - `not-single` → `album(p)`.
  - `error` → top-level: `forward(p)`; embed: a link card.
- **listing** → embed: a link card. Top-level: `unsupported` → the `unsupported` state, an explanation ("This imgur page (login, upload, account or site information) has no mirror. Own-proxy mode shows the real imgur.com.") with an Options link, "Open on imgur.com (works only with a VPN)" (`directUrl(p)`) and an Internet Archive link; otherwise `forward(p)`.

**`renderSingle(p, info)`** (an item the oracle reported as `single`):
- `still` → `renderImage` of `https://i.imgur.com/${p.id}.${info.ext}`.
- `animated` (GIF-origin):
  - `info.size != null && info.size ≤ 8388608` → `renderImage` of `https://i.imgur.com/${p.id}.gif`. DDG serves it (cap about 10 MiB), so it works with no video relay at all and shows the item at its true size. For example 0XP5I4z is a 500×251 GIF of 483093 B via DDG [V]. Its mp4 (35051 B) has even dimensions of about 502×252 [V, by the coverage reviewer].
  - otherwise → `renderVideo(p.id, info)`. A large GIF costs far more bandwidth than its mp4.
- `video` (native upload) → `renderVideo(p.id, info)`.
- Top-level only: add a "View post on rimgo" button.

Explicit `.gifv`/`.mp4`/`.webm` URLs (`p.kind === 'video'`) always go to `renderVideo`.

**`album(p)`:**
- If `embed` or `settings.pages.albums === 'builtin'` → `renderAlbum(p)`. On failure: embed → link card; top-level → `forward(p)`.
- Otherwise `forward(p)`. If no rimgo instance is up, `renderAlbum(p)` (when `allowRelay`); otherwise an error panel.

**`forward(p)`** (top-level only):
1. `paths = rimgoPaths(p)`; `inst = await pickInstance(settings)`.
2. Show the interstitial (`body.dataset.state = 'forwarding'`): "Opening on {host}… The first visit to a mirror may show a short 'not a bot' check." with [Use a different mirror ▾] and [Cancel].
3. `location.replace(forwardUrl(inst.origin, paths))` with no artificial delay.
4. If `inst` is null → panel (`body.dataset.state = 'no-mirror'`) with links: rimgo picker `https://rimgo.codeberg.page/#` + paths[0], "Try built-in album view" (if a post and `allowRelay`), Wayback page link `https://web.archive.org/web/2/` + `p.original`, and Options.

**`renderImage(canonical)`:**
- Attempt loop: `res = await send(MSG.RESOLVE, {url, kind:'image', tried, reason, failedBackend})`, starting with reason `'initial'`.
  - If `info.size > 10485760`, start with `tried = ['ddg-proxy','ddg-ext']`, because DDG would answer 413.
  - `res.ok` → set the `<img referrerpolicy="no-referrer">` `src`. When this image is the page's main media (not an album item), it carries `id="ibx-media"`, and `body.dataset.backend = res.backendId`.
    - On load: run `classifyDims`.
      - `ddg-error` → next attempt with reason `ddg-error`; `misskey-dummy` → reason `dummy`; `placeholder` → reason `placeholder`. Each passes `failedBackend: res.backendId`. A placeholder is **never** a success: the SW verifies the backend, and only a real 336×478 image comes back as `genuine`.
      - `removed` → removed state, with a "Try Internet Archive copy" button (`buildBackendUrl(wayback, p.originalMedia)`).
      - Otherwise → success: report `recovered` with `via:'viewer'`.
    - On error → next attempt with reason `error` and `failedBackend: res.backendId`.
  - `{ok:false}` answers:
    - `genuine` → keep the current `<img>`; it is a real image, so this is a success.
    - `backend-ok` → push that backend into `tried`, then make the next attempt with reason `initial` and no `failedBackend`. An extension page has no page CSP, so there is nothing to escalate to.
    - `removed` → removed state, as above.
    - `exhausted`, `unsupported` or anything else → error state.
  - Stop after 6 attempts → error state with Retry (`#ibx-retry`), Internet Archive, "Open on rimgo" (`forward` with `rimgoPaths(p)` for the still) and Copy diagnostic.
- **Meta line:** `{w}×{h} · {TYPE} · {size} · via {label}`.
- **Actions:**
  - Copy imgur link (`p.original`).
  - Download: `fetch(img.src)` from the extension page, then a blob, then `<a download="{id}.{ext-from-mime}">`.
  - Open on rimgo.
  - Try direct: `directUrl(p)` (§4.7.2), labelled "Open on imgur.com (works only with a VPN)". Offer it in every top-level render state. Do not use `addMarker(p.original)` for videos: imgur's `.gifv` redirect drops the marker [V].

**`renderVideo(id, info)`:**
- Poster: resolve the image `https://i.imgur.com/${id}h.jpg` via `MSG.RESOLVE`.
- Video loop over video backends: `send(MSG.RESOLVE, {url:'https://i.imgur.com/'+id+'.mp4', kind:'video', tried, reason})`. Then:
  ```
  <video controls loop muted autoplay playsinline preload="metadata" src=…>
  ```
  (`id="ibx-media"` when it is the page's main media, never for album items.)
  - Success is `loadedmetadata` within 10 s with `videoWidth > 0`.
  - On `error` or timeout, take the next backend with `failedBackend`. Video verification sends `Range: bytes=0-1023` and aborts after the headers (§5 M2 `fetchAndClassify`).
  - `backend-ok` → push the backend into `tried` and continue, as in `renderImage`.
  - Report outcomes.
- When exhausted, or `{ok:false}` on the first try, show the **no-video panel** (`body.dataset.state = 'no-video'`):
  - Show the poster.
  - Text: "Imgur blocks video files in the UK, and no video relay worked."
  - **Play as GIF** (`#ibx-play-gif`), only when `info.kind === 'animated'`: label it with the size, warn if it is over 10 MB, and render `https://i.imgur.com/${id}.gif` through `renderImage`.
  - **Set up video playback** → `api.tabs.create({ url: api.runtime.getURL('pages/options.html#video') })`. (`runtime.openOptionsPage()` takes no URL or hash, so it cannot open `#video`.)
  - **Open on rimgo** → `forward` to `/{id}`. Top-level navigation on rimgo plays its own video.
  - **Try Internet Archive** → the Wayback mp4.
- Show a note when the current backend has `range:false`: "Seeking may not work via {label}."

**`renderAlbum(p)`:**
- `r = await fetchAlbumItems(p.id, p.postHint === 'a' ? 'a' : 'gallery', settings)`.
  - `r.ok` → render the list (below).
  - `reason === 'self-only'` → `info = await fetchMediaInfo(p.id)`. If `single`, `renderSingle(p, info)`; otherwise take the failure path (imgup's shell for a nonexistent album also looks like this).
  - Anything else → failure path.
- Header: "Album · N items · listed via imgup.uk", with Copy imgur link and Open on rimgo.
- `#ibx-album[data-count=N]` holds one `.ibx-item` per item. Each item has `min-height: 200px` until rendered, and is lazy-rendered when within 800 px of the viewport (IntersectionObserver):
  - `ext ∈ {jpg, jpeg, png, webp, gif}` → `renderImage`. Large GIFs need no special case: DDG's 413 is verified as `too-large`, and the chain moves on to imgup or a community relay [V: DDG 413 for 00m4Rx0, which imgup serves as image/gif];
  - `mp4` or `gifv` → `renderVideo`. [U] Whether imgup lists native-video album items as `.mp4` is unknown; no fixture contains one.
- Cap 200 items. Add "Load more" after 50.

**Embed mode:**
- `<body class="embed">`: no header, a max-width 100% fit and a 22 px footer "imgur · via Imgur Unblock". The footer link (`#ibx-open-full`) opens the top-level viewer URL in a new tab (`target="_blank"`, `rel="noopener"`).
- Send `ibx:embedSize` (§4.3) after every layout change.

**General:**
- `document.title = (title ?? id ?? 'imgur') + ' · imgur'`.
- Untrusted strings (titles) are set via `textContent` only.
- Light and dark themes come from tokens.
- Keyboard: Esc closes menus. Every control is reachable with Tab.
- Errors are never thrown to the console unhandled.
- Maintain the §4.9 test hooks (`body.dataset.state`, `body.dataset.backend`, `#ibx-media`, `#ibx-album`, `.ibx-item`) on every transition.

**Acceptance:** E2E cases E5, E5b, E5c, E6, E19 and E22 (§8). Opening `viewer.html#https://i.imgur.com/1VkpwcL.gifv` plays an 854x854 video via imgup in both browsers.

### M6. Control UI (popup, options, onboarding, tokens)
**`src/ui/tokens.css`:** `:root` custom properties, with `@media (prefers-color-scheme: dark)` overrides:
- `--ibx-bg`, `--ibx-fg`, `--ibx-muted`, `--ibx-card`, `--ibx-border`, `--ibx-accent`, `--ibx-accent-fg`
- `--ibx-ok` (#15803d), `--ibx-warn` (#b45309), `--ibx-bad` (#b91c1c)
- `--ibx-radius` (8px), `--ibx-font` (system-ui stack), `--ibx-mono`

**`src/ui/dom.js`:**
- `h(tag, attrs, ...children)` uses textContent for strings and never innerHTML;
- `pill(state)`;
- `relTime(ms)`;
- `copyText(s)`.

**Popup** (`pages/popup.*`, 360 px wide). On open:
1. If `location.search` has `tab=<int>` (used by tests when the popup is opened as a tab), use that tab id. Otherwise use `tab = (await api.tabs.query({active:true, currentWindow:true}))[0]`.
2. `s = await send(MSG.GET_STATE, {tabId: tab.id})`.
3. If `s.canary.at` is older than 5 min, also send `ibx:recheck {scope:'canary'}` in the background and re-render.

Layout, top to bottom:
1. **Status pill + main switch.** Pill texts by effective state:

   | effective | Pill text |
   |---|---|
   | active | "Unblocking imgur" |
   | standby | "Standing by: imgur works directly here" |
   | ownproxy | "Own proxy: {host}:{port}" |
   | ownproxy failed | "Own proxy unavailable — using relays" (mode ownproxy but effective active) |
   | paused | "Paused until {time}" or "Paused until restart" |
   | off | "Off" |

   - The pill is `#ibx-pill` with `data-effective` (§4.9).
   - The switch toggles `mode` between `'off'` and `lastMode`.
   - The Pause menu offers: 1 hour (`setPause(Date.now() + 3600000)`), until restart (`setPause(-1)`), and Resume (`setPause(0)`). The pause is per device (§4.1.2) and is never written to `settings`.
2. **Permission banner:** shown when `s.permissions.tab === false` (not when only `allUrls` is false: a Chromium user who allowed this particular site has `allUrls === false` but `tab === true`). "Imgur Unblock can't see this site. [Grant access]". The button `#ibx-grant` calls `api.permissions.request({origins:['<all_urls>']})` as the **first statement** of its click handler (§4.0), then re-reads state. Firefox may close the popup during the prompt; that is fine, because the background handles `permissions.onAdded`.
3. **Site row:** host plus a toggle. It adds or removes `effectiveSiteKey(host)` in `disabledSites`. Below it: "{fixed+recovered} fixed · {needsRelay} need a video relay · {removed} removed · {failed} failed". A collapsible item list shows up to 50 items, each with [Open] (`tabs.create` of `viewerUrl()#url`).
4. **Route rows:** Images `{head label}` with a breaker dot; Videos `{head label | 'Not set up'}`; Pages `{rimgo host}` with its state. Each row links to the relevant options section.
5. **Footer:** [Recheck] (`ibx:recheck {scope:'all'}` with a spinner), Options, "What's sent where" (`options.html#privacy`), and Copy diagnostic (StateSnapshot JSON).

**Options** (`pages/options.*`, `open_in_tab`). Sections are anchored by id:
- **`#general`**:
  - mode radio: Auto (recommended) / Always relay / Own proxy / Off;
  - pause (`setPause`, the same three choices as the popup);
  - "Show count on toolbar icon".
- **`#sites`:** list of disabled sites with remove buttons, plus an add input (`normalizeSite`).
- **`#images`:**
  - image chain list with label, group, live breaker state, last error and an enable toggle (writes `backends.disabled`);
  - custom image relay form (template validated live by `validateRelayTemplate`). **Probe gate (§4.6):** saving a relay as enabled, or switching one on, first sends `ibx:probeRelay` for each kind it declares. It is stored with `enabled:true` only if every result is `ok`. Otherwise it is stored with `enabled:false` and the message is shown inline:

    | Result | Message |
    |---|---|
    | placeholder | "This relay reaches imgur from the UK (it returned imgur's 'not available' image). Use a server outside the UK." |
    | bounced | "This relay sends requests back to imgur instead of fetching them." |
    | fail | "The relay didn't return the test image ({detail})." |
    | invalid | the `validateRelayTemplate` error |
- **`#video`:**
  - "Use imgup.uk relay" (`allowRelay`), with disclosure: "imgup.uk sees which imgur videos and albums you open. No seeking.";
  - "Use community relays (volunteer Misskey servers; seekable)" (`allowCommunity`), with disclosure: "These servers are run by volunteers for their own communities. Use sparingly. They see the video URLs you watch.";
  - "Prefer seekable relays" (`preferSeekable`, enabled only with community relays);
  - custom video relay form (recommend self-hosted `misskey-dev/media-proxy`), with the same probe gate;
  - [Test video] embeds `viewer.html?embed=1#https://i.imgur.com/1VkpwcL.mp4` in an iframe and shows the result.
- **`#pages`:**
  - instance select from `getState({includeRimgo:true}).rimgo.list`, showing country, a data-collection badge, health state and latency;
  - [Refresh list];
  - add custom instance;
  - toggles for `autoSwitch` and `preferNoDataCollection`;
  - single posts: Viewer quick view / rimgo;
  - albums: rimgo / built-in.
- **`#proxy`** (own-proxy wizard):
  1. Explainer text.
  2. Form (ids in §4.9): scheme, host, port, username, password, "Remember password on this device" (warning: "stored unencrypted on this device").
     - On Chromium, choosing SOCKS5 disables username and password, with the note "Chrome/Edge can't log in to SOCKS5 proxies. Use an HTTP(S) proxy with a password, or a no-login SOCKS5 proxy."
  3. Permissions: the [Allow proxy access] button `#proxy-grant`. Its click handler's **first statement** is the request (§4.0); validation and saving come after it:
     - Firefox: `api.permissions.request({permissions:['proxy', ...(auth?['webRequest','webRequestAuthProvider']:[])]})`;
     - Chromium: `api.permissions.request({permissions:['webRequest','webRequestAuthProvider']})`, shown only with auth.

     Read the auth state synchronously from the form. Whenever a permission is needed (always on Firefox; on Chromium only with auth), [Test connection] stays disabled until `permissions.contains` confirms the grant.
  4. Save creds: `storage.session.proxyCreds` always. If "Remember" is ticked, also call `saveRememberedCreds` (IndexedDB, §4.1.2a); if it is unticked, call `clearRememberedCreds`. Never use `storage.local` for them.
  5. [Test connection] (`#proxy-test`) → `ibx:proxyTest`. Set `#proxy-result[data-result]` and show a human message per result:

     | Result | Message |
     |---|---|
     | working | "Working ({ms} ms)" |
     | uk-exit | "Your proxy's exit is in the UK, or it isn't being used." |
     | imgur-blocks-ip | "Imgur blocks this server's IP — try another location." |
     | auth-failed | "Wrong username or password." |
     | unreachable | "Can't reach the proxy." |
     | not-controllable | "Another extension (e.g. a VPN) controls proxy settings." |
     | needs-permission | "Permission needed." |

  6. [Save & use own proxy] (`#proxy-save`) → `saveSettings({mode:'ownproxy', proxy:{…}})`. A [Forget password] link calls `clearRememberedCreds()` and clears `storage.session.proxyCreds`.
  - Listed caveats: Chromium has one global proxy setting and a VPN extension can take it over; PAC `DIRECT` bypasses corporate proxies; incognito is not supported.
- **`#privacy`:** "What's sent where". A table of DuckDuckGo (image URLs plus your IP), imgup.uk (video URLs and album IDs, when enabled), community relays (when enabled), your rimgo mirror (pages you open), and your proxy (all imgur traffic in own-proxy mode). "Referer is stripped. Nothing is sent to the developer."
- **`#diagnostics`:** StateSnapshot, `readDiag()` log, export JSON, [Recheck all], [Reset all settings] (with confirm → `saveSettings(DEFAULT_SETTINGS)`, `setPause(0)` and `clearRememberedCreds()`).

**Onboarding** (`pages/onboarding.*`, opened on install). Steps on one page:
1. **Checking your connection:** shows the canary verdict from `ibx:recheck {scope:'canary'}` in `#ibx-onb-verdict[data-verdict]`. Possible messages: "Imgur is blocked here (UK geoblock detected)", "Imgur works directly right now — the extension will stand by", or "Couldn't check".
2. **Site access:** if `!allUrls`, explain it and offer [Grant access] (Firefox users who declined, or Chrome site-access restrictions). The request is the first statement of the click handler (§4.0).
3. **Videos:** imgup.uk is ON by default, with its disclosure and toggle. Community relays are OFF, with a disclosure. Plus a custom relay link.
4. **Albums & pages:** "Opened on a rimgo mirror (open-source imgur front-end run by volunteers)". Shows the selected instance with country and data note, plus [Change].
5. **Done:** "Try it" links: `https://i.imgur.com/z4d4kWk.jpg`, `https://imgur.com/a/0gqRnTf`, `https://i.imgur.com/1VkpwcL.gifv`, and the Firefox private-window hint. Set `onboarding.done = true`.

**Acceptance:**
- E2E cases E12 (popup state) and E15 (proxy wizard hooks and permission grant).
- The Options page round-trips every setting: change it, reload, and it persists.
- A setting that would exceed the sync quota shows `saveSettings`'s error inline.
- Invalid templates and proxy inputs show inline errors and are never saved.
- Every control is keyboard-reachable and has a label.

### M7. Tests
**Unit** (`node --test`, no network). Files:
- `imgur-url.test.mjs`: the §4.7.2 table (including the reserved-route, `p.`/`img.imgur.io` and `directUrl` rows) plus 15 more cases, including `?ibx=1`, `http://`, the `.jpeg` extension, and the `_d.webp` variant without a query.
- `breaker.test.mjs` (imports `src/background/breaker.js`):
  - 3 fails within 5 min open the breaker, and fails older than 5 min do not count;
  - `breakerState` turns `'half-open'` exactly at `openedAt + cooldownMs`;
  - a fail in half-open re-opens it with the cooldown doubled, capped at 6 h;
  - `ok` closes it and resets the cooldown to 2 min;
  - `neutral` leaves the record unchanged, and `applyOutcome` never mutates its input;
  - the `outcomeFor` table, including `refused` (image → fail, video → neutral) and `bounced` → fail;
  - `breakersView` feeds `selectHead`: an expired open breaker counts as eligible again.
- `backends.test.mjs`:
  - chains for these settings combinations: default; allowRelay false; allowCommunity; preferSeekable; customs;
  - `buildBackendUrl` for `{url}` and `{enc}`;
  - `dnrSubstitution`;
  - `fixupRegexFor(ddg-proxy) === '^https://proxy\\.duckduckgo\\.com/iu/\\?u=https://i\\.imgur\\.com/'`;
  - `nextBackend` with tried, breakers, memo and tooLarge.
- `signatures.test.mjs`:
  - `classifyDims`, `classifyMediaResponse` and `classifyCanary` tables using the exact numbers from §7.1;
  - `classifyMediaResponse` bounce cases: `redirected` with a final URL on `i.imgur.com`, or on another backend's prefix, gives `bounced`; `redirected` to an unrelated CDN host gives normal classification;
  - `classifyRimgoHome` cases, one per §4.8 rule: Anubis page (200, "Making sure you're not a bot"), go-away 418, BunnyShield 403 (`/.bunny-shield/`), the 404 `text/plain` shell (`404 page not found`, → `down`), "Service has been shutdown" (→ `down`), a rate-limited page (→ `degraded`), and the rimgo home page (200, `<title>rimgo`, → `ok`).
- `metadata.test.mjs`:
  - `parseGifvHtml` on fixtures `gifv-z4d4kWk.html`, `gifv-1VkpwcL.html`, `gifv-X4HOGfd.html` and `gifv-0XP5I4z.html`, asserting the values in §4.7.6;
  - `parseGifvHtml` on `gifv-GlHuw.html` → `animated`, 172×216, 48538 B. This documents the 5-character collision: the result is **not** the GlHuw album;
  - favicon guard: a synthetic still page whose `<img src="//i.imgur.com/favicon.ico">` comes **before** the real `<img>` still yields the real extension;
  - `parseImgupAlbumHtml` on `imgup-a-0gqRnTf.html`, `imgup-gallery-1LklDUr.html`, `imgup-gallery-0XP5I4z.html`, `imgup-gallery-GlHuw.html` (18 items, `list`) and `imgup-a-zzzzzzz.html`.
- `rimgo.test.mjs`: `rimgoPaths` table (§4.8), and every multi-candidate result matches `SAFE_PATH_RE`; `forwardUrl`; remote-entry validation using `rimgo-api.json`; `SAFE_PATH_RE` rejects `@evil.com`, `//evil.com`, `/\evil` and `https://x`.
- `settings.test.mjs`: `migrate(undefined)` deep-equals the defaults (and has no `pausedUntil`); coercion of invalid values; the `disabledSites` caps; `validateRelayTemplate` cases; `validateProxyConfig` per family; `normalizeSite`. `saveSettings` must throw on an oversized object; test it with an in-memory `storage` stub installed on `globalThis.chrome` (with `runtime.id`) **before** importing `lib/api.js`.
- `rules.test.mjs`:
  - `buildRules` snapshots for 5 scenarios;
  - rule 100 has `excludedResourceTypes: ['main_frame','sub_frame']` and no `resourceTypes` key;
  - every `regexFilter` is under 2000 chars and contains no `(?=`, `(?!`, `(?<`;
  - every substitution backreference is ≤ the capture-group count.
  - `dnr-sim.mjs` evaluates rules with JS `RegExp` (with the `i` flag when `isUrlFilterCaseSensitive:false`). It honours priority, `resourceTypes` (when both it and `excludedResourceTypes` are absent: everything but main_frame), `excludedResourceTypes` (when present: everything except the listed types, **including** main_frame unless listed), `requestDomains` and `excludedInitiatorDomains`. It must translate DNR backreferences itself, because JS `String.replace` uses `$N`: `\0` → `$&`, and `\1`…`\9` → `$1`…`$9`. Assert the targets in this table:

| Request URL | Type | Expected target (active, defaults) |
|---|---|---|
| `https://i.imgur.com/z4d4kWk.jpg` | image | `https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/z4d4kWk.jpg` |
| `https://i.imgur.com/J5LVHEL.JPG` | image | `…?u=https://i.imgur.com/J5LVHEL.jpg` |
| `https://i.imgur.com/K0qfrNT.png` | imageset | `…?u=https://i.imgur.com/K0qfrNT.jpg` |
| `https://i.imgur.com/z4d4kWk_d.webp?maxwidth=760&fidelity=grand` | image | `…?u=https://i.imgur.com/z4d4kWk_d.jpg?maxwidth=760` |
| `https://imgur.com/z4d4kWk.jpg` | image | `…?u=https://i.imgur.com/z4d4kWk.jpg` |
| `https://i.imgur.com/1VkpwcL.gifv` | media | `https://imgup.uk/proxy/?url=https://i.imgur.com/1VkpwcL.mp4` |
| `https://imgur.com/gallery/1LklDUr` | main_frame | `<viewer>#https://imgur.com/gallery/1LklDUr` |
| `https://i.imgur.com/z4d4kWk.jpg` | main_frame | `<viewer>#https://i.imgur.com/z4d4kWk.jpg` |
| `https://imgur.com/a/0gqRnTf/embed?pub=true` | sub_frame | `<viewer>?embed=1#https://imgur.com/a/0gqRnTf/embed?pub=true` |
| `https://i.imgur.com/z4d4kWk.jpg` | sub_frame | rule 200: `<viewer>?embed=1#https://i.imgur.com/z4d4kWk.jpg` |
| `https://i.imgur.com/z4d4kWk.jpg` (with `embeds.replace=false`) | sub_frame | no match (rule 100 excludes sub_frame) |
| `https://i.imgur.com/z4d4kWk.jpg` | media / other | rule 100 (DDG) |
| `https://i.imgur.com/1VkpwcL.gifv?ibx=1` | xmlhttprequest | allowed (rule 1) |
| `https://i.imgur.com/J5LVHEL.jpg?ibx=1&t=1` | xmlhttprequest | allowed (no redirect) |
| `https://i.stack.imgur.com/abc.png` | image | no match |
| `https://api.imgur.com/3/image/x` | xmlhttprequest | no match |
| `https://proxy.duckduckgo.com/iu/?u=https://i.imgur.com/x.jpg` | image | header fixups only |

- `state.test.mjs`: the `computeEffective(settings, rt, pausedUntil, now)` truth table (imported from `src/background/rules.js`), covering every branch in M2. It includes `pausedUntil` = -1 (paused), now + 1 (paused), now − 1 (not paused), and `mode 'off'` winning over a pause.

**Fixtures:**
- `test/fixtures/capture.mjs` downloads the following live (into `test/fixtures/`), with `Accept: */*`:
  - `gifv-*.html` and `?ibx=1` variants: `https://i.imgur.com/{id}.gifv?ibx=1` for z4d4kWk, 1VkpwcL, X4HOGfd, 0XP5I4z and GlHuw;
  - `imgup-*.html` via `ALBUM_LISTING_URL` (including `gallery/GlHuw`);
  - `rimgo-api.json`;
  - `placeholder.png` (`https://i.imgur.com/z4d4kWk.jpg` from this UK IP; assert 34641 B and the sha256);
  - `removed.png` (DDG of `zzzzzzz.jpg`; 503 B);
  - `ddg-400.svg` (DDG of `1VkpwcL.mp4`; 1913 B).
- The architect's copies captured today can seed these (untrusted data; copy, don't execute):
  - `<scratch>\lead-architect\dl-gifv\*.html`
  - `…\lead-architect\dl-imgup\*.html`
  - `…\lead-architect\dl-apijson\api.json`
  - `<scratch>\spec-revise\dl\` (v1.1 captures: `gifv-GlHuw.html`, `gifv-0XP5I4z.html`, `gifv-z4d4kWk.html`, `gifv-X4HOGfd.html`, `gifv-1VkpwcL.html`, `imgup-gallery-GlHuw.html`, `imgup-a-GlHuw.html`, `rimgo-darkness.html` (the 404 shell), `rimgo-opnxng.html` and `rimgo-artemis.html` (rimgo home pages))

**E2E:** see §8.

**Acceptance:**
- `npm test` passes, with no network access.
- `npm run e2e:edge` passes on this machine. `npm run e2e:firefox` passes after `npm run browsers`.
- Every browser process the tests start is closed, and temporary profiles are removed.

---

## 6. Chromium + Firefox compatibility strategy

**One source tree, two manifests, generated by `scripts/build.mjs`** (copy + JSON merge, no bundler).

Why two manifests:
- (1) Chromium rejects `proxy` as an optional permission ("Only permissions specified in the manifest may be requested") [V], while Firefox should keep it optional.
- (2) Chromium needs `background.service_worker` and Firefox needs `background.scripts`. A combined manifest triggers the `BACKGROUND_SERVICE_WORKER_IGNORED` lint warning in Firefox, and Chromium 121+ only ignores `scripts`.
- (3) `gecko` settings are Firefox-only.

Both backgrounds are ES modules (`"type":"module"`) [A].

**Permission justification:**
| Permission | Chromium | Firefox | Why |
|---|---|---|---|
| `declarativeNetRequestWithHostAccess` | required | required | All redirects and header fixups. Behaves like `declarativeNetRequest` for redirects but adds no "Block content on any page" warning [V] |
| `storage` | required | required | Settings, caches, runtime state |
| `alarms` | required | required | Canary, health, rimgo list, unpause timers (no long-lived timers in an MV3 SW) |
| `proxy` | **required** | optional | Own-proxy mode. Chromium refuses it as optional [V]. Its install warning is the same "Read and change all your data on all websites" text that `<all_urls>` already shows |
| `webRequest`, `webRequestAuthProvider` | optional | optional | Proxy authentication only (`onAuthRequired`). Granting them shows no prompt in either engine [V] |
| host `<all_urls>` | required | required | A DNR subresource redirect needs host access to the **initiating page** as well as to imgur. Chromium does not count `content_scripts.matches` towards this [V]. It also lets the background fetch DDG and relays without CORS, and lets the content script run on any site that embeds imgur |
| `content_scripts <all_urls>`, `all_frames`, `match_about_blank`, `document_start` | yes | yes | Recovery on CSP-locked sites (including about:blank/srcdoc widget frames), embeds, 403-page router, rimgo helper |
| `web_accessible_resources: pages/viewer.html` | yes | yes | DNR main_frame and sub_frame redirect target; content-script-injected embed iframes [V][A] |
| `tabs` | not requested | not requested | `tabs.query` returns `url` thanks to host permission; `tabs.create` and `onUpdated` need no permission |
| `scripting`, `webNavigation`, `downloads` | not requested | not requested | Not needed (Download uses a blob `<a download>`) |

**Engine differences, handled by design:**
| Difference | Handling |
|---|---|
| Firefox `imageset` type for srcset/`<picture>` | Rule 100 omits `resourceTypes` and uses `excludedResourceTypes: ['main_frame','sub_frame']` [V] |
| A Promise returned from a `runtime.onMessage` listener becomes the reply in both engines [V] | Plain, non-async listeners only, replying through `sendResponse` + `return true` (§4.0) |
| Alarms may be cleared on browser restart (Chrome docs); Firefox keeps alarms in memory only | `ensureAlarms()` from `applyState` and at SW start (§5 M2) |
| A Chromium SW has no `import()` and no DOM (`DOMParser`, `Image`, `document`); the Firefox event page has both | Static imports and regex/string parsing only in background code (§4.0) |
| Chromium keeps old content scripts running after an update or reload, and their `api.*` calls throw synchronously | try/catch around every call; go inert when `runtime.id` disappears (§5 M4) |
| Firefox accepts `permissions.request` only while handling user input | The request is the first statement of the click handler (§4.0) |
| Edge fires `load` at 260x180 on the DDG 400 SVG; Firefox fires `error` | Both paths call `recover` [V] |
| A content script setting `video.src` is checked against page `media-src` in Chromium but not in Firefox [V] | Always replace the video with a Viewer iframe instead |
| Extension origin differs per install (moz-extension UUID) | Rules 200 and 300 are built at runtime from `runtime.getURL` (dynamic rules only) |
| `getDynamicRules()` in Firefox returns null-filled conditions [V] | Never round-trip; rebuild from settings, and use only `.id` for removal |
| Chromium cannot authenticate to SOCKS5 [V] | UI blocks it with an explanation |
| Firefox users can revoke host access; Chrome users can restrict site access | `permissions.contains` per tab origin (`StateSnapshot.permissions.tab`) → banner + `permissions.request` in a click handler |
| `browser` vs `chrome` namespace | `lib/api.js` and `content.js` use `browser` only when `browser.runtime.id` exists (Edge 155 also has `browser`; Chromium 121–147 does not, and there a page's `id="browser"` element could shadow it) |
| Firefox private windows | Hint in onboarding and popup; not otherwise handled |

---

## 7. Detection signatures and failover

### 7.1 Signatures (exact)
| Signal | Where | Values | Meaning |
|---|---|---|---|
| imgur UK placeholder | HTTP (SW) | status 200, `content-type: image/png`, `content-length: 34641`, or status 206 with `content-range` ending `/34641`; body sha256 `faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187`; `retry-after: 0` | Geoblocked [V]. The reason phrase is NOT visible in browsers (h2) [V] |
| imgur UK placeholder | DOM | `<img>` fires **load**, naturalWidth×naturalHeight = **336×478**; `<video>` fires `error` with `MediaError.code === 4` (on `<source>` when children are used; capture phase needed) | [V] |
| imgur page block | HTTP / DOM | 403, text/html, 759 B, `cdn-error: yes`, XFO DENY; document title `Content Not Available`; body marker `Content not available in your region.` | [V] |
| imgur API block | HTTP | 403, application/json, 87 B, body contains `Content not available in your region.` | [V] |
| "over capacity" | HTTP | 403 JSON containing `over capacity` | imgur blocking a VPN/datacenter IP (user reports) |
| imgur removed image | HTTP / DOM | 200 image/png 503 B, 161×81, sha256 `9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9` | Really removed or nonexistent; not a backend failure [V] |
| DDG refusal | HTTP / DOM | 400 `image/svg+xml` 1913 B; Edge `<img>` load at **260×180**, Firefox `error` | Not an image / bad ext / video [V]. Every image request goes out as the canonical `.jpg`, which a healthy DDG never refuses, so for kind image this is a backend **failure** |
| DDG too large | HTTP / DOM | 413 (13 B "Bad request."); `<img>` error | Above ~10 MiB [V] |
| Misskey dummy | HTTP / DOM | 200 image/png 2224 B, **256×256** | Non-media/removed via the Misskey family [V] |
| rimgo error PNG | DOM | 512×512 | rimgo media error (only relevant on rimgo pages) [V] |
| Bounce (`bounced`) | SW | `response.redirected`, and `response.url` is on an imgur host **or** starts with another backend's prefix | The proxy fell back to the origin → failure. Because the SW's fetch follows redirects and our own rule 100 catches the hop to `i.imgur.com`, Firefox usually ends on the image head's URL rather than on imgur, and Edge fails the fetch (`down`). [U] This is inferred from the verified behaviour of unmarked internal fetches (§4.0); no live bouncing backend was available to test |
| rimgo states | SW | `classifyRimgoHome` (§4.8) | |

**`classifyCanary`:**
- `blocked` iff `status===200 && contentType starts 'image/png' && bodyLength===34641`.
- `clear` iff `status===200 && contentType starts 'image/jpeg' && bodyLength>0 && bodyLength!==34641`. J5LVHEL is 12609 B direct.
- `vpn-blocked` iff `status===403 && bodyText includes 'over capacity'`.
- Otherwise `unknown`. Network errors are `unknown`, except in own-proxy mode, where they count as failure.

**`isPlaceholderResponse`:** `contentType` starts `image/png`, and any of:
- `(status===200 && (contentLength==='34641' || bodyLength===34641))`;
- `(status===206 && /\/34641$/.test(contentRange))`.

### 7.2 Proactive path (the hot path, no detection)
Every matching imgur request is redirected by DNR before it reaches imgur (rules 100, 110, 200, 300). On a normal page nothing is detected and no messages are sent beyond batched `fixed` counts for imgur elements.

### 7.3 Reactive recovery ladders
| Item | Ladder |
|---|---|
| Embedded image | DNR → image head ▸ CSP violation: content-script `src` = head URL (isolated world) ▸ 336×478: SW verifies the head (memo 15 s). If it is healthy, the DNR simply didn't apply and the content script sets `src` = head; if it passes the placeholder through, the breaker records a failure and the next backend is used ▸ 260×180 or 256×256: SW verifies → next backend ▸ `error`: SW verifies (413 → skip DDG; down/bounced → breaker + next; backend-ok → blob) ▸ blob via `ibx:fetchMedia` (≤ 8 MiB) ▸ report `failed` (shown in popup with Open) |
| Embedded video | DNR → video head ▸ `error` code 4, or a media CSP violation → replaced by a Viewer embed iframe ▸ Viewer: remaining video chain ▸ poster + "Play as GIF" (animated only) + "Set up video" + Open on rimgo + Internet Archive |
| imgur iframe | DNR rule 200 → Viewer embed |
| imgur blockquote | content script → Viewer embed iframe |
| Navigation | Viewer ▸ still/video: chains ▸ post: oracle → single (render; small GIF-origin items as GIF) or album (rimgo → next healthy mirror (≤3 parallel checks) → built-in album via imgup listing → picker/Wayback links); 5-character gallery/tag/sub IDs skip the oracle and go straight to album ▸ listing: rimgo → picker |
| rimgo page 404 | content-script helper walks `#ibxnext` candidates (`/gallery/X` → `/a/X` → `/X`) |
| rimgo mirror struggling | helper banner → Viewer → `pickInstance` with the failure recorded |
| Head failure (global) | breaker opens after 3 failures in 5 min (from SW verification, `fetchMedia`, Viewer reports, probes) → `selectHead` changes → rules rebuilt → next dnrSafe eligible backend. Failures include DDG refusals and backends that pass imgur's placeholder through |
| Not geoblocked | canary `clear` ×2 → standby (rules removed) ▸ a placeholder sighting re-probes immediately → `active` → content script `sweep()` |

### 7.4 Limits
- Content script: 6 attempts per element; 3 recoveries per element per 60 s; batches of 50 events every 500 ms; 500 queued events before config.
- Blob: 8 MiB.
- Probes: 1 per backend per 30 min and 20 per hour, except an explicit Recheck; `ibx:probeRelay` at most once per 5 s. Closed heads are not probed in the background.
- Verification memo: 60 s per backend+URL; 15 s per backend for `placeholder`.
- Canary: once per 60 s unless user-initiated (or `install`/`startup`/`proxy`/`confirm`); placeholder re-probes in standby at most once per 15 s.
- Breaker cooldown: 2 min, doubling up to 6 h.
- Caches: oracle 24 h / 500; album 7 d / 200; rimgo health 10 min; URL memo 30 min / 500.
- Timeouts:

  | Operation | Timeout |
  |---|---|
  | canary | 10 s |
  | oracle | 6 s |
  | album listing | 10 s |
  | rimgo check | 6 s (pick budget 6 s) |
  | verify / probe | 8 s |
  | fetchMedia | 20 s |
  | Viewer video metadata | 10 s |

---

## 8. Test plan

### 8.1 Tooling (proven recipe [V])
- Node 24, npm 11. Exact dev deps: `puppeteer-core@25.14.0`, `web-ext@10.8.0`, `@puppeteer/browsers@3.2.5`.
- **Edge 155:** `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`, overridable with env `IBX_EDGE`.
- **Firefox 158:** `npm run browsers` installs into `.cache/browsers`. The harness globs `.cache/browsers/firefox/*/core/firefox.exe`, overridable with env `IBX_FIREFOX`. A copy already exists at `<scratch>\test-harness\browsers\firefox\win64-stable_158.0\core\firefox.exe`.
- **Commands:** `npm install` → `npm test` → `npm run lint` → `npm run e2e:edge` → `npm run browsers` → `npm run e2e:firefox`.

**`test/e2e/harness.mjs`:**
```js
const env = { ...process.env }; delete env.__COMPAT_LAYER;   // Bash/Claude env sets RunAsInvoker → Edge relaunches, puppeteer fails with "Code: 0"
// Edge (flag mode; verified headless & headed)
const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, env,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-edge-')),
  enableExtensions: true,
  args: [`--disable-extensions-except=${DIST_CHROMIUM}`, `--load-extension=${DIST_CHROMIUM}`] });
const sw = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://')
  && t.url().endsWith('/background/index.js'), { timeout: 15000 });   // never match another extension's worker
const base = `chrome-extension://${new URL(sw.url()).host}`;
// onInstalled opens pages/onboarding.html in every fresh profile: never use browser.pages()[0]; always browser.newPage(),
// and close any page whose URL ends with 'pages/onboarding.html' (poll for up to 5 s after launch).
// Fallback if --load-extension ever stops working: enableExtensions:[DIST], pipe:true, args:['--enable-unsafe-extension-debugging'] (CDP Extensions.loadUnpacked) [V]
// Firefox (WebDriver BiDi)
const ff = await puppeteer.launch({ browser: 'firefox', executablePath: FIREFOX, headless: true, env,
  args: ['-remote-allow-system-access'],
  extraPrefsFirefox: { 'extensions.webextensions.uuids': JSON.stringify({ 'imgur-unblock-uk@extension.local': UUID }) } });
await ff.installExtension(DIST_FIREFOX); await sleep(1500);
const ffBase = `moz-extension://${UUID}`;
// Extension pages in Firefox: page.goto(url, {timeout:4000}).catch(()=>{}) — the load event is never reported over BiDi [V]
```

**`server.mjs`:**
- `http.createServer` listening on `127.0.0.1:0`.
- Pages are loaded as `http://localhost:${port}/...` (**never** the IP).
- Per-path headers:
  - `/csp.html` → `Content-Security-Policy: default-src 'self' 'unsafe-inline'; img-src 'self' https://i.imgur.com blob: data:; media-src https://i.imgur.com blob:; frame-src https://i.imgur.com https://imgur.com`;
  - `/coep.html` → `Cross-Origin-Embedder-Policy: require-corp`.

**Other harness rules:**
- Extension state is read from an extension page: open `${base}/pages/options.html`, then `page.evaluate(() => (globalThis.browser ?? chrome).runtime.sendMessage({type:'ibx:getState'}))`, plus `declarativeNetRequest.getDynamicRules()`.
- Settings for a test are changed the same way, via `chrome.storage.sync.set({settings:{…}})`, then waiting 500 ms.
- Assertions use `naturalWidth/naturalHeight`, never `onerror` or `currentSrc`. `currentSrc` keeps the original URL after a redirect [V]. Viewer, popup and options assertions use only the §4.9 hooks.
- **rimgo is stubbed, never visited.** The harness does **not** change the User-Agent: rewriting the headless UA to get past Anubis is bot-wall evasion against volunteer servers, which §1.2 and §9 rule out for the harness as well as the extension. Instead, before any navigation that can reach a mirror, read `csConfig.rimgoOrigins` and call `page.setRequestInterception(true)`. For every request to one of those origins:
  - `GET /` → 200 `text/html` `<title>rimgo</title>`, so `checkInstance` sees `ok`;
  - a path listed as missing for the case (E5c: `/gallery/GlHuw`) → 404 `text/html` `<title>Not Found - rimgo</title>`;
  - any other path → 200 `text/html` `<title>stub - rimgo</title>`;
  - all other requests → `continue()`.

  Record the URL of every main-frame request to a mirror, and read the final location with `page.evaluate(() => location.href)`. This makes E5 and E5c deterministic and sends no test traffic to volunteer mirrors.
  - [U] Requests made by the Viewer extension page (`pickInstance`'s `GET /`) are expected to be intercepted too. If they are not, one real `GET /` per run reaches the mirror with the browser's own UA, which is acceptable.
  - [U] puppeteer's request interception over WebDriver BiDi in Firefox. If `setRequestInterception` or `respond()` is unsupported, run E5's album step and E5c in Edge only. In Firefox, assert only the first recorded mirror request URL and do not wait for the page.
- Mark the whole E2E suite as network-dependent. Re-run once on failure before reporting.

### 8.2 Test IDs (all verified live)
| Purpose | ID / URL | Expected |
|---|---|---|
| still JPEG | `z4d4kWk.jpg` | 683×1024, 146515 B ("Eyes of Sauron") |
| small JPEG | `J5LVHEL.jpg` | 242×266, 12609 B |
| PNG | `K0qfrNT.png` | 1280×1002, 130479 B |
| PNG small | `0uiTY6K.png` | 338×338, 92106 B |
| thumbnail | `z4d4kWkm.jpg` | 214×320 |
| `_d` resize | `z4d4kWk_d.webp?maxwidth=200&fidelity=grand` | width ≤ 200, not 336 |
| animated GIF | `r8KqkG2.gif` | 498×344, 2204916 B |
| animated GIF (GIF-origin, has mp4) | `X4HOGfd` | 720×404, 3019111 B |
| GIF just under the DDG cap | `006WHZ0.gif` | 10049617 B OK |
| GIF over the DDG cap | `00m4Rx0.gif` | 11229823 B → DDG 413 |
| native video | `1VkpwcL.mp4` / `.gifv` | 854×854, 4.17 s, 255567 B; poster `1VkpwcLh.jpg` 1024×1024 |
| seekable video | `001gEpY.mp4` | 11.43 s, 1657868 B |
| album | `imgur.com/a/0gqRnTf` | 5 PNGs, each 1125×2001 |
| gallery album | `imgur.com/gallery/1LklDUr` | 7 items, last `r8KqkG2.gif` |
| single-image gallery post | `imgur.com/gallery/0XP5I4z` | animated (GIF-origin) 500×251, 483093 B; rendered as the GIF (§5 M5 `renderSingle`) |
| slug gallery | `imgur.com/gallery/2019-hs-…-Rg9nY72` | id Rg9nY72 |
| 5-char album | `imgur.com/a/GlHuw`, `imgur.com/gallery/please-photoshop-away-the-kid-GlHuw` | 18 JPEGs via imgup; rimgo `/a/GlHuw` works, `/gallery/GlHuw` 404; `GlHuw.gifv` is an **unrelated** 172×216 GIF (ID collision) |
| removed | `zzzzzzz.jpg` | 161×81 |
| must-not-touch | `i.stack.imgur.com/abc.png` | 302 to i.sstatic.net (unchanged) |

### 8.3 E2E cases (`test/e2e/run.mjs`; run each in Edge and Firefox unless noted)
| # | Page / action | Assert |
|---|---|---|
| E1 | Baseline, no extension: `site/index.html` | `#a` z4d4kWk is 336×478; `<video>` error code 4 |
| E2 | `site/index.html` with the extension | z4d4kWk 683×1024; `.JPG` J5LVHEL 242×266; srcset K0qfrNT 1280×1002; `<picture>` webp m-thumb 214×320; `imgur.com/z4d4kWk.jpg` 683×1024; `i.imgur.io/J5LVHEL.jpg` 242×266; `_d.webp?maxwidth=200&fidelity=grand` 0 < w ≤ 200 |
| E3 | Same page: `fetch('https://i.imgur.com/J5LVHEL.jpg')` | 200, `image/jpeg`, 12609 B (CORS fixup) |
| E4 | Same page: `<video src="https://i.imgur.com/1VkpwcL.gifv" muted autoplay>` | `videoWidth===854` within 15 s (imgup) |
| E5 | Navigate to `https://i.imgur.com/z4d4kWk.jpg`, `https://imgur.com/gallery/0XP5I4z`, `https://i.imgur.com/1VkpwcL.gifv`, `https://imgur.com/a/0gqRnTf` (rimgo stubbed, §8.1) | URL starts with `<base>/pages/viewer.html#https://`; `body.dataset.state==='image'` and `#ibx-media` is 683×1024; for 0XP5I4z `#ibx-media` is an `<img>` 500×251 (GIF via DDG); for the gifv `#ibx-media` is a `<video>` with `videoWidth===854`; the album's first mirror request has an origin in `csConfig.rimgoOrigins` and pathname `/a/0gqRnTf` (allow 15 s). In Firefox, read the location via `page.evaluate` (BiDi reports `about:blank`) |
| E5b | `pages.albums='builtin'`, navigate to `imgur.com/a/0gqRnTf` | `#ibx-album[data-count="5"]`. Scroll with `window.scrollTo(0, document.body.scrollHeight)` every 300 ms until 5 `.ibx-item img` are `complete` (timeout 20 s; items render lazily within 800 px of the viewport). Each is 1125×2001 |
| E5c (Edge; Firefox if interception works) | Stub `/gallery/GlHuw` as missing; navigate to `https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw` | The Viewer skips the oracle (5-character gallery ID) and forwards to `/gallery/GlHuw#ibxnext=…`. The rimgo helper then moves on to `/a/GlHuw`. Final `location.pathname === '/a/GlHuw'` and `location.hash === ''`. This exercises §5 M5 routing, the `#ibxnext` validation and the helper |
| E6 | `site/embeds.html`: `<blockquote class="imgur-embed-pub" data-id="a/0gqRnTf">`, `<iframe src="https://imgur.com/a/0gqRnTf/embed?pub=true&context=false">`, `<iframe src="https://i.imgur.com/1VkpwcL.gifv">` | the blockquote is replaced by an iframe whose src starts with `<base>/pages/viewer.html?embed=1#`; the page receives `ibx:embedSize` messages from all three frames; the album and video frames end at height ≥ 120 px (the clamp floor is 80) |
| E7 | `site/csp.html` (Discord-like CSP) with z4d4kWk `<img>` and a 1VkpwcL `<video>` | img 683×1024 within 10 s (isolated-world src or blob); the `<video>` is replaced by a Viewer iframe; the frame is present |
| E8 | Disable site `localhost` (settings), reload `index.html` | z4d4kWk stays 336×478; clicking `<a href="https://imgur.com/gallery/0XP5I4z">` still lands on the Viewer |
| E9 | `settings.debug=true`. Wait until `getState().canary` has `at > 0` and `detail !== 'debug'` (the install canary finished), then until ≥ 16 s after that `at` (placeholder re-probes are limited to one per 15 s after the last real probe). Send `ibx:debugSetCanary {verdict:'clear', streak:2}`, assert the rules are exactly `[1,2]` (standby), **then** reload `index.html` | within 15 s the content script reports a placeholder (only one per page) → the canary re-probes `blocked` → rules are back → z4d4kWk becomes 683×1024 without a reload |
| E10 | `site/removed.html` (`zzzzzzz.jpg`) | 161×81; `img.dataset.ibx === 'removed'`; `img.src` unchanged 5 s later; tab stats `removed ≥ 1` |
| E11 | `site/large-gif.html` (`00m4Rx0.gif`) | ends either not 336×478 and naturalWidth > 0, or reported `failed` in tab stats (soft; network-dependent) |
| E12 | Popup: open `pages/popup.html?tab=<id>` in a tab (the popup accepts a `tab` query param for testing; otherwise it uses the active tab) | `#ibx-pill[data-effective="active"]` reads "Unblocking imgur"; `getState`: `effective==='active'`, `canary.verdict==='blocked'`, `heads.image.id==='ddg-proxy'`, `heads.video.id==='imgup'`, `permissions.tab===true` |
| E13 | `site/coep.html` with z4d4kWk | 683×1024 (CORP fixup) |
| E14 | `site/lazy.html` (the page script copies `data-src` to `src` after 500 ms) | 683×1024 |
| E15 (Edge only) | Own proxy: `test/e2e/proxy-server.mjs` (Node CONNECT proxy, Basic auth `user:pass`, on localhost). Open `<base>/pages/options.html#proxy`, fill `#proxy-scheme`/`#proxy-host`/`#proxy-port`/`#proxy-user`/`#proxy-pass`, then `page.click('#proxy-grant')`. CDP input is a trusted user gesture, which `permissions.request` requires | `permissions.contains({permissions:['webRequest','webRequestAuthProvider']})` is true. `#proxy-test` with the right creds gives `#proxy-result[data-result="uk-exit"]` (the machine is in the UK, so this proves the path works); with wrong creds, `auth-failed`. Afterwards the proxy setting is restored (`levelOfControl` not `controlled_by_this_extension`) |
| E16 | Mode `off` | `getDynamicRules` IDs are `[1,2]`; z4d4kWk 336×478 |
| E17 | `site/noimgur.html` (200 `data:` PNG images, no imgur) | after 3 s, `getState({tabId})` gives `tab.stats` all zero and `tab.items` empty |
| E18 | Failover: `backends.disabled=['ddg-proxy','ddg-ext']`, reload `index.html` | `heads.image.id==='imgup'`; rule 100's `regexSubstitution` starts with `https://imgup.uk/proxy/?url=`; z4d4kWk 683×1024 |
| E19 | No video relay: `backends.allowRelay=false` (community relays are off by default); navigate to `https://i.imgur.com/X4HOGfd.gifv` | `body.dataset.state==='no-video'`; clicking `#ibx-play-gif` gives `#ibx-media` 720×404 via DDG |
| E20 | `site/csp.html` also contains `<video muted><source src="https://i.imgur.com/1VkpwcL.mp4" type="video/mp4"></video>` | the `<source>` error (capture phase) replaces that video with an iframe whose `dataset.ibx==='embed'` and whose src starts with `<base>/pages/viewer.html?embed=1#` |
| E21 (Edge only) | SW restart: from a page CDP session send `ServiceWorker.enable` then `ServiceWorker.stopAllWorkers`, then reload `index.html` | z4d4kWk 683×1024 (the dynamic rules persist), and `ibx:getState` answers within 5 s. [U] If the extension worker survives `stopAllWorkers`, fall back to 40 s of idle with no extension page open |
| E22 | `site/embeds.html` also contains `<blockquote class="imgur-embed-pub" data-id="z4d4kWk">` | it becomes a Viewer embed iframe; inside the frame `body.dataset.state==='image'` and `#ibx-media` is 683×1024 |
| E23 | 403-page router: bring the extension to standby as in E9, then navigate the tab to `https://imgur.com/gallery/0XP5I4z` (no rule 300 in standby, so imgur's 403 page loads) | within 10 s the location starts with `<base>/pages/viewer.html#https://imgur.com/gallery/0XP5I4z`; within 20 s `getState().effective==='active'` (the router's placeholder report re-ran the canary) |

Unit tests (§5 M7) run in CI. E2E runs on this machine.

---

## 9. Risks, ethics, future work

### Risks
1. **Third-party dependency.**
   - DDG `/iu/` is undocumented and could add hotlink checks or limits.
   - imgup.uk is run by one operator and broke twice in 2025–26.
   - rimgo mirrors churn, and imgur throttles some of them (429).
   - Community relays are volunteer-run and share one codebase (correlated failure).

   Mitigations: chains, breakers, custom relays (self-host `misskey-dev/media-proxy`), and own-proxy mode. If imgur blocks DDG and imgup at once, images degrade to community/custom relays or fail visibly.
2. **The `.gifv` oracle is an imgur oversight.** If it closes, still and video URLs still work, because they are classified by extension. Posts then forward to rimgo (top-level), or show link cards (embed).
3. **imgup HTML format changes** break only the built-in album view and embed albums. rimgo still works for top-level pages.
4. **Video seeking** needs Range support: community relays or a custom relay. imgup plays but cannot seek.
5. **Fidelity.** DDG JPEGs lose APP0/APP1 metadata (a few bytes up to about 20 KB). pari and nekonet transcode to WebP. DDG caps at about 10 MiB.
6. **Privacy.** DDG, imgup, the rimgo mirror and relays see imgur URLs and the user's IP. The Referer is stripped. The ACAO fixup and the web-accessible viewer let sites detect the extension.
7. **Permissions.** `<all_urls>` shows a broad warning. Users who restrict site access lose redirects on those sites (the popup detects this).
8. **CSP edge cases.** Page code that keeps resetting `src` is bounded by the loop guard. CSS background images that fail are not detected.
   - **Shadow DOM is out of reach for recovery.** `load`/`error` from elements inside shadow roots are not composed, so they never reach the document-level capture listeners, and the MutationObserver does not see shadow trees. DNR still redirects those elements; only CSP/placeholder recovery and embed/video replacement are missing there.
   - **Tabs open before install or update (Chromium).** Chromium does not inject content scripts into already-open tabs, and old instances go inert after an update (§5 M4). DNR redirects still apply; recovery and embed replacement start after the tab reloads.
9. **Firefox:** the moz-extension UUID changes per install, so bookmarked viewer URLs break. Private windows need the user's opt-in.
10. **Store and ToS.**
    - imgur's UK exit is its own commercial decision (the ICO's wording). Personal viewing through a proxy is at most a grey area under imgur's ToS, which forbids scraping, framing and use as a CDN.
    - Don't market the extension as an age-gate bypass.
    - Similar extensions are listed on CWS and AMO, but acceptance is not guaranteed.
11. **Legacy 5-character IDs** are shared by images and albums. The Viewer avoids the oracle for 5-character gallery/tag/sub posts (§5 M5). A 5-character **`/{id}`** link still uses the oracle, which is right for imgur's own routing (`imgur.com/{id}` is the image page).
12. **Bot-check pages and `#ibxnext`.** [U] It is unverified whether Anubis, go-away or BunnyShield keep the URL fragment through their challenge redirect, because E2E stubs the mirrors (§8.1). If a challenge drops it, a `/gallery/{id}` 404 for an album never shared to the gallery stays on rimgo's 404 page. The user then has to use the Viewer's [Use a different mirror] or the built-in album view.
13. **Alarms** are re-created by `ensureAlarms()` on every `applyState` and at SW start. If an alarm is lost and neither has run yet, the worst case is a stale canary until the next `applyState`, or an expired pause that `getState` clears when the popup opens (§5 M2).

### Ethics baked into the design
- No UA spoofing and no bot-wall evasion, in the extension **and** in its test harness (E2E stubs rimgo mirrors instead of visiting them, §8.1).
- No Photon `.io` trick.
- Volunteer relays are opt-in with disclosure.
- Probe and canary budgets are capped.
- Wayback is user-initiated only.
- No telemetry.

### Future work
- A self-hosted relay template plus documentation (misskey-dev/media-proxy behind Cloudflare).
- `use_dynamic_url` for the viewer [U].
- Streaming blob fallback via a Port for large media.
- A Firefox Android test pass.
- Longer-term rimgo reliability ranking.
- i18n.
- An optional per-tab DNR action counter.
- Album metadata from a user-configured non-UK fetcher (own proxy covers this today).

---

## 10. Architect's live verification log (2026-10-16, GB IP)

Scratch: `<scratch>\lead-architect\`
1. **ES-module backgrounds:** in Edge 155, `{"service_worker":"bg.js","scripts":["bg.js"],"type":"module"}` loaded and imported `./lib/a.js`, and dynamic rules were applied. In Firefox 158 the same manifest ran as an event page (ping returned `lib-ok`; rule IDs `[1,2,3,4]`).
2. **DNR `sub_frame` redirect** (`viewer.html?embed=1#\0`) for `imgur.com/a/0gqRnTf/embed?...` and `i.imgur.com/1VkpwcL.gifv` iframes worked in **both** engines. It still worked under the page CSP `frame-src https://imgur.com https://i.imgur.com`.
3. **The web-accessible `viewer.html` in a third-party iframe** loaded its non-WAR `viewer.js` (module), `../lib/a.js` and `../ui/tokens.css`, and `postMessage`d its parent, in both engines.
4. **Dynamic `modifyHeaders` ACAO/CORP fixup:** page `fetch()` after the redirect returned 200 `image/jpeg` 12609 B in both engines.
5. **DNR main_frame redirect** to `viewer.html#\0` for `imgur.com/gallery/1LklDUr?x=1` worked in both engines.
6. **A classic content script** at `document_start` in all frames read `storage.local` and `runtime.getURL` in both engines.
7. **`.gifv?ibx=1`** returned z4d4kWk 200 (6601 B), 1VkpwcL 200, X4HOGfd 200, and 0gqRnTf 301 → `https://imgur.com/`. X4HOGfd has `prefer_video: true` despite being GIF-origin, so `og:video` is the discriminator.
8. **imgup album listing** (encoded `url=`): `a/0gqRnTf` gave 5 PNGs in order; `gallery/1LklDUr` gave 7 items ending `r8KqkG2.gif`; `gallery/0XP5I4z` gave `0XP5I4z.gif` plus the `0XP5I4zh.jpg` poster; `a/zzzzzzz` gave `zzzzzzz.jpg` (a 200 shell). Latency was 0.22–0.8 s.
9. **`rimgo.codeberg.page/api.json`** returned 200, 7937 B, with 23 clearnet entries. The data-collection notes in §4.8 come from it.

---

## 11. Revision notes (v1.0 → v1.1, 2026-10-16)

Inputs: the MV3-correctness review (15 items) and the coverage/buildability review (24 items). Neither review raised a blocker.
- Every major item was applied, except sub-point coverage 6(d), which was rejected (§11.3).
- Every minor item was applied. Two were applied in a modified form: coverage 15's UA change and coverage 19's manual redirects (§11.3).
- Doubtful claims were re-checked live (§11.5). v1.0 is backed up at `<scratch>\spec-revise\SPEC.v1.0.backup.md`.

**New files:**
- `src/background/breaker.js` (M2, pure)
- `src/lib/secrets.js` (M3)
- `test/unit/breaker.test.mjs` (M7)
- fixtures `gifv-GlHuw.html`, `gifv-0XP5I4z.html` and `imgup-gallery-GlHuw.html` (M7)

**New contract surface:**
- §4.9 test hooks
- `ibx:probeRelay`
- `directUrl`, `RESERVED_SINGLE`, `UNSUPPORTED_FIRST`, `SAFE_PATH_RE`
- `getPause`/`setPause`/`onPauseChanged`
- storage.local `pause`; IndexedDB `ibx/secrets`
- `csConfig.backendPrefixes`
- `StateSnapshot.permissions.tab`
- the `bounced` classification

### 11.1 Applied: MV3-correctness review
| # | Sev | Change | Where |
|---|---|---|---|
| 1 | major | `runtime.onMessage` listeners must be plain non-async functions. The exact listener shape is given, and `messages.js` exports `dispatch` [V: the reviewer's probe got `true` instead of the reply in both engines] | §4.0, §5 M2 `index.js`/`messages.js`, §6 |
| 2 | major | `ensureAlarms()`: periodic alarms are re-created when missing, and `ibx-unpause` is kept in sync with the pause. It is called from `applyState` and at SW start | §5 M2, §6, §9 risk 13 |
| 3 | minor | Rule 100 gets `excludedResourceTypes:['main_frame','sub_frame']`. dnr-sim models `excludedResourceTypes` and translates `\N` → `$N` | §1.3, §4.5, §6, §5 M7 |
| 4 | minor | "Try direct" uses `directUrl(p)`. A video or post links to `imgur.com/{id}?ibx=1`, because the `.gifv` 302 drops the query [V] | §4.7.2, §5 M5 |
| 5 | minor | Namespace guard `browser?.runtime?.id ? browser : chrome` | §4.0, §4.7.1, §5 M4, §6 |
| 6 | minor | Sync quota: `disabledSites` capped at 100 entries of ≤ 100 chars; `saveSettings` throws above 8000 B (merged with coverage 21) | §4.1.1, §4.7.5, §5 M6 |
| 7 | minor | Content-script context invalidation: try/catch everywhere and permanent inert mode. Chromium does not inject into tabs that were already open | §5 M4, §9 risk 8 |
| 8 | minor | `permissions.request` is the first statement of its click handler, and the background relies on `permissions.onAdded` | §4.0, §5 M6, §4.9 |
| 9 | minor | Badge timing: on `loading` only in-memory clears for tabs that have stats; `'off'` is set on `complete`; counts are set on flush | §5 M2 `tabs.js` |
| 10 | minor | `openOptionsPage()` replaced by `tabs.create(options.html#video)` | §5 M5 |
| 11 | minor | Remembered proxy credentials move from `storage.local` to extension-origin IndexedDB (`lib/secrets.js`) and are copied to `storage.session` at startup | §4.1.2, §4.1.2a, §4.7.11, §5 M2, §5 M6 |
| 12 | minor | `StateSnapshot.permissions.tab` (per-origin `contains`). The popup banner keys off it | §4.2, §5 M2, §5 M6, E12 |
| 13 | minor | `match_about_blank: true`. Added: such frames take their site from `self.origin`, because otherwise the disabled-site list would not apply inside them | §5 M1, §5 M4 `SITE_HOST`, §6 |
| 14 | minor | Background constraints: static imports only, no DOM APIs | §4.0, §5 M3, §6 |
| 15 | minor | Harness SW predicate `endsWith('/background/index.js')`; E15 grants permissions with a real click; E9 waits ≥ 16 s after the install canary and asserts `[1,2]` before reloading | §8.1, §8.3 |

### 11.2 Applied: coverage/buildability review
| # | Sev | Change | Where |
|---|---|---|---|
| 1 | major | Classification step 3: `/{x}` or `/{x}/embed` with a reserved word → listing. Extended beyond the review: imgur's own info pages (`about`, `privacy`, `rules`, …) are `unsupported`, because forwarding them would show the mirror's own page. `/gallery`, `/rising` and `/discover` map to `/trending` | §4.7.2, §4.8, §5 M5, §5 M7 |
| 2 | major | 5-character gallery/tag/sub posts skip the `.gifv` oracle and go to `album(p)`. `fetchAlbumItems` reports `self-only` separately, and `renderAlbum` then asks the oracle. Fixtures and E5c added [V: `GlHuw.gifv` is an unrelated 172×216 GIF; imgup lists 18 JPEGs] | §4.7.6, §5 M5, §5 M7, §8.2, §8.3 |
| 3 | major | Option (a): `renderSingle` shows a GIF-origin item of ≤ 8 MiB as its GIF through `renderImage`, which needs no video relay; larger items go to `renderVideo`. E5's 500×251 assertion now matches the routing [V: DDG `0XP5I4z.gif` is 500×251] | §5 M5, §8.2, §8.3 E5 |
| 4 | major | New §4.9 DOM test hooks for the Viewer, popup, options and onboarding. M5 and M6 must emit them; E2E uses only them | §4.9, §5 M5, §5 M6, §8 |
| 5 | major | E15: fill the form, `page.click('#proxy-grant')`, then assert `permissions.contains` before testing | §4.9, §5 M6, §8.3 |
| 6 | major | (a) `refused` counts as `fail` for images (`breaker.outcomeFor`). (b) A 336×478 image on the DNR path or the current path calls `recover('placeholder', 'dnr' or current)`, and the SW verifies the backend (resolve step 4, with a verify memo). A healthy head means the DNR did not apply, so the head is returned; a pass-through means `fail` and the next backend. (c) The Viewer treats `placeholder` as a failure and `genuine` as a success. A custom relay is enabled only after the `ibx:probeRelay` probe gate. (d) Rejected (§11.3) | §4.2, §4.6, §5 M2, §5 M4, §5 M5, §5 M6, §7 |
| 7 | major | `classifyRimgoHome`: `ok` only for a 200 rimgo page; any other 4xx without a challenge marker is `down`. Six test cases added [V: darkness 404 text/plain 19 B; live instances `<title>rimgo`] | §4.8, §5 M7 |
| 8 | major | `pauseSession` removed. The pause moves to storage.local `pause` (`getPause`/`setPause`), and `computeEffective(settings, rt, pausedUntil, now)` treats -1 as paused. `ibx-unpause` comes from `ensureAlarms`. The 403 router is off while paused, and paused now makes the content script inert | §2.1, §4.1, §4.2, §5 M2, §5 M4, §5 M6, §5 M7 |
| 9 | minor | `'confirm'` added to the canary debounce exemptions | §5 M2 `canary.js`, §7.4 |
| 10 | minor | `MEDIA_HOSTS` adds `p.imgur.io` and `img.imgur.io`; `EMBED_FRAME_RE` widened; new parse rows | §4.7.2, §5 M4 |
| 11 | minor | The still-extension regex is anchored to the id; favicon test added [V: every sampled `.gifv` page has `favicon.ico`] | §4.7.6, §5 M7 |
| 12 | minor | `'too-large'` removed from the resolve reasons; the dead renderAlbum clause deleted; [U] for native-video album items | §4.2, §5 M5 |
| 13 | minor | The Viewer handles `genuine` (success) and `backend-ok` (next backend) | §5 M5 |
| 14 | minor | `#ibxnext` open redirect closed: `SAFE_PATH_RE` plus a same-origin check, with tests | §4.7.7, §5 M4, §5 M7 |
| 15 | minor | SW predicate; never `pages()[0]`; onboarding tabs closed; E9 waits for the install canary. The UA part was modified (§11.3) | §8.1, §8.3 |
| 16 | minor | E5b scrolls until 5 items are complete; items have `min-height:200px` | §4.9, §5 M5, §8.3 |
| 17 | minor | E6 asserts height ≥ 120 px | §8.3 |
| 18 | minor | Same as MV3 item 3 | §4.5 |
| 19 | minor | Bodies are aborted after the headers, and video verification sends `Range`. Bounce detection was modified (§11.3) | §4.7.4, §5 M2 `fetchAndClassify`, §7.1 |
| 20 | minor | The breaker state machine moves to pure `src/background/breaker.js`, with `breaker.test.mjs`; tests may import it | §3, §5 M2, §5 M7 |
| 21 | minor | Same as MV3 item 6 | §4.1.1 |
| 22 | minor | `csConfig.backendPrefixes` (built-in and custom); the content script uses it for CSP matching | §4.1.2, §5 M2, §5 M4 |
| 23 | minor | Shadow DOM declared out of scope | §5 M4, §9 risk 8 |
| 24 | minor | New E2E cases E18 (failover), E19 (no video relay), E20 (`<source>`), E21 (SW restart), E22 (single-image blockquote), E23 (403 router) | §8.3 |

### 11.3 Rejected or modified
- **Coverage 6(d), background probing of a closed head every 30 min: rejected.** With 6(b), the first DNR-path placeholder or error already makes the SW verify the head. Probing healthy heads all day would add about 100 third-party requests per user per day for no visible gain.
- **Coverage 15, `page.setUserAgent` (Edge only) for rimgo navigations: modified.** The harness now changes no UA at all and stubs mirror traffic with request interception. Rewriting the headless UA to pass Anubis is bot-wall evasion against volunteer servers, which §1.2 and §9 forbid. It also made E5 flaky and sent test traffic to volunteers.
- **Coverage 19, `redirect:'manual'` with `opaqueredirect` → `down`: modified.** It would permanently fail any custom relay that legitimately redirects to a CDN. Redirects are still followed, and the new `bounced` classification catches a final URL on an imgur host or on another backend's prefix, which is exactly the self-hijack case.
- **MV3 6, alternative "store `disabledSites` under its own sync key": not taken.** A second key has the same 8 KB per-item limit, so one key with a size check is simpler.
- **MV3 5, alternative "raise `minimum_chrome_version` to 148": not taken.** The `runtime.id` guard keeps Chromium 121–147 working.

### 11.4 Architect changes made for coherence (not raised by either review)
- `breakersView()`: lib functions read `.state`, so they must see a derived `half-open`. Stored states are now `closed`/`open` only.
- `tabs.js` probes the canary on a placeholder report only in `standby`.
- The 403 router sends its placeholder report immediately, because the 500 ms batch would be lost to the navigation.
- `fetchWithTimeout` honours `init.signal`.
- "Reset all settings" also clears the pause and the remembered credentials.
- `ibx-unpause` calls `setPause(0)`, and `getState` repairs an expired pause.
- M2 acceptance checks the alarms.
- The Viewer states `forwarding`, `no-mirror` and `no-video` are set explicitly, and `#ibx-media` is reserved for the main media.
- `browsingActivity` is marked [V], and the `websiteActivity` fallback was dropped.
- The E5/E12 assertions use the hooks; E12 also checks `permissions.tab`.
- New §9 risks 11–13; the ethics line now covers the harness.
- Fixed a v1.0 Markdown defect: the `rimgoHealth` row in §4.1.2 had unescaped `|` and rendered with extra columns.

### 11.5 Live checks by the reviser (2026-10-16, GB IP)
Downloads are in `<scratch>\spec-revise\dl\`.
1. `i.imgur.com/GlHuw.gifv?ibx=1` (`Accept: */*`) → 200, 8199 B. It has `videoItem` and no `og:video`, is 172×216 and 48538 B, with an Italian title. imgup `gallery/GlHuw` and `a/GlHuw` → 18 JPEGs, first `jSMXcyr`, last `TOlmafl`, shape `list`.
2. With a navigation `Accept`:
   - `i.imgur.com/1VkpwcL.gifv?ibx=1` → 302 `https://imgur.com/1VkpwcL` (marker dropped);
   - `i.imgur.com/1VkpwcL?ibx=1` → 302 `https://imgur.com/1VkpwcL?ibx=1`;
   - `m.imgur.com/a/0gqRnTf?ibx=1` → 301 `https://imgur.com/a/0gqRnTf?ibx=1`.
3. The `.gifv` pages of z4d4kWk, X4HOGfd and 1VkpwcL each contain `<img src="//i.imgur.com/favicon.ico">`. On z4d4kWk it follows the real `<img>`.
4. Framing headers:
   - DDG: `X-Frame-Options: SAMEORIGIN` and CSP `frame-ancestors 'self' https://html.duckduckgo.com`;
   - imgup: `X-Frame-Options: SAMEORIGIN` and `Access-Control-Allow-Origin: *`.
5. DDG `0XP5I4z.gif` → `image/gif`, 483093 B, GIF89a 500×251. Its oracle → animated, 500×251, 483093 B, title "MHW".
6. rimgo home pages:
   - `rimgo.darkness.services/` → 404 `text/plain`, 19 B (`404 page not found`);
   - `r.opnxng.com/` and `imgur.artemislena.eu/` → 200 `<title>rimgo` (curl UA).
7. `ymFAV.gifv` → 200, and imgup `gallery/ymFAV` → `self-only` `[ymFAV.jpg]`. So the new 5-character route still renders a legacy single-image post, through `self-only` and then the oracle.
8. The reviewers' recorded probe output was read as data (`scratchpad\spec-review-mv3\*.txt`). The async-listener pitfall reproduced in Edge and Firefox, `excludedResourceTypes` matched as stated, and Firefox listed `browsingActivity` under `data_collection`.
