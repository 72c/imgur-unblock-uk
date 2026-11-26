// Geoblock canary (SPEC §5 M2 "canary.js", §7.1 classifyCanary, §7.4 limits).

import { api } from '../lib/api.js';
import { internalFetch } from '../lib/net.js';
import { classifyCanary } from '../lib/signatures.js';
import { getPause } from '../lib/settings.js';
import { computeEffective } from './rules.js';
import { mem, whenReady, currentSettings, applyState, persistRt, log, errText, ALARMS } from './state.js';

export const CANARY_URL = 'https://i.imgur.com/J5LVHEL.jpg';

const EXEMPT_REASONS = new Set(['user', 'install', 'proxy', 'startup', 'confirm']);
const DEBOUNCE_MS = 60000;
const PLACEHOLDER_STANDBY_MIN_MS = 15000;
const CANARY_TIMEOUT_MS = 10000;
const MAX_TEXT_BYTES = 65536;

// rt.proxy details that describe the configuration rather than the network; only apply() clears them.
const CONFIG_LEVEL_PROXY_DETAILS = new Set(['not-controllable', 'needs-permission', 'invalid-config']);

let lastProbeAt = 0; // time of the last *real* probe (ibx:debugSetCanary never touches it)
let inflight = null;

function isTextual(contentType) {
  return /^text\//i.test(contentType) || /json/i.test(contentType) || /xml/i.test(contentType);
}

/**
 * One canary-style fetch of J5LVHEL.jpg (marker added by internalFetch). The timeout covers the body too.
 * → { verdict, detail, networkError, status, latencyMs }
 */
export async function canaryFetch({ url = CANARY_URL + '?t=' + Date.now(), timeoutMs = CANARY_TIMEOUT_MS } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await internalFetch(url, { signal: ac.signal }, timeoutMs);
    const contentType = res.headers.get('content-type') || '';
    const buf = await res.arrayBuffer();
    let bodyText;
    if (isTextual(contentType) && buf.byteLength <= MAX_TEXT_BYTES) {
      try {
        bodyText = new TextDecoder().decode(buf);
      } catch {
        bodyText = undefined;
      }
    }
    const verdict = classifyCanary({ status: res.status, contentType, bodyLength: buf.byteLength, bodyText });
    return {
      verdict,
      detail: `${res.status} ${contentType.split(';')[0].trim() || '-'} ${buf.byteLength} B`,
      networkError: false,
      status: res.status,
      latencyMs: Date.now() - started
    };
  } catch (e) {
    return {
      verdict: 'unknown',
      detail: ac.signal.aborted ? 'timeout' : errText(e),
      networkError: true,
      status: 0,
      latencyMs: Date.now() - started
    };
  } finally {
    clearTimeout(timer);
  }
}

function proxyDetailFor(verdict, detail, networkError) {
  if (networkError) return 'unreachable: ' + detail;
  if (verdict === 'blocked') return 'uk-exit';
  if (verdict === 'vpn-blocked') return 'imgur-blocks-ip';
  return detail;
}

/** Own-proxy mode: clear → 'ok'; blocked / vpn-blocked / network error / timeout → 'failed'. → status changed? */
function updateProxyStatus(verdict, detail, networkError) {
  const p = mem.rt.proxy || {};
  if (p.status === 'off') return false; // the proxy is not applied (paused, off, or not yet applied)
  if (p.status === 'failed' && CONFIG_LEVEL_PROXY_DETAILS.has(p.detail)) return false;
  let status = null;
  if (verdict === 'clear') status = 'ok';
  else if (verdict === 'blocked' || verdict === 'vpn-blocked' || networkError) status = 'failed';
  if (!status) return false;
  const changed = status !== p.status;
  mem.rt.proxy = {
    ...p,
    status,
    at: Date.now(),
    detail: status === 'ok' ? null : proxyDetailFor(verdict, detail, networkError)
  };
  return changed;
}

async function scheduleConfirm() {
  try {
    await api.alarms.create(ALARMS.CANARY_CONFIRM, { delayInMinutes: 0.5 });
  } catch (e) {
    log('canary', 'confirm-alarm-failed', errText(e));
  }
}

async function probeAndApply(reason) {
  lastProbeAt = Date.now();
  const { verdict, detail, networkError } = await canaryFetch();
  const settings = await currentSettings();
  const rt = mem.rt;
  const prev = rt.canary || {};
  const streak = prev.verdict === verdict ? (Number(prev.streak) || 0) + 1 : 1;
  rt.canary = { verdict, at: Date.now(), streak, detail };

  let proxyChanged = false;
  if (settings.mode === 'ownproxy') proxyChanged = updateProxyStatus(verdict, detail, networkError);

  if (verdict === 'clear' && rt.effective === 'active' && streak === 1) await scheduleConfirm();

  let pausedUntil = 0;
  try {
    pausedUntil = await getPause();
  } catch {
    pausedUntil = 0;
  }
  const wouldBe = computeEffective(settings, rt, pausedUntil, Date.now());
  const changed = prev.verdict !== verdict || proxyChanged || wouldBe !== rt.effective;

  await persistRt();
  if (prev.verdict !== verdict) log('canary', `${prev.verdict ?? 'none'} -> ${verdict}`, { reason, detail });
  if (changed) await applyState('canary');
  return verdict;
}

/**
 * Probes the geoblock canary. Skipped (returning the current verdict) when a real probe ran less than 60 s ago,
 * unless the reason is user/install/proxy/startup/confirm. A 'placeholder' sighting in standby is exempt from the
 * 60 s rule but limited to one probe per 15 s. Concurrent calls share one probe.
 */
export async function runCanary(reason) {
  await whenReady();
  const now = Date.now();
  if (!EXEMPT_REASONS.has(reason)) {
    const minGap = reason === 'placeholder' && mem.rt.effective === 'standby' ? PLACEHOLDER_STANDBY_MIN_MS : DEBOUNCE_MS;
    if (now - lastProbeAt < minGap) return mem.rt.canary?.verdict ?? 'unknown';
  }
  if (inflight) return inflight;
  inflight = probeAndApply(String(reason))
    .catch(e => {
      log('canary', 'probe-failed', errText(e));
      return mem.rt.canary?.verdict ?? 'unknown';
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
