#!/usr/bin/env node
// E2E cases E1–E23 for Imgur Unblock (UK), SPEC §8.3, plus regression cases E24–E40 for review findings, driven by
// harness.mjs (SPEC §8.1).
//
// Usage:
//   node test/e2e/run.mjs --browser=edge|firefox [--only=E2,E5b] [--headed] [--no-retry] [--verbose] [--list]
//   node test/e2e/run.mjs edge|firefox [--only E2,E5b] ...   (positional browser; --only also takes a separate value)
//
// The runner never builds and never writes dist/: `npm run e2e:edge` / `npm run e2e:firefox` build first.
// The suite is network-dependent, so a failing case is re-run once in a fresh browser before it is reported.
// Cases with a `launch` entry (E31, E33) get a browser of their own with extra switches or prefs.
//
// Per-case status:
//   PASS      every assertion held (possibly on the re-run, which is noted)
//   FAIL      failed twice while every third-party service the case depends on was healthy
//   EXTERNAL  failed twice and a dependency (DuckDuckGo, imgup.uk, imgur's geoblock or oracle) was unhealthy,
//             or the case is soft/network-dependent by definition (E11)
//   SKIP      not applicable in this browser (E21 is Edge-only; E5c and E40 need request interception)
// Exit code: 0 all PASS/SKIP (soft EXTERNAL allowed), 1 any FAIL, 2 EXTERNAL only, 3 harness error.

import {
  ACTIVE_RULE_IDS, PROXY_RESULTS, checkDependency, closeAll, elementInfo, evalSafe, findFrame, inspectDist,
  installCleanupHandlers, isShuttingDown, launch, loadPuppeteer, normalizeBrowserName, onCleanup, readHref,
  resolveBrowserPath, setField, short, sleep, stubRimgo, viewerInfo, waitFor, withTimeout,
} from './harness.mjs';
import { startServer } from './server.mjs';
import { startFakeImgurServer, startProxyServer } from './proxy-server.mjs';

const USAGE = `Usage: node test/e2e/run.mjs --browser=edge|firefox [options]
       node test/e2e/run.mjs edge|firefox [options]

Options:
  --browser=<edge|firefox>  browser to test (default edge; IBX_EDGE / IBX_FIREFOX override the executables)
  --only=<ids>              comma-separated case ids, e.g. --only=E2,E5b or --only E2,E5b (case-insensitive)
  --headed                  show the browser window
  --no-retry                do not re-run a failing case
  --verbose                 print assertions, notes and page logs for passing cases too
  --list                    list the cases and exit
  --help                    this text

Build first (npm run build); the runner never writes dist/.`;

class SkipCase extends Error {}
class LaunchError extends Error {}

// Expected sizes (SPEC §8.2).
const IMG = {
  z4d4kWk: [683, 1024],
  J5LVHEL: [242, 266],
  K0qfrNT: [1280, 1002],
  z4d4kWkm: [214, 320],
  PLACEHOLDER: [336, 478],
  REMOVED: [161, 81],
  X4HOGfdGif: [720, 404],
  gif0XP5I4z: [500, 251],
  album0gqRnTf: [1125, 2001],
  png0uiTY6K: [338, 338],
  ymFAVs: [90, 90],
};
const is = (info, [w, h]) => !!info && info.w === w && info.h === h;
const exactlyMarkerRules = (ids) => Array.isArray(ids) && ids.length === 2 && ids[0] === 1 && ids[1] === 2;
const hasActiveRules = (ids) => Array.isArray(ids) && ACTIVE_RULE_IDS.every((id) => ids.includes(id));

// ---------------------------------------------------------------------------------------------------
// Cases (SPEC §8.3). Each case asserts through ctx.check(); viewer/popup/options use only §4.9 hooks.
// ---------------------------------------------------------------------------------------------------

async function caseE1(ctx) {
  const plain = await ctx.launchPlain();
  const { page } = await ctx.openSite('index.html', { session: plain });
  const a = await waitFor(() => elementInfo(page, '#a'), (i) => !!i && i.complete && i.w > 0, { timeout: 30000 });
  ctx.check(is(a.value, IMG.PLACEHOLDER), '#a z4d4kWk is the 336x478 geoblock placeholder', a.value);
  const v = await waitFor(() => elementInfo(page, '#v'), (i) => !!i && i.err !== null, { timeout: 30000 });
  ctx.check(v.value?.err === 4, '<video> fails with MediaError code 4', v.value);
}

async function caseE2(ctx) {
  const { page } = await ctx.openSite('index.html');
  const specs = [
    ['#a', 'z4d4kWk.jpg is 683x1024', (i) => is(i, IMG.z4d4kWk)],
    ['#b', '.JPG J5LVHEL is 242x266', (i) => is(i, IMG.J5LVHEL)],
    ['#c', 'srcset K0qfrNT.png is 1280x1002', (i) => is(i, IMG.K0qfrNT)],
    ['#d', '<picture> webp m-thumb z4d4kWkm is 214x320', (i) => is(i, IMG.z4d4kWkm)],
    ['#e', 'imgur.com/z4d4kWk.jpg is 683x1024', (i) => is(i, IMG.z4d4kWk)],
    ['#g', 'i.imgur.io/J5LVHEL.jpg is 242x266', (i) => is(i, IMG.J5LVHEL)],
    ['#f', '_d.webp?maxwidth=200&fidelity=grand has 0 < width <= 200', (i) => !!i && i.complete && i.w > 0 && i.w <= 200],
  ];
  const r = await waitFor(() => Promise.all(specs.map(([sel]) => elementInfo(page, sel))),
    (vals) => Array.isArray(vals) && vals.every((v, k) => specs[k][2](v)), { timeout: 30000, interval: 500 });
  specs.forEach(([sel, label, pred], k) => ctx.check(pred(r.value?.[k]), `${sel} ${label}`, r.value?.[k]));
}

async function caseE3(ctx) {
  const { page } = await ctx.openSite('index.html');
  const r = await waitFor(() => evalSafe(page, () => (window.R ? window.R.fetch : null)), Boolean, { timeout: 20000 });
  const f = r.value;
  ctx.check(!!f && f.status === 200 && /^image\/jpeg/i.test(f.type ?? '') && f.bytes === 12609,
    "page fetch('https://i.imgur.com/J5LVHEL.jpg') → 200, image/jpeg, 12609 B (CORS fixup)", f ?? 'no result within 20 s');
}

async function caseE4(ctx) {
  const { page } = await ctx.openSite('index.html');
  const r = await waitFor(() => elementInfo(page, '#v'), (i) => !!i && i.vw === 854, { timeout: 15000 });
  ctx.check(r.ok, '<video src=1VkpwcL.gifv muted autoplay> reaches videoWidth 854 within 15 s (video relay)',
    r.value ?? 'the <video> element is gone (replaced?)');
}

async function caseE5(ctx) {
  const origins = await ctx.rimgoOrigins();
  ctx.check(origins.length > 0, 'precondition: csConfig.rimgoOrigins is not empty', origins);

  const still = await ctx.openViewer('https://i.imgur.com/z4d4kWk.jpg');
  ctx.check(still.landed, 'i.imgur.com/z4d4kWk.jpg lands on <base>/pages/viewer.html#https://', still.href);
  const s1 = await waitFor(() => viewerInfo(still.page),
    (x) => !!x && x.state === 'image' && x.media?.tag === 'IMG' && is(x.media, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(s1.ok, 'z4d4kWk.jpg: body.dataset.state === "image" and #ibx-media is 683x1024', s1.value);
  await ctx.closePage(still.page);

  const post = await ctx.openViewer('https://imgur.com/gallery/0XP5I4z');
  ctx.check(post.landed, 'imgur.com/gallery/0XP5I4z lands on <base>/pages/viewer.html#https://', post.href);
  const s2 = await waitFor(() => viewerInfo(post.page),
    (x) => !!x && x.media?.tag === 'IMG' && is(x.media, IMG.gif0XP5I4z), { timeout: 30000 });
  ctx.check(s2.ok, 'gallery/0XP5I4z: #ibx-media is an <img> of 500x251 (the GIF via DuckDuckGo)', s2.value);
  ctx.check(/^ddg-/.test(s2.value?.backend ?? ''), 'gallery/0XP5I4z: served via DuckDuckGo (body.dataset.backend is ddg-proxy or ddg-ext)',
    s2.value?.backend);
  await ctx.closePage(post.page);

  const gifv = await ctx.openViewer('https://i.imgur.com/1VkpwcL.gifv');
  ctx.check(gifv.landed, 'i.imgur.com/1VkpwcL.gifv lands on <base>/pages/viewer.html#https://', gifv.href);
  const s3 = await waitFor(() => viewerInfo(gifv.page),
    (x) => !!x && x.media?.tag === 'VIDEO' && x.media.vw === 854, { timeout: 30000 });
  ctx.check(s3.ok, '1VkpwcL.gifv: #ibx-media is a <video> with videoWidth 854', s3.value);
  await ctx.closePage(gifv.page);

  const page = await ctx.newPage();
  const stub = await ctx.stub(page, origins);
  await ctx.s.goto(page, 'https://imgur.com/a/0gqRnTf', { landsOnExtension: true });
  const nav = await waitFor(() => stub.navigations[0] ?? null, Boolean, { timeout: 15000, interval: 200 });
  const first = nav.value ? new URL(nav.value) : null;
  ctx.check(!!first && origins.includes(first.origin) && first.pathname === '/a/0gqRnTf',
    "album: the first mirror request has an origin in csConfig.rimgoOrigins and pathname /a/0gqRnTf (15 s)",
    nav.value ?? `no mirror navigation within 15 s; mirror requests ${short(stub.requests)}`);
  if (!stub.intercepting) ctx.note('request interception unavailable: only the recorded mirror request was asserted (SPEC §8.1)');
  await stub.dispose();
  await ctx.closePage(page); // do not wait for an unstubbed mirror page
}

async function caseE5b(ctx) {
  await ctx.s.patchSettings({ pages: { albums: 'builtin' } });
  const v = await ctx.openViewer('https://imgur.com/a/0gqRnTf');
  ctx.check(v.landed, 'imgur.com/a/0gqRnTf lands on the Viewer', v.href);
  const c = await waitFor(() => viewerInfo(v.page), (x) => !!x && x.album?.count === '5', { timeout: 20000 });
  ctx.check(c.ok, '#ibx-album[data-count="5"]', c.value);
  // Items render lazily within 800 px of the viewport: scroll every 300 ms until 5 images are complete (20 s).
  const deadline = Date.now() + 20000;
  let items = null;
  for (;;) {
    items = await evalSafe(v.page, () => {
      window.scrollTo(0, document.body.scrollHeight);
      return [...document.querySelectorAll('#ibx-album .ibx-item')].map((it) => {
        const img = it.querySelector('img');
        return img ? { complete: img.complete, w: img.naturalWidth, h: img.naturalHeight } : null;
      });
    }, 3000) ?? items;
    const done = Array.isArray(items) && items.filter((i) => i && i.complete && i.w > 0).length >= 5;
    if (done || Date.now() >= deadline) break;
    await sleep(300);
  }
  ctx.check(Array.isArray(items) && items.length === 5 && items.every((i) => is(i, IMG.album0gqRnTf)),
    'five .ibx-item images, each 1125x2001', items);
}

async function caseE5c(ctx) {
  if (ctx.isFirefox && !(await ctx.interceptionWorks())) {
    ctx.skip(`Firefox request interception unavailable (${ctx.s.interceptCapability?.detail}); E5c needs stubbed mirrors`);
  }
  const origins = await ctx.rimgoOrigins();
  ctx.check(origins.length > 0, 'precondition: csConfig.rimgoOrigins is not empty', origins);
  const page = await ctx.newPage();
  const stub = await ctx.stub(page, origins, { missing: ['/gallery/GlHuw'] });
  await ctx.s.goto(page, 'https://imgur.com/gallery/please-photoshop-away-the-kid-GlHuw', { landsOnExtension: true });
  const fin = await waitFor(async () => {
    const h = await readHref(page);
    return typeof h === 'string' ? new URL(h) : null;
  }, (u) => !!u && origins.includes(u.origin) && u.pathname === '/a/GlHuw' && u.hash === '', { timeout: 25000, interval: 300 });
  const first = stub.navigations[0] ? new URL(stub.navigations[0]) : null;
  ctx.check(!!first && origins.includes(first.origin) && first.pathname === '/gallery/GlHuw',
    'the Viewer forwards to <mirror>/gallery/GlHuw first (5-character gallery id goes straight to album routing)', stub.navigations);
  ctx.check(fin.ok, 'the rimgo helper follows #ibxnext to /a/GlHuw: final pathname "/a/GlHuw" and hash ""',
    fin.value ? fin.value.href : fin.value);
  const oracle = stub.all.filter((u) => /\/\/(?:i\.)?imgur\.(?:com|io)\/GlHuw\.gifv/i.test(u));
  ctx.check(oracle.length === 0, 'the Viewer skips the .gifv oracle for the 5-character gallery id', oracle);
  await stub.dispose();
}

async function caseE6(ctx) {
  const { page } = await ctx.openSite('embeds.html');
  const prefix = `${ctx.s.viewerUrl}?embed=1#`;
  const probe = () => evalSafe(page, (pre) => {
    const isBq = (src) => typeof src === 'string' && src.startsWith(pre) && src.endsWith('/a/0gqRnTf');
    const bq = [...document.querySelectorAll('iframe')].find((f) => isBq(f.getAttribute('src')));
    const h = (f) => (f ? Math.round(f.getBoundingClientRect().height) : null);
    const from = (pred) => window.R.msgs.filter((m) => pred(m.frame)).length;
    return {
      blockquoteLeft: !!document.querySelector('blockquote.imgur-embed-pub[data-id="a/0gqRnTf"]'),
      blockquoteFrameSrc: bq ? bq.getAttribute('src') : null,
      msgs: {
        blockquote: from((f) => !!f && isBq(f.src)),
        album: from((f) => !!f && f.id === 'f-album'),
        video: from((f) => !!f && f.id === 'f-video'),
        protocolRelative: from((f) => !!f && f.id === 'f-pr'),
      },
      heights: {
        blockquote: h(bq),
        album: h(document.getElementById('f-album')),
        video: h(document.getElementById('f-video')),
        protocolRelative: h(document.getElementById('f-pr')),
      },
    };
  }, 5000, prefix);
  const done = (x) => !!x && !x.blockquoteLeft && !!x.blockquoteFrameSrc
    && x.msgs.blockquote > 0 && x.msgs.album > 0 && x.msgs.video > 0 && x.msgs.protocolRelative > 0
    && x.heights.blockquote >= 120 && x.heights.album >= 120 && x.heights.video >= 120 && x.heights.protocolRelative >= 120;
  let r = await waitFor(probe, done, { timeout: 30000, interval: 500 });
  if (r.ok) {
    await sleep(1500); // "end at": the heights must still hold once resizing settles
    const settled = await probe();
    if (settled) r = { ok: done(settled), value: settled };
  }
  const x = r.value ?? {};
  ctx.check(!x.blockquoteLeft && !!x.blockquoteFrameSrc,
    'the a/0gqRnTf blockquote is replaced by an iframe whose src starts with <base>/pages/viewer.html?embed=1#', x);
  ctx.check(x.msgs?.blockquote > 0 && x.msgs?.album > 0 && x.msgs?.video > 0,
    'the page receives ibx:embedSize messages from all three frames', x.msgs);
  ctx.check(x.heights?.blockquote >= 120 && x.heights?.album >= 120 && x.heights?.video >= 120,
    'the album and video frames end at height >= 120 px', x.heights);
  ctx.check(x.msgs?.protocolRelative > 0 && x.heights?.protocolRelative >= 120,
    'a protocol-relative imgur iframe (src=" //imgur.com/a/0gqRnTf/embed ") is redirected and sized too (>= 120 px, §4.3)',
    { msgs: x.msgs?.protocolRelative, height: x.heights?.protocolRelative });
}

async function caseE7(ctx) {
  const { page } = await ctx.openSite('csp.html');
  const img = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 10000 });
  ctx.check(img.ok, 'img z4d4kWk is 683x1024 within 10 s (isolated-world src or blob)', img.value);
  const prefix = `${ctx.s.viewerUrl}?embed=1#`;
  const vid = await waitFor(() => evalSafe(page, () => {
    const f = document.querySelector('iframe.ibx-e2e-vsrc');
    return {
      videoLeft: !!document.querySelector('video.ibx-e2e-vsrc'),
      iframe: f ? { src: f.getAttribute('src'), ibx: f.dataset.ibx ?? null } : null,
      violations: window.R.violations.slice(0, 5),
    };
  }), (x) => !!x && !x.videoLeft && !!x.iframe && String(x.iframe.src).startsWith(prefix), { timeout: 20000 });
  ctx.check(vid.ok, 'the <video> is replaced by a Viewer iframe (src starts with <base>/pages/viewer.html?embed=1#)', vid.value);
  const present = await waitFor(async () => {
    const x = await evalSafe(page, () => {
      const f = document.querySelector('iframe.ibx-e2e-vsrc');
      if (!f) return null;
      const mine = window.R.msgs.filter((m) => m.frame && String(m.frame.cls ?? '').split(/\s+/).includes('ibx-e2e-vsrc'));
      return { connected: f.isConnected, msgs: mine.length };
    });
    if (!x || !x.connected) return { attached: false };
    if (x.msgs > 0) return { attached: true, loaded: 'ibx:embedSize received from it' };
    for (const fr of page.frames()) {
      if (fr === page.mainFrame()) continue;
      let h = fr.url();
      if (!h.startsWith(prefix)) h = await readHref(fr);
      if (typeof h === 'string' && h.startsWith(prefix)) return { attached: true, loaded: `viewer frame ${h}` };
    }
    return { attached: true, loaded: null };
  }, (x) => x.attached && !!x.loaded, { timeout: 15000, interval: 500 });
  ctx.check(present.ok, 'the frame is present (attached, with the Viewer document loaded)', present.value);
}

async function caseE8(ctx) {
  await ctx.s.patchSettings({ disabledSites: ['localhost'] });
  const cfg = await waitFor(() => ctx.s.csConfig(), (c) => Array.isArray(c?.disabledSites) && c.disabledSites.includes('localhost'),
    { timeout: 8000, interval: 300 });
  ctx.check(cfg.ok, 'precondition: csConfig.disabledSites contains "localhost"', cfg.value?.disabledSites ?? cfg.value);
  const { page } = await ctx.openSite('index.html');
  const first = await waitFor(() => elementInfo(page, '#a'), (i) => !!i && i.complete && i.w > 0, { timeout: 30000 });
  await sleep(3000);
  const after = await elementInfo(page, '#a');
  ctx.check(is(first.value, IMG.PLACEHOLDER) && is(after, IMG.PLACEHOLDER), 'z4d4kWk stays 336x478 on the disabled site',
    { loaded: first.value, after3s: after });
  const stub = await ctx.stub(page, await ctx.rimgoOrigins());
  const want = `${ctx.s.viewerUrl}#https://imgur.com/gallery/0XP5I4z`;
  let clickError = null;
  try {
    await page.click('#nav');
  } catch (e) {
    clickError = e.message;
  }
  const land = await waitFor(() => readHref(page), (h) => typeof h === 'string' && h.startsWith(want), { timeout: 15000 });
  ctx.check(land.ok, 'clicking <a href="https://imgur.com/gallery/0XP5I4z"> still lands on the Viewer',
    clickError ? `click failed: ${clickError}` : land.value);
  await stub.dispose();
}

async function caseE9(ctx) {
  await ctx.s.patchSettings({ debug: true });
  await ctx.waitForRealCanary();
  const set = await ctx.s.send({ type: 'ibx:debugSetCanary', verdict: 'clear', streak: 2 });
  ctx.check(!!set && set.ok === true, 'ibx:debugSetCanary {verdict:"clear", streak:2} is accepted with settings.debug=true', set);
  const debugAt = Date.now();
  const standby = await ctx.s.waitForRuleIds(exactlyMarkerRules, 10000);
  ctx.check(standby.ok, 'standby: the dynamic rule ids are exactly [1,2]', standby.value);
  if (!standby.ok) return;
  const { page } = await ctx.openSite('index.html'); // the "reload" happens in standby
  // Report within 15 s, then a canary probe of up to 10 s.
  const reprobe = await waitFor(() => ctx.s.getState(),
    (s) => !!s.canary && s.canary.detail !== 'debug' && s.canary.at >= debugAt - 1000 && s.canary.verdict === 'blocked',
    { timeout: 25000, interval: 500 });
  ctx.check(reprobe.ok, 'the content script reports a placeholder and the canary re-probes "blocked"',
    reprobe.value?.canary ?? reprobe.error?.message);
  const rules = await ctx.s.waitForRuleIds(hasActiveRules, 15000);
  ctx.check(rules.ok, 'the active rules are back', rules.value);
  const img = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 25000 });
  ctx.check(img.ok, 'z4d4kWk becomes 683x1024 without a reload', img.value);
}

async function caseE10(ctx) {
  const { page, url } = await ctx.openSite('removed.html');
  const r = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.REMOVED) && i.ibx === 'removed', { timeout: 20000 });
  ctx.check(is(r.value, IMG.REMOVED), "zzzzzzz.jpg shows imgur's removed image (161x81)", r.value);
  ctx.check(r.value?.ibx === 'removed', 'img.dataset.ibx === "removed"', r.value);
  const before = r.value?.srcProp ?? null;
  await sleep(5000);
  const after = await elementInfo(page, '#a');
  ctx.check(!!before && after?.srcProp === before, 'img.src is unchanged 5 s later', { before, after: after?.srcProp });
  const tabId = await ctx.s.tabIdFor(url);
  const st = await waitFor(() => ctx.s.getState({ tabId }), (s) => (s.tab?.stats?.removed ?? 0) >= 1, { timeout: 8000, interval: 500 });
  ctx.check(st.ok, 'tab stats: removed >= 1', st.value?.tab ?? st.error?.message);
}

async function caseE11(ctx) {
  const { page, url } = await ctx.openSite('large-gif.html');
  const tabId = await ctx.s.tabIdFor(url);
  const r = await waitFor(async () => {
    const img = await elementInfo(page, '#a');
    const st = await ctx.s.getState({ tabId }).catch(() => null);
    return { img, failed: st?.tab?.stats?.failed ?? null };
  }, (x) => (!!x.img && x.img.complete && x.img.w > 0 && !is(x.img, IMG.PLACEHOLDER)) || (x.failed ?? 0) >= 1,
  { timeout: 90000, interval: 1000 });
  ctx.check(r.ok, '00m4Rx0.gif ends loaded (not 336x478, naturalWidth > 0) or is reported "failed" in tab stats', r.value);
}

async function caseE12(ctx) {
  const { url } = await ctx.openSite('index.html');
  const tabId = await ctx.s.tabIdFor(url);
  const popup = await ctx.newPage();
  await ctx.s.goto(popup, `${ctx.s.base}/pages/popup.html?tab=${tabId}`, { landsOnExtension: true });
  const pill = await waitFor(() => evalSafe(popup, () => {
    const el = document.getElementById('ibx-pill');
    return el ? { effective: el.dataset.effective ?? null, text: el.textContent.replace(/\s+/g, ' ').trim() } : null;
  }), (p) => !!p && p.effective === 'active' && p.text.includes('Unblocking imgur'), { timeout: 15000 });
  ctx.check(pill.value?.effective === 'active', '#ibx-pill[data-effective="active"]', pill.value);
  ctx.check(typeof pill.value?.text === 'string' && pill.value.text.includes('Unblocking imgur'),
    '#ibx-pill reads "Unblocking imgur"', pill.value?.text);
  const st = await ctx.s.getState({ tabId });
  ctx.check(st.effective === 'active', 'getState: effective === "active"', st.effective);
  ctx.check(st.canary?.verdict === 'blocked', 'getState: canary.verdict === "blocked"', st.canary);
  ctx.check(st.heads?.image?.id === 'ddg-proxy', 'getState: heads.image.id === "ddg-proxy"', st.heads);
  ctx.check(st.heads?.video?.id === 'imgup', 'getState: heads.video.id === "imgup"', st.heads);
  ctx.check(st.permissions?.tab === true, 'getState: permissions.tab === true', st.permissions);
}

async function caseE13(ctx) {
  const { page } = await ctx.openSite('coep.html');
  const r = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(r.ok, 'z4d4kWk is 683x1024 under COEP require-corp (CORP fixup)', r.value);
}

async function caseE14(ctx) {
  const { page } = await ctx.openSite('lazy.html');
  const r = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(r.ok, 'the lazily assigned z4d4kWk is 683x1024', r.value);
}

async function installProxyResultRecorder(page) {
  await page.evaluate(() => {
    if (window.__ibxProxyResults) return;
    window.__ibxProxyResults = [];
    const push = (el) => {
      if (el && el.id === 'proxy-result' && el.hasAttribute('data-result')) window.__ibxProxyResults.push(el.getAttribute('data-result'));
    };
    new MutationObserver((records) => {
      for (const rec of records) {
        if (rec.type === 'attributes') {
          push(rec.target);
        } else {
          for (const n of rec.addedNodes) {
            if (n.nodeType !== 1) continue;
            push(n);
            n.querySelectorAll('#proxy-result').forEach(push);
          }
        }
      }
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-result'] });
  });
}

/** Clicks #proxy-test once it is enabled and returns the first fresh, known #proxy-result[data-result]. */
async function runProxyTest(page) {
  const before = (await evalSafe(page, () => window.__ibxProxyResults.length)) ?? 0;
  const enabled = await waitFor(() => evalSafe(page, () => {
    const b = document.getElementById('proxy-test');
    return !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
  }), Boolean, { timeout: 15000 });
  if (!enabled.ok) return { result: null, detail: '#proxy-test stayed disabled for 15 s' };
  await page.click('#proxy-test');
  const r = await waitFor(() => evalSafe(page, (n, known) => window.__ibxProxyResults.slice(n).find((v) => known.includes(v)) ?? null,
    3000, before, PROXY_RESULTS), Boolean, { timeout: 45000, interval: 300 });
  return { result: r.value ?? null, history: await evalSafe(page, () => window.__ibxProxyResults.slice()) };
}

/** Opens options.html#proxy and waits for every §4.9 proxy hook. → the page, or null after a failed check. */
async function openProxyForm(ctx) {
  const page = await ctx.newPage();
  await ctx.s.goto(page, `${ctx.s.base}/pages/options.html#proxy`, { landsOnExtension: true });
  const ids = ['proxy-scheme', 'proxy-host', 'proxy-port', 'proxy-user', 'proxy-pass', 'proxy-remember', 'proxy-grant',
    'proxy-test', 'proxy-save', 'proxy-result'];
  const form = await waitFor(() => evalSafe(page, (list) => list.filter((id) => !document.getElementById(id)), 3000, ids),
    (missing) => Array.isArray(missing) && missing.length === 0, { timeout: 15000 });
  ctx.check(form.ok, 'options.html#proxy has every §4.9 proxy hook', form.value ? `missing: ${form.value.join(', ')}` : form.value);
  return form.ok ? page : null;
}

async function fillProxyForm(page, { port, user = 'user', pass = 'pass' }) {
  await setField(page, '#proxy-scheme', 'http');
  await setField(page, '#proxy-host', 'localhost');
  await setField(page, '#proxy-port', String(port));
  await setField(page, '#proxy-user', user);
  await setField(page, '#proxy-pass', pass);
}

/** The permissions #proxy-grant requests for an HTTP proxy with a login (§4.9): Firefox also asks for 'proxy'. */
const proxyPerms = (ctx) => (ctx.isFirefox ? ['proxy', 'webRequest', 'webRequestAuthProvider'] : ['webRequest', 'webRequestAuthProvider']);

/** Clicks #proxy-grant: CDP/BiDi input is a trusted user gesture, which permissions.request() requires (§8.3 E15). */
async function grantProxyPermissions(ctx, page) {
  try {
    await page.waitForSelector('#proxy-grant', { visible: true, timeout: 10000 });
    await page.click('#proxy-grant');
  } catch (e) {
    ctx.check(false, '#proxy-grant is visible and clickable once credentials are entered', e.message);
    return false;
  }
  const perms = proxyPerms(ctx);
  const perm = await waitFor(() => evalSafe(page, (p) => (globalThis.browser ?? globalThis.chrome).permissions.contains({ permissions: p }),
    3000, perms), (v) => v === true, { timeout: 10000 });
  ctx.check(perm.ok, `clicking #proxy-grant grants ${perms.map((p) => `'${p}'`).join(' + ')} (permissions.contains)`, perm.value);
  return perm.ok;
}

/** Edge: never leave a PAC behind (pointing at a closed proxy) for the next case. Firefox routes in memory only. */
async function clearOwnPac(ctx) {
  if (ctx.isFirefox) return;
  await ctx.s.extEval(async () => {
    try {
      const cur = await chrome.proxy.settings.get({ incognito: false });
      if (cur.levelOfControl === 'controlled_by_this_extension') await chrome.proxy.settings.clear({ scope: 'regular' });
    } catch {
      // nothing to restore
    }
  }).catch(() => {});
}

async function caseE15(ctx) {
  const proxy = await startProxyServer({ username: 'user', password: 'pass' });
  ctx.defer(() => proxy.close());
  ctx.defer(() => clearOwnPac(ctx)); // safety net if the case dies half-way (the assertion below comes first)
  const page = await openProxyForm(ctx);
  if (!page) return;
  await fillProxyForm(page, { port: proxy.port });
  await installProxyResultRecorder(page);
  if (!(await grantProxyPermissions(ctx, page))) return;
  const good = await runProxyTest(page);
  ctx.check(good.result === 'uk-exit', '#proxy-test with the right credentials → #proxy-result[data-result="uk-exit"]', good);
  // Chromium keeps the authenticated tunnel and caches proxy credentials per proxy endpoint (HttpAuthCache), sending
  // them pre-emptively, so a wrong password for the same proxy would never be challenged (verified with Edge 155).
  // The wrong-credentials test therefore targets a second proxy instance on a fresh port (same expected user:pass).
  const proxy2 = await startProxyServer({ username: 'user', password: 'pass' });
  ctx.defer(() => proxy2.close());
  await setField(page, '#proxy-port', String(proxy2.port));
  await setField(page, '#proxy-pass', 'wrong-password');
  const bad = await runProxyTest(page);
  ctx.check(bad.result === 'auth-failed', '#proxy-test with wrong credentials → #proxy-result[data-result="auth-failed"]',
    { ...bad, proxy: { challenges: proxy2.stats.challenges, badCredentials: proxy2.stats.badCredentials } });
  if (ctx.isEdge) {
    const level = await waitFor(() => evalSafe(page, async () => (await globalThis.chrome.proxy.settings.get({ incognito: false })).levelOfControl),
      (l) => typeof l === 'string' && l !== 'controlled_by_this_extension', { timeout: 10000 });
    ctx.check(level.ok, 'afterwards the proxy setting is restored (levelOfControl is not controlled_by_this_extension)', level.value);
  } else {
    // Firefox routes through proxy.onRequest only while a test runs: afterwards imgur requests go direct again.
    const seen = () => ({ tunnels: proxy.stats.tunnels + proxy2.stats.tunnels, challenges: proxy.stats.challenges + proxy2.stats.challenges });
    const before = seen();
    const st = await ctx.s.send({ type: 'ibx:recheck', scope: 'canary' }, { timeout: 25000 }).catch((e) => ({ error: e.message }));
    const after = seen();
    ctx.check(st?.canary?.verdict === 'blocked' && after.tunnels === before.tunnels && after.challenges === before.challenges,
      'afterwards the routing is restored: a canary recheck goes direct ("blocked", no request reaches either test proxy)',
      { canary: st?.canary ?? st, before, after });
  }
  ctx.note(`proxy 1 (right password): ${proxy.stats.challenges} auth challenges, ${proxy.stats.tunnels} tunnels; `
    + `proxy 2 (wrong password): ${proxy2.stats.challenges} challenges (${proxy2.stats.badCredentials} with bad credentials), ${proxy2.stats.tunnels} tunnels`);
}

async function caseE16(ctx) {
  await ctx.s.patchSettings({ mode: 'off' });
  const rules = await ctx.s.waitForRuleIds(exactlyMarkerRules, 10000);
  ctx.check(rules.ok, 'mode "off": the dynamic rule ids are [1,2]', rules.value);
  const { page } = await ctx.openSite('index.html');
  const first = await waitFor(() => elementInfo(page, '#a'), (i) => !!i && i.complete && i.w > 0, { timeout: 30000 });
  await sleep(3000);
  const after = await elementInfo(page, '#a');
  ctx.check(is(first.value, IMG.PLACEHOLDER) && is(after, IMG.PLACEHOLDER), 'z4d4kWk is 336x478', { loaded: first.value, after3s: after });
}

async function caseE17(ctx) {
  const { url } = await ctx.openSite('noimgur.html');
  const tabId = await ctx.s.tabIdFor(url);
  await sleep(3000);
  const st = await ctx.s.getState({ tabId });
  const t = st.tab;
  const keys = ['fixed', 'recovered', 'removed', 'failed', 'needsRelay'];
  ctx.check(!!t && !!t.stats && keys.every((k) => t.stats[k] === 0), 'after 3 s getState({tabId}).tab.stats are all zero', t);
  ctx.check(!!t && Array.isArray(t.items) && t.items.length === 0, 'getState({tabId}).tab.items is empty', t?.items ?? t);
}

async function caseE18(ctx) {
  await ctx.s.patchSettings({ backends: { disabled: ['ddg-proxy', 'ddg-ext'] } });
  const head = await waitFor(() => ctx.s.getState(), (s) => s.heads?.image?.id === 'imgup', { timeout: 10000 });
  ctx.check(head.ok, 'heads.image.id === "imgup"', head.value?.heads ?? head.error?.message);
  const rules = await waitFor(() => ctx.s.dynamicRules(), (rs) => {
    const r100 = rs.find((x) => x.id === 100);
    return !!r100 && String(r100.action?.redirect?.regexSubstitution ?? '').startsWith('https://imgup.uk/proxy/?url=');
  }, { timeout: 10000, interval: 300 });
  const r100 = (rules.value ?? []).find((x) => x.id === 100);
  ctx.check(rules.ok, "rule 100's regexSubstitution starts with https://imgup.uk/proxy/?url=",
    r100 ? r100.action?.redirect?.regexSubstitution : 'rule 100 missing');
  const { page } = await ctx.openSite('index.html');
  const img = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(img.ok, 'z4d4kWk is 683x1024', img.value);
}

async function caseE19(ctx) {
  await ctx.s.patchSettings({ backends: { allowRelay: false } });
  const head = await waitFor(() => ctx.s.getState(), (s) => !!s.heads && s.heads.video === null, { timeout: 10000 });
  ctx.check(head.ok, 'precondition: no video head with allowRelay=false (community relays are off by default)', head.value?.heads);
  const v = await ctx.openViewer('https://i.imgur.com/X4HOGfd.gifv');
  ctx.check(v.landed, 'X4HOGfd.gifv lands on the Viewer', v.href);
  const nv = await waitFor(() => viewerInfo(v.page), (x) => !!x && x.state === 'no-video' && x.playGif, { timeout: 30000 });
  ctx.check(nv.value?.state === 'no-video', 'body.dataset.state === "no-video"', nv.value);
  ctx.check(!!nv.value?.playGif, '#ibx-play-gif is offered (X4HOGfd is GIF-origin)', nv.value);
  if (!nv.value?.playGif) return;
  await v.page.click('#ibx-play-gif');
  const gif = await waitFor(() => viewerInfo(v.page), (x) => !!x && x.media?.tag === 'IMG' && is(x.media, IMG.X4HOGfdGif),
    { timeout: 45000 });
  ctx.check(gif.ok, 'clicking #ibx-play-gif gives #ibx-media 720x404', gif.value);
  ctx.check(/^ddg-/.test(gif.value?.backend ?? ''), 'served via DuckDuckGo (body.dataset.backend is ddg-proxy or ddg-ext)', gif.value?.backend);
}

async function caseE20(ctx) {
  const { page, url } = await ctx.openSite('csp.html');
  const prefix = `${ctx.s.viewerUrl}?embed=1#`;
  const r = await waitFor(() => evalSafe(page, () => {
    const f = document.querySelector('iframe.ibx-e2e-vsource');
    return {
      videoLeft: !!document.querySelector('video.ibx-e2e-vsource'),
      iframe: f ? { src: f.getAttribute('src'), ibx: f.dataset.ibx ?? null } : null,
    };
  }), (x) => !!x && !x.videoLeft && !!x.iframe && x.iframe.ibx === 'embed' && String(x.iframe.src).startsWith(prefix), { timeout: 20000 });
  ctx.check(r.ok, 'the <video><source> is replaced by an iframe with dataset.ibx "embed" and src <base>/pages/viewer.html?embed=1#…', r.value);
  if (!r.ok) return;
  // Each replaced video is reported twice into this tab: provisionally by the content script ('recovered' via
  // 'iframe') and for real by its embedded Viewer (via 'viewer'). It must end up counted once, as the Viewer's outcome.
  const replaced = await waitFor(() => evalSafe(page, () => [...document.querySelectorAll('iframe[data-ibx="embed"]')]
    .filter((f) => /1VkpwcL/.test(f.getAttribute('src') ?? '')).length), (n) => n === 2, { timeout: 15000 });
  ctx.check(replaced.ok, 'precondition: both 1VkpwcL videos of csp.html (src and <source>) are replaced by Viewer embeds', replaced.value);
  const tabId = await ctx.s.tabIdFor(url);
  const isVideo = (u) => /^https:\/\/i\.imgur\.com\/1VkpwcL\.(?:mp4|gifv|webm)$/i.test(u ?? '');
  const st = await waitFor(() => ctx.s.getState({ tabId }), (s) => {
    const items = (s.tab?.items ?? []).filter((i) => isVideo(i.url));
    return items.length === replaced.value && items.every((i) => i.via === 'viewer');
  }, { timeout: 30000, interval: 500 });
  const items = st.value?.tab?.items ?? [];
  const videoItems = items.filter((i) => isVideo(i.url));
  ctx.check(st.ok, `one item per replaced video (${replaced.value}), each the embedded Viewer's outcome (via "viewer"), none left via "iframe"`,
    videoItems);
  ctx.check(videoItems.length > 0 && videoItems.every((i) => i.outcome === 'recovered'), 'the Viewers played the videos ("recovered")', videoItems);
  const stats = st.value?.tab?.stats;
  const recoveredItems = items.filter((i) => i.outcome === 'recovered' || i.outcome === 'genuine').length;
  ctx.check(!!stats && stats.recovered === recoveredItems && stats.needsRelay === 0 && stats.failed === 0,
    'stats count each video once: recovered equals the recovered items (the image and the two videos), needsRelay 0, failed 0',
    { stats, recoveredItems, items: items.map((i) => `${i.outcome} ${i.via ?? '-'} ${i.url}`) });
}

async function caseE21(ctx) {
  if (ctx.isFirefox) ctx.skip('Edge only (SPEC §8.3)');
  const s = ctx.s;
  const { page } = await ctx.openSite('index.html');
  const baseline = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 20000 });
  if (!baseline.ok) ctx.note(`before the stop z4d4kWk was already not 683x1024 (${short(baseline.value)}): redirects were broken before the restart`);
  await s.closeControlPage(); // no extension page may keep the worker busy
  let stopped = false;
  let method = 'none';
  try {
    const cdp = await page.createCDPSession();
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await cdp.detach().catch(() => {});
    method = 'ServiceWorker.stopAllWorkers';
    stopped = (await waitFor(async () => s.swTargets().length, (n) => n === 0, { timeout: 5000, interval: 200 })).ok;
  } catch (e) {
    ctx.note(`ServiceWorker.stopAllWorkers failed: ${e.message}`);
  }
  if (!stopped) {
    ctx.note('the worker survived stopAllWorkers: falling back to 40 s idle with no extension page open (SPEC §8.3 [U])');
    method = '40 s idle';
    stopped = (await waitFor(async () => s.swTargets().length, (n) => n === 0, { timeout: 45000, interval: 1000 })).ok;
  }
  ctx.check(stopped, 'the extension service worker is stopped', method);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  const img = await waitFor(() => elementInfo(page, '#a'), (i) => is(i, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(img.ok, 'after the stop, the reloaded z4d4kWk is 683x1024 (the dynamic rules persist)', img.value);
  await s.openControlPage();
  const t0 = Date.now();
  let st = null;
  let err = null;
  try {
    st = await withTimeout(s.getState(), 5000, 'ibx:getState');
  } catch (e) {
    err = e;
  }
  ctx.check(!!st, 'ibx:getState answers within 5 s', st ? `${Date.now() - t0} ms, effective ${st.effective}` : err?.message);
}

async function caseE22(ctx) {
  const { page } = await ctx.openSite('embeds.html');
  const prefix = `${ctx.s.viewerUrl}?embed=1#`;
  const isTarget = (h) => typeof h === 'string' && h.startsWith(prefix) && h.endsWith('/z4d4kWk');
  const el = await waitFor(() => evalSafe(page, () => ({
    blockquoteLeft: !!document.querySelector('blockquote.imgur-embed-pub[data-id="z4d4kWk"]'),
    srcs: [...document.querySelectorAll('iframe')].map((f) => f.getAttribute('src')),
  })), (x) => !!x && !x.blockquoteLeft && x.srcs.some(isTarget), { timeout: 20000 });
  ctx.check(el.ok, 'the z4d4kWk blockquote becomes a Viewer embed iframe', el.value);
  if (!el.ok) return;
  const frame = await findFrame(page, isTarget, { timeout: 20000 });
  ctx.check(!!frame, 'the Viewer embed frame can be inspected', frame ? 'found' : 'no frame with that URL');
  if (!frame) return;
  const r = await waitFor(() => viewerInfo(frame), (x) => !!x && x.state === 'image' && is(x.media, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(r.value?.state === 'image', 'inside the frame body.dataset.state === "image"', r.value);
  ctx.check(is(r.value?.media, IMG.z4d4kWk), 'inside the frame #ibx-media is 683x1024', r.value?.media ?? r.value);
}

async function caseE23(ctx) {
  await ctx.s.patchSettings({ debug: true });
  await ctx.waitForRealCanary();
  const set = await ctx.s.send({ type: 'ibx:debugSetCanary', verdict: 'clear', streak: 2 });
  ctx.check(!!set && set.ok === true, 'ibx:debugSetCanary {verdict:"clear", streak:2} is accepted with settings.debug=true', set);
  const standby = await ctx.s.waitForRuleIds(exactlyMarkerRules, 10000);
  ctx.check(standby.ok, 'standby: the dynamic rule ids are exactly [1,2]', standby.value);
  if (!standby.ok) return;
  const page = await ctx.newPage();
  const stub = await ctx.stub(page, await ctx.rimgoOrigins());
  const want = `${ctx.s.viewerUrl}#https://imgur.com/gallery/0XP5I4z`;
  const t0 = Date.now();
  await ctx.s.goto(page, 'https://imgur.com/gallery/0XP5I4z', { landsOnExtension: true, timeout: 10000 });
  const land = await waitFor(() => readHref(page), (h) => typeof h === 'string' && h.startsWith(want),
    { timeout: Math.max(1000, 10000 - (Date.now() - t0)) });
  ctx.check(land.ok, "within 10 s the 403-page router moves the tab to <base>/pages/viewer.html#https://imgur.com/gallery/0XP5I4z", land.value);
  const act = await waitFor(() => ctx.s.getState(), (s) => s.effective === 'active', { timeout: Math.max(1000, 20000 - (Date.now() - t0)) });
  ctx.check(act.ok, "within 20 s getState().effective === \"active\" (the router's placeholder report re-ran the canary)",
    act.value?.effective ?? act.error?.message);
  await stub.dispose();
}

// ---------------------------------------------------------------------------------------------------
// Regression cases beyond §8.3 (review findings F2–F4, F10–F13; E30 guards the onerror-fallback exception of F12). Same rules: §4.9 hooks only for extension pages,
// naturalWidth/naturalHeight for images, rimgo never visited, no User-Agent changes.
// ---------------------------------------------------------------------------------------------------

/** fetch(url) from the page: 'ok <status>' while a blob URL is alive, 'revoked' once it was revoked. */
const fetchProbe = (page, url) => evalSafe(page, async (u) => {
  try {
    const r = await fetch(u);
    return `ok ${r.status}`;
  } catch {
    return 'revoked';
  }
}, 5000, url);

const imgState = (page, sel) => evalSafe(page, (s) => {
  const i = document.querySelector(s);
  return i ? { w: i.naturalWidth, h: i.naturalHeight, complete: i.complete, ibx: i.dataset.ibx ?? null, src: i.src,
    attrSrc: i.getAttribute('src'), srcset: i.getAttribute('srcset') } : null;
}, 5000, sel);

async function caseE24(ctx) {
  // F3: a report-only policy blocks nothing, so its violations must not trigger a recovery.
  const { page, url } = await ctx.openSite('csp-ro.html');
  const imgs = await waitFor(() => Promise.all([imgState(page, '#a'), imgState(page, '#b')]),
    ([a, b]) => is(a, IMG.z4d4kWk) && is(b, IMG.J5LVHEL), { timeout: 30000, interval: 300 });
  ctx.check(imgs.ok, 'both images load (z4d4kWk 683x1024, J5LVHEL 242x266)', imgs.value);
  const viol = await waitFor(() => evalSafe(page, () => window.R.violations), (v) => Array.isArray(v) && v.length > 0, { timeout: 10000 });
  ctx.check(viol.ok && viol.value.every((v) => v.disposition === 'report'),
    'precondition: the redirects fire report-only violations (disposition "report")', viol.value);
  await sleep(3000); // a recovery started by one of those violations rewrote the elements within ~30 ms
  const [a, b] = await Promise.all([imgState(page, '#a'), imgState(page, '#b')]);
  ctx.check(a?.ibx === null && b?.ibx === null && a?.attrSrc === 'https://i.imgur.com/z4d4kWk.jpg'
    && b?.attrSrc === 'https://i.imgur.com/J5LVHEL.jpg', 'neither image is rewritten (src unchanged, no dataset.ibx)', { a, b });
  ctx.check(b?.srcset === 'https://i.imgur.com/J5LVHEL.jpg 2x', 'the srcset is kept', b);
  const v = await evalSafe(page, () => ({ video: !!document.querySelector('video#v'), frames: document.querySelectorAll('iframe').length }));
  ctx.check(v?.video === true && v.frames === 0, 'the <video> is left alone (no Viewer frame)', v);
  const tabId = await ctx.s.tabIdFor(url);
  const st = await waitFor(() => ctx.s.getState({ tabId }), (s) => (s.tab?.stats?.fixed ?? 0) >= 2, { timeout: 8000, interval: 500 });
  ctx.check(st.ok && st.value.tab.stats.recovered === 0, 'tab stats: fixed >= 2 and recovered 0', st.value?.tab?.stats ?? st.error?.message);
}

async function caseE25(ctx) {
  // F4: document.open() erases the frame's event listeners; the content script must listen again.
  const { page } = await ctx.openSite('docwrite.html');
  const ids = ['dom', 'w-sync', 'w-late'];
  const probe = () => evalSafe(page, (list) => Object.fromEntries(list.map((id) => {
    const img = document.getElementById(id)?.contentDocument?.getElementById('img');
    return [id, img ? { w: img.naturalWidth, h: img.naturalHeight, complete: img.complete, ibx: img.dataset.ibx ?? null } : null];
  })), 5000, ids);
  const r = await waitFor(probe, (x) => !!x && ids.every((id) => is(x[id], IMG.z4d4kWk)), { timeout: 30000, interval: 500 });
  ctx.check(is(r.value?.dom, IMG.z4d4kWk) && !!r.value.dom.ibx, 'control: the DOM-filled frame\'s image is recovered (683x1024)', r.value?.dom);
  ctx.check(is(r.value?.['w-sync'], IMG.z4d4kWk) && !!r.value['w-sync'].ibx,
    'a frame filled with document.write() right away: its image is recovered (683x1024)', r.value?.['w-sync']);
  ctx.check(is(r.value?.['w-late'], IMG.z4d4kWk) && !!r.value['w-late'].ibx,
    'a frame filled with document.write() 1.5 s later: its image is recovered (683x1024)', r.value?.['w-late']);
}

async function caseE26(ctx) {
  // F10 (and F2's re-enable case): disable → enable clears storage.session but fires neither onInstalled nor onStartup.
  ctx.recycleAfter();
  const s = ctx.s;
  await s.patchSettings({ debug: true });
  const set = await s.send({ type: 'ibx:debugSetCanary', verdict: 'clear', streak: 2 });
  ctx.check(set?.ok === true, 'precondition: ibx:debugSetCanary {verdict:"clear", streak:2} is accepted', set);
  const standby = await s.waitForRuleIds(exactlyMarkerRules, 10000);
  ctx.check(standby.ok, 'precondition: standby, the dynamic rule ids are exactly [1,2]', standby.value);
  if (!standby.ok) return;
  // Edge: edge://extensions → chrome.management.setEnabled. Firefox: about:addons → AddonManager (the add-on manager UI).
  const off = await s.setExtensionEnabled(false);
  await s.closeControlPage(); // its document went away with the extension
  await sleep(1500);
  const on = await s.setExtensionEnabled(true);
  ctx.check(off === 'ok' && on === 'ok', `the extension is disabled, then enabled again (${ctx.isFirefox ? 'about:addons' : 'edge://extensions'})`,
    { off, on });
  // The control page's messages wake the worker, as any page's would. It must notice the empty session by itself.
  const rules = await s.waitForRuleIds(hasActiveRules, 30000);
  ctx.check(rules.ok, 'after the re-enable the active rules are installed again (the stale standby rules are gone)', rules.value);
  const agree = await waitFor(async () => ({ cs: (await s.csConfig())?.effective ?? null, st: (await s.getState()).effective }),
    (x) => x.cs === 'active' && x.st === 'active', { timeout: 20000, interval: 500 });
  ctx.check(agree.ok, 'csConfig.effective and getState().effective agree: "active"', agree.value);
  const canary = await waitFor(() => s.getState(), (st) => st.canary?.at > 0 && st.canary.detail !== 'debug', { timeout: 20000, interval: 500 });
  ctx.check(canary.ok && canary.value.canary.verdict === 'blocked', 'the canary ran again for the new session ("blocked")', canary.value?.canary);
}

async function caseE27(ctx) {
  // F2: an extension reload clears storage.session; a remembered proxy login must be copied back from IndexedDB.
  ctx.recycleAfter();
  const s = ctx.s;
  const proxy = await startProxyServer({ username: 'user', password: 'pass' });
  ctx.defer(() => proxy.close());
  const page = await openProxyForm(ctx);
  if (!page) return;
  await fillProxyForm(page, { port: proxy.port });
  if (!(await grantProxyPermissions(ctx, page))) return;
  if (!(await evalSafe(page, () => document.getElementById('proxy-remember').checked))) await page.click('#proxy-remember');
  await page.click('#proxy-save');
  const saved = await waitFor(() => s.storedSettings(), (x) => x?.mode === 'ownproxy' && x.proxy?.rememberCreds === true, { timeout: 10000, interval: 300 });
  ctx.check(saved.ok, 'precondition: "Save & use own proxy" with "Remember password" stores rememberCreds', saved.value?.proxy);
  const sessionCreds = () => s.extEval(async () => (await (globalThis.browser ?? globalThis.chrome).storage.session.get('proxyCreds')).proxyCreds ?? null);
  const before = await sessionCreds();
  ctx.check(before?.username === 'user' && before?.password === 'pass', 'precondition: the login is in storage.session', before && { username: before.username });
  await evalSafe(page, () => { setTimeout(() => (globalThis.browser ?? globalThis.chrome).runtime.reload(), 0); return true; });
  await s.closeControlPage();
  if (ctx.isEdge) await waitFor(() => s.swTargets().length, (n) => n === 0, { timeout: 5000, interval: 100 }); // the old worker is gone
  const back = await s.waitExtensionBack({ timeout: 30000 });
  ctx.check(back, 'the extension answers again after runtime.reload()', back);
  const after = await waitFor(sessionCreds, (c) => c?.username === 'user' && c?.password === 'pass', { timeout: 15000, interval: 500 });
  ctx.check(after.ok, 'after the reload the remembered login is back in storage.session', after.value && { username: after.value.username });
  // Leave no PAC behind for the next case (the runner also restarts the browser after this case).
  await s.patchSettings({ mode: 'auto', lastMode: 'auto' });
  await clearOwnPac(ctx);
}

async function caseE28(ctx) {
  // F11: videos that failed before the content script was active are replaced by sweep(), <source> ones included.
  await ctx.s.patchSettings({ mode: 'off' });
  const off = await ctx.s.waitForRuleIds(exactlyMarkerRules, 10000);
  const cfg = await waitFor(() => ctx.s.csConfig(), (c) => c?.effective === 'off', { timeout: 8000, interval: 300 });
  ctx.check(off.ok && cfg.ok, 'precondition: mode "off" (rules [1,2], csConfig.effective "off")', { rules: off.value, cs: cfg.value?.effective });
  const { page } = await ctx.openSite('videos.html');
  const failed = await waitFor(() => evalSafe(page, () => {
    const a = document.getElementById('vsrc');
    const b = document.getElementById('vsource');
    return a && b ? { src: { err: a.error?.code ?? null, ns: a.networkState }, source: { err: b.error?.code ?? null, ns: b.networkState } } : null;
  }), (x) => !!x && x.src.err === 4 && x.source.ns === 3, { timeout: 30000, interval: 300 });
  ctx.check(failed.ok, 'while off both fail: <video src> MediaError 4, <video><source> error null and NETWORK_NO_SOURCE', failed.value);
  await ctx.s.patchSettings({ mode: 'auto', lastMode: 'auto' });
  const prefix = `${ctx.s.viewerUrl}?embed=1#`;
  const r = await waitFor(() => evalSafe(page, () => ({
    videos: [...document.querySelectorAll('video')].map((v) => v.id),
    frames: [...document.querySelectorAll('iframe')].map((f) => ({ cls: f.className, ibx: f.dataset.ibx ?? null, src: f.getAttribute('src') })),
  })), (x) => !!x && x.videos.length === 0 && x.frames.length === 2, { timeout: 20000, interval: 300 });
  const frames = r.value?.frames ?? [];
  const ok = (cls) => frames.some((f) => f.cls === cls && f.ibx === 'embed' && String(f.src).startsWith(prefix));
  ctx.check(ok('ibx-e2e-sweep-src'), 'switching on replaces the failed <video src> with a Viewer embed', r.value);
  ctx.check(ok('ibx-e2e-sweep-source'), 'switching on replaces the failed <video><source> with a Viewer embed too', r.value);
}

async function caseE29(ctx) {
  // F12 and F13: the blob fallback must not overwrite a src the page set later, and releases the blobs it made.
  const { page } = await ctx.openSite('blob.html');
  const c = await waitFor(() => imgState(page, '#c'), (x) => !!x && x.ibx === 'blob' && is(x, IMG.J5LVHEL), { timeout: 30000, interval: 300 });
  ctx.check(c.ok, 'precondition: the credentialed #c (J5LVHEL) is recovered through a blob (242x266)', c.value);
  const slide = () => evalSafe(page, () => {
    const i = document.getElementById('s');
    return { w: i.naturalWidth, h: i.naturalHeight, ibx: i.dataset.ibx ?? null, slide2: i.getAttribute('src') === window.SLIDE2, log: window.R.log };
  });
  const s1 = await waitFor(slide, (x) => !!x && x.slide2 && x.w === 100, { timeout: 15000, interval: 300 });
  await sleep(5000); // the stale recovery of slide 1 (verify + fetchMedia) has long finished by now
  const s2 = await slide();
  ctx.check(s1.ok && s2?.slide2 && s2.w === 100 && s2.h === 40 && s2.ibx !== 'blob',
    "the slideshow's slide 2, set while slide 1's recovery was in flight, is not overwritten by it", s2);
  if (!c.ok) return;
  const blob1 = c.value.src;
  await evalSafe(page, () => { document.getElementById('c').src = 'https://i.imgur.com/z4d4kWk.jpg'; });
  const c2 = await waitFor(() => imgState(page, '#c'), (x) => !!x && x.ibx === 'blob' && is(x, IMG.z4d4kWk) && x.src !== blob1,
    { timeout: 30000, interval: 300 });
  ctx.check(c2.ok, '#c pointed at another imgur image is recovered through a new blob (683x1024)', c2.value);
  ctx.check(await fetchProbe(page, blob1) === 'revoked', 'the first blob URL is revoked once the element moved on', blob1);
  if (!c2.ok || !ctx.isEdge) return;
  // Edge: a removed element's blob is released once the element is garbage-collected (forced over CDP).
  const blob2 = c2.value.src;
  ctx.check(await fetchProbe(page, blob2) === 'ok 200', 'precondition: the shown blob URL is alive', blob2);
  await evalSafe(page, () => { document.getElementById('c').remove(); });
  const cdp = await page.createCDPSession();
  let released = null;
  for (let i = 0; i < 10 && released !== 'revoked'; i++) {
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
    await sleep(300);
    released = await fetchProbe(page, blob2);
  }
  await cdp.detach().catch(() => {});
  ctx.check(released === 'revoked', 'Edge: the removed element\'s blob URL is revoked after it is garbage-collected', released);
}

async function caseE30(ctx) {
  // The one exception to "a later page change wins" (E29): a fallback the page's onerror handler sets for the failing
  // load itself is replaced by the recovered image (CSP-locked sites with placeholder fallbacks).
  const { page } = await ctx.openSite('fallback.html');
  const r = await waitFor(async () => ({ img: await imgState(page, '#f'), shown: await evalSafe(page, () => window.R.fallbackShown) }),
    (x) => !!x.img && x.shown === true && is(x.img, IMG.z4d4kWk), { timeout: 20000, interval: 300 });
  ctx.check(r.value?.shown === true, "precondition: the page's onerror handler showed its fallback", r.value);
  ctx.check(is(r.value?.img, IMG.z4d4kWk) && /^src:|^blob$/.test(r.value?.img?.ibx ?? ''),
    'the recovered image replaces that fallback (683x1024, dataset.ibx set)', r.value?.img);
}

// ---------------------------------------------------------------------------------------------------
// Regression cases for the completeness review: E31 breaker-driven failover (G5), E32 lazy album embeds (F20 follow-up),
// E33 a working own proxy (G7), E34–E40 fixes and features that were verified by hand only.
// ---------------------------------------------------------------------------------------------------

const DDG_HOSTS = ['proxy.duckduckgo.com', 'external-content.duckduckgo.com'];
const MANY = [['#m1', IMG.z4d4kWk], ['#m2', IMG.J5LVHEL], ['#m3', IMG.K0qfrNT], ['#m4', IMG.png0uiTY6K], ['#m5', IMG.z4d4kWkm], ['#m6', IMG.ymFAVs]];
const breakerOf = (st, id) => (Array.isArray(st?.backends) ? st.backends.find((b) => b.id === id) : null) ?? null;

async function caseE31(ctx) {
  // G5: real failures (DuckDuckGo unresolvable in this browser) → breakers open → selectHead changes → rules rebuilt.
  const s = ctx.s;
  const start = await s.getState();
  const ddgClosed = (st) => ['ddg-proxy', 'ddg-ext'].every((id) => breakerOf(st, id)?.breaker === 'closed');
  ctx.check(start.heads?.image?.id === 'ddg-proxy' && ddgClosed(start),
    'precondition: DuckDuckGo is the image head and both DuckDuckGo breakers are closed',
    { heads: start.heads, breakers: start.backends?.map((b) => `${b.id}:${b.breaker}`) });
  const loadMany = async () => {
    const site = await ctx.openSite('many.html');
    return { ...site, read: () => Promise.all(MANY.map(([sel]) => imgState(site.page, sel))) };
  };
  const first = await loadMany();
  const rec = await waitFor(first.read, (xs) => xs.every((x, k) => is(x, MANY[k][1]) && x.ibx === 'src:imgup'),
    { timeout: 45000, interval: 500 });
  ctx.check(rec.ok, 'with DuckDuckGo unreachable all six stills are recovered at their natural sizes through imgup.uk (dataset.ibx "src:imgup")',
    rec.value?.map((x, k) => (x ? `${MANY[k][0]} ${x.w}x${x.h} ${x.ibx}` : `${MANY[k][0]} missing`)));
  const opened = await waitFor(() => s.getState(),
    (st) => ['ddg-proxy', 'ddg-ext'].every((id) => breakerOf(st, id)?.breaker === 'open') && st.heads?.image?.id === 'imgup',
    { timeout: 15000, interval: 500 });
  const ddg = ['ddg-proxy', 'ddg-ext'].map((id) => breakerOf(opened.value, id));
  ctx.check(ddg.every((b) => b?.breaker === 'open'), 'getState: the ddg-proxy and ddg-ext breakers are open', ddg);
  ctx.check(ddg.every((b) => b?.lastError === 'down'), "getState: both breakers' lastError is 'down'", ddg);
  ctx.check(opened.value?.heads?.image?.id === 'imgup', 'getState: heads.image.id === "imgup" (selectHead moved on)', opened.value?.heads);
  const rules = await waitFor(() => s.dynamicRules(),
    (rs) => String(rs.find((x) => x.id === 100)?.action?.redirect?.regexSubstitution ?? '').startsWith('https://imgup.uk/proxy/?url='),
    { timeout: 10000, interval: 300 });
  ctx.check(rules.ok, "the rules were rebuilt: rule 100's regexSubstitution starts with https://imgup.uk/proxy/?url=",
    (rules.value ?? []).find((x) => x.id === 100)?.action?.redirect?.regexSubstitution ?? 'rule 100 missing');
  // A fresh load of the page: the DNR redirect itself now goes to imgup.uk, nothing needs recovering.
  const second = await loadMany();
  const dnr = await waitFor(second.read, (xs) => xs.every((x, k) => is(x, MANY[k][1])), { timeout: 30000, interval: 500 });
  ctx.check(dnr.ok && dnr.value.every((x) => x.ibx === null), 'reloaded: all six load at their natural sizes through the DNR redirect (no dataset.ibx)',
    dnr.value?.map((x, k) => (x ? `${MANY[k][0]} ${x.w}x${x.h} ${x.ibx}` : `${MANY[k][0]} missing`)));
  const tabId = await s.tabIdFor(second.url);
  const st = await waitFor(() => s.getState({ tabId }), (x) => (x.tab?.stats?.fixed ?? 0) >= 6, { timeout: 10000, interval: 500 });
  ctx.check(st.ok && st.value.tab.stats.recovered === 0, 'tab stats after the reload: fixed >= 6 and recovered 0', st.value?.tab?.stats);
}

/** Album items in a Viewer embed frame, through the §4.9 hooks: rendered = holds an <img> or <video>. */
const albumProbe = (frame) => evalSafe(frame, () => {
  const album = document.getElementById('ibx-album');
  const items = [...document.querySelectorAll('#ibx-album .ibx-item')];
  return {
    count: album ? (album.dataset.count ?? null) : null,
    rendered: items.filter((it) => it.querySelector('img, video')).length,
    imgs: items.map((it) => {
      const i = it.querySelector('img');
      return i ? { complete: i.complete, w: i.naturalWidth, h: i.naturalHeight } : null;
    }),
  };
}, 5000);
const fiveAlbumItems = (x) => !!x && x.imgs.length === 5 && x.imgs.every((i) => is(i, IMG.album0gqRnTf) && i.complete);

async function caseE32(ctx) {
  // F20 follow-up: an album embed far below the fold renders nothing until it is scrolled to (§5 M5: within 800 px).
  const { page } = await ctx.openSite('far.html');
  const prefix = `${ctx.s.viewerUrl}?embed=1#https://imgur.com/a/0gqRnTf`;
  const isBq = (h) => typeof h === 'string' && h === prefix;
  const isFar = (h) => typeof h === 'string' && h.startsWith(`${prefix}/embed`);
  const bqFrame = await waitFor(() => evalSafe(page, () => {
    const f = document.querySelector('iframe[data-ibx="embed"]');
    return f ? { src: f.getAttribute('src'), loading: f.getAttribute('loading'), top: Math.round(f.getBoundingClientRect().top) } : null;
  }), Boolean, { timeout: 15000 });
  ctx.check(!!bqFrame.value && isBq(bqFrame.value.src) && bqFrame.value.loading === 'lazy',
    'precondition: the blockquote 5000 px down became a Viewer embed frame with loading="lazy"', bqFrame.value);
  // The page's own iframe 10000 px down loads at once (rule 200): only the Viewer's visibility gate holds it back.
  const far = await findFrame(page, isFar, { timeout: 20000 });
  ctx.check(!!far, 'the far imgur iframe loads the Viewer embed (DNR rule 200) although it is off screen', far ? 'found' : 'no Viewer frame');
  if (!far) return;
  const listed = await waitFor(() => albumProbe(far), (x) => !!x && x.count === '5', { timeout: 20000 });
  ctx.check(listed.ok, 'off screen, the far embed lists the album: #ibx-album[data-count="5"]', listed.value);
  await sleep(5000);
  const held = await albumProbe(far);
  ctx.check(!!held && held.rendered === 0, 'after 5 s without scrolling, none of its items is rendered (no <img> in any .ibx-item)', held);
  const bqEarly = await findFrame(page, isBq, { timeout: 500 });
  const bqHeld = bqEarly ? await albumProbe(bqEarly) : null;
  ctx.check(!bqEarly || !bqHeld || bqHeld.rendered === 0, 'the blockquote embed has rendered nothing either (lazy frame not loaded, or gated)',
    bqEarly ? bqHeld : 'frame not loaded yet');

  await evalSafe(page, () => { document.querySelector('iframe[data-ibx="embed"]').scrollIntoView({ block: 'start' }); });
  const bq = await findFrame(page, isBq, { timeout: 20000 });
  ctx.check(!!bq, 'scrolled to, the blockquote frame loads the Viewer', bq ? 'found' : 'no Viewer frame');
  const bqItems = bq ? await waitFor(() => albumProbe(bq), fiveAlbumItems, { timeout: 30000, interval: 500 }) : { ok: false };
  ctx.check(bqItems.ok, 'scrolled into view, the blockquote embed renders its five items, each 1125x2001', bqItems.value);
  const stillHeld = await albumProbe(far);
  ctx.check(!!stillHeld && stillHeld.rendered === 0, 'meanwhile the far embed, still 5000 px below, renders nothing', stillHeld);

  await evalSafe(page, () => { document.getElementById('f-far').scrollIntoView({ block: 'start' }); });
  const farItems = await waitFor(() => albumProbe(far), fiveAlbumItems, { timeout: 30000, interval: 500 });
  ctx.check(farItems.ok, 'scrolled into view, the far embed (loaded while off screen) renders its five items, each 1125x2001', farItems.value);
}

async function caseE33(ctx) {
  // G7: a proxy that exits outside the UK. From the UK every real exit is geoblocked, so the test proxy tunnels
  // i.imgur.com:443 to a local TLS server that answers the canary like imgur abroad (this browser ignores certificate
  // errors). Expect 'working', then effective 'ownproxy' with only the marker rules.
  const s = ctx.s;
  const fake = await startFakeImgurServer();
  ctx.defer(() => fake.close());
  const proxy = await startProxyServer({
    username: 'user',
    password: 'pass',
    tunnelOverride: (host, port) => (port === 443 && host.toLowerCase() === 'i.imgur.com' ? { host: '127.0.0.1', port: fake.port } : null),
  });
  ctx.defer(() => proxy.close());
  ctx.defer(async () => {
    await s.patchSettings({ mode: 'auto', lastMode: 'auto' }).catch(() => {});
    await clearOwnPac(ctx);
  });
  if (ctx.isFirefox) {
    // i.imgur.com answers with Strict-Transport-Security (max-age=300), which the install canary has just recorded in
    // this throwaway profile, and Firefox lets no certificate override (acceptInsecureCerts included) apply to an HSTS
    // host. Chromium's --ignore-certificate-errors skips the check altogether. So forget HSTS state here first.
    const cleared = await s.privilegedEval(() => {
      Cc['@mozilla.org/ssservice;1'].getService(Ci.nsISiteSecurityService).clearAll();
      return 'ok';
    }).catch((e) => e.message);
    ctx.check(cleared === 'ok', 'precondition (Firefox): the HSTS state the install canary picked up from imgur is cleared', cleared);
  }
  const page = await openProxyForm(ctx);
  if (!page) return;
  await fillProxyForm(page, { port: proxy.port });
  await installProxyResultRecorder(page);
  if (!(await grantProxyPermissions(ctx, page))) return;
  const test = await runProxyTest(page);
  ctx.check(test.result === 'working', '#proxy-test through a proxy whose exit is outside the UK → #proxy-result[data-result="working"]',
    { ...test, proxy: { challenges: proxy.stats.challenges, tunnels: proxy.stats.tunnels, overridden: proxy.stats.overridden }, fake: fake.stats });
  await page.click('#proxy-save');
  const st = await waitFor(() => s.getState(), (x) => x.effective === 'ownproxy' && x.proxy?.status === 'ok', { timeout: 30000, interval: 500 });
  ctx.check(st.ok, 'after #proxy-save: getState().effective === "ownproxy" and proxy.status === "ok"',
    { effective: st.value?.effective, proxy: st.value?.proxy, canary: st.value?.canary });
  const rules = await s.waitForRuleIds(exactlyMarkerRules, 10000);
  ctx.check(rules.ok, 'own-proxy mode installs only the marker rules: the dynamic rule ids are exactly [1,2]', rules.value);
  const cfg = await waitFor(() => s.csConfig(), (c) => c?.effective === 'ownproxy', { timeout: 10000, interval: 300 });
  ctx.check(cfg.ok, 'csConfig.effective === "ownproxy" (the content scripts are passive)', cfg.value?.effective);
  const { url } = await ctx.openSite('noimgur.html');
  const tabId = await s.tabIdFor(url);
  const popup = await ctx.newPage();
  await s.goto(popup, `${s.base}/pages/popup.html?tab=${tabId}`, { landsOnExtension: true });
  const want = `Own proxy: localhost:${proxy.port}`;
  const pill = await waitFor(() => evalSafe(popup, () => {
    const el = document.getElementById('ibx-pill');
    return el ? { effective: el.dataset.effective ?? null, text: el.textContent.replace(/\s+/g, ' ').trim() } : null;
  }), (p) => !!p && p.effective === 'ownproxy' && p.text.includes(want), { timeout: 15000 });
  ctx.check(pill.ok, `#ibx-pill[data-effective="ownproxy"] reads "${want}"`, pill.value);
  ctx.note(`proxy: ${proxy.stats.challenges} auth challenges, ${proxy.stats.tunnels} tunnels (${proxy.stats.overridden} to the fake imgur); `
    + `fake imgur: ${fake.stats.canary} canary answers`);
}

async function caseE34(ctx) {
  // Integrator fix: the Viewer's video metadata timeout counts only while it is visible. Chromium does not load media
  // in a tab that was never shown, so a Viewer opened in a background tab used to end on the no-video panel.
  const s = ctx.s;
  const tabId = await s.extEval(async (u) => (await (globalThis.browser ?? globalThis.chrome).tabs.create({ url: u, active: false })).id,
    `${s.viewerUrl}#https://i.imgur.com/1VkpwcL.gifv`);
  ctx.defer(() => s.extEval(async (id) => {
    try {
      await (globalThis.browser ?? globalThis.chrome).tabs.remove(id);
    } catch {
      // already gone
    }
  }, tabId));
  const view = () => s.extEval((id) => {
    const w = (globalThis.browser ?? globalThis.chrome).extension.getViews({ type: 'tab', tabId: id })[0];
    const body = w?.document?.body;
    if (!body) return null;
    const m = w.document.getElementById('ibx-media');
    return { hidden: w.document.visibilityState === 'hidden', state: body.dataset.state ?? null, tag: m ? m.tagName : null,
      vw: m && typeof m.videoWidth === 'number' ? m.videoWidth : null };
  }, tabId);
  const opened = await waitFor(view, (x) => !!x && !!x.state, { timeout: 15000, interval: 500 });
  ctx.check(opened.value?.hidden === true, 'precondition: the Viewer opened with tabs.create({active:false}) is hidden', opened.value);
  await sleep(15000); // longer than the 10 s metadata timeout
  const meanwhile = await view();
  ctx.check(!!meanwhile && meanwhile.state !== 'no-video', 'after 15 s in the background the Viewer has not given up (not "no-video")', meanwhile);
  await s.extEval((id) => (globalThis.browser ?? globalThis.chrome).tabs.update(id, { active: true }), tabId);
  const shown = await waitFor(view, (x) => !!x && x.state === 'video' && x.tag === 'VIDEO' && x.vw === 854, { timeout: 20000, interval: 500 });
  ctx.check(shown.ok, 'once the tab is shown: body.dataset.state === "video" and #ibx-media.videoWidth === 854', shown.value);
}

async function caseE35(ctx) {
  // Audit 6: a new remote mirror list (install, weekly alarm, Options "Refresh list") updates csConfig.rimgoOrigins.
  const s = ctx.s;
  const origin = 'https://ibx-e2e-mirror.invalid'; // never resolves (RFC 2606); nothing navigates to it
  const prev = await s.extEval(async () => (await (globalThis.browser ?? globalThis.chrome).storage.local.get('rimgoRemote')).rimgoRemote ?? null);
  ctx.defer(() => s.extEval(async (p) => {
    const a = globalThis.browser ?? globalThis.chrome;
    if (p) await a.storage.local.set({ rimgoRemote: p });
    else await a.storage.local.remove('rimgoRemote');
  }, prev));
  const cfg0 = await s.csConfig();
  ctx.check(Array.isArray(cfg0?.rimgoOrigins) && !cfg0.rimgoOrigins.includes(origin), 'precondition: the test mirror is not listed', cfg0?.rimgoOrigins);
  await s.extEval(async (o, p) => {
    const entries = [{ origin: o, country: 'Test', provider: null, dataCollected: false }, ...(Array.isArray(p?.entries) ? p.entries : [])];
    await (globalThis.browser ?? globalThis.chrome).storage.local.set({ rimgoRemote: { fetchedAt: Date.now(), entries } });
  }, origin, prev);
  const added = await waitFor(() => s.csConfig(), (c) => Array.isArray(c?.rimgoOrigins) && c.rimgoOrigins.includes(origin),
    { timeout: 3000, interval: 200 });
  ctx.check(added.ok, 'within 3 s of writing storage.local rimgoRemote, csConfig.rimgoOrigins includes the new mirror', added.value?.rimgoOrigins);
  await s.extEval(async (p) => {
    const a = globalThis.browser ?? globalThis.chrome;
    if (p) await a.storage.local.set({ rimgoRemote: { ...p, fetchedAt: Date.now() } });
    else await a.storage.local.remove('rimgoRemote');
  }, prev);
  const removed = await waitFor(() => s.csConfig(), (c) => Array.isArray(c?.rimgoOrigins) && !c.rimgoOrigins.includes(origin),
    { timeout: 3000, interval: 200 });
  ctx.check(removed.ok, 'and within 3 s of restoring the list it is gone again', removed.value?.rimgoOrigins);
}

async function caseE36(ctx) {
  // Audit 8: <img src=….gifv> shows the item's still; DuckDuckGo is never asked for a video (a 400 'refused' that would
  // count as an image breaker failure).
  const s = ctx.s;
  const before = breakerOf(await s.getState(), 'ddg-proxy');
  const { page } = await ctx.openSite('gifv-img.html');
  const img = await waitFor(() => imgState(page, '#a'), (x) => !!x && x.ibx === 'src:ddg-proxy' && x.complete && x.w > 0, { timeout: 30000, interval: 300 });
  ctx.check(img.ok, 'the <img src=1VkpwcL.gifv> shows the still through DuckDuckGo (dataset.ibx "src:ddg-proxy", naturalWidth > 0)', img.value);
  ctx.check(!!img.value && !is(img.value, IMG.PLACEHOLDER), 'it is not the 336x478 placeholder', img.value);
  await sleep(1500); // a verification would have been recorded by now
  const after = breakerOf(await s.getState(), 'ddg-proxy');
  ctx.check(!!after && after.breaker === 'closed' && (after.lastFailAt ?? null) === (before?.lastFailAt ?? null),
    'no ddg-proxy breaker failure was recorded for it (lastFailAt unchanged, breaker closed)', { before, after });
  ctx.check((after?.lastError ?? null) === null || after?.lastError === before?.lastError,
    'ddg-proxy lastError stays as it was (null on a healthy run)', { before: before?.lastError ?? null, after: after?.lastError ?? null });
}

async function caseE37(ctx) {
  // F9 wiring: choosing another preferred mirror forgets the session's sticky one (storage.session rimgoActive).
  const s = ctx.s;
  const origins = await ctx.rimgoOrigins();
  const settings = await s.storedSettings();
  const preferred = settings?.pages?.instance ?? origins[0];
  const others = origins.filter((o) => o !== preferred);
  ctx.check(others.length >= 2, 'precondition: at least two other listed mirrors', origins);
  if (others.length < 2) return;
  const [sticky, next] = others;
  const active = () => s.extEval(async () => (await (globalThis.browser ?? globalThis.chrome).storage.session.get('rimgoActive')).rimgoActive ?? null);
  const setActive = (o) => s.extEval(async (v) => (globalThis.browser ?? globalThis.chrome).storage.session.set({ rimgoActive: v }), o);
  await setActive(sticky);
  ctx.check(await active() === sticky, 'precondition: storage.session.rimgoActive holds the sticky mirror', sticky);
  await s.patchSettings({ debug: !settings?.debug }); // a settings change that leaves pages.instance alone
  await sleep(1000);
  const kept = await active();
  ctx.check(kept === sticky, 'a settings change that keeps pages.instance keeps rimgoActive', kept);
  await s.patchSettings({ pages: { instance: next } });
  const gone = await waitFor(active, (v) => v === null, { timeout: 5000, interval: 200 });
  ctx.check(gone.ok, 'changing pages.instance removes rimgoActive', gone.value);
  const st = await s.getState();
  ctx.check(st.rimgo?.preferred === next && st.rimgo?.active === null, 'getState: rimgo.preferred is the new mirror and rimgo.active is null', st.rimgo);
}

/** The popup's site section for a tab (hooks #site-host and #site-stats, proposed for §4.9 in SPEC v1.2). */
async function popupSite(ctx, tabId) {
  const popup = await ctx.newPage();
  await ctx.s.goto(popup, `${ctx.s.base}/pages/popup.html?tab=${tabId}`, { landsOnExtension: true });
  const read = () => evalSafe(popup, () => {
    const pill = document.getElementById('ibx-pill');
    const host = document.getElementById('site-host');
    const stats = document.getElementById('site-stats');
    const hint = document.getElementById('private-hint');
    return {
      ready: !!pill && !!pill.dataset.effective,
      host: host ? host.textContent.trim() : null,
      stats: stats ? { hidden: stats.hidden, text: stats.textContent.trim() } : null,
      hint: hint ? { hidden: hint.hidden, text: hint.textContent.trim() } : null,
    };
  });
  return { popup, read };
}

async function caseE38(ctx) {
  // F19: the popup of a Viewer tab shows its stats; gap 8: a non-web tab is "No web page in this tab", not "This site".
  const s = ctx.s;
  const blankId = await s.extEval(async () => (await (globalThis.browser ?? globalThis.chrome).tabs.create({ url: 'about:blank', active: false })).id);
  ctx.defer(() => s.extEval(async (id) => {
    try {
      await (globalThis.browser ?? globalThis.chrome).tabs.remove(id);
    } catch {
      // already gone
    }
  }, blankId));
  const b = await popupSite(ctx, blankId);
  const blank = await waitFor(b.read, (x) => !!x && x.ready && !!x.host && x.host !== 'This tab', { timeout: 15000 });
  ctx.check(blank.value?.host === 'No web page in this tab', 'about:blank tab: the popup says "No web page in this tab"', blank.value);
  ctx.check(blank.value?.stats?.hidden === true, 'about:blank tab: no stats line', blank.value?.stats);
  if (ctx.isEdge) {
    ctx.check(blank.value?.hint?.hidden === false && /InPrivate\/Incognito/.test(blank.value?.hint?.text ?? ''),
      'Edge: the popup says InPrivate/Incognito windows are not supported', blank.value?.hint);
  }
  const v = await ctx.openViewer('https://i.imgur.com/z4d4kWk.jpg');
  ctx.check(v.landed, 'precondition: i.imgur.com/z4d4kWk.jpg opens in the Viewer', v.href);
  const shown = await waitFor(() => viewerInfo(v.page), (x) => !!x && x.state === 'image' && is(x.media, IMG.z4d4kWk), { timeout: 30000 });
  ctx.check(shown.ok, 'precondition: the Viewer shows z4d4kWk at 683x1024', shown.value);
  const viewerTab = await s.tabIdFor(v.href);
  const counted = await waitFor(() => s.getState({ tabId: viewerTab }), (x) => (x.tab?.stats?.recovered ?? 0) + (x.tab?.stats?.fixed ?? 0) >= 1,
    { timeout: 10000, interval: 500 });
  ctx.check(counted.ok, 'precondition: the Viewer tab has stats (its badge counts the image)', counted.value?.tab);
  const p = await popupSite(ctx, viewerTab);
  const vs = await waitFor(p.read, (x) => !!x && x.ready && x.host === 'This page' && x.stats && !x.stats.hidden, { timeout: 15000 });
  ctx.check(vs.value?.host === 'This page', 'Viewer tab: the popup names it "This page"', vs.value);
  ctx.check(vs.value?.stats?.hidden === false && /^1 fixed\b/.test(vs.value?.stats?.text ?? ''),
    'Viewer tab: the stats line is shown ("1 fixed · …")', vs.value?.stats);
}

async function caseE39(ctx) {
  // §4.9 onboarding hook. The install opened the welcome page (the harness closed it); a fresh one runs the check again.
  ctx.check(ctx.s.onboardingClosed >= 1, 'precondition: installing the extension opened pages/onboarding.html', ctx.s.onboardingClosed);
  const page = await ctx.newPage();
  await ctx.s.goto(page, `${ctx.s.base}/pages/onboarding.html`, { landsOnExtension: true });
  const v = await waitFor(() => evalSafe(page, () => document.getElementById('ibx-onb-verdict')?.dataset.verdict ?? null), Boolean,
    { timeout: 30000, interval: 300 });
  ctx.check(v.value === 'blocked', '#ibx-onb-verdict[data-verdict="blocked"] (the welcome page checks the geoblock from the UK)', v.value);
  if (ctx.isEdge) {
    const hint = await evalSafe(page, () => {
      const el = document.getElementById('private-hint');
      return el ? { hidden: el.hidden, text: el.textContent.trim() } : null;
    });
    ctx.check(hint?.hidden === false && /InPrivate\/Incognito/.test(hint?.text ?? ''),
      'Edge: the welcome page says InPrivate/Incognito windows are not supported', hint);
  }
}

async function caseE40(ctx) {
  // §5 M4 rimgo helper: a struggling mirror (rimgo's own "Rate limited by Imgur" page) gets the banner, is recorded as
  // degraded, and "Try another mirror" moves on to a different mirror. Every mirror request is stubbed (§8.1).
  if (!(await ctx.interceptionWorks())) ctx.skip(`request interception unavailable (${ctx.s.interceptCapability?.detail}); mirrors must be stubbed`);
  const s = ctx.s;
  const origins = await ctx.rimgoOrigins();
  const settings = await s.storedSettings();
  const mirror = settings?.pages?.instance ?? origins[0];
  ctx.check(origins.includes(mirror) && origins.length >= 2, 'precondition: the preferred mirror and at least one other are listed', origins);
  const saved = await s.extEval(async () => {
    const a = globalThis.browser ?? globalThis.chrome;
    return { health: (await a.storage.local.get('rimgoHealth')).rimgoHealth ?? null, active: (await a.storage.session.get('rimgoActive')).rimgoActive ?? null };
  });
  ctx.defer(() => s.extEval(async (v) => {
    const a = globalThis.browser ?? globalThis.chrome;
    if (v.health) await a.storage.local.set({ rimgoHealth: v.health });
    else await a.storage.local.remove('rimgoHealth');
    if (v.active) await a.storage.session.set({ rimgoActive: v.active });
    else await a.storage.session.remove('rimgoActive');
  }, saved));
  const path = '/a/0gqRnTf';
  const page = await ctx.newPage();
  const stub = await ctx.stub(page, origins, { titles: { [path]: 'Rate limited by Imgur - rimgo' }, titlesOrigin: mirror });
  ctx.defer(() => stub.dispose());
  await s.goto(page, `${mirror}${path}`, { timeout: 15000 });
  const banner = await waitFor(() => evalSafe(page, () => ({ title: document.title, banner: !!document.querySelector('[data-ibx="banner"]') })),
    (x) => !!x && x.banner, { timeout: 10000 });
  ctx.check(banner.ok, 'the rate-limited mirror page gets the [data-ibx="banner"] host', banner.value);
  const health = await waitFor(() => s.extEval(async (o) => ((await (globalThis.browser ?? globalThis.chrome).storage.local.get('rimgoHealth'))
    .rimgoHealth ?? {})[o] ?? null, mirror), (r) => r?.state === 'degraded', { timeout: 10000, interval: 300 });
  ctx.check(health.ok, `rimgoHealth for ${mirror} is "degraded"`, health.value);
  if (!banner.ok) return;
  // The banner lives in a closed shadow root: reach "Try another mirror" the way a keyboard user does.
  await page.bringToFront().catch(() => {});
  await evalSafe(page, () => { document.activeElement?.blur?.(); });
  await page.keyboard.press('Tab');
  const focused = await evalSafe(page, () => document.activeElement?.getAttribute('data-ibx') ?? null);
  ctx.check(focused === 'banner', 'Tab moves the focus into the banner (its first button is "Try another mirror")', focused);
  if (focused !== 'banner') return;
  const navBefore = stub.navigations.length;
  await page.keyboard.press('Enter');
  const moved = await waitFor(async () => {
    const h = await readHref(page);
    return typeof h === 'string' ? h : null;
  }, (h) => {
    try {
      const u = new URL(h);
      return u.origin !== mirror && origins.includes(u.origin) && u.pathname === path;
    } catch {
      return false;
    }
  }, { timeout: 20000, interval: 300 });
  ctx.check(moved.ok, `"Try another mirror" goes through the Viewer to ${path} on a different listed mirror`,
    { href: moved.value, navigations: stub.navigations.slice(navBefore) });
}

// deps: third-party services checked (only after a case failed twice) to tell FAIL from EXTERNAL.
// Every extension case also depends on 'imgur-geoblock' (auto mode is `active` only while imgur is geoblocked).
const CASES = [
  { id: 'E1', title: 'Baseline without the extension: placeholder 336x478, video error 4', ext: false, deps: ['imgur-geoblock'], run: caseE1 },
  { id: 'E2', title: 'site/index.html: stills, srcset, <picture>, hosts, _d resize', deps: ['ddg'], run: caseE2 },
  { id: 'E3', title: 'Page fetch() of an imgur still (CORS fixup)', deps: ['ddg'], run: caseE3 },
  { id: 'E4', title: '<video src=.gifv> plays through the video relay', deps: ['imgup-video'], run: caseE4 },
  { id: 'E5', title: 'Navigations land on the Viewer (still, post, gifv, album → mirror)', deps: ['ddg', 'imgup-video', 'imgur-oracle'], run: caseE5, timeout: 180000 },
  { id: 'E5b', title: 'Built-in album view lists 5 items of 1125x2001', deps: ['imgup-album', 'ddg'], run: caseE5b },
  { id: 'E5c', title: '5-char gallery id: mirror 404 → #ibxnext → /a/GlHuw', deps: [], run: caseE5c },
  { id: 'E6', title: 'Embeds: blockquote and imgur iframes become sized Viewer embeds', deps: ['imgup-album', 'imgup-video', 'ddg'], run: caseE6 },
  { id: 'E7', title: 'CSP-locked page: image recovered, <video> replaced by a Viewer frame', deps: ['ddg'], run: caseE7 },
  { id: 'E8', title: 'Disabled site: placeholder stays, links still reach the Viewer', deps: [], run: caseE8 },
  { id: 'E9', title: 'Standby → placeholder report → canary re-probe → active, no reload', deps: ['ddg'], run: caseE9, timeout: 180000 },
  { id: 'E10', title: 'Removed image: 161x81, dataset.ibx "removed", stats.removed', deps: ['ddg'], run: caseE10 },
  { id: 'E11', title: 'GIF over the DuckDuckGo cap loads elsewhere or is reported failed (soft)', deps: ['ddg', 'imgup'], soft: true, run: caseE11, timeout: 150000 },
  { id: 'E12', title: 'Popup pill and getState snapshot', deps: [], run: caseE12 },
  { id: 'E13', title: 'COEP require-corp page (CORP fixup)', deps: ['ddg'], run: caseE13 },
  { id: 'E14', title: 'Lazy data-src → src image', deps: ['ddg'], run: caseE14 },
  { id: 'E15', title: 'Own-proxy wizard: grant, uk-exit, auth-failed, proxy restored', deps: [], run: caseE15, timeout: 180000 },
  { id: 'E16', title: 'Mode off: rules [1,2], placeholder', deps: [], run: caseE16 },
  { id: 'E17', title: 'Page without imgur: zero stats, no items', deps: [], run: caseE17 },
  { id: 'E18', title: 'Failover: DuckDuckGo disabled → imgup head', deps: ['imgup'], run: caseE18 },
  { id: 'E19', title: 'No video relay: no-video panel, Play as GIF 720x404 via DuckDuckGo', deps: ['ddg', 'imgur-oracle'], run: caseE19 },
  { id: 'E20', title: '<video><source> error replaces the video with a Viewer embed', deps: [], run: caseE20 },
  { id: 'E21', title: 'Service worker restart: rules persist, getState answers', browsers: ['edge'], deps: ['ddg'], run: caseE21, timeout: 180000 },
  { id: 'E22', title: 'Single-image blockquote renders 683x1024 in a Viewer embed', deps: ['ddg', 'imgur-oracle'], run: caseE22 },
  { id: 'E23', title: '403-page router in standby → Viewer, canary back to active', deps: [], run: caseE23, timeout: 180000 },
  { id: 'E24', title: 'Report-only CSP: nothing is blocked, so nothing is rewritten or replaced', deps: ['ddg', 'imgup-video'], run: caseE24 },
  { id: 'E25', title: 'document.write() frames on a CSP-locked page: images still recovered', deps: ['ddg'], run: caseE25 },
  { id: 'E26', title: 'Disable → enable: the new session re-applies rules and re-runs the canary', deps: [], run: caseE26, timeout: 180000 },
  { id: 'E27', title: 'Own proxy: a remembered login survives an extension reload', deps: [], run: caseE27, timeout: 180000 },
  { id: 'E28', title: 'Switching on replaces videos that failed while off (<source> too)', deps: [], run: caseE28 },
  { id: 'E29', title: 'Blob fallback: a later page change wins; replaced/removed blobs are released', deps: ['ddg'], run: caseE29, timeout: 150000 },
  { id: 'E30', title: "CSP page: the page's onerror fallback is replaced by the recovered image", deps: ['ddg'], run: caseE30 },
  {
    id: 'E31',
    title: 'Failover: DuckDuckGo unreachable → breakers open → imgup head, rules rebuilt',
    deps: ['imgup'],
    run: caseE31,
    timeout: 150000,
    // A browser of its own in which both DuckDuckGo hosts fail (Edge: no DNS answer; Firefox: they resolve to
    // localhost, where nothing listens on 443).
    launch: {
      edge: { extraArgs: [`--host-resolver-rules=${DDG_HOSTS.map((h) => `MAP ${h} ~NOTFOUND`).join(', ')}`] },
      firefox: { extraPrefsFirefox: { 'network.dns.localDomains': DDG_HOSTS.join(',') } },
    },
  },
  { id: 'E32', title: 'Album embeds far below the fold render nothing until scrolled to', deps: ['imgup-album', 'ddg'], run: caseE32, timeout: 150000 },
  {
    id: 'E33',
    title: 'Own proxy that works: "working", effective ownproxy, marker rules only, pill',
    deps: [],
    run: caseE33,
    timeout: 180000,
    // The test proxy tunnels i.imgur.com to a local TLS server with a test-only self-signed certificate.
    launch: { edge: { extraArgs: ['--ignore-certificate-errors'] }, firefox: { acceptInsecureCerts: true } },
  },
  { id: 'E34', title: 'Viewer video opened in a background tab plays once the tab is shown', deps: ['imgup-video'], run: caseE34, timeout: 150000 },
  { id: 'E35', title: 'A new remote mirror list updates csConfig.rimgoOrigins', deps: [], run: caseE35 },
  { id: 'E36', title: '<img src=….gifv> shows the still via DuckDuckGo, no breaker failure', deps: ['ddg'], run: caseE36 },
  { id: 'E37', title: 'A new preferred mirror forgets the sticky rimgoActive', deps: [], run: caseE37 },
  { id: 'E38', title: 'Popup: a Viewer tab shows its stats; a non-web tab says so', deps: ['ddg'], run: caseE38 },
  { id: 'E39', title: 'Welcome page: #ibx-onb-verdict[data-verdict="blocked"]', deps: ['imgur-geoblock'], run: caseE39 },
  { id: 'E40', title: 'rimgo helper: rate-limited mirror → banner, degraded, "Try another mirror"', deps: [], run: caseE40 },
];

// ---------------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { browser: null, only: null, headed: false, retry: true, verbose: false, list: false, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let val = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      val = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    switch (arg) {
      case '--browser':
      case '-b':
        out.browser = val ?? argv[++i] ?? '';
        break;
      case '--only':
      case '-o':
        out.only = [...(out.only ?? []), ...String(val ?? argv[++i] ?? '').split(',').map((x) => x.trim()).filter(Boolean)];
        break;
      case '--headed':
      case '--headful':
        out.headed = true;
        break;
      case '--headless':
        out.headed = val === 'false';
        break;
      case '--no-retry':
        out.retry = false;
        break;
      case '--verbose':
      case '-v':
        out.verbose = true;
        break;
      case '--list':
        out.list = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        if (!arg.startsWith('-') && out.browser === null && normalizeBrowserName(arg)) out.browser = arg;
        else out.errors.push(`unknown argument "${argv[i]}"`);
    }
  }
  return out;
}

const fmtSecs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

function printResult(c, res, verbose) {
  const extra = [];
  if (res.attempts > 1 && res.status === 'PASS') extra.push('passed on the re-run');
  if (res.attempts > 1 && res.status !== 'PASS' && res.status !== 'SKIP') extra.push('failed twice');
  if (res.reason) extra.push(res.reason);
  process.stdout.write(`${pad(res.status, 9)} ${pad(c.id, 4)} ${pad(c.title, 74)} ${pad(fmtSecs(res.ms ?? 0), 8)}`
    + `${extra.length ? `  (${extra.join('; ')})` : ''}\n`);
  const showAll = verbose || (res.status !== 'PASS' && res.status !== 'SKIP');
  const attemptsToShow = showAll ? (res.history ?? []) : [];
  const last = attemptsToShow.length - 1;
  for (const [k, a] of attemptsToShow.entries()) {
    if (attemptsToShow.length > 1) {
      const failed = a.checks.filter((chk) => !chk.ok).length;
      const summary = a.ok ? 'passed' : a.skipped ? `skipped (${a.skipped})`
        : a.error ? `failed: ${short(a.error, 300)}` : `failed ${failed} of ${a.checks.length} assertions`;
      process.stdout.write(`          attempt ${k + 1}: ${summary}\n`);
    }
    if (k !== last && !verbose) continue; // full details for the final attempt only
    if (a.error) process.stdout.write(`          error: ${a.error}\n`);
    for (const chk of a.checks) {
      if (!chk.ok || verbose) {
        process.stdout.write(`          ${chk.ok ? 'ok ' : 'NOT'} ${chk.label}\n`);
        if (!chk.ok) process.stdout.write(`              observed: ${short(chk.observed, 700)}\n`);
      }
    }
    for (const n of a.notes) process.stdout.write(`          note: ${n}\n`);
    if (verbose || !a.ok) for (const l of a.logs.slice(0, 25)) process.stdout.write(`          log: ${short(l, 300)}\n`);
    if ((verbose || !a.ok) && a.logs.length > 25) process.stdout.write(`          log: … ${a.logs.length - 25} more\n`);
  }
  for (const d of res.deps ?? []) process.stdout.write(`          dependency ${d.name}: ${d.ok ? 'healthy' : 'UNHEALTHY'} (${d.detail})\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (args.errors.length) {
    process.stderr.write(`${args.errors.join('\n')}\n\n${USAGE}\n`);
    return 3;
  }
  const browserName = normalizeBrowserName(args.browser ?? 'edge');
  if (!browserName) {
    process.stderr.write(`Unknown browser "${args.browser}" (expected edge or firefox).\n`);
    return 3;
  }
  const byId = new Map(CASES.map((c) => [c.id.toLowerCase(), c]));
  let selected = CASES;
  if (args.only) {
    const unknown = args.only.filter((id) => !byId.has(id.toLowerCase()));
    if (unknown.length) {
      process.stderr.write(`Unknown case id(s): ${unknown.join(', ')}. Valid: ${CASES.map((c) => c.id).join(', ')}\n`);
      return 3;
    }
    const want = new Set(args.only.map((id) => id.toLowerCase()));
    selected = CASES.filter((c) => want.has(c.id.toLowerCase()));
  }
  if (args.list) {
    for (const c of CASES) process.stdout.write(`${pad(c.id, 4)} ${pad((c.browsers ?? ['edge', 'firefox']).join('+'), 13)} ${c.title}\n`);
    return 0;
  }

  installCleanupHandlers();
  process.on('unhandledRejection', (reason) => {
    if (args.verbose) process.stderr.write(`[e2e] unhandled rejection (ignored): ${reason?.message ?? reason}\n`);
  });

  let exePath;
  try {
    exePath = resolveBrowserPath(browserName);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 3;
  }
  const applicable = selected.filter((c) => (c.browsers ?? ['edge', 'firefox']).includes(browserName));
  let dist = null;
  if (applicable.some((c) => c.ext !== false)) {
    dist = inspectDist(browserName);
    if (!dist.ok) {
      process.stderr.write(`${dist.error}\n`);
      return 3;
    }
  }
  if (applicable.length) {
    try {
      await loadPuppeteer();
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 3;
    }
  }

  const site = await startServer();
  onCleanup(() => site.close());
  const headless = !args.headed;
  const harnessLog = (m) => {
    if (args.verbose) process.stdout.write(`[harness] ${m}\n`);
  };

  process.stdout.write(`Imgur Unblock (UK) E2E: ${browserName} (${exePath}), ${headless ? 'headless' : 'headed'}\n`);
  if (dist) process.stdout.write(`  extension: ${dist.dir} (manifest version ${dist.version})\n`);
  if (dist?.stale) process.stdout.write('  WARNING: src/ has files newer than dist/; run "npm run build" first (the runner never builds).\n');
  process.stdout.write(`  site:      ${site.origin}\n  cases:     ${selected.map((c) => c.id).join(' ')}\n\n`);

  let shared = null;
  let launchFailures = 0;
  let aborted = null;

  const ensureShared = async () => {
    if (shared && shared.connected && await shared.healthy()) return shared;
    if (shared) await shared.close().catch(() => {});
    shared = null;
    try {
      shared = await launch({ browserName, withExtension: true, headless, log: harnessLog });
    } catch (e) {
      launchFailures++;
      throw new LaunchError(`could not start ${browserName} with the extension: ${e.message}`);
    }
    launchFailures = 0;
    process.stdout.write(`  [started ${await shared.version()} with the extension at ${shared.base}]\n`);
    return shared;
  };
  const recycleShared = async () => {
    if (shared) await shared.close().catch(() => {});
    shared = null;
  };

  const attemptCase = async (c, attemptNo) => {
    const rec = { ok: false, checks: [], notes: [], logs: [], error: null, skipped: null, launchError: false };
    const plainSessions = [];
    const deferred = [];
    let counter = 0;
    const attachLogging = (page) => {
      page.on('pageerror', (err) => {
        if (rec.logs.length < 200) rec.logs.push(`pageerror: ${err?.message ?? err}`);
      });
      page.on('console', (msg) => {
        if (msg.type() === 'error' && rec.logs.length < 200) rec.logs.push(`console.error: ${msg.text()}`);
      });
    };
    const ctx = {
      id: c.id,
      browserName,
      isFirefox: browserName === 'firefox',
      isEdge: browserName === 'edge',
      site,
      s: null,
      check(ok, label, observed) {
        rec.checks.push({ ok: !!ok, label, observed: ok ? undefined : observed });
        return !!ok;
      },
      note(msg) {
        rec.notes.push(msg);
      },
      skip(reason) {
        throw new SkipCase(reason);
      },
      defer(fn) {
        deferred.push(fn);
      },
      /** The case disables, reloads or reconfigures the extension: the next case gets a fresh browser and profile. */
      recycleAfter() {
        rec.recycle = true;
      },
      async launchPlain() {
        let s;
        try {
          s = await launch({ browserName, withExtension: false, headless, log: harnessLog });
        } catch (e) {
          launchFailures++;
          throw new LaunchError(`could not start ${browserName} without the extension: ${e.message}`);
        }
        launchFailures = 0;
        plainSessions.push(s);
        s.pageListeners.push(attachLogging);
        return s;
      },
      newPage() {
        return ctx.s.newPage();
      },
      closePage(page) {
        return ctx.s.closePage(page);
      },
      async openSite(name, { session = ctx.s } = {}) {
        const url = `${site.url(name)}?run=${encodeURIComponent(`${c.id}-${attemptNo}-${++counter}`)}`;
        const page = await session.newPage();
        await page.setCacheEnabled(false).catch(() => {}); // every case sees the network, not an earlier case's cache
        const resp = await session.goto(page, url, { timeout: 30000 });
        const href = await waitFor(() => readHref(page), (h) => h === url, { timeout: 10000 });
        if (!href.ok) throw new Error(`could not load ${url} (location ${short(href.value)}, HTTP ${resp ? resp.status() : 'none'})`);
        return { page, url };
      },
      async rimgoOrigins() {
        const cfg = await ctx.s.csConfig();
        return Array.isArray(cfg?.rimgoOrigins) ? cfg.rimgoOrigins.filter((o) => typeof o === 'string') : [];
      },
      async interceptionWorks() {
        if (!ctx.isFirefox) return true;
        const ok = await ctx.s.canIntercept(site.url('__ibx_intercept_probe'));
        if (!ok && !rec.notes.some((n) => n.startsWith('request interception unavailable'))) {
          ctx.note(`request interception unavailable in Firefox (${ctx.s.interceptCapability?.detail}); mirrors observed, not stubbed`);
        }
        return ok;
      },
      async stub(page, origins, opts = {}) {
        return stubRimgo(page, origins, { ...opts, intercept: await ctx.interceptionWorks() });
      },
      async openViewer(url, { missing = [] } = {}) {
        const page = await ctx.newPage();
        const stub = await ctx.stub(page, await ctx.rimgoOrigins(), { missing });
        await ctx.s.goto(page, url, { landsOnExtension: true });
        const h = await waitFor(() => readHref(page), (x) => typeof x === 'string' && x.startsWith(`${ctx.s.viewerUrl}#https://`), { timeout: 15000 });
        return { page, stub, href: h.value, landed: h.ok };
      },
      async waitForRealCanary() {
        const r = await waitFor(() => ctx.s.getState(), (s) => !!s.canary && s.canary.at > 0 && s.canary.detail !== 'debug',
          { timeout: 30000, interval: 500 });
        if (!r.ok) throw new Error(`no real canary result yet (canary ${short(r.value?.canary ?? r.error?.message)})`);
        const wait = r.value.canary.at + 16000 - Date.now();
        if (wait > 0) {
          ctx.note(`waited ${Math.ceil(wait / 1000)} s: placeholder re-probes are limited to one per 15 s after the last real probe`);
          await sleep(wait);
        }
        return r.value.canary;
      },
    };

    let t0 = Date.now();
    let dedicated = null; // a browser of the case's own (c.launch), closed when the case ends
    try {
      if (c.ext !== false) {
        const setup = c.launch?.[browserName] ?? null;
        if (setup) {
          try {
            dedicated = await launch({ browserName, withExtension: true, headless, log: harnessLog, ...setup });
          } catch (e) {
            launchFailures++;
            throw new LaunchError(`could not start ${browserName} with the extension and ${short(setup)}: ${e.message}`);
          }
          launchFailures = 0;
          process.stdout.write(`  [started ${await dedicated.version()} for ${c.id} with ${short(setup, 200)}]\n`);
          ctx.s = dedicated;
        } else {
          ctx.s = await ensureShared();
        }
        t0 = Date.now(); // case time excludes starting the browser
        ctx.s.pageListeners.length = 0;
        ctx.s.pageListeners.push(attachLogging);
        await ctx.s.reset();
      }
      const running = Promise.resolve().then(() => c.run(ctx));
      running.catch(() => {}); // a timed-out case keeps running until its session closes; never crash on it
      await withTimeout(running, c.timeout ?? 120000, `case ${c.id}`);
      rec.ok = rec.checks.length > 0 && rec.checks.every((k) => k.ok);
      if (rec.checks.length === 0) rec.error = 'the case made no assertions';
    } catch (e) {
      if (e instanceof SkipCase) {
        rec.skipped = e.message;
      } else {
        rec.error = e?.message ?? String(e);
        rec.launchError = e instanceof LaunchError;
      }
    } finally {
      for (const fn of deferred.reverse()) {
        try {
          await withTimeout(Promise.resolve().then(fn), 10000, 'cleanup');
        } catch {
          // best effort
        }
      }
      for (const s of plainSessions) await s.close().catch(() => {});
      if (dedicated) {
        await dedicated.close().catch(() => {});
      } else if (ctx.s) {
        ctx.s.pageListeners.length = 0;
        await ctx.s.closeTestPages().catch(() => {});
      }
    }
    rec.ms = Date.now() - t0;
    return rec;
  };

  const results = [];
  for (const c of selected) {
    if (isShuttingDown()) break;
    if (aborted) {
      const res = { status: 'FAIL', ms: 0, attempts: 0, reason: `not run: ${aborted}`, history: [] };
      results.push([c, res]);
      printResult(c, res, args.verbose);
      continue;
    }
    if (!(c.browsers ?? ['edge', 'firefox']).includes(browserName)) {
      const res = { status: 'SKIP', ms: 0, attempts: 0, reason: `${(c.browsers ?? []).join('/')} only`, history: [] };
      results.push([c, res]);
      printResult(c, res, args.verbose);
      continue;
    }
    const history = [];
    const maxAttempts = args.retry ? 2 : 1;
    let res = null;
    for (let n = 1; n <= maxAttempts; n++) {
      // The re-run starts from a fresh browser and profile (a case with its own browser gets a new one anyway).
      if (n > 1 && c.ext !== false && !c.launch?.[browserName]) await recycleShared();
      const rec = await attemptCase(c, n);
      history.push(rec);
      if (rec.recycle) await recycleShared();
      if (rec.skipped) {
        res = { status: 'SKIP', reason: rec.skipped };
        break;
      }
      if (rec.ok) {
        res = { status: 'PASS' };
        break;
      }
      if (rec.launchError && launchFailures >= 2) {
        aborted = rec.error;
        break;
      }
      if (isShuttingDown()) break;
    }
    if (!res) {
      if (isShuttingDown()) {
        res = { status: 'FAIL', reason: 'interrupted' };
      } else if (aborted) {
        res = { status: 'FAIL', reason: `harness error: ${aborted}` };
      } else {
        const deps = await Promise.all([...new Set([...(c.ext === false ? [] : ['imgur-geoblock']), ...c.deps])].map(checkDependency));
        if (c.soft) res = { status: 'EXTERNAL', reason: 'soft, network-dependent case (SPEC §8.3); see dependency health', deps };
        else res = { status: deps.some((d) => !d.ok) ? 'EXTERNAL' : 'FAIL', deps };
      }
    }
    res.history = history;
    res.attempts = history.length;
    res.ms = history.reduce((sum, h) => sum + (h.ms ?? 0), 0);
    results.push([c, res]);
    printResult(c, res, args.verbose);
  }

  if (shared) await shared.close().catch(() => {});
  await closeAll();

  const counts = { PASS: 0, FAIL: 0, EXTERNAL: 0, SKIP: 0 };
  for (const [, r] of results) counts[r.status]++;
  process.stdout.write(`\nSummary (${browserName}): ${counts.PASS} PASS, ${counts.FAIL} FAIL, ${counts.EXTERNAL} EXTERNAL, ${counts.SKIP} SKIP\n`);
  for (const [c, r] of results) {
    if (r.status === 'PASS') continue;
    process.stdout.write(`  ${pad(r.status, 9)} ${pad(c.id, 4)} ${c.title}${r.reason ? `: ${r.reason}` : ''}\n`);
  }
  if (aborted) return 3;
  if (counts.FAIL) return 1;
  if (results.some(([c, r]) => r.status === 'EXTERNAL' && !c.soft)) return 2;
  return 0;
}

// Everything is closed before main() settles, so the process normally ends at once; the unref'd timer only fires
// if some library handle lingers.
const finish = (code) => {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 10000).unref();
};
main().then(finish, async (e) => {
  process.stderr.write(`[e2e] harness error: ${e?.stack ?? e}\n`);
  await closeAll().catch(() => {});
  finish(3);
});
