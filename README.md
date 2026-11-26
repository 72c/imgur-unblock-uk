# Imgur Unblock (UK)

[![CI](https://github.com/72c/imgur-unblock-uk/actions/workflows/ci.yml/badge.svg)](https://github.com/72c/imgur-unblock-uk/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A browser extension that lets you see imgur images, videos and albums in the United Kingdom, where
imgur blocks UK visitors. It works in Chromium browsers (Edge and Chrome 121 or newer, tested on
Edge 155) and Firefox 142 or newer (tested on Firefox 158). Both builds come from one Manifest V3
source tree.

It needs no configuration. Imgur content keeps working wherever it appears: on Reddit, forums, chat
apps, news sites and imgur links you click. Nothing is sent to the developer.

> [`SPEC.md`](SPEC.md) is the authoritative design document. This README is the user and developer guide.

## Contents

- [What it does](#what-it-does)
- [Install](#install)
- [Using it](#using-it)
- [What's sent where (privacy)](#whats-sent-where-privacy)
- [Own-proxy mode](#own-proxy-mode)
- [Self-hosting a relay (misskey-dev/media-proxy)](#self-hosting-a-relay-misskey-devmedia-proxy)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Running the tests](#running-the-tests)
- [Development](#development)
- [License](#license)

## What it does

Since imgur's UK exit, a UK browser receives a 336x478 "not available" placeholder in place of every
imgur picture. Videos fail, and imgur pages answer `403 Content Not Available`. The extension sends
imgur requests to services outside the UK that fetch the content for you:

| Content | What happens | Default route |
|---|---|---|
| **Images** (`<img>`, `srcset`/`<picture>`, CSS backgrounds, `fetch()`) on `i.imgur.com`, `i.imgur.io`, `p.`/`img.imgur.*`, `imgur.com/{id}.{ext}` | Redirected at the network level, before the request reaches imgur | DuckDuckGo's image proxy, then imgup.uk, then community relays (if you enable them) |
| **Videos** (`.gifv`, `.mp4`, `.webm`) | Redirected to a video-capable relay. If none works, you get the poster image plus a "Play as GIF" button for GIF-based items | imgup.uk (community relays with seeking are opt-in) |
| **Links** to imgur images, videos and single posts | Open in the extension's built-in **Viewer** page | Viewer |
| **Links** to albums, galleries, users, tags and the home page | Forwarded to a **rimgo** mirror (an open-source imgur front-end run by volunteers). Albums can use the built-in album view instead | `r.opnxng.com`, with automatic switching to another healthy mirror |
| **Embeds** (imgur blockquote widgets, imgur iframes, imgur `<video>`) on other sites | Rendered by the Viewer in embed mode, including on sites with a strict Content Security Policy | Viewer embed |

It also:

- **Heals itself.** Every kind of content has a chain of backends. When one fails repeatedly, a
  circuit breaker takes it out of the chain and the next one becomes the network-level default. A
  small budgeted test brings it back once it works again.
- **Stands down when it isn't needed.** A periodic geoblock check, the "canary", notices when imgur
  works directly, for example on a VPN or abroad. The extension then removes all of its redirects and
  shows a grey icon, and switches back on as soon as blocking returns.
- **Offers own-proxy mode** (opt-in). It sends only imgur traffic through your own non-UK proxy, so
  you get the real imgur, including comments, the API and login. See [Own-proxy mode](#own-proxy-mode).

What it will never do: change your User-Agent, solve or bypass anyone's bot checks, scrape through
translation proxies, use the Internet Archive without your click, or collect any telemetry.

## Install

Building needs only [Node.js 24](https://nodejs.org/); it uses no npm packages. `npm install` is
needed only for linting, packaging, `web-ext` and the tests.

```sh
npm run build        # writes dist/chromium and dist/firefox
```

The build copies `src/` and writes a browser-specific `manifest.json`. It fails with a list of
missing files if part of the source tree is absent (see [Development](#development)).

### Edge or Chrome (load unpacked)

1. Run `npm run build`.
2. Open `edge://extensions` (or `chrome://extensions`) and switch on **Developer mode**.
3. Click **Load unpacked** and choose the `dist/chromium` folder.
4. A welcome page opens and checks your connection. Pin the toolbar button if you like.

To update, rebuild and click the extension's **Reload** button. Then reload any tabs that were already
open, because Chromium doesn't re-inject content scripts into existing tabs. Network-level redirects
work in them right away.

### Firefox

- **For development: a temporary add-on.** Firefox removes it when it restarts.
  - `npm install`, then `npx web-ext run -s dist/firefox`. This starts a clean Firefox profile with the
    add-on loaded. Add `--firefox="path/to/firefox.exe"` to use a specific Firefox, such as the one
    that `npm run browsers` downloads into `.cache/browsers`.
  - Or open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick
    `dist/firefox/manifest.json`.
- **For permanent use: a signed XPI.** Release Firefox only installs add-ons that Mozilla has signed.
  An *unlisted* signature is for add-ons you distribute yourself, and it never appears on
  addons.mozilla.org (AMO).
  1. Create API credentials at <https://addons.mozilla.org/developers/addon/api/key/>.
  2. Run `npm run build`, then
     `npx web-ext sign --channel=unlisted -s dist/firefox --api-key=<JWT issuer> --api-secret=<JWT secret>`.
  3. Install the `.xpi` from `web-ext-artifacts/` through `about:addons`, then the gear menu, then
     **Install Add-on From File…**.

  The add-on id is `imgur-unblock-uk@extension.local`. If AMO refuses it because the id is already
  taken, set your own id in `src/manifest.firefox.json`. The end-to-end harness assumes the default id.

Firefox asks for access to all websites at install time. If you decline, or later revoke it under
`about:addons` → Imgur Unblock → Permissions, the popup and the welcome page offer a **Grant access**
button. To use the add-on in private windows, set **Run in Private Windows** to *Allow* in `about:addons`.

### Permissions, and why

| Permission | Why |
|---|---|
| Access to all websites (`<all_urls>`) | A redirect of an image on a page needs access to that page as well as to imgur. It also lets the background fetch relays without CORS problems, and lets the content script repair images and embeds on any site |
| `declarativeNetRequestWithHostAccess` | All redirects and header fixes. It adds no "block content on any page" warning |
| `storage`, `alarms` | Settings and caches; the periodic geoblock check, health tests and mirror-list refresh |
| `proxy` | Own-proxy mode only. Chromium refuses it as an optional permission, so it is requested at install there. It adds no warning beyond "Read and change all your data on all websites". In Firefox it is optional and is requested when you set up own-proxy mode |
| `webRequest`, `webRequestAuthProvider` (optional) | Only for a proxy with a username and password. They are requested when you set that up |

The extension does not request `tabs`, `scripting`, `webNavigation` or `downloads`.

## Using it

**Toolbar icon.** The icon is blue while the extension is relaying (or using your own proxy). It is grey
while it stands by, is paused or is switched off. The badge counts the imgur items it fixed on the
current page. It shows `!` when something failed or a video needs a relay, and `off` when you have
switched the extension off for that site.

**Popup.**
- A status line: *Unblocking imgur*, *Standing by: imgur works directly here*, *Own proxy: host:port*,
  *Paused until …* or *Off*.
- The main on/off switch and **Pause** (1 hour, until the browser restarts, or resume).
- A per-site switch, with what was fixed on this page. Each listed item has an **Open** link.
- Which route images, videos and pages currently take.
- **Recheck**, **Options**, *What's sent where* and **Copy diagnostic**.

**Options** has these sections:
- **General:** mode (*Auto*, recommended; *Always relay*; *Own proxy*; *Off*), pause, and the badge count.
- **Sites:** the sites where the extension is switched off. Links to imgur from those sites still
  open in the Viewer.
- **Images:** the image chain, with each backend's live health and an on/off switch, plus up to three
  custom relays.
- **Video:** imgup.uk, community relays, a "prefer seekable relays" switch, a custom video relay and a
  **Test video** button.
- **Pages:** which rimgo mirror to use, with country, data-collection note, health and latency.
  Also custom mirrors, automatic switching, and whether single posts and albums open in the Viewer or
  on rimgo.
- **Own proxy**, **Privacy** and **Diagnostics:** the state snapshot, a local log, export, *Recheck
  all* and *Reset all settings*.

**Viewer.** Imgur links open in an extension page that shows the image or video and its size, type and
route. It offers *Copy imgur link*, *Download*, *Open on rimgo* and *Open on imgur.com (works only with
a VPN)*. When an image is gone it offers *Try Internet Archive copy*.

## What's sent where (privacy)

Every request below goes from **your browser**, so each service also sees your IP address. The
extension removes the `Referer` header from relay requests, so a relay doesn't learn which page you
were on. Nothing is ever sent to the developer, and there is no telemetry of any kind.

| Who | What they see | When |
|---|---|---|
| **DuckDuckGo** (`proxy.duckduckgo.com`, `external-content.duckduckgo.com`) | The URL of each imgur image you load | Every imgur image: this is the default image route |
| **imgup.uk** (one operator) | Imgur video URLs; image URLs when DuckDuckGo fails; album IDs for the built-in album view. *imgup.uk sees which imgur videos and albums you open.* | While **Use imgup.uk relay** is on, which is the default |
| **Community relays**: `media-proxy.jiskey.dev`, `resp.pari.network`, `proxy.nekonet.cyou`, `proxy.misskey.online` | The image and video URLs they relay. *These servers are run by volunteers for their own communities. Use sparingly.* | Only if you switch community relays on (off by default) |
| **Your custom relays** | The image and video URLs you route to them | Only if you add one |
| **Your rimgo mirror** (default `r.opnxng.com`) | The imgur pages you open: posts, albums, galleries, users, tags. Also a health check of the mirror's home page | When you open such a link. Health checks cover your mirror and, when it is down, up to three alternatives |
| **rimgo.codeberg.page** | A download of the public list of rimgo mirrors | Once a week and on install |
| **imgur** (`i.imgur.com`) | A request for one small test image to detect the geoblock, and a metadata request (`{id}.gifv`) for items you open in the Viewer | The test runs every 30 minutes, at browser start, on install and when you click Recheck, and when you open the toolbar popup if the last check is more than 5 minutes old, and when the welcome page opens |
| **Internet Archive** (`web.archive.org`) | The imgur URL | Only when you click a *Try Internet Archive* button |
| **Your own proxy** | All traffic to imgur hosts | Own-proxy mode only |

More details:

- **Health tests.** When a backend has failed, it gets one small known test image (or the first 1 KB of
  a known video) at most once every 30 minutes, and at most 20 such tests are sent per hour in total.
  Healthy backends are not tested in the background. Clicking **Recheck** in the popup tests the
  current image and video routes straight away.
- **Detectability.** Websites can tell that the extension is installed. The Viewer is a web-accessible
  page, and relay responses get permissive CORS headers so that page scripts can still use the images.
  For the same reasons a page can see which relay served an image, including the full address of a
  custom relay.
- **Local data only.** Settings sync through your browser account if you use browser sync, like any
  extension's settings. The diagnostics log stays on your device and holds only imgur URLs, never the
  pages you visited.
- **Data-collection declaration.** In Firefox the add-on declares the `browsingActivity` data
  collection permission, because imgur URLs you view are sent to the third parties listed above.

## Own-proxy mode

If you have a proxy server outside the UK (a VPS, a paid proxy, or a home connection abroad), own-proxy
mode sends **only imgur traffic** through it. That covers `imgur.com`, `*.imgur.com`, `imgur.io` and
`*.imgur.io`, except `i.stack.imgur.com`, which stays direct. All your other traffic is unaffected. You
get the real imgur, including the API, comments and logging in, and none of the relays or mirrors
above are involved.

Set it up in **Options → Own proxy**:

1. Enter the **scheme** (HTTP, HTTPS, SOCKS5 or SOCKS4), **host** and **port**. Add a **username** and
   **password** if your proxy needs them.
2. Click **Allow proxy access**. Firefox asks for the `proxy` permission, plus `webRequest` and
   `webRequestAuthProvider` when a password is used. Chrome/Edge ask for `webRequest` and
   `webRequestAuthProvider`, and only when a password is used.
3. Click **Test connection**:

   | Result | Meaning |
   |---|---|
   | Working (n ms) | Imgur answers normally through the proxy |
   | Your proxy's exit is in the UK, or it isn't being used | Imgur still sees a UK address |
   | Imgur blocks this server's IP — try another location | Imgur refuses that server, as it does for many datacenter and VPN addresses |
   | Wrong username or password | The proxy rejected the credentials |
   | Can't reach the proxy | Wrong host or port, the proxy is offline, or a firewall is in the way |
   | Another extension (e.g. a VPN) controls proxy settings | Chromium has a single proxy setting, and another extension holds it |
   | Permission needed | Click **Allow proxy access** first |

4. Click **Save & use own proxy**.

The password is kept only for the browser session unless you tick **Remember password on this
device**. It is then stored *unencrypted* in the extension's own database on this device. It is never
stored in synced settings or anywhere a web page can reach. **Forget password** deletes it.

While own-proxy mode is on, the geoblock check keeps running through your proxy. If the proxy stops
working, the extension falls back to the relays automatically (the popup says *Own proxy unavailable —
using relays*) and returns to the proxy when it recovers.

Caveats:
- Chrome/Edge have one global proxy setting, and a VPN or proxy extension can take it over.
- The extension applies the proxy with a PAC script that sends everything except imgur `DIRECT`. On a
  network that requires a corporate proxy, that bypasses it for non-imgur traffic.
- Chrome/Edge cannot log in to SOCKS5 proxies, so the form blocks that combination. Use an HTTP(S) proxy
  with a password, or a SOCKS5 proxy without one.
- Private windows are not supported in own-proxy mode (and InPrivate/Incognito windows not at all in
  Edge/Chrome; see [Limitations](#limitations)).

## Self-hosting a relay (misskey-dev/media-proxy)

The built-in relays are free services run by other people. For something you control, run
[misskey-dev/media-proxy](https://github.com/misskey-dev/media-proxy), the media proxy behind the
Misskey community relays, on a small server **outside the UK**. Add it as a custom relay and the
extension puts it first in the chain.

1. **Get a non-UK server** with a domain name that points to it. Imgur geoblocks UK addresses, and it
   also refuses some datacenter ranges, so step 4 checks for both.
2. **Install media-proxy** (Node.js and pnpm). Upstream recommends `libjemalloc2`, because the proxy
   uses sharp.
   ```sh
   git clone https://github.com/misskey-dev/media-proxy.git
   cd media-proxy
   NODE_ENV=production pnpm install
   # create config.js as described in the upstream README (keep allowedPrivateNetworks: [])
   pnpm start            # listens on port 3000; upstream shows a systemd unit for running it permanently
   ```
3. **Put HTTPS in front, and limit what it serves.** An open media proxy can be abused by anyone who
   finds it, and **the relay address is not a secret**: websites you visit can read it. The extension
   redirects page requests for imgur images to your relay (so a page script sees the final URL), adds
   permissive CORS headers to its answers, and writes the relay URL into images it repairs. So do not
   rely on a secret path, a token in the URL or any other password in the template. Protect the relay
   on the server instead:
   - let it fetch **imgur only** (`https://i.imgur.com/…`), so it cannot be used as a proxy for
     anything else;
   - if your home address is fixed, also allow only that address (an IP allow-list).

   The extension removes the `Referer` header from relay requests, so referer checks cannot protect
   the relay either. For example, with [Caddy](https://caddyserver.com/), which obtains the certificate
   itself (drop the `remote_ip` line if your address changes):
   ```caddy
   relay.example.org {
       @imgur {
           expression {query.url}.startsWith("https://i.imgur.com/")
           remote_ip 203.0.113.7
       }
       handle @imgur {
           reverse_proxy 127.0.0.1:3000
       }
       handle {
           respond 403
       }
   }
   ```
4. **Check it from your UK connection:**
   ```sh
   curl -s -o test.jpg -w "%{http_code} %{content_type} %{size_download}\n" \
     "https://relay.example.org/?url=https://i.imgur.com/J5LVHEL.jpg"
   ```
   Expect `200 image/jpeg 12609`. The answer `200 image/png 34641` is imgur's "not available" image,
   which means imgur sees your server as being in the UK, or blocks it. If you get a 404 instead, use
   the `/{filename}?url=` form that Misskey itself uses, for example
   `https://relay.example.org/image.webp?url=…`, here and in the template below.
5. **Add it to the extension.** In **Options → Images** (and/or **Video**), add a custom relay with a
   label and this template:
   ```text
   https://relay.example.org/?url={url}
   ```
   When you save, the extension fetches a known test image (or video) through the relay. It switches
   the relay on only if the result is exactly right. A relay that passes imgur's UK placeholder
   through, or bounces back to imgur, is saved switched off, with an explanation.

Template rules:
- `https://` only, 12–300 characters, not an IP address or `localhost`.
- It must contain exactly one `{url}` (recommended: the raw imgur URL, which allows network-level
  redirects) or `{enc}` (the URL percent-encoded, used only by the Viewer and page-repair paths).
- No `#`, `\`, `"` or spaces.
- At most three custom relays.
- The template is visible to the websites you visit (see step 3): never put a password, token or
  secret path in it.
- It is saved in the form the browser requests, for example `https://relay.example.org?url={url}`
  becomes `https://relay.example.org/?url={url}`.

media-proxy answered Range requests on the volunteer deployments tested while designing this
extension, so seeking in videos usually works. The Viewer still shows its "seeking may not work" note
for custom relays, because it cannot tell in advance.

media-proxy is licensed under **AGPL-3.0**. If you modify it and let other people use your instance,
you must offer them your modified source.

## Limitations

- **Imgur's API (`api.imgur.com`) and `s.imgur.com` are not relayed.** Third-party sites that load imgur
  through its API won't work unless you use own-proxy mode.
- **No login, uploads, votes or comments**, except natively in own-proxy mode or on the rimgo mirror.
- **Seeking in videos** needs a relay that supports Range requests: the jiskey, pari or nekonet
  community relays, or a custom relay. imgup.uk plays videos but cannot seek.
- **Quality.** DuckDuckGo caps images at about 10 MiB, so bigger GIFs move to the next relay. It also
  strips photo metadata (EXIF). The pari and nekonet relays convert stills to WebP.
- **Shadow DOM.** Images inside web components' shadow roots are still redirected, but the content
  script cannot repair them or replace embeds there. CSS background images that fail are not detected.
- **Tabs that were open before installing or updating** (Chromium) get redirects but no repairs or
  embed replacement until you reload them.
- **Legacy 5-character imgur IDs** are shared by images and albums. Posts with 5-character IDs under
  `/gallery/`, `/t/` or `/r/` therefore always go through the album route first. Single-image posts
  still display correctly.
- **Mirrors can show a bot check** ("Making sure you're not a bot") on your first visit. The extension
  never tries to get past these. You pass the check yourself as a normal visitor, or choose another
  mirror.
- **Third-party services can change or disappear.** DuckDuckGo's image proxy is undocumented, imgup.uk
  has one operator, mirrors come and go, and the community relays share one codebase. If imgur blocked
  DuckDuckGo and imgup.uk at the same time, images would fall back to community or custom relays, or
  fail visibly.
- **InPrivate / Incognito windows (Edge, Chrome)** are not supported: the extension declares itself
  unavailable there, so imgur shows its UK geoblock in those windows. Chromium cannot open the Viewer
  as a page in an InPrivate tab for an extension that also runs in normal windows (every imgur link
  would end on a "This page has been blocked" error), and pages it opened from there would land in a
  normal window. The popup and the welcome page say so.
- **Firefox:** the extension's internal address changes with each install, so bookmarked Viewer URLs
  stop working after a reinstall. Private windows need your opt-in. Firefox for Android is untested.
  Safari and mobile Chrome are not supported.
- **Site access.** If you limit the extension to some sites in Chrome/Edge ("On click" or "On specific
  sites"), redirects work only there. The popup shows a banner on sites it cannot see.
- **Terms of service.** Personal viewing through a proxy is a grey area under imgur's terms, which
  forbid scraping, framing and use as a CDN. This is not an age-verification bypass, and it must not
  be presented as one.

## Troubleshooting

**Images still show imgur's "not available" placeholder.**
Open the popup and work through these checks:
- If it says *Standing by*, click **Recheck**. The extension also re-checks by itself as soon as it
  sees a blocked image.
- If the site switch is off, switch it on.
- If you see *Imgur Unblock can't see this site*, click **Grant access**.
- Reload the tab, especially if it was open before you installed or updated the extension.
- **Options → Images** shows whether a backend has been switched out after failures.

**Videos don't play** (*Imgur blocks video files in the UK, and no video relay worked*).
imgup.uk may be down. Switch on community relays in **Options → Video**, or add your own relay. GIF-based
items offer **Play as GIF**, and **Open on rimgo** plays the video on the mirror.

**An album opens on a page saying it is checking whether you are a bot.**
That is the rimgo mirror's own protection. Let it finish, as it would for any visitor. You can also
pick another mirror in **Options → Pages**, or set albums to the built-in view.

**The mirror says "Not Found".** For albums and posts, the extension first tries the other URL forms
(`/gallery/…`, `/a/…`, `/…`) by itself. If every form is missing on that mirror, choose another mirror
in **Options → Pages**, or set albums to the built-in view there. A post deleted on imgur cannot be
shown anywhere. If a mirror says it is rate-limited or broken, its page shows a **Try another mirror**
button.

**Own proxy: the test fails.** See the results table in [Own-proxy mode](#own-proxy-mode).
*Another extension controls proxy settings* means you must disable the VPN or proxy extension that
holds Chrome/Edge's proxy setting.

**Firefox: the add-on is gone after a restart.** It was a temporary add-on. Install a signed XPI
(see [Install](#firefox)).

**Chrome/Edge show "Service worker (Inactive)".** That is normal: Manifest V3 background workers sleep
when idle. The redirect rules keep working while the worker sleeps.

**Reporting a problem.** Copy the diagnostic from the popup, or export it from **Options →
Diagnostics**. It contains the extension's state, your settings (including sites you switched off and
any proxy or custom relay address) and the current tab's site name, plus a log of imgur URLs. Check it
before sharing.

## Running the tests

```sh
npm install            # dev tools: puppeteer-core 25.14.0, web-ext 10.8.0, @puppeteer/browsers 3.2.5
npm test               # unit tests (node --test "test/unit/**/*.test.mjs"); no network needed
npm run lint           # build, then web-ext lint on dist/firefox (expect 0 errors)
npm run e2e:edge       # build, then the end-to-end suite in Edge (headless)
npm run browsers       # once: download Firefox stable into .cache/browsers
npm run e2e:firefox    # build, then the end-to-end suite in Firefox
npm run package        # build, then zip both targets into dist/artifacts/
```

- **Browsers.** Edge is expected at `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`;
  override with the `IBX_EDGE` environment variable. Firefox is looked up at
  `.cache/browsers/firefox/*/core/firefox.exe`; override with `IBX_FIREFOX`, and then
  `npm run browsers` is unnecessary.
- **The end-to-end suite needs the network and a UK connection.** It asserts that the geoblock check
  reports `blocked`, and it loads real images through DuckDuckGo and imgup.uk. Treat a failure as
  possibly network-related and re-run it once, but please don't run it in a loop: those services are
  free.
- **What the harness does for you:**
  - It serves its test pages from `http://localhost:<port>`, never `127.0.0.1`, because imgur refuses
    IP-literal referers.
  - rimgo mirrors are stubbed, never visited, and the harness never changes the User-Agent.
  - It removes `__COMPAT_LAYER` from the browser's environment. Some shells set it to `RunAsInvoker`,
    which makes Edge relaunch itself and breaks puppeteer with "Code: 0".
- **Building.** The `e2e:*`, `lint` and `package` scripts rebuild `dist/` first, while the test runner
  itself never writes to `dist/`. Don't run two builds at the same time: both delete and recreate
  `dist/chromium` and `dist/firefox`.
- **Cases.** E1–E23 are the spec's end-to-end cases (E21 is Edge-only). E24–E40 are regression cases for
  review findings:
  - E24–E30: report-only CSP pages, `document.write()` frames, disable → enable (E26) and extension
    reloads (E27), videos that failed while the extension was off, the blob fallback (a later page change
    wins; blob URLs are released), and an `onerror` fallback on a CSP-locked page.
  - E31: breaker-driven failover. DuckDuckGo is made unreachable in a browser of its own, so real failures
    open its breakers and the network-level image route moves to imgup.uk.
  - E32: album embeds far below the fold render nothing until you scroll to them.
  - E33: own-proxy mode with a proxy that works. Every real exit from the UK is geoblocked, so the test
    proxy tunnels `i.imgur.com` to a local TLS server with a test-only certificate (`test/e2e/tls/`), in a
    browser of its own that ignores certificate errors.
  - E34–E40: a Viewer video opened in a background tab, the mirror-list listener, `<img>` pointing at a
    `.gifv`, the sticky-mirror reset, the popup on Viewer and non-web tabs, the welcome page's verdict, and
    the rimgo helper's "Try another mirror" banner.

  E26 and E27 disable or reload the extension, so the runner starts a fresh browser after them. In
  Firefox, E26 disables and re-enables the add-on through `about:addons`.
- **Running cases against an existing build.** Call the runner directly; it uses `dist/` as it is (it warns
  if `src/` is newer):

  ```sh
  node test/e2e/run.mjs edge --only E1,E2,E12        # also: --browser=firefox, --only=E5b, --list, --verbose
  ```

## Development

There are no runtime dependencies, no bundler and no TypeScript, just plain ES2022 modules. The content
script is the exception: it is a single classic script. `src/` mirrors the extension's root, and
`dist/` and `.cache/` are generated.

| Path | Contents |
|---|---|
| `src/manifest.base.json`, `src/manifest.chromium.json`, `src/manifest.firefox.json` | The shared manifest and the per-browser overlays |
| `src/background/` | Service worker (Chromium) / event page (Firefox): state, redirect rules, geoblock check, health, own proxy |
| `src/lib/`, `src/data/` | Shared library (also unit-tested in Node) and the bundled rimgo mirror list |
| `src/content/content.js` | Content script: repairs, embeds, the 403-page router, the rimgo helper |
| `src/pages/` | Viewer, popup, options and welcome pages |
| `src/ui/` | Design tokens and DOM helpers for the extension pages |
| `src/icons/` | Toolbar and extension icons (generated, committed) |
| `scripts/` | `build.mjs` and `make-icons.mjs` |
| `test/` | Unit tests, fixtures and the end-to-end harness |

**`npm run build`** (`node scripts/build.mjs [--browser=chromium|firefox] [--strict]`):
- It copies `src/` to `dist/<browser>`, leaving out the manifest sources and hidden or OS files.
- It writes `manifest.json` as the base manifest merged with the browser overlay: objects merge,
  arrays replace. The version comes from `package.json`.
- It checks that every file the manifest names exists, with exact letter case, and fails with exit
  code 1 otherwise. The report names the missing `src/` path and the module that provides it.
- It also warns about broken internal links in the copied pages, scripts and styles, about invalid
  JSON, and about icons of the wrong size. `--strict` turns every warning into an error.
- `--browser` rebuilds one target and leaves the other `dist/` folder, and `dist/artifacts`, alone.
- Exit codes: 0 built, 1 failed, 2 bad arguments.

**`npm run icons`** regenerates the eight PNG icons in `src/icons/`. The script uses only `node:zlib`
and a hand-written CRC-32. `node scripts/make-icons.mjs --check` exits 1 if the committed icons no
longer match the script, pixel for pixel.

`dist/` must never be edited by hand: change `src/` and rebuild.

### Where the code differs from SPEC.md v1.1

Review fixes changed some behaviour that `SPEC.md` v1.1 describes. Until the spec is revised (v1.2), this
list is the record:

- **§1.2, §5 M1, §6:** `manifest.chromium.json` adds `"incognito": "not_allowed"` (InPrivate/Incognito is a
  non-goal in Chromium; the popup and welcome page say so), so the manifests are no longer the spec's exact
  merge.
- **§4.1.2a, §4.1.3, §5 M2:** `storage.session` is also cleared by an update, a reload and a disable → enable.
  The remembered proxy login is copied back on any session start, and a worker that starts with an empty
  session but gets no lifecycle event runs the start-up routine itself. `rt` also holds `proxy.key` and
  `headsFallback`.
- **§4.2:** `ibx:fetchMedia` can answer `inactive` and `removed`; `TabItem` has an optional `via`. A content
  script's report for a video it replaced is provisional: the embedded Viewer's outcome replaces it.
- **§5 M2:** the resolve verify memo shares only verdicts about the backend between URLs (`removed` and
  `too-large` stay per URL). `kind:'image'` with a video URL resolves the item's still. Placeholder reports
  re-run the canary in own-proxy mode too. A new `rimgoRemote` list re-applies the state (so
  `csConfig.rimgoOrigins` follows it).
- **§5 M4:** report-only CSP violations are ignored; listeners come back after `document.open()`; a
  `<video>` with failed `<source>` children counts as failed; a page's later `src` change wins over a
  stale recovery (except a fallback its `onerror` handler sets for the failing load); blob URLs are
  revoked; blockquote embed frames are `loading="lazy"`.
- **§4.7.4, §4.7.5:** the blob fallback accepts raster images only (`sniffImageType`); custom relay
  templates are stored in the canonical form browsers request.
- **§4.8:** choosing another preferred mirror forgets the sticky one; `pickInstance` checks one batch of
  three candidates, and `switchedFrom` is set only when another mirror is returned.
- **§5 M5:** the video metadata timeout counts only while the Viewer is visible. An album embed starts
  rendering items once it is on screen, then looks 800 px ahead within its own frame.
- **§4.9, §8.1, §8.3:** E24–E40 extend the E2E suite, and E15, E26 and E27 also run in Firefox. The
  popup's `#site-host` and `#site-stats` are test hooks too. `content-constants.test.mjs` reads the
  content script as text to guard its literal copies.

## License

[MIT](LICENSE). This project is not affiliated with imgur, DuckDuckGo, imgup.uk or the rimgo project.
The self-hosting guide above refers to misskey-dev/media-proxy, which is a separate project under its own
license (AGPL-3.0).
