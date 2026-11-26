// ibx:fetchMedia — fetch still-image bytes in the SW for the content script's blob fallback (SPEC §5 M2 "media.js").

import { parseImgurUrl } from '../lib/imgur-url.js';
import { chainFor } from '../lib/backends.js';
import { bytesToBase64 } from '../lib/net.js';
import { sniffImageType } from '../lib/signatures.js';
import { breakersView, outcomeFor } from './breaker.js';
import { fetchAndClassify, recordOutcome } from './health.js';
import { mem, whenReady, currentSettings, senderKind } from './state.js';

export const BLOB_MAX_BYTES = 8388608; // 8 MiB (§7.4)
const FETCH_MEDIA_TIMEOUT_MS = 20000;

/**
 * Implements ibx:fetchMedia (images only). → { ok:true, mime, b64, bytes, backendId } | { ok:false, reason }
 * The content script turns the bytes into a blob: URL of the PAGE's origin, so `mime` is never taken from the relay's
 * content-type: it is the raster type sniffed from the bytes (sniffImageType). A body that is no raster image (an
 * SVG with script, an HTML page, …) counts as 'not-media' for that backend and is never handed out.
 */
export async function fetchMedia(msg, sender) {
  await whenReady();
  if (sender && senderKind(sender) === 'content' && mem.rt.effective !== 'active') return { ok: false, reason: 'inactive' };

  const p = parseImgurUrl(msg && msg.url);
  if (p?.kind !== 'still' || !p.canonical) return { ok: false, reason: 'unsupported' };

  const requested = Number(msg.maxBytes);
  const maxBytes =
    Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), BLOB_MAX_BYTES) : BLOB_MAX_BYTES;
  const tried = Array.isArray(msg.tried) ? msg.tried.filter(t => typeof t === 'string') : [];
  const settings = await currentSettings();

  for (const b of chainFor('image', settings)) {
    if (tried.includes(b.id)) continue;
    if (breakersView(mem.breakers, Date.now())[b.id]?.state === 'open') continue;

    const r = await fetchAndClassify(b, p.canonical, 'image', {
      settings,
      needBody: true,
      maxBytes,
      timeoutMs: FETCH_MEDIA_TIMEOUT_MS
    });
    let classification = r.classification;
    let mime = null;
    if (classification === 'ok' && !r.tooBig && r.bytes) {
      mime = sniffImageType(r.bytes);
      if (!mime) classification = 'not-media';
    }
    await recordOutcome(b.id, outcomeFor(classification, 'image'), classification);

    if (classification === 'ok') {
      if (mime && r.bytes.byteLength <= maxBytes) {
        return {
          ok: true,
          mime,
          b64: bytesToBase64(r.bytes),
          bytes: r.bytes.byteLength,
          backendId: b.id
        };
      }
      return { ok: false, reason: 'too-big-for-blob' };
    }
    // imgur's own "removed" image: every other backend would return the same thing.
    if (classification === 'removed') return { ok: false, reason: 'removed' };
  }
  return { ok: false, reason: 'exhausted' };
}
