// In-memory stand-ins for the WebExtension namespace and for fetch(), so the I/O functions of src/lib can be
// unit-tested in Node with no browser and no network (SPEC §5 M7: "npm test passes, with no network access").
//
// lib/api.js evaluates `globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome` once, at import
// time, so a test must call installExtensionStub() BEFORE the first (dynamic) import of any src module that
// imports lib/api.js. node --test runs every test file in its own process, which keeps the stubs per file.

const json = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function createEvent() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    hasListener(fn) { return listeners.has(fn); },
    hasListeners() { return listeners.size > 0; },
    /** Test-side: call every listener (asynchronously, as browsers do). */
    _emit(...args) {
      setTimeout(() => {
        for (const fn of [...listeners]) {
          try { fn(...args); } catch { /* a listener error must not break the stub */ }
        }
      }, 0);
    },
    _count() { return listeners.size; }
  };
}

/**
 * One storage area (local / sync / session). Values are JSON round-tripped like Chromium storage.
 * Test controls: `failGet` / `failSet` (an Error to reject with), `throwSync` (throw synchronously, like an
 * invalidated extension context), `quotaBytesPerItem` (sync: 8192, counted as key + JSON value, §4.1.1).
 */
export function createStorageArea(areaName, globalOnChanged, { quotaBytesPerItem = null } = {}) {
  const data = new Map();
  const onChanged = createEvent();
  const area = {
    onChanged,
    failGet: null,
    failSet: null,
    throwSync: false,
    quotaBytesPerItem,
    calls: { get: [], set: [], remove: [], clear: 0 },

    /** Test-side: replace the content without firing onChanged. */
    seed(obj) { for (const [k, v] of Object.entries(obj)) data.set(k, json(v)); },
    /** Test-side: a JSON copy of the whole area. */
    dump() { return Object.fromEntries([...data].map(([k, v]) => [k, json(v)])); },
    has(key) { return data.has(key); },
    peek(key) { return json(data.get(key)); },

    get(keys) {
      area.calls.get.push(keys);
      if (area.throwSync) throw new Error('Extension context invalidated.');
      if (area.failGet) return Promise.reject(area.failGet);
      const out = {};
      if (keys === null || keys === undefined) {
        for (const [k, v] of data) out[k] = json(v);
      } else if (typeof keys === 'string') {
        if (data.has(keys)) out[keys] = json(data.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) if (data.has(k)) out[k] = json(data.get(k));
      } else if (typeof keys === 'object') {
        for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? json(data.get(k)) : json(def);
      } else {
        return Promise.reject(new TypeError('Error in invocation of storage.get'));
      }
      return Promise.resolve(out);
    },

    set(items) {
      area.calls.set.push(json(items));
      if (area.throwSync) throw new Error('Extension context invalidated.');
      if (area.failSet) return Promise.reject(area.failSet);
      if (!items || typeof items !== 'object' || Array.isArray(items)) {
        return Promise.reject(new TypeError('Error in invocation of storage.set'));
      }
      if (area.quotaBytesPerItem != null) {
        for (const [k, v] of Object.entries(items)) {
          const size = new TextEncoder().encode(k + JSON.stringify(v)).length;
          if (size > area.quotaBytesPerItem) {
            return Promise.reject(new Error('Resource::kQuotaBytesPerItem quota exceeded'));
          }
        }
      }
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) continue;
        const change = { newValue: json(v) };
        if (data.has(k)) change.oldValue = json(data.get(k));
        data.set(k, json(v));
        changes[k] = change;
      }
      if (Object.keys(changes).length) {
        onChanged._emit(json(changes));
        globalOnChanged._emit(json(changes), areaName);
      }
      return Promise.resolve();
    },

    remove(keys) {
      area.calls.remove.push(keys);
      if (area.throwSync) throw new Error('Extension context invalidated.');
      if (area.failSet) return Promise.reject(area.failSet);
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
      const changes = {};
      for (const k of list) {
        if (data.has(k)) {
          changes[k] = { oldValue: json(data.get(k)) };
          data.delete(k);
        }
      }
      if (Object.keys(changes).length) {
        onChanged._emit(json(changes));
        globalOnChanged._emit(json(changes), areaName);
      }
      return Promise.resolve();
    },

    clear() {
      area.calls.clear++;
      if (area.throwSync) throw new Error('Extension context invalidated.');
      const changes = {};
      for (const [k, v] of data) changes[k] = { oldValue: json(v) };
      data.clear();
      if (Object.keys(changes).length) {
        onChanged._emit(json(changes));
        globalOnChanged._emit(json(changes), areaName);
      }
      return Promise.resolve();
    },

    getBytesInUse(keys) {
      let total = 0;
      const list = keys == null ? [...data.keys()] : typeof keys === 'string' ? [keys] : keys;
      for (const k of list) if (data.has(k)) total += new TextEncoder().encode(k + JSON.stringify(data.get(k))).length;
      return Promise.resolve(total);
    }
  };
  return area;
}

/**
 * Builds a fake `chrome`/`browser` namespace and installs it on globalThis.
 * @param {{family?:'chromium'|'firefox', namespace?:'chrome'|'browser', id?:string, version?:string,
 *          sendMessage?:(msg:any)=>any}} [opts]
 */
export function installExtensionStub(opts = {}) {
  const family = opts.family ?? 'chromium';
  const id = opts.id ?? (family === 'firefox' ? 'imgur-unblock-uk@extension.local' : 'abcdefghijklmnopabcdefghijklmnop');
  const host = family === 'firefox' ? '0d6c1b3e-8a52-4c9e-9f1d-2b7a4e6c8d10' : id;
  const base = `${family === 'firefox' ? 'moz-extension' : 'chrome-extension'}://${host}/`;
  const storageOnChanged = createEvent();
  const sent = [];
  let sendMessageImpl = opts.sendMessage ?? (() => Promise.resolve(undefined));

  const ns = {
    runtime: {
      id,
      getURL: p => base + String(p ?? '').replace(/^\//, ''),
      getManifest: () => ({ manifest_version: 3, version: opts.version ?? '1.0.0', name: 'Imgur Unblock (UK)' }),
      sendMessage(msg) {
        sent.push(json(msg));
        return sendMessageImpl(msg);
      },
      onMessage: createEvent(),
      onInstalled: createEvent(),
      onStartup: createEvent(),
      lastError: undefined
    },
    storage: {
      onChanged: storageOnChanged,
      local: createStorageArea('local', storageOnChanged),
      sync: createStorageArea('sync', storageOnChanged, { quotaBytesPerItem: 8192 }),
      session: createStorageArea('session', storageOnChanged)
    }
  };

  const ctl = {
    ns,
    base,
    sent,
    setSendMessage(fn) { sendMessageImpl = fn; },
    uninstall() {
      if (globalThis[opts.namespace ?? 'chrome'] === ns) delete globalThis[opts.namespace ?? 'chrome'];
    }
  };
  globalThis[opts.namespace ?? 'chrome'] = ns;
  return ctl;
}

// ---------------------------------------------------------------------------------------------------------------
// fetch() stub
// ---------------------------------------------------------------------------------------------------------------

/** A network-level failure, as fetch() reports it. */
export function networkError(msg = 'fetch failed') {
  return new TypeError(msg);
}

/**
 * Replaces globalThis.fetch. `handler(url, init, call)` returns a Response (or a Promise of one) or throws.
 * Honours `init.signal` like real fetch: an abort rejects the pending call with the signal's reason.
 * Any URL the handler does not expect should throw: the default handler refuses everything (no network).
 */
export function installFetchStub(handler = url => { throw new Error(`unexpected network request in a unit test: ${url}`); }) {
  const original = globalThis.fetch;
  const calls = [];
  let impl = handler;

  globalThis.fetch = function stubFetch(input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
    const opts = init ?? {};
    const signal = opts.signal ?? (input && typeof input === 'object' && 'signal' in input ? input.signal : undefined);
    const call = { url, init: opts, signal, aborted: false, settled: false };
    calls.push(call);
    const abortReason = () => (signal && signal.reason !== undefined ? signal.reason : new DOMException('This operation was aborted', 'AbortError'));
    if (signal && signal.aborted) {
      call.aborted = true;
      return Promise.reject(abortReason());
    }
    const pending = Promise.resolve().then(() => impl(url, opts, call));
    if (!signal) return pending.finally(() => { call.settled = true; });
    return new Promise((resolve, reject) => {
      const onAbort = () => { call.aborted = true; reject(abortReason()); };
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        v => { call.settled = true; signal.removeEventListener('abort', onAbort); resolve(v); },
        e => { call.settled = true; signal.removeEventListener('abort', onAbort); reject(e); }
      );
    });
  };

  return {
    calls,
    setHandler(fn) { impl = fn; },
    restore() { globalThis.fetch = original; }
  };
}

export function htmlResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
}

export function textResponse(body, { status = 200, contentType = 'text/plain; charset=utf-8', headers = {} } = {}) {
  return new Response(body, { status, headers: { 'content-type': contentType, ...headers } });
}

export function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function bytesResponse(buf, contentType, { status = 200, headers = {} } = {}) {
  return new Response(buf, {
    status,
    headers: { 'content-type': contentType, 'content-length': String(buf.length), ...headers }
  });
}

/** A 3xx answer as seen with `redirect:'manual'` outside a browser (status kept). */
export function redirectResponse(status, location) {
  return new Response(null, { status, headers: { location } });
}

/** A browser's answer to `redirect:'manual'`: `type === 'opaqueredirect'`, status 0, no headers or body. */
export function opaqueRedirectResponse() {
  const res = new Response(null, { status: 200 });
  Object.defineProperties(res, {
    type: { value: 'opaqueredirect' },
    status: { value: 0 },
    ok: { value: false },
    statusText: { value: '' },
    redirected: { value: false }
  });
  return res;
}

/** Lets queued storage events (setTimeout 0) and promise chains run. */
export function settle(ms = 5) {
  return new Promise(r => setTimeout(r, ms));
}
