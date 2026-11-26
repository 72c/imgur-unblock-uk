// ibx:resolve — pick the next backend for an imgur still/video, verifying a failed one first (SPEC §5 M2 "resolve.js").

import { parseImgurUrl } from '../lib/imgur-url.js';
import { getBackend, isEligible, nextBackend, buildBackendUrl } from '../lib/backends.js';
import { breakersView, outcomeFor, createVerifyMemo } from './breaker.js';
import { fetchAndClassify, recordOutcome } from './health.js';
import { mem, whenReady, currentSettings, senderKind, memoGet, log, errText } from './state.js';

const VERIFY_REASONS = new Set(['error', 'ddg-error', 'dummy', 'placeholder']);
const MAX_TRIED = 32;

// In memory only. failed|canonical (60 s), and failed|* for 'placeholder' (15 s): imgur's geoblock placeholder does
// not depend on the URL, but a 'removed' or 'too-large' verdict does, so only verdicts about the backend itself are
// shared between URLs (breaker.js createVerifyMemo).
const verifyMemo = createVerifyMemo({ ttlMs: 60000, placeholderTtlMs: 15000, max: 500 });

/** Classification of the failed backend for this URL; reused from the memo when fresh (and then not recorded again). */
async function verify(backend, p, kind, reason, settings) {
  try {
    return await verifyMemo.verify({
      backendId: backend.id,
      canonical: p.canonical,
      kind,
      reason,
      run: async () => {
        const r = await fetchAndClassify(backend, p.canonical, kind, { settings });
        const cls = r.classification;
        await recordOutcome(backend.id, outcomeFor(cls, kind), cls);
        return cls;
      }
    });
  } catch (e) {
    log('resolve', 'verify-failed', { backend: backend.id, err: errText(e) });
    return 'down';
  }
}

function cleanTried(tried) {
  if (!Array.isArray(tried)) return [];
  return tried.filter(t => typeof t === 'string' && t && t.length <= 64).slice(0, MAX_TRIED);
}

/** Implements ibx:resolve. → { ok:true, backendId, label, src } | { ok:false, reason } */
export async function resolve(msg, sender) {
  await whenReady();
  const rt = mem.rt;

  // 1. Content scripts only get answers while relaying.
  if (senderKind(sender) === 'content' && rt.effective !== 'active') return { ok: false, reason: 'inactive' };

  // 2. Parse; only stills and videos are resolvable.
  let p = parseImgurUrl(msg && msg.url);
  if (!p || (p.kind !== 'still' && p.kind !== 'video') || !p.canonical) return { ok: false, reason: 'unsupported' };
  const kind = msg.kind === 'image' || msg.kind === 'video' ? msg.kind : p.kind === 'video' ? 'video' : 'image';
  // An <img> pointing at an .mp4/.webm/.gifv URL asks for kind 'image': it can only show the item's still.
  // Resolving the video canonical against image backends would ask DDG for an .mp4 (a 400 'refused', which
  // counts as an image breaker failure), so use the still canonical, https://i.imgur.com/{id}.jpg.
  let noDnrRedirect = false;
  if (kind === 'image' && p.kind === 'video') {
    p = parseImgurUrl(`https://i.imgur.com/${p.id}.jpg`);
    if (!p || p.kind !== 'still' || !p.canonical) return { ok: false, reason: 'unsupported' };
    // Rule 100 matches still extensions only, so no DNR redirect ever applied to this element: there is no
    // DNR head to verify ('dnr' means nothing here) and the head itself is the answer.
    noDnrRedirect = msg.failedBackend === 'dnr';
  }
  const settings = await currentSettings();
  const reason = typeof msg.reason === 'string' ? msg.reason : 'initial';
  const tried = cleanTried(msg.tried);

  // 3. The backend that failed ('dnr' = the DNR head of this kind).
  const failed = noDnrRedirect
    ? null
    : msg.failedBackend === 'dnr'
      ? rt.heads?.[kind] ?? null
      : typeof msg.failedBackend === 'string' && msg.failedBackend
        ? msg.failedBackend
        : null;
  let excludeFailed = true;
  let tooLarge = false;

  // 4. Verify the failed backend (only one the user allows for this kind; never the archive).
  if (failed && VERIFY_REASONS.has(reason)) {
    const fb = getBackend(failed, settings);
    if (fb && fb.group !== 'archive' && isEligible(fb, settings, kind)) {
      const cls = await verify(fb, p, kind, reason, settings);
      if (cls === 'ok') {
        if (reason === 'error') return { ok: false, reason: 'backend-ok' };
        if (reason === 'ddg-error' || reason === 'dummy') return { ok: false, reason: 'genuine' };
        if (reason === 'placeholder') {
          // Healthy DNR head: the redirect simply did not apply to this element → hand back the head.
          if (msg.failedBackend === 'dnr') excludeFailed = false;
          else return { ok: false, reason: 'genuine' };
        }
      } else if (cls === 'removed') {
        return { ok: false, reason: 'removed' };
      } else if (cls === 'too-large') {
        tooLarge = true;
      }
      // 'placeholder' (relay passes imgur's geoblock image through) and everything else: already recorded; next.
    }
  }

  // 5. Next backend.
  const b = nextBackend({
    kind,
    settings,
    tried: [...tried, excludeFailed ? failed : null].filter(Boolean),
    breakers: breakersView(mem.breakers, Date.now()),
    memoId: memoGet(p.canonical),
    tooLarge
  });

  // 6. Answer.
  if (!b) return { ok: false, reason: 'exhausted' };
  return { ok: true, backendId: b.id, label: b.label, src: buildBackendUrl(b, p.canonical) };
}
