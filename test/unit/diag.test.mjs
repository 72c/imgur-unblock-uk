// lib/diag.js (SPEC §4.1.2 "diag", §4.7.10) against a stubbed storage.local.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installExtensionStub } from '../fixtures/stubs.mjs';

const ext = installExtensionStub();
const local = ext.ns.storage.local;
const { diag, readDiag, clearDiag } = await import('../../src/lib/diag.js');

beforeEach(async () => {
  local.failGet = null;
  local.failSet = null;
  local.throwSync = false;
  await clearDiag();
});

describe('diag ring buffer', () => {
  test('appends { at, kind, msg, data? } entries that readDiag returns', async () => {
    const t0 = Date.now();
    await diag('rules', 'applied', { count: 12 });
    await diag('canary', 'blocked');
    const log = await readDiag();
    assert.ok(Array.isArray(log));
    assert.equal(log.length, 2);
    const rules = log.find(e => e.kind === 'rules');
    assert.equal(rules.msg, 'applied');
    assert.deepEqual(rules.data, { count: 12 });
    assert.ok(rules.at >= t0 && rules.at <= Date.now());
    assert.equal(log.find(e => e.kind === 'canary').msg, 'blocked');
    assert.ok(local.has('diag'), 'stored under storage.local "diag"');
  });

  test('keeps at most 200 entries, dropping the oldest', async () => {
    for (let i = 0; i < 205; i++) await diag('k', `m${i}`);
    const log = await readDiag();
    assert.equal(log.length, 200);
    const msgs = new Set(log.map(e => e.msg));
    for (let i = 0; i < 5; i++) assert.ok(!msgs.has(`m${i}`), `m${i} should have been evicted`);
    for (let i = 5; i < 205; i++) assert.ok(msgs.has(`m${i}`), `m${i} missing`);
  });

  test('clearDiag empties the log', async () => {
    await diag('k', 'x');
    await clearDiag();
    assert.deepEqual(await readDiag(), []);
  });
});

describe('privacy: only imgur URLs may be stored', () => {
  test('page URLs in data are stripped, imgur URLs are kept', async () => {
    await diag('resolve', 'failed', {
      page: 'https://www.example.com/private/thread?id=42',
      img: 'https://i.imgur.com/z4d4kWk.jpg',
      nested: { referrer: 'https://bank.example/account', list: ['https://news.example.org/a', 'https://imgur.com/a/0gqRnTf'] }
    });
    const json = JSON.stringify(await readDiag());
    for (const leaked of ['www.example.com', 'private/thread', 'bank.example', 'news.example.org']) {
      assert.ok(!json.includes(leaked), `diag stored a non-imgur URL (${leaked}): ${json}`);
    }
    assert.ok(json.includes('i.imgur.com/z4d4kWk.jpg'), 'imgur URLs may stay');
  });

  test('a non-imgur URL inside a longer string is stripped too', async () => {
    await diag('rules', 'fallback', { detail: 'failed for https://evil.example/path?x=1 while applying' });
    assert.ok(!JSON.stringify(await readDiag()).includes('evil.example'));
  });
});

describe('errors are swallowed', () => {
  test('a failing or throwing storage never makes diag reject', async () => {
    local.failSet = new Error('quota');
    await assert.doesNotReject(diag('k', 'set fails'));
    local.failSet = null;
    local.failGet = new Error('broken');
    await assert.doesNotReject(diag('k', 'get fails'));
    local.failGet = null;
    local.throwSync = true;
    await assert.doesNotReject(async () => diag('k', 'context invalidated'));
  });
});
