// lib/secrets.js — remembered own-proxy credentials in extension-origin IndexedDB (SPEC §4.1.2a, §4.7.11).
//
// Database 'ibx', object store 'secrets', key 'proxyCreds' → { username, password }. Content scripts run
// in the page's origin and cannot open this database; secrets never go to storage.local or storage.sync.
// `indexedDB` is touched only inside these functions, so the module imports in Node.

const DB_NAME = 'ibx';
const DB_VERSION = 1;
const STORE = 'secrets';
const KEY = 'proxyCreds';
const OPEN_TIMEOUT_MS = 5000;
const MAX_FIELD = 1024;

function validCreds(c) {
  return c !== null && typeof c === 'object'
    && typeof c.username === 'string' && typeof c.password === 'string'
    && c.username.length <= MAX_FIELD && c.password.length <= MAX_FIELD;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb || typeof idb.open !== 'function') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('IndexedDB did not open in time')), OPEN_TIMEOUT_MS);
    let req;
    try {
      req = idb.open(DB_NAME, DB_VERSION);
    } catch (e) {
      finish(reject, e instanceof Error ? e : new Error(String(e)));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      finish(resolve, db);
    };
    req.onerror = () => finish(reject, req.error ?? new Error('IndexedDB open failed'));
    req.onblocked = () => finish(reject, new Error('IndexedDB is blocked by another open connection'));
  });
}

function requestResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

/** → { username, password } | null. Never throws. */
export async function loadRememberedCreds() {
  let db = null;
  try {
    db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const record = await requestResult(tx.objectStore(STORE).get(KEY));
    return validCreds(record) ? { username: record.username, password: record.password } : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

/** Stores { username, password }. Throws an Error on invalid input or any IndexedDB failure. */
export async function saveRememberedCreds(c) {
  if (!validCreds(c)) throw new Error('Invalid proxy credentials');
  let db = null;
  try {
    db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE).put({ username: c.username, password: c.password }, KEY);
    await done;
  } catch (e) {
    throw new Error('Could not remember the password on this device: ' + (e?.message ?? String(e)));
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

/** Deletes the remembered credentials. Never throws. */
export async function clearRememberedCreds() {
  let db = null;
  try {
    db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE).delete(KEY);
    await done;
  } catch {
    /* nothing stored, or IndexedDB unavailable */
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}
