// Background entry for the Chromium service worker and the Firefox event page (SPEC §5 M2 "index.js").
// Every listener is registered synchronously at top level; nothing is awaited before registration.

import { api } from '../lib/api.js';
import { getSettings, saveSettings, migrate, getPause, setPause } from '../lib/settings.js';
import { refreshRemoteList, preferredInstanceChanged, forgetActiveInstance } from '../lib/rimgo.js';
import {
  loadRuntimeFromSession, startedWithEmptySession, applyState, ensureAlarms, setCachedSettings, ALARMS, log, errText
} from './state.js';
import { runCanary } from './canary.js';
import { runHealthTick } from './health.js';
import { onTabUpdated, onTabRemoved } from './tabs.js';
import { dispatch } from './messages.js';
import * as ownproxy from './ownproxy.js';

// Loads rt, breakers, urlMemo and tabs from storage.session. Every handler awaits it first.
const ready = loadRuntimeFromSession();

// ---------------------------------------------------------------------------------------------
// runtime.onMessage — the exact §4.0 shape: a plain function that never returns a Promise.

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('ibx:')) return false;
  (async () => { await ready; return dispatch(msg, sender); })()
    .then(sendResponse, e => sendResponse({ ok: false, reason: 'error', detail: String(e) }));
  return true;
});

// ---------------------------------------------------------------------------------------------
// install / startup
//
// storage.session is cleared on a browser restart (onStartup) and also when the extension is installed or updated
// (onInstalled, also for a reload), or disabled and re-enabled, which fires no event at all. Each of these starts a
// fresh session: the remembered proxy login goes back into storage.session (§4.1.2a), then applyState and the canary
// run, so that the installed rules, csConfig and the PAC match the new session's state.

let lifecycleEventSeen = false; // set synchronously by onInstalled / onStartup
const SESSION_EVENT_GRACE_MS = 2000;

async function restoreProxyCreds() {
  try {
    await ownproxy.loadSessionCreds();
  } catch (e) {
    log('proxy', 'creds-load-failed', errText(e));
  }
}

async function primeOwnProxy(what) {
  try {
    if ((await getSettings()).mode === 'ownproxy') await ownproxy.primeProxyAuth();
  } catch (e) {
    log('proxy', `${what}-prime-failed`, errText(e));
  }
}

api.runtime.onInstalled.addListener(async details => {
  lifecycleEventSeen = true;
  await ready;
  const reason = details && details.reason;
  // Migrate settings; write the defaults when they are absent.
  try {
    const got = await api.storage.sync.get('settings');
    const raw = got ? got.settings : undefined;
    if (raw === undefined || JSON.stringify(migrate(raw)) !== JSON.stringify(raw)) await saveSettings({});
  } catch (e) {
    log('settings', 'install-migrate-failed', errText(e));
  }
  await restoreProxyCreds(); // an update or reload cleared storage.session
  await applyState('install'); // also ensures the alarms
  const canary = runCanary('install').catch(e => log('canary', 'install-failed', errText(e)));
  const list = Promise.resolve()
    .then(() => refreshRemoteList())
    .catch(e => log('rimgo', 'list-refresh-failed', errText(e)));
  if (reason === 'install') {
    try {
      await api.tabs.create({ url: api.runtime.getURL('pages/onboarding.html') });
    } catch (e) {
      log('install', 'onboarding-failed', errText(e));
    }
  }
  await Promise.all([canary, list]);
});

api.runtime.onStartup.addListener(async () => {
  lifecycleEventSeen = true;
  await ready;
  try {
    if ((await getPause()) === -1) await setPause(0); // the "until restart" pause has ended
  } catch (e) {
    log('state', 'startup-unpause-failed', errText(e));
  }
  await restoreProxyCreds();
  await applyState('startup'); // also ensures the alarms
  try {
    await runCanary('startup');
  } catch (e) {
    log('canary', 'startup-failed', errText(e));
  }
  await primeOwnProxy('startup');
});

/**
 * A worker that found storage.session empty but gets neither onInstalled nor onStartup was disabled and re-enabled.
 * The rules, csConfig and PAC of the previous session are still installed while the provisional state says
 * otherwise (canary unknown), so run the start-up routine here (the pause is kept: the browser did not restart).
 */
async function onSessionResetWithoutEvent() {
  if (!startedWithEmptySession()) return;
  await new Promise(r => setTimeout(r, SESSION_EVENT_GRACE_MS)); // those events arrive right after the worker starts
  if (lifecycleEventSeen) return;
  log('state', 'session-reset');
  await restoreProxyCreds();
  await applyState('session-reset');
  try {
    await runCanary('startup');
  } catch (e) {
    log('canary', 'session-reset-failed', errText(e));
  }
  await primeOwnProxy('session-reset');
}

// ---------------------------------------------------------------------------------------------
// alarms

async function onUnpauseAlarm() {
  const until = await getPause();
  if (until > 0 && until <= Date.now() + 5000) {
    await setPause(0); // the storage.local 'pause' change listener then runs applyState('pause')
  } else {
    await ensureAlarms(until); // a stale alarm from an earlier pause: re-sync
  }
}

api.alarms.onAlarm.addListener(async alarm => {
  await ready;
  const name = alarm && alarm.name;
  try {
    if (name === ALARMS.CANARY) await runCanary('alarm');
    else if (name === ALARMS.CANARY_CONFIRM) await runCanary('confirm');
    else if (name === ALARMS.HEALTH) await runHealthTick();
    else if (name === ALARMS.RIMGO_LIST) await refreshRemoteList();
    else if (name === ALARMS.UNPAUSE) await onUnpauseAlarm();
  } catch (e) {
    log('alarms', `${name} failed`, errText(e));
  }
});

// ---------------------------------------------------------------------------------------------
// storage changes

api.storage.onChanged.addListener(async (changes, area) => {
  if (!changes) return;
  if (area === 'sync' && changes.settings) {
    await ready;
    try {
      setCachedSettings(migrate(changes.settings.newValue));
    } catch (e) {
      log('settings', 'migrate-failed', errText(e));
    }
    // A newly chosen preferred rimgo instance must not stay overridden by the old choice's sticky one.
    try {
      if (preferredInstanceChanged(changes.settings.oldValue, changes.settings.newValue)) await forgetActiveInstance();
    } catch (e) {
      log('rimgo', 'forget-active-failed', errText(e));
    }
    await applyState('settings');
  } else if (area === 'local' && changes.pause) {
    await ready;
    await applyState('pause');
  } else if (area === 'local' && changes.rimgoRemote) {
    // A new remote mirror list (install, the weekly ibx-rimgo-list alarm, Options "Refresh list") changes
    // csConfig.rimgoOrigins; the content script's rimgo helper only runs on listed origins.
    // writeCsConfig() writes only when the content actually changed.
    await ready;
    await applyState('rimgo-list');
  } else if (area === 'session' && changes.proxyCreds) {
    ownproxy.onCredsChanged(changes.proxyCreds.newValue);
  }
});

// ---------------------------------------------------------------------------------------------
// tabs (stats and badge; tabs without stats cause no storage write)

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo || (changeInfo.status !== 'loading' && changeInfo.status !== 'complete')) return;
  ready
    .then(() => onTabUpdated(tabId, changeInfo, tab))
    .catch(e => log('tabs', 'updated-failed', errText(e)));
});

api.tabs.onRemoved.addListener(tabId => {
  ready
    .then(() => onTabRemoved(tabId))
    .catch(e => log('tabs', 'removed-failed', errText(e)));
});

// ---------------------------------------------------------------------------------------------
// permissions (Firefox may close the popup during a prompt; the background reacts here)

async function onPermissionsEvent() {
  await ready;
  await ownproxy.onPermissionsChanged();
  await applyState('permissions');
}

api.permissions.onAdded.addListener(() => {
  onPermissionsEvent().catch(e => log('permissions', 'added-failed', errText(e)));
});

api.permissions.onRemoved.addListener(() => {
  onPermissionsEvent().catch(e => log('permissions', 'removed-failed', errText(e)));
});

// ---------------------------------------------------------------------------------------------
// own proxy (proxy.onProxyError / proxy.onRequest / webRequest.onAuthRequired)

ownproxy.registerTopLevelListeners();

// Alarms are not durable: re-create them whenever the worker starts.
ready
  .then(async () => ensureAlarms(await getPause()))
  .catch(e => log('alarms', 'startup-ensure-failed', errText(e)));

ready
  .then(onSessionResetWithoutEvent)
  .catch(e => log('state', 'session-reset-failed', errText(e)));
