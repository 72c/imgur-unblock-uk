// A small declarativeNetRequest evaluator for the unit tests (SPEC §5 M7, rules.test.mjs).
//
// Modelled, per SPEC §5 M7 and the Chromium/Firefox DNR matching rules:
//  - regexFilter, evaluated with a JS RegExp; the `i` flag is used when `isUrlFilterCaseSensitive === false`
//    (SPEC wording; an absent key is evaluated case-sensitively). A rule without regexFilter matches every URL.
//  - resourceTypes (only the listed types) / excludedResourceTypes (every type except the listed ones, INCLUDING
//    main_frame unless listed) / neither (every type except main_frame). Both at once is an invalid rule.
//  - requestDomains / excludedRequestDomains / initiatorDomains / excludedInitiatorDomains: a host matches a
//    domain when it equals it or is a subdomain of it. A request without an initiator is never excluded.
//  - Rule choice: highest priority wins; ties go by action precedence allow > allowAllRequests > block >
//    upgradeScheme > redirect; remaining ties by the lower id. modifyHeaders rules are applied when nothing
//    else matched, or when only an allow/allowAllRequests rule of LOWER priority matched; never on a request
//    that is blocked, upgraded or redirected (the redirected request is a new request, see followRedirects()).
//  - redirect.regexSubstitution: DNR backreferences are translated for String.prototype.replace, because JS
//    uses `$N`: `\0` → `$&`, `\1`…`\9` → `$1`…`$9`, `\\` → `\`, and a literal `$` → `$$`. The first match of the
//    regex is replaced, as in DNR (our regexes are anchored, so that is the whole URL).
// Anything outside this model (urlFilter, tabIds, request methods, response-header conditions, transform,
// extensionPath, …) throws instead of being silently mis-evaluated.

export const RESOURCE_TYPES = Object.freeze([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'imageset', 'font', 'object', 'xmlhttprequest',
  'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other'
]);

export const ACTION_TYPES = Object.freeze(['block', 'redirect', 'allow', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests']);

const ACTION_PRECEDENCE = { allow: 0, allowAllRequests: 1, block: 2, upgradeScheme: 3, redirect: 4 };

const MODELLED_CONDITION_KEYS = new Set([
  'regexFilter', 'isUrlFilterCaseSensitive', 'resourceTypes', 'excludedResourceTypes',
  'requestDomains', 'excludedRequestDomains', 'initiatorDomains', 'excludedInitiatorDomains'
]);

const DOMAIN_LIST_KEYS = ['requestDomains', 'excludedRequestDomains', 'initiatorDomains', 'excludedInitiatorDomains'];

// ---------------------------------------------------------------------------------------------------------------
// Regex helpers
// ---------------------------------------------------------------------------------------------------------------

/**
 * Number of capturing groups in a regex source (RE2/JS syntax). `(?:…)`, lookarounds and inline flags do not
 * capture; `(?P<name>…)` (RE2) and `(?<name>…)` (JS) do. Escapes and character classes are skipped.
 */
export function captureGroupCount(source) {
  let count = 0;
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') { i++; continue; }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') {
      inClass = true;
      if (source[i + 1] === '^') i++;
      if (source[i + 1] === ']') i++; // a leading ']' is literal
      continue;
    }
    if (c !== '(') continue;
    if (source[i + 1] !== '?') { count++; continue; }
    const rest = source.slice(i + 2);
    if (rest.startsWith('P<') || (rest.startsWith('<') && !rest.startsWith('<=') && !rest.startsWith('<!'))) count++;
  }
  return count;
}

/**
 * Constructs that RE2 (Chromium and Firefox DNR) rejects, found in a regex source. Empty when RE2-safe.
 * (Possessive quantifiers are not listed: JS rejects them too, so validateRules' compile check catches them.)
 */
export function re2Problems(source) {
  if (typeof source !== 'string') return ['regexFilter is not a string'];
  const problems = [];
  if (source.includes('(?=')) problems.push('lookahead "(?="');
  if (source.includes('(?!')) problems.push('negative lookahead "(?!"');
  if (source.includes('(?<')) problems.push('lookbehind or JS-style named group "(?<"');
  if (source.includes('(?>')) problems.push('atomic group "(?>"');
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const n = source[i + 1];
      if (!inClass && ((n >= '1' && n <= '9') || (n === 'k' && source[i + 2] === '<'))) {
        problems.push(`backreference "\\${n}" in the pattern`);
      }
      i++;
      continue;
    }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') inClass = true;
  }
  return problems;
}

/** Backreference numbers used in a DNR regexSubstitution (`\0`…`\9`). Throws on an invalid escape. */
export function substitutionRefs(sub) {
  const refs = [];
  for (let i = 0; i < sub.length; i++) {
    if (sub[i] !== '\\') continue;
    const n = sub[i + 1];
    if (n === undefined) throw new Error('dangling "\\" at the end of regexSubstitution');
    if (n >= '0' && n <= '9') refs.push(Number(n));
    else if (n !== '\\') throw new Error(`invalid escape "\\${n}" in regexSubstitution`);
    i++;
  }
  return refs;
}

/** DNR regexSubstitution → String.prototype.replace replacement string (see the header comment). */
export function toJsReplacement(sub) {
  let out = '';
  for (let i = 0; i < sub.length; i++) {
    const c = sub[i];
    if (c === '\\') {
      const n = sub[i + 1];
      if (n === undefined) throw new Error('dangling "\\" at the end of regexSubstitution');
      if (n === '0') out += '$&';
      else if (n >= '1' && n <= '9') out += `$${n}`;
      else if (n === '\\') out += '\\';
      else throw new Error(`invalid escape "\\${n}" in regexSubstitution`);
      i++;
    } else if (c === '$') {
      out += '$$';
    } else {
      out += c;
    }
  }
  return out;
}

const regexCache = new Map();
function compile(source, caseInsensitive) {
  const key = `${caseInsensitive ? 'i' : '-'}:${source}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(source, caseInsensitive ? 'i' : '');
    regexCache.set(key, re);
  }
  return re;
}

// ---------------------------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------------------------

function domainMatches(host, domain) {
  const d = String(domain).toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

function hostOf(urlOrOrigin) {
  try {
    return new URL(urlOrOrigin).hostname.toLowerCase();
  } catch {
    // a bare host name is accepted as an initiator
    return String(urlOrOrigin).toLowerCase();
  }
}

function typeApplies(cond, type) {
  if (cond.resourceTypes !== undefined && cond.excludedResourceTypes !== undefined) {
    throw new Error('dnr-sim: a rule may not set both resourceTypes and excludedResourceTypes');
  }
  if (cond.resourceTypes !== undefined) return cond.resourceTypes.includes(type);
  if (cond.excludedResourceTypes !== undefined) return !cond.excludedResourceTypes.includes(type);
  return type !== 'main_frame';
}

/**
 * Whether `rule` matches the request. `request = { url, type, initiator? }`; `initiator` is the initiating
 * page's origin (or a bare host), absent for browser-initiated navigations.
 */
export function ruleMatches(rule, request) {
  const cond = rule.condition ?? {};
  for (const k of Object.keys(cond)) {
    if (!MODELLED_CONDITION_KEYS.has(k)) throw new Error(`dnr-sim: condition key "${k}" (rule ${rule.id}) is not modelled`);
  }
  const { url, type } = request;
  if (!RESOURCE_TYPES.includes(type)) throw new Error(`dnr-sim: unknown resource type "${type}"`);
  if (!typeApplies(cond, type)) return false;

  const host = new URL(url).hostname.toLowerCase();
  if (cond.requestDomains && !cond.requestDomains.some(d => domainMatches(host, d))) return false;
  if (cond.excludedRequestDomains && cond.excludedRequestDomains.some(d => domainMatches(host, d))) return false;

  const initHost = request.initiator ? hostOf(request.initiator) : null;
  if (cond.initiatorDomains && !(initHost && cond.initiatorDomains.some(d => domainMatches(initHost, d)))) return false;
  if (cond.excludedInitiatorDomains && initHost && cond.excludedInitiatorDomains.some(d => domainMatches(initHost, d))) return false;

  if (cond.regexFilter === undefined) return true;
  return compile(cond.regexFilter, cond.isUrlFilterCaseSensitive === false).test(url);
}

function redirectTarget(rule, url) {
  const r = rule.action.redirect ?? {};
  if (typeof r.regexSubstitution === 'string') {
    const cond = rule.condition ?? {};
    const re = compile(cond.regexFilter, cond.isUrlFilterCaseSensitive === false);
    return url.replace(re, toJsReplacement(r.regexSubstitution));
  }
  if (typeof r.url === 'string') return r.url;
  throw new Error(`dnr-sim: redirect form of rule ${rule.id} is not modelled (${Object.keys(r).join(',')})`);
}

function byDecisionOrder(a, b) {
  const pa = a.priority ?? 1;
  const pb = b.priority ?? 1;
  if (pa !== pb) return pb - pa;
  const xa = ACTION_PRECEDENCE[a.action.type];
  const xb = ACTION_PRECEDENCE[b.action.type];
  if (xa !== xb) return xa - xb;
  return a.id - b.id;
}

/**
 * Evaluates one request against a rule list.
 * @returns {{ outcome:'redirect'|'allow'|'allowAllRequests'|'block'|'upgradeScheme'|'none', ruleId:number|null,
 *             target:string|null, matchedIds:number[], headerRuleIds:number[],
 *             requestHeaders:object[], responseHeaders:object[] }}
 */
export function evaluate(rules, request) {
  const url = new URL(request.url).href; // the browser matches the canonical URL
  const req = { ...request, url };
  const matched = rules.filter(r => ruleMatches(r, req));
  const decisive = matched.filter(r => r.action.type !== 'modifyHeaders').sort(byDecisionOrder);
  const decision = decisive[0] ?? null;

  let headerRules = matched.filter(r => r.action.type === 'modifyHeaders');
  if (decision) {
    const t = decision.action.type;
    headerRules = (t === 'allow' || t === 'allowAllRequests')
      ? headerRules.filter(r => (r.priority ?? 1) > (decision.priority ?? 1))
      : [];
  }
  headerRules.sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1) || a.id - b.id);

  return {
    outcome: decision ? decision.action.type : 'none',
    ruleId: decision ? decision.id : null,
    target: decision && decision.action.type === 'redirect' ? redirectTarget(decision, url) : null,
    matchedIds: matched.map(r => r.id).sort((a, b) => a - b),
    headerRuleIds: headerRules.map(r => r.id),
    requestHeaders: headerRules.flatMap(r => r.action.requestHeaders ?? []),
    responseHeaders: headerRules.flatMap(r => r.action.responseHeaders ?? [])
  };
}

/**
 * Follows redirects the way the browser re-evaluates a redirected request (same type and initiator).
 * Stops at the first non-redirect, or at a non-http(s) target (an extension page is not re-evaluated).
 * Throws when more than `maxHops` redirects happen (a redirect loop).
 */
export function followRedirects(rules, request, maxHops = 5) {
  const hops = [];
  let current = { ...request };
  for (;;) {
    const r = evaluate(rules, current);
    hops.push({ url: new URL(current.url).href, ...r });
    if (r.outcome !== 'redirect') return hops;
    if (!/^https?:/i.test(r.target)) {
      hops.push({ url: r.target, outcome: 'none', ruleId: null, target: null, matchedIds: [], headerRuleIds: [],
        requestHeaders: [], responseHeaders: [] });
      return hops;
    }
    if (hops.length > maxHops) throw new Error(`dnr-sim: more than ${maxHops} redirects (loop?): ${hops.map(h => h.url).join(' -> ')}`);
    current = { ...current, url: r.target };
  }
}

/** Applies header operations to a plain `{ name: value }` object (names compared case-insensitively). */
export function applyHeaderOps(headers, ops) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  for (const op of ops) {
    const name = op.header.toLowerCase();
    if (op.operation === 'set') out[name] = op.value;
    else if (op.operation === 'remove') delete out[name];
    else if (op.operation === 'append') out[name] = out[name] === undefined ? op.value : `${out[name]}, ${op.value}`;
    else throw new Error(`dnr-sim: unknown header operation "${op.operation}"`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Static validation (what Chromium/Firefox would reject at updateDynamicRules time, plus SPEC §4.5 limits)
// ---------------------------------------------------------------------------------------------------------------

/** Problems that would make updateDynamicRules reject the list (or that SPEC §4.5 forbids). Empty when valid. */
export function validateRules(rules) {
  const problems = [];
  const ids = new Set();
  for (const rule of rules) {
    const where = `rule ${rule && rule.id}`;
    if (!rule || typeof rule !== 'object') { problems.push('a rule is not an object'); continue; }
    if (!Number.isInteger(rule.id) || rule.id < 1) problems.push(`${where}: id must be an integer >= 1`);
    if (ids.has(rule.id)) problems.push(`${where}: duplicate id`);
    ids.add(rule.id);
    if (rule.priority !== undefined && (!Number.isInteger(rule.priority) || rule.priority < 1)) {
      problems.push(`${where}: priority must be an integer >= 1`);
    }
    const action = rule.action ?? {};
    if (!ACTION_TYPES.includes(action.type)) problems.push(`${where}: unknown action type ${action.type}`);
    const cond = rule.condition ?? {};

    for (const k of Object.keys(cond)) {
      if (!MODELLED_CONDITION_KEYS.has(k)) problems.push(`${where}: unexpected condition key ${k}`);
    }
    if (cond.resourceTypes !== undefined && cond.excludedResourceTypes !== undefined) {
      problems.push(`${where}: both resourceTypes and excludedResourceTypes`);
    }
    for (const key of ['resourceTypes', 'excludedResourceTypes']) {
      if (cond[key] === undefined) continue;
      if (!Array.isArray(cond[key]) || (key === 'resourceTypes' && cond[key].length === 0)) {
        problems.push(`${where}: ${key} must be a non-empty array`);
      } else {
        for (const t of cond[key]) if (!RESOURCE_TYPES.includes(t)) problems.push(`${where}: unknown resource type ${t}`);
      }
    }
    for (const key of DOMAIN_LIST_KEYS) {
      if (cond[key] === undefined) continue;
      if (!Array.isArray(cond[key]) || cond[key].length === 0) problems.push(`${where}: ${key} must be a non-empty array (omit the key instead)`);
      else for (const d of cond[key]) {
        if (typeof d !== 'string' || !d || d !== d.toLowerCase()) problems.push(`${where}: ${key} entry ${JSON.stringify(d)} must be a lowercase host`);
      }
    }
    if (cond.isUrlFilterCaseSensitive !== undefined && typeof cond.isUrlFilterCaseSensitive !== 'boolean') {
      problems.push(`${where}: isUrlFilterCaseSensitive must be a boolean`);
    }
    if (cond.regexFilter !== undefined) {
      if (typeof cond.regexFilter !== 'string' || !cond.regexFilter) problems.push(`${where}: regexFilter must be a non-empty string`);
      else {
        if (cond.regexFilter.length >= 2000) problems.push(`${where}: regexFilter is ${cond.regexFilter.length} chars (limit: under 2000)`);
        for (const p of re2Problems(cond.regexFilter)) problems.push(`${where}: regexFilter not RE2-compatible: ${p}`);
        try { new RegExp(cond.regexFilter); } catch (e) { problems.push(`${where}: regexFilter does not compile: ${e.message}`); }
      }
    }
    if (action.type === 'allowAllRequests' && !(cond.resourceTypes ?? []).every(t => t === 'main_frame' || t === 'sub_frame')) {
      problems.push(`${where}: allowAllRequests needs resourceTypes main_frame/sub_frame only`);
    }

    if (action.type === 'redirect') {
      const r = action.redirect ?? {};
      const forms = ['url', 'extensionPath', 'transform', 'regexSubstitution'].filter(k => r[k] !== undefined);
      if (forms.length !== 1) problems.push(`${where}: redirect needs exactly one of url/extensionPath/transform/regexSubstitution`);
      if (r.regexSubstitution !== undefined) {
        if (cond.regexFilter === undefined) problems.push(`${where}: regexSubstitution requires regexFilter`);
        else {
          let refs = [];
          try { refs = substitutionRefs(r.regexSubstitution); } catch (e) { problems.push(`${where}: ${e.message}`); }
          const groups = captureGroupCount(cond.regexFilter);
          for (const n of refs) if (n > groups) problems.push(`${where}: \\${n} exceeds the ${groups} capture group(s)`);
        }
      }
    } else if (action.redirect !== undefined) {
      problems.push(`${where}: redirect given for a ${action.type} rule`);
    }

    if (action.type === 'modifyHeaders') {
      const all = [...(action.requestHeaders ?? []), ...(action.responseHeaders ?? [])];
      if (!all.length) problems.push(`${where}: modifyHeaders without requestHeaders/responseHeaders`);
      for (const op of all) {
        if (!op || typeof op.header !== 'string' || !op.header) problems.push(`${where}: header op without a header name`);
        else if (!['set', 'remove', 'append'].includes(op.operation)) problems.push(`${where}: bad header operation ${op.operation}`);
        else if (op.operation === 'remove' && op.value !== undefined) problems.push(`${where}: remove must not carry a value`);
        else if (op.operation !== 'remove' && typeof op.value !== 'string') problems.push(`${where}: ${op.operation} needs a string value`);
      }
    } else if (action.requestHeaders !== undefined || action.responseHeaders !== undefined) {
      problems.push(`${where}: header operations on a ${action.type} rule`);
    }
  }
  return problems;
}
