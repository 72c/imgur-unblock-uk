// Imgur Unblock (UK): onboarding page, opened on install (module M6, SPEC §5 M6 "Onboarding").
//
// Test hook (§4.9): #ibx-onb-verdict[data-verdict] = the canary verdict. The attribute is only set
// once a verdict is known ('unknown' when the check could not run).

import { api, family } from '../lib/api.js';
import { MSG, send } from '../lib/messages.js';
import { getSettings, saveSettings, onSettingsChanged } from '../lib/settings.js';
import { setStatus, setBusy, errText, verdictText, hostOf, labelToggles } from '../ui/dom.js';

const FAMILY = family();
const VERDICTS = ['blocked', 'clear', 'vpn-blocked', 'unknown'];
const VERDICT_TONE = { blocked: 'info', clear: 'ok', 'vpn-blocked': 'warn', unknown: 'muted' };
const VERDICT_DETAIL = {
  blocked: 'Imgur Unblock is relaying imgur for you. Nothing else to set up.',
  clear: 'If you later open imgur from a blocked connection, Imgur Unblock switches itself back on.',
  'vpn-blocked': 'Imgur Unblock relays imgur while this happens.',
  unknown: 'Imgur Unblock still works: it relays imgur whenever imgur is blocked.'
};

const byId = id => document.getElementById(id);
const ui = {
  verdict: byId('ibx-onb-verdict'),
  verdictDetail: byId('verdict-detail'),
  verdictRetry: byId('verdict-retry'),
  accessChecking: byId('access-checking'),
  accessOk: byId('access-ok'),
  accessNeeded: byId('access-needed'),
  accessGrant: byId('access-grant'),
  accessStatus: byId('access-status'),
  allowRelay: byId('opt-allow-relay'),
  allowCommunity: byId('opt-allow-community'),
  videoStatus: byId('video-status'),
  mirrorHost: byId('mirror-host'),
  mirrorMeta: byId('mirror-meta'),
  privateHint: byId('private-hint'),
  finish: byId('finish')
};

let settings = null;
let checkRun = 0;

// ---------------------------------------------------------------------------------------------
// Step 1: the canary verdict

async function runCheck() {
  const run = ++checkRun;
  delete ui.verdict.dataset.verdict;
  delete ui.verdict.dataset.tone;
  ui.verdict.textContent = 'Checking whether imgur is blocked here…';
  ui.verdictDetail.textContent = '';
  ui.verdictRetry.hidden = true;
  let snapshot = null;
  let failure = null;
  try {
    snapshot = await send(MSG.RECHECK, { scope: 'canary' }, 25000);
  } catch (e) {
    failure = e;
  }
  if (run !== checkRun) return;
  const raw = snapshot?.canary?.verdict;
  const verdict = VERDICTS.includes(raw) ? raw : 'unknown';
  ui.verdict.dataset.verdict = verdict;
  ui.verdict.dataset.tone = VERDICT_TONE[verdict];
  ui.verdict.textContent = verdictText(verdict);
  ui.verdictDetail.textContent = failure
    ? `${VERDICT_DETAIL.unknown} (${errText(failure)})`
    : VERDICT_DETAIL[verdict];
  ui.verdictRetry.hidden = verdict !== 'unknown';
  if (snapshot && typeof snapshot.effective === 'string') renderAccess(snapshot);
}

// ---------------------------------------------------------------------------------------------
// Steps 2 and 4: site access and the rimgo mirror

function renderAccess(s) {
  const all = s?.permissions?.allUrls;
  ui.accessChecking.hidden = typeof all === 'boolean';
  ui.accessOk.hidden = all !== true;
  ui.accessNeeded.hidden = all !== false;
}

function renderMirror(s) {
  const origin = s?.rimgo?.preferred || settings?.pages?.instance || '';
  const host = hostOf(origin) || origin || 'No mirror selected';
  ui.mirrorHost.textContent = host;
  const entry = Array.isArray(s?.rimgo?.list) ? s.rimgo.list.find(i => i?.origin === origin) : null;
  const parts = [];
  if (entry?.country) parts.push(`Country: ${entry.country}`);
  if (entry?.dataCollected === true) parts.push('The operator says it collects data');
  else if (entry?.dataCollected === false) parts.push('The operator says it does not collect data');
  else if (entry) parts.push('Data use unknown');
  ui.mirrorMeta.textContent = parts.join(' · ');
}

async function refreshState() {
  try {
    const s = await send(MSG.GET_STATE, { includeRimgo: true }, 10000);
    if (!s || typeof s.effective !== 'string') throw new Error(s?.detail || 'No state');
    renderAccess(s);
    renderMirror(s);
  } catch (e) {
    ui.accessChecking.textContent = `Couldn't check the extension's access (${errText(e)}).`;
    renderMirror(null);
  }
}

// §4.0: permissions.request is the first statement of the click handler.
function onGrant() {
  const request = api.permissions.request({ origins: ['<all_urls>'] });
  setBusy(ui.accessGrant, true);
  request.then(
    granted => setStatus(ui.accessStatus,
      granted ? 'Access granted. Thank you.' : 'Access was not granted. You can grant it later from the toolbar button.',
      granted ? 'ok' : 'warn'),
    e => setStatus(ui.accessStatus, `Couldn't ask for access: ${errText(e)}`, 'bad')
  ).finally(() => {
    setBusy(ui.accessGrant, false);
    refreshState();
  });
}

// ---------------------------------------------------------------------------------------------
// Step 3: video relays

function renderToggles() {
  if (!settings) return;
  ui.allowRelay.checked = !!settings.backends?.allowRelay;
  ui.allowCommunity.checked = !!settings.backends?.allowCommunity;
  ui.allowRelay.disabled = false;
  ui.allowCommunity.disabled = false;
}

async function saveToggle(patch, message) {
  try {
    settings = await saveSettings(patch);
    setStatus(ui.videoStatus, message, 'ok', { clearAfter: 4000 });
  } catch (e) {
    setStatus(ui.videoStatus, errText(e), 'bad');
  }
  renderToggles();
}

// ---------------------------------------------------------------------------------------------
// Step 5: done

async function markDone() {
  try {
    await api.storage.local.set({ onboarding: { done: true, at: Date.now() } });
  } catch {
    // Nothing depends on it being written; the page still works.
  }
}

async function onFinish() {
  setBusy(ui.finish, true);
  await markDone();
  try {
    const tab = await api.tabs.getCurrent();
    if (tab?.id !== undefined) {
      await api.tabs.remove(tab.id);
      return;
    }
  } catch {
    // fall through
  }
  setBusy(ui.finish, false);
  window.close();
}

async function showPrivateHint() {
  if (FAMILY !== 'firefox') {
    // manifest.chromium.json declares "incognito": "not_allowed".
    ui.privateHint.textContent = "InPrivate/Incognito windows: Imgur Unblock is not available there (Edge and Chrome can't open its Viewer in private windows).";
    ui.privateHint.hidden = false;
    return;
  }
  let allowed = false;
  try { allowed = (await api.extension.isAllowedIncognitoAccess()) === true; } catch { allowed = false; }
  ui.privateHint.textContent = allowed
    ? 'Firefox private windows: Imgur Unblock runs there too.'
    : 'Firefox private windows: Imgur Unblock does not run there yet. To allow it, open about:addons, choose Imgur Unblock and set “Run in Private Windows” to Allow.';
  ui.privateHint.hidden = false;
}

// ---------------------------------------------------------------------------------------------

function wire() {
  ui.verdictRetry.addEventListener('click', runCheck);
  ui.accessGrant.addEventListener('click', onGrant);
  ui.allowRelay.addEventListener('change', () => {
    const on = ui.allowRelay.checked;
    saveToggle({ backends: { allowRelay: on } }, on ? 'imgup.uk relay is on.' : 'imgup.uk relay is off. Videos need another relay now.');
  });
  ui.allowCommunity.addEventListener('change', () => {
    const on = ui.allowCommunity.checked;
    saveToggle({ backends: { allowCommunity: on } }, on ? 'Community relays are on.' : 'Community relays are off.');
  });
  ui.finish.addEventListener('click', onFinish);
  for (const a of document.querySelectorAll('.try-link')) a.addEventListener('click', () => { markDone(); });
}

async function init() {
  labelToggles();
  wire();
  showPrivateHint();
  runCheck();
  refreshState();
  settings = await getSettings();
  renderToggles();
  onSettingsChanged(next => {
    if (!next) return;
    settings = next;
    renderToggles();
    refreshState();
  });
}

init().catch(e => setStatus(ui.videoStatus, `This page couldn't load completely: ${errText(e)}`, 'bad'));
