// lib/messages.js — runtime message type strings and the extension-page sender (SPEC §4.2, §4.3, §4.7.9).
// The content script uses the literal strings; everything else imports MSG.

import { api } from './api.js';

export const MSG = Object.freeze({
  RESOLVE: 'ibx:resolve',
  FETCH_MEDIA: 'ibx:fetchMedia',
  REPORT: 'ibx:report',
  GET_STATE: 'ibx:getState',
  RECHECK: 'ibx:recheck',
  PROXY_TEST: 'ibx:proxyTest',
  PROBE_RELAY: 'ibx:probeRelay',
  DEBUG_SET_CANARY: 'ibx:debugSetCanary'
});

/** window.postMessage type sent by the Viewer in embed mode (§4.3). */
export const EMBED_SIZE = 'ibx:embedSize';

/**
 * api.runtime.sendMessage({ type, ...payload }) and resolve with the background's reply.
 * Rejects with Error('timeout') after timeoutMs, and with Error('No response') when the reply is undefined
 * (no listener answered). `type` always wins over a `type` key inside payload.
 */
export async function send(type, payload = {}, timeoutMs = 15000) {
  if (typeof type !== 'string' || !type) throw new Error('Invalid message type');
  const runtime = api?.runtime;
  if (!runtime || typeof runtime.sendMessage !== 'function') throw new Error('Extension messaging is unavailable');
  const message = { ...(payload && typeof payload === 'object' ? payload : {}), type };
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try {
    const reply = await Promise.race([runtime.sendMessage(message), timeout]);
    if (reply === undefined) throw new Error('No response');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}
