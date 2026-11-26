// Effective-state computation and the DNR rule set (SPEC §2.1, §4.5, §5 M2 "rules.js").
// Pure: imports only from lib/, never touches `api`. Unit-tested by M7 in plain Node.

import {
  DNR_MARKER_RE,
  DNR_IMAGE_RE,
  DNR_VIDEO_RE,
  DNR_PAGE_RE,
  DNR_REQUEST_DOMAINS
} from '../lib/imgur-url.js';
import { allBackends, isEligible, dnrSubstitution, fixupRegexFor } from '../lib/backends.js';

export const RULE_IDS = Object.freeze({
  MARKER: 1,
  MARKER_MAIN_FRAME: 2,
  IMAGE: 100,
  VIDEO: 110,
  EMBED_FRAME: 200,
  NAVIGATION: 300,
  FIXUP_RESPONSE_BASE: 400,
  FIXUP_REQUEST_BASE: 420,
  MAX_FIXUPS: 20
});

/**
 * effective state (SPEC §5 M2 state.js):
 *   'off'      if settings.mode === 'off'
 *   'paused'   if pausedUntil === -1 || pausedUntil > now
 *   'ownproxy' if settings.mode === 'ownproxy' && rt.proxy.status !== 'failed'
 *   'active'   if settings.mode === 'always' || settings.mode === 'ownproxy' (proxy failed → relay fallback)
 *   'standby'  if settings.mode === 'auto' && rt.canary.verdict === 'clear' && rt.canary.streak >= 2
 *   'active'   otherwise
 */
export function computeEffective(settings, rt, pausedUntil, now = Date.now()) {
  const mode = settings?.mode;
  if (mode === 'off') return 'off';
  if (pausedUntil === -1 || (typeof pausedUntil === 'number' && pausedUntil > now)) return 'paused';
  if (mode === 'ownproxy' && rt?.proxy?.status !== 'failed') return 'ownproxy';
  if (mode === 'always' || mode === 'ownproxy') return 'active';
  if (mode === 'auto' && rt?.canary?.verdict === 'clear' && Number(rt?.canary?.streak) >= 2) return 'standby';
  return 'active';
}

function requestDomains() {
  return [...DNR_REQUEST_DOMAINS];
}

/** EXCL (SPEC §4.5): excludedInitiatorDomains = disabledSites when non-empty; the key is omitted otherwise. */
function excl(settings) {
  const sites = Array.isArray(settings?.disabledSites) ? settings.disabledSites.filter(s => typeof s === 'string' && s) : [];
  return sites.length ? { excludedInitiatorDomains: [...sites] } : {};
}

function markerRules() {
  return [
    {
      id: RULE_IDS.MARKER,
      priority: 1000,
      action: { type: 'allow' },
      condition: { regexFilter: DNR_MARKER_RE, requestDomains: requestDomains() }
    },
    {
      id: RULE_IDS.MARKER_MAIN_FRAME,
      priority: 1000,
      action: { type: 'allow' },
      condition: { regexFilter: DNR_MARKER_RE, requestDomains: requestDomains(), resourceTypes: ['main_frame'] }
    }
  ];
}

/** Backends that get header fixups: eligible for image or video, non-null fixupRegexFor, allBackends() order, max 20. */
export function fixupBackends(settings) {
  const out = [];
  for (const b of allBackends(settings)) {
    if (!(isEligible(b, settings, 'image') || isEligible(b, settings, 'video'))) continue;
    const re = fixupRegexFor(b);
    if (!re) continue;
    out.push({ backend: b, regexFilter: re });
    if (out.length >= RULE_IDS.MAX_FIXUPS) break;
  }
  return out;
}

/**
 * Rule[] exactly per SPEC §4.5.
 * @param {{ effective:string, settings:object, heads:{image:object|null, video:object|null}, viewerUrl:string }} args
 */
export function buildRules({ effective, settings, heads, viewerUrl }) {
  const rules = markerRules();
  if (effective !== 'active') return rules;

  const imageHead = heads?.image ?? null;
  const videoHead = heads?.video ?? null;

  if (imageHead) {
    const sub = dnrSubstitution(imageHead, 'image');
    if (sub) {
      rules.push({
        id: RULE_IDS.IMAGE,
        priority: 10,
        action: { type: 'redirect', redirect: { regexSubstitution: sub } },
        condition: {
          regexFilter: DNR_IMAGE_RE,
          isUrlFilterCaseSensitive: false,
          requestDomains: requestDomains(),
          excludedResourceTypes: ['main_frame', 'sub_frame'],
          ...excl(settings)
        }
      });
    }
  }

  if (videoHead) {
    const sub = dnrSubstitution(videoHead, 'video');
    if (sub) {
      rules.push({
        id: RULE_IDS.VIDEO,
        priority: 10,
        action: { type: 'redirect', redirect: { regexSubstitution: sub } },
        condition: {
          regexFilter: DNR_VIDEO_RE,
          isUrlFilterCaseSensitive: false,
          requestDomains: requestDomains(),
          resourceTypes: ['media', 'xmlhttprequest', 'other'],
          ...excl(settings)
        }
      });
    }
  }

  if (settings?.embeds?.replace) {
    rules.push({
      id: RULE_IDS.EMBED_FRAME,
      priority: 11,
      action: { type: 'redirect', redirect: { regexSubstitution: viewerUrl + '?embed=1#\\0' } },
      condition: {
        regexFilter: DNR_PAGE_RE,
        isUrlFilterCaseSensitive: false,
        requestDomains: requestDomains(),
        resourceTypes: ['sub_frame'],
        ...excl(settings)
      }
    });
  }

  // No EXCL: links followed from disabled sites still route to the Viewer.
  rules.push({
    id: RULE_IDS.NAVIGATION,
    priority: 10,
    action: { type: 'redirect', redirect: { regexSubstitution: viewerUrl + '#\\0' } },
    condition: {
      regexFilter: DNR_PAGE_RE,
      isUrlFilterCaseSensitive: false,
      requestDomains: requestDomains(),
      resourceTypes: ['main_frame']
    }
  });

  const fixups = fixupBackends(settings);
  fixups.forEach(({ regexFilter }, i) => {
    rules.push({
      id: RULE_IDS.FIXUP_RESPONSE_BASE + i,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        responseHeaders: [
          { header: 'access-control-allow-origin', operation: 'set', value: '*' },
          { header: 'cross-origin-resource-policy', operation: 'set', value: 'cross-origin' }
        ]
      },
      condition: { regexFilter }
    });
  });
  fixups.forEach(({ regexFilter }, i) => {
    rules.push({
      id: RULE_IDS.FIXUP_REQUEST_BASE + i,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'referer', operation: 'remove' }]
      },
      condition: { regexFilter }
    });
  });

  return rules;
}
