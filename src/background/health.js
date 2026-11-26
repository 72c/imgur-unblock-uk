// Backend health: breaker I/O, verification fetches, known-answer probes (SPEC §4.6, §5 M2 "health.js", §7.4).

import { fetchWithTimeout } from '../lib/net.js';
import { classifyMediaResponse } from '../lib/signatures.js';
import { allBackends, getBackend, isEligible, buildBackendUrl } from '../lib/backends.js';
import { validateRelayTemplate, canonicalRelayTemplate } from '../lib/settings.js';
import { parseImgurUrl } from '../lib/imgur-url.js';
import { applyOutcome, breakerState, newBreakerRecord } from './breaker.js';
import {
  mem,
  whenReady,
  currentSettings,
  applyState,
  schedulePersist,
  computeHeads,
  templatePrefix,
  memoSet,
  log,
  errText
} from './state.js';

export const PROBE = Object.freeze({
  imageUrl: 'https://i.imgur.com/J5LVHEL.jpg',
  imageBytes: 12609,
  imageBadBytes: [34641, 2224, 503],
  videoUrl: 'https://i.imgur.com/1VkpwcL.mp4',
  videoBytes: 255567
});

const PROBE_TIMEOUT_MS = 8000;
const PER_BACKEND_PROBE_GAP_MS = 30 * 60 * 1000;
const PROBES_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const RELAY_PROBE_GAP_MS = 5000;
const REPORT_SAMPLE_MS = 10000;
const SMALL_BODY = 65536;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// breaker writes

function headIds(heads) {
  return { image: heads?.image?.id ?? null, video: heads?.video?.id ?? null };
}

function sameHeads(a, b) {
  return (a.image ?? null) === (b.image ?? null) && (a.video ?? null) === (b.video ?? null);
}

/** breaker.applyOutcome + persist + head-change check. outcome: 'ok' | 'fail' | 'neutral'. */
export async function recordOutcome(backendId, outcome, detail) {
  if (typeof backendId !== 'string' || !backendId) return;
  if (outcome !== 'ok' && outcome !== 'fail') return;
  await whenReady();
  const settings = await currentSettings();
  if (!getBackend(backendId, settings)) return; // unknown or stale id (e.g. a removed custom relay)
  const now = Date.now();
  const prev = mem.breakers[backendId];
  const next = applyOutcome(prev, outcome, now, detail);
  if (next === prev) return;
  const before = breakerState(prev, now);
  const headsBefore = headIds(computeHeads(settings, now));
  mem.breakers[backendId] = next;
  schedulePersist('breakers');
  const after = breakerState(next, now);
  if (before !== after) log('health', `${backendId} ${before} -> ${after}`, { detail: detail ?? null });

  const headsAfter = headIds(computeHeads(settings, now));
  const installed = mem.rt.heads || { image: null, video: null };
  const changed = !sameHeads(headsBefore, headsAfter) || (!mem.rt.headsFallback && !sameHeads(headsAfter, installed));
  if (changed) {
    applyState('health').catch(e => log('health', 'apply-failed', errText(e)));
  }
}

// ---------------------------------------------------------------------------------------------
// verification fetch

async function readBody(res, limit, ac) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > limit ? { over: true } : { bytes: buf };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      ac.abort();
      return { over: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { bytes };
}

function foreignPrefixesFor(backend, settings, ownUrl) {
  const out = [];
  for (const b of allBackends(settings)) {
    if (b.id === backend.id) continue;
    const p = templatePrefix(b);
    // A prefix our own URL starts with cannot tell a bounce from an in-relay redirect; leave it out.
    if (p && !ownUrl.startsWith(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * The only way M2 fetches a backend. Redirects are followed; bodies are read only when needed and aborted
 * after the headers otherwise. Video requests send Range: bytes=0-1023.
 * → { classification, status?, contentType?, contentRange?, bodyLength?, bytes?:Uint8Array, tooBig?, detail? }
 *   tooBig: needBody was set and the body exceeds maxBytes (bytes then omitted).
 */
export async function fetchAndClassify(
  backend,
  canonical,
  kind,
  { settings, needBody = false, maxBytes = SMALL_BODY, timeoutMs = 8000 } = {}
) {
  if (!backend || typeof canonical !== 'string') return { classification: 'down', detail: 'bad-input' };
  settings = settings || (await currentSettings());
  let url;
  try {
    url = buildBackendUrl(backend, canonical);
  } catch (e) {
    return { classification: 'down', detail: 'bad-template: ' + errText(e) };
  }
  const foreignPrefixes = foreignPrefixesFor(backend, settings, url);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetchWithTimeout(
      url,
      {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: ac.signal,
        headers: kind === 'video' ? { Range: 'bytes=0-1023' } : {}
      },
      timeoutMs
    );
  } catch (e) {
    clearTimeout(timer);
    return { classification: 'down', detail: ac.signal.aborted ? 'timeout' : errText(e) };
  }

  try {
    const status = res.status;
    const contentType = res.headers.get('content-type') || '';
    const contentLength = res.headers.get('content-length');
    const contentRange = res.headers.get('content-range') || '';
    const len = contentLength !== null && /^\s*\d+\s*$/.test(contentLength) ? Number(contentLength) : null;
    let bodyLength;
    let bytes;
    let tooBig = false;

    if (needBody) {
      if (len !== null && len > maxBytes) {
        tooBig = true;
        ac.abort();
      } else {
        let r;
        try {
          r = await readBody(res, maxBytes, ac);
        } catch (e) {
          return { classification: 'down', status, contentType, detail: ac.signal.aborted ? 'timeout' : 'body: ' + errText(e) };
        }
        if (r.over) tooBig = true;
        else {
          bytes = r.bytes;
          bodyLength = bytes.byteLength;
        }
      }
    } else if ((len !== null && len < SMALL_BODY) || (len === null && /image\/png|svg/i.test(contentType))) {
      try {
        const r = await readBody(res, SMALL_BODY, ac);
        if (!r.over) bodyLength = r.bytes.byteLength;
      } catch {
        bodyLength = undefined; // classify from the headers alone
      }
    } else {
      ac.abort(); // headers are enough; never download a whole video or large image to verify it
    }

    const classification = classifyMediaResponse(
      {
        status,
        contentType,
        contentLength,
        contentRange,
        bodyLength,
        redirected: !!res.redirected,
        finalUrl: res.url || url
      },
      { kind, foreignPrefixes }
    );
    return { classification, status, contentType, contentRange, bodyLength, bytes, tooBig };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// known-answer probes

async function knownAnswer(backend, kind, settings) {
  if (kind === 'video') {
    const r = await fetchAndClassify(backend, PROBE.videoUrl, 'video', { settings, timeoutMs: PROBE_TIMEOUT_MS });
    if (r.classification === 'placeholder' || r.classification === 'bounced') {
      return { result: r.classification, detail: r.classification };
    }
    const ct = (r.contentType || '').toLowerCase();
    const ok =
      (r.status === 206 && new RegExp('/' + PROBE.videoBytes + '\\s*$').test(r.contentRange || '')) ||
      (r.status === 200 && ct.startsWith('video/'));
    return ok ? { result: 'ok', detail: 'ok' } : { result: 'fail', detail: r.classification + (r.status ? ` (${r.status})` : '') };
  }

  const r = await fetchAndClassify(backend, PROBE.imageUrl, 'image', {
    settings,
    needBody: true,
    maxBytes: SMALL_BODY,
    timeoutMs: PROBE_TIMEOUT_MS
  });
  if (r.classification === 'placeholder' || r.classification === 'bounced') {
    return { result: r.classification, detail: r.classification };
  }
  const ct = (r.contentType || '').toLowerCase();
  const len = r.tooBig ? Infinity : r.bodyLength;
  const sizeOk = backend.exact
    ? len === PROBE.imageBytes
    : typeof len === 'number' && len > 1000 && !PROBE.imageBadBytes.includes(len);
  const ok = r.status === 200 && ct.startsWith('image/') && sizeOk;
  if (ok) return { result: 'ok', detail: 'ok' };
  const why = r.classification === 'ok' ? 'wrong-bytes' : r.classification;
  return { result: 'fail', detail: why + (r.status ? ` (${r.status}${len !== undefined && len !== Infinity ? `, ${len} B` : ''})` : '') };
}

const probeLog = []; // timestamps of probes this worker ran (the per-backend lastProbeAt persists in breakers)

function pruneProbeLog(now) {
  while (probeLog.length && now - probeLog[0] >= HOUR_MS) probeLog.shift();
}

function budgetAllows(id, now) {
  const rec = mem.breakers[id];
  if (rec && typeof rec.lastProbeAt === 'number' && now - rec.lastProbeAt < PER_BACKEND_PROBE_GAP_MS) return false;
  pruneProbeLog(now);
  const persisted = Object.values(mem.breakers).filter(
    r => r && typeof r.lastProbeAt === 'number' && now - r.lastProbeAt < HOUR_MS
  ).length;
  return Math.max(probeLog.length, persisted) < PROBES_PER_HOUR;
}

function noteProbe(id, now) {
  probeLog.push(now);
  mem.breakers[id] = { ...(mem.breakers[id] || newBreakerRecord()), lastProbeAt: now };
  schedulePersist('breakers');
}

/**
 * Known-answer probe (§4.6) of a registered backend; the result feeds its breaker.
 * Budgets (unless force): 1 per backend per 30 min, 20 per hour in total.
 * → 'ok' | 'placeholder' | 'bounced' | 'fail', or null when skipped (budget, or backend not allowed for `kind`).
 */
export async function probeBackend(backend, kind, { force = false } = {}) {
  await whenReady();
  if (!backend || (kind !== 'image' && kind !== 'video')) return null;
  const settings = await currentSettings();
  if (!isEligible(backend, settings, kind)) return null; // never contact a backend the user has not allowed
  const now = Date.now();
  if (!force && !budgetAllows(backend.id, now)) return null;
  noteProbe(backend.id, now);
  let res;
  try {
    res = await knownAnswer(backend, kind, settings);
  } catch (e) {
    res = { result: 'fail', detail: errText(e) };
  }
  await recordOutcome(backend.id, res.result === 'ok' ? 'ok' : 'fail', 'probe: ' + res.detail);
  return res.result;
}

/** Alarm ibx-health: probe every half-open eligible backend (within budget). Closed heads are never probed. */
export async function runHealthTick() {
  await whenReady();
  if (mem.rt.effective !== 'active') return;
  const settings = await currentSettings();
  for (const b of allBackends(settings)) {
    const kinds = (b.kinds || []).filter(k => isEligible(b, settings, k));
    if (!kinds.length) continue;
    if (breakerState(mem.breakers[b.id], Date.now()) !== 'half-open') continue;
    await probeBackend(b, kinds.includes('image') ? 'image' : 'video');
  }
  // A cooldown can expire without a probe (budget spent): the derived heads then differ from the installed ones.
  if (!mem.rt.headsFallback && !sameHeads(headIds(computeHeads(settings, Date.now())), mem.rt.heads || {})) {
    await applyState('health');
  }
}

/** ibx:recheck {scope:'all'}: forced probes of the installed heads. */
export async function probeHeads() {
  await whenReady();
  const settings = await currentSettings();
  const heads = mem.rt.heads || {};
  const results = {};
  for (const kind of ['image', 'video']) {
    const b = heads[kind] ? getBackend(heads[kind], settings) : null;
    if (b) results[kind] = await probeBackend(b, kind, { force: true });
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// ibx:probeRelay — probe an unsaved custom template; never recorded in breakers

let relayChain = Promise.resolve();
let lastRelayProbeAt = 0;
let relayQueued = 0;

function tempRelayBackend(template, kind, dnrSafe) {
  let homepage = '';
  try {
    homepage = new URL(template.replace(/\{url\}|\{enc\}/, 'x')).origin;
  } catch {
    homepage = '';
  }
  return {
    id: 'custom-probe',
    label: 'Custom relay (test)',
    operator: 'custom',
    group: 'custom',
    kinds: [kind],
    template,
    dnrSafe: !!dnrSafe,
    range: false,
    cors: false,
    exact: true,
    maxBytes: null,
    homepage,
    privacy: '',
    enabled: true
  };
}

/**
 * → { ok, result:'ok'|'placeholder'|'bounced'|'fail'|'invalid', detail? }
 * Calls are spaced at least 5 s apart (one queued call may wait for its slot, so a relay declaring both kinds
 * can be checked back to back); further concurrent calls are refused as 'fail' / 'rate-limited'.
 */
export async function probeRelay(msg) {
  const template = msg && msg.template;
  const kind = msg && msg.kind;
  if (kind !== 'image' && kind !== 'video') return { ok: false, result: 'invalid', detail: 'kind must be image or video' };
  let v;
  try {
    v = validateRelayTemplate(template);
  } catch (e) {
    v = { ok: false, error: errText(e) };
  }
  if (!v || !v.ok) return { ok: false, result: 'invalid', detail: (v && v.error) || 'invalid template' };
  if (relayQueued >= 2) return { ok: false, result: 'fail', detail: 'rate-limited: try again in a few seconds' };

  relayQueued++;
  try {
    const run = relayChain.then(async () => {
      const wait = lastRelayProbeAt + RELAY_PROBE_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastRelayProbeAt = Date.now();
      const settings = await currentSettings();
      return knownAnswer(tempRelayBackend(canonicalRelayTemplate(template), kind, v.dnrSafe), kind, settings);
    });
    relayChain = run.catch(() => {});
    const { result, detail } = await run;
    return { ok: result === 'ok', result, detail };
  } catch (e) {
    return { ok: false, result: 'fail', detail: errText(e) };
  } finally {
    relayQueued--;
  }
}

// ---------------------------------------------------------------------------------------------
// ibx:report events → breakers / URL memo

const lastReportWrite = new Map(); // `${backendId}|${outcome}` → at

/**
 * The media kind and canonical URL an event is about. Content-script events other than via 'iframe' always
 * concern an <img>: for an .mp4/.webm/.gifv URL that is the item's still (resolve.js resolves it that way).
 */
function eventTarget(ev, senderType) {
  let p = parseImgurUrl(ev.url);
  if (!p || (p.kind !== 'still' && p.kind !== 'video')) return null;
  let kind = p.kind === 'video' ? 'video' : 'image';
  if (kind === 'video' && senderType === 'content' && ev.via !== 'iframe') {
    p = parseImgurUrl(`https://i.imgur.com/${p.id}.jpg`);
    if (!p || p.kind !== 'still') return null;
    kind = 'image';
  }
  return p.canonical ? { kind, canonical: p.canonical } : null;
}

/**
 * fixed / recovered with a backendId → 'ok' (at most 1 write per backend per 10 s; 'dnr' = current head of the
 * event's kind). recovered with a concrete backendId → urlMemo. Content-script 'failed' events never feed
 * breakers; a Viewer (extension page) 'failed' event with a concrete backendId counts as 'fail' (same sampling).
 * A backend is credited only for a kind the user allows it for (it served that kind, so it must be eligible).
 */
export async function noteReportEvents(events, senderType) {
  if (!Array.isArray(events) || !events.length) return;
  await whenReady();
  const settings = await currentSettings();
  const now = Date.now();
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const outcome = ev.outcome;
    const isOk = outcome === 'fixed' || outcome === 'recovered';
    const isViewerFail = outcome === 'failed' && senderType === 'extension';
    if (!isOk && !isViewerFail) continue;
    if (typeof ev.backendId !== 'string' || !ev.backendId) continue;
    const target = eventTarget(ev, senderType);
    if (!target) continue;
    const { kind, canonical } = target;
    const concrete = ev.backendId !== 'dnr';
    if (isViewerFail && !concrete) continue;
    const id = concrete ? ev.backendId : mem.rt.heads?.[kind];
    if (!id) continue;
    const backend = getBackend(id, settings);
    if (!backend || !isEligible(backend, settings, kind)) continue;

    if (outcome === 'recovered' && concrete) memoSet(canonical, id, now);

    const breakerOutcome = isOk ? 'ok' : 'fail';
    const key = id + '|' + breakerOutcome;
    if (now - (lastReportWrite.get(key) ?? 0) < REPORT_SAMPLE_MS) continue;
    lastReportWrite.set(key, now);
    const detail = isOk ? undefined : 'viewer: ' + String(ev.reason ?? 'failed').slice(0, 100);
    recordOutcome(id, breakerOutcome, detail).catch(e => log('health', 'report-record-failed', errText(e)));
  }
}
