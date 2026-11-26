// lib/secrets.js (SPEC §4.1.2a, §4.7.11) in Node, where there is no IndexedDB: the module must still import,
// the "never throws" functions must not throw, and saveRememberedCreds must report the failure.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

assert.equal(typeof globalThis.indexedDB, 'undefined', 'premise: Node has no IndexedDB');
const { loadRememberedCreds, saveRememberedCreds, clearRememberedCreds } = await import('../../src/lib/secrets.js');

describe('without IndexedDB', () => {
  test('importing the module touched no IndexedDB (it imported at all)', () => {
    for (const f of [loadRememberedCreds, saveRememberedCreds, clearRememberedCreds]) assert.equal(typeof f, 'function');
  });

  test('loadRememberedCreds resolves null (never throws)', async () => {
    assert.equal(await loadRememberedCreds(), null);
  });

  test('clearRememberedCreds resolves (never throws)', async () => {
    await assert.doesNotReject(async () => clearRememberedCreds());
  });

  test('saveRememberedCreds rejects with an Error (the Options page shows it)', async () => {
    await assert.rejects(async () => saveRememberedCreds({ username: 'user', password: 'pass' }), Error);
  });
});
