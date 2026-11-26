// Circuit-breaker state machine (SPEC §5 M2 "breaker.js"). Pure: no imports, no `api`, no I/O.
// health.js does the I/O and persistence; lib/backends.js only reads `.state` from breakersView().
// Also the pure verify memo resolve.js uses before it feeds a verification into a breaker (createVerifyMemo).
//
// Stored record (storage.session `breakers[id]`, SPEC §4.1.3):
//   { state:'closed'|'open', fails:number[], openedAt, cooldownMs, lastError, lastOkAt, lastFailAt, lastProbeAt }
// 'half-open' is never stored; breakerState() derives it from openedAt + cooldownMs.

export const BREAKER = Object.freeze({
  windowMs: 300000,       // 3 fails within 5 min open the breaker
  threshold: 3,
  baseCooldownMs: 120000, // 2 min
  maxCooldownMs: 21600000 // 6 h
});

/** A fresh closed record (used when a backend gets its first outcome or probe). */
export function newBreakerRecord() {
  return {
    state: 'closed',
    fails: [],
    openedAt: 0,
    cooldownMs: BREAKER.baseCooldownMs,
    lastError: null,
    lastOkAt: null,
    lastFailAt: null,
    lastProbeAt: null
  };
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * rec undefined → 'closed'; rec.state 'open' and now - openedAt >= cooldownMs → 'half-open'; else the stored state.
 * Stored states are only 'closed' and 'open'; anything else reads as 'closed'.
 */
export function breakerState(rec, now) {
  if (!rec || typeof rec !== 'object') return 'closed';
  if (rec.state !== 'open') return 'closed';
  const openedAt = num(rec.openedAt, 0);
  const cooldownMs = num(rec.cooldownMs, BREAKER.baseCooldownMs);
  return now - openedAt >= cooldownMs ? 'half-open' : 'open';
}

/**
 * Returns the next record; never mutates `rec`.
 *   'neutral' → rec unchanged (same value)
 *   'ok'      → closed, fails cleared, openedAt 0, cooldown reset to base, lastOkAt = now (other fields kept)
 *   'fail'    → half-open: re-open with doubled cooldown (capped);
 *               closed: fails = [fails within windowMs of now, now], open at threshold with the current cooldown;
 *               open: only lastFailAt/lastError change.
 *               Every 'fail' sets lastFailAt = now and lastError = detail.
 */
export function applyOutcome(rec, outcome, now, detail) {
  if (outcome !== 'ok' && outcome !== 'fail') return rec; // 'neutral' (and anything unknown) leaves it untouched

  const base = rec && typeof rec === 'object' ? rec : newBreakerRecord();
  const fails = Array.isArray(base.fails) ? base.fails.filter(t => typeof t === 'number' && Number.isFinite(t)) : [];
  const cooldownMs = num(base.cooldownMs, BREAKER.baseCooldownMs);

  if (outcome === 'ok') {
    return {
      ...base,
      state: 'closed',
      fails: [],
      openedAt: 0,
      cooldownMs: BREAKER.baseCooldownMs,
      lastOkAt: now
    };
  }

  const lastError = detail === undefined || detail === null ? null : String(detail);
  const derived = breakerState(base, now);

  if (derived === 'half-open') {
    return {
      ...base,
      fails,
      state: 'open',
      openedAt: now,
      cooldownMs: Math.min(2 * cooldownMs, BREAKER.maxCooldownMs),
      lastFailAt: now,
      lastError
    };
  }

  if (derived === 'open') {
    return { ...base, fails, lastFailAt: now, lastError };
  }

  // closed
  const recent = fails.filter(t => now - t <= BREAKER.windowMs);
  recent.push(now);
  if (recent.length >= BREAKER.threshold) {
    return {
      ...base,
      state: 'open',
      fails: recent,
      openedAt: now,
      cooldownMs,
      lastFailAt: now,
      lastError
    };
  }
  return { ...base, state: 'closed', fails: recent, cooldownMs, lastFailAt: now, lastError };
}

/**
 * Maps a classifyMediaResponse() classification to a breaker outcome.
 * 'refused' (DDG's 400 SVG) is a failure for images: every image request goes out as the canonical
 * .jpg, which a healthy DDG never refuses.
 */
export function outcomeFor(classification, kind) {
  switch (classification) {
    case 'ok':
      return 'ok';
    case 'down':
    case 'placeholder':
    case 'dummy':
    case 'not-media':
    case 'bounced':
      return 'fail';
    case 'refused':
      return kind === 'image' ? 'fail' : 'neutral';
    case 'removed':
    case 'too-large':
      return 'neutral';
    default:
      return 'neutral';
  }
}

/**
 * Whether a verification classification describes the backend itself (outcomeFor gives 'ok' or 'fail') rather than
 * the one image it was fetched for. 'removed' and 'too-large' (and 'refused' for video) are facts about one URL.
 */
export function isBackendVerdict(classification, kind) {
  return outcomeFor(classification, kind) !== 'neutral';
}

/**
 * The in-memory verify memo of resolve.js (§5 M2 resolve step 4). Pure: the verification itself (`run`: fetch,
 * record, resolve to the classification) and the clock come from the caller.
 *  - `backend|canonical`: one URL's classification, reused for `ttlMs` (`placeholderTtlMs` when it was verified for
 *    a placeholder report).
 *  - `backend|*` (reason 'placeholder' only): imgur's geoblock placeholder does not depend on the URL, so one
 *    verification answers every placeholder report for `placeholderTtlMs`, but only with a verdict about the backend
 *    (isBackendVerdict). A shared 'removed' or 'too-large' is about the image it was fetched for: another URL is then
 *    verified on its own, and that verification takes over the shared slot (one in flight per backend at a time).
 * A reused classification is not recorded again. If `run` throws, its entries are dropped and the caller that
 * started it gets the error; callers waiting on it get 'down'.
 */
export function createVerifyMemo({ ttlMs = 60000, placeholderTtlMs = 15000, max = 500, clock = () => Date.now() } = {}) {
  const entries = new Map(); // key → { at, ttl, canonical, promise }

  const live = (key, now) => {
    const e = entries.get(key);
    return e && now - e.at < e.ttl ? e : null;
  };

  const settle = async e => {
    try {
      return await e.promise;
    } catch {
      return 'down';
    }
  };

  function prune(now) {
    for (const [k, e] of entries) if (now - e.at >= e.ttl) entries.delete(k);
    if (entries.size > max) {
      let excess = entries.size - max;
      for (const k of entries.keys()) {
        if (excess-- <= 0) break;
        entries.delete(k);
      }
    }
  }

  async function start(keys, canonical, ttl, run) {
    const entry = { at: clock(), ttl, canonical, promise: Promise.resolve().then(run) };
    for (const k of keys) entries.set(k, entry);
    try {
      return await entry.promise;
    } catch (e) {
      for (const k of keys) if (entries.get(k) === entry) entries.delete(k);
      throw e;
    }
  }

  return {
    /** → the classification for `canonical` on `backendId`, from the memo or from `run()`. */
    async verify({ backendId, canonical, kind, reason, run }) {
      prune(clock());
      const ownKey = `${backendId}|${canonical}`;
      const own = live(ownKey, clock());
      if (own) return settle(own);
      if (reason !== 'placeholder') return start([ownKey], canonical, ttlMs, run);
      const sharedKey = `${backendId}|*`;
      for (;;) {
        const shared = live(sharedKey, clock());
        if (!shared) break;
        const cls = await settle(shared);
        if (shared.canonical === canonical || isBackendVerdict(cls, kind)) return cls;
        // A verdict about another image. Verify this URL, unless a newer shared verification started meanwhile.
        if (entries.get(sharedKey) === shared) break;
      }
      const again = live(ownKey, clock()); // a concurrent report for the same URL got here first
      if (again) return settle(again);
      return start([ownKey, sharedKey], canonical, placeholderTtlMs, run);
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    }
  };
}

/** { [id]: { ...rec, state: breakerState(rec, now) } } — what lib/backends.js selectHead/nextBackend read. */
export function breakersView(breakers, now) {
  const out = {};
  if (!breakers || typeof breakers !== 'object') return out;
  for (const id of Object.keys(breakers)) {
    const rec = breakers[id];
    if (!rec || typeof rec !== 'object') continue;
    out[id] = { ...rec, state: breakerState(rec, now) };
  }
  return out;
}
