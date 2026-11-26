// background/breaker.js: the per-backend circuit breaker (SPEC §5 M2 "breaker.js", §4.6 "Breaker views", §7.4).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BREAKER, breakerState, applyOutcome, outcomeFor, breakersView, isBackendVerdict, createVerifyMemo
} from '../../src/background/breaker.js';
import { selectHead } from '../../src/lib/backends.js';
import { settingsWith } from '../fixtures/support.mjs';

const MIN = 60000;
const T0 = 1_760_000_000_000; // an arbitrary epoch-ms base

/** A closed record as health.js would keep it for a backend that has never failed. */
function fresh() {
  return { state: 'closed', fails: [], openedAt: 0, cooldownMs: BREAKER.baseCooldownMs, lastError: null,
    lastOkAt: 0, lastFailAt: 0, lastProbeAt: 0 };
}

/** Applies a list of [outcome, time, detail?] steps, asserting that no input record is ever mutated. */
function run(rec, steps) {
  for (const [outcome, now, detail] of steps) {
    const before = structuredClone(rec);
    const next = applyOutcome(rec, outcome, now, detail ?? `${outcome}@${now}`);
    if (rec !== undefined) assert.deepEqual(rec, before, 'applyOutcome mutated its input');
    rec = next;
  }
  return rec;
}

describe('BREAKER constants', () => {
  test('match §5 M2 and §7.4 (3 fails / 5 min, 2 min cooldown doubling to 6 h)', () => {
    assert.deepEqual({ ...BREAKER }, { windowMs: 300000, threshold: 3, baseCooldownMs: 120000, maxCooldownMs: 21600000 });
  });
});

describe('breakerState', () => {
  test('an absent record is closed', () => {
    assert.equal(breakerState(undefined, T0), 'closed');
  });

  test('a closed record stays closed at any time', () => {
    assert.equal(breakerState(fresh(), T0), 'closed');
    assert.equal(breakerState(fresh(), T0 + 365 * 24 * 60 * MIN), 'closed');
  });

  test("an open record turns 'half-open' exactly at openedAt + cooldownMs", () => {
    const rec = { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 120000 };
    assert.equal(breakerState(rec, T0), 'open');
    assert.equal(breakerState(rec, T0 + 119999), 'open');
    assert.equal(breakerState(rec, T0 + 120000), 'half-open');
    assert.equal(breakerState(rec, T0 + 120001), 'half-open');
  });

  test('the boundary follows the record cooldown, not the base cooldown', () => {
    const rec = { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 480000 };
    assert.equal(breakerState(rec, T0 + 479999), 'open');
    assert.equal(breakerState(rec, T0 + 480000), 'half-open');
  });
});

describe('applyOutcome: opening', () => {
  test('3 fails within 5 min open the breaker with the base cooldown', () => {
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + MIN]]);
    assert.equal(rec.state, 'closed');
    assert.equal(rec.fails.length, 2);
    rec = run(rec, [['fail', T0 + 2 * MIN, 'down']]);
    assert.equal(rec.state, 'open');
    assert.equal(rec.openedAt, T0 + 2 * MIN);
    assert.equal(rec.cooldownMs, BREAKER.baseCooldownMs);
    assert.equal(rec.lastFailAt, T0 + 2 * MIN);
    assert.equal(rec.lastError, 'down');
    assert.equal(breakerState(rec, T0 + 2 * MIN + 1000), 'open');
  });

  test('fails older than 5 min do not count (and are pruned from the window)', () => {
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000]]);
    rec = run(rec, [['fail', T0 + 400000]]);
    assert.equal(rec.state, 'closed', 'the two old fails must not count');
    assert.deepEqual(rec.fails, [T0 + 400000]);
    rec = run(rec, [['fail', T0 + 410000]]);
    assert.equal(rec.state, 'closed');
    assert.deepEqual(rec.fails, [T0 + 400000, T0 + 410000]);
    rec = run(rec, [['fail', T0 + 420000]]);
    assert.equal(rec.state, 'open');
    assert.equal(rec.openedAt, T0 + 420000);
  });

  test('a window that slides: two old and two recent fails stay closed', () => {
    const rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 350000], ['fail', T0 + 360000]]);
    assert.equal(rec.state, 'closed');
    assert.deepEqual(rec.fails, [T0 + 350000, T0 + 360000]);
  });

  test('a brand-new backend (no stored record yet) starts closed and opens after 3 fails', () => {
    // storage.session.breakers starts empty, so the first outcome of any backend arrives with no record.
    let rec = applyOutcome(undefined, 'fail', T0, 'down');
    assert.equal(rec.state, 'closed');
    assert.deepEqual(rec.fails, [T0]);
    rec = run(rec, [['fail', T0 + 1000], ['fail', T0 + 2000]]);
    assert.equal(rec.state, 'open');
    assert.equal(rec.cooldownMs, BREAKER.baseCooldownMs);
  });

  test("'fail' while open (cooling down) only updates lastFailAt and lastError", () => {
    const open = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    const later = applyOutcome(open, 'fail', T0 + 30000, 'placeholder');
    assert.equal(later.state, 'open');
    assert.equal(later.openedAt, open.openedAt);
    assert.equal(later.cooldownMs, open.cooldownMs);
    assert.deepEqual(later.fails, open.fails);
    assert.equal(later.lastFailAt, T0 + 30000);
    assert.equal(later.lastError, 'placeholder');
    const { lastFailAt: a, lastError: b, ...restLater } = later;
    const { lastFailAt: c, lastError: d, ...restOpen } = open;
    assert.deepEqual(restLater, restOpen);
  });
});

describe('applyOutcome: half-open and re-opening', () => {
  test('a fail in half-open re-opens with the cooldown doubled, capped at 6 h', () => {
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    const expected = [240000, 480000, 960000, 1920000, 3840000, 7680000, 15360000, 21600000, 21600000, 21600000];
    for (const cooldown of expected) {
      const t = rec.openedAt + rec.cooldownMs; // exactly half-open
      assert.equal(breakerState(rec, t), 'half-open');
      rec = run(rec, [['fail', t, 'bounced']]);
      assert.equal(rec.state, 'open');
      assert.equal(rec.openedAt, t);
      assert.equal(rec.cooldownMs, cooldown);
      assert.equal(rec.lastFailAt, t);
      assert.equal(rec.lastError, 'bounced');
    }
    assert.equal(rec.cooldownMs, BREAKER.maxCooldownMs);
  });

  test("'ok' in half-open closes the breaker", () => {
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    const t = rec.openedAt + rec.cooldownMs + 5;
    rec = applyOutcome(rec, 'ok', t);
    assert.equal(rec.state, 'closed');
    assert.equal(breakerState(rec, t), 'closed');
  });
});

describe("applyOutcome: 'ok' and 'neutral'", () => {
  test("'ok' closes, clears fails and resets the cooldown to 2 min", () => {
    // open, then re-opened twice: cooldown 480000
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    rec = run(rec, [['fail', rec.openedAt + rec.cooldownMs]]);
    rec = run(rec, [['fail', rec.openedAt + rec.cooldownMs]]);
    assert.equal(rec.cooldownMs, 480000);
    const now = rec.openedAt + 1000; // still open (not yet half-open): ok closes regardless
    const ok = applyOutcome(rec, 'ok', now);
    assert.equal(ok.state, 'closed');
    assert.deepEqual(ok.fails, []);
    assert.equal(ok.openedAt, 0);
    assert.equal(ok.cooldownMs, 120000);
    assert.equal(ok.lastOkAt, now);
    assert.equal(breakerState(ok, now), 'closed');
  });

  test("after 'ok', the next opening uses the base cooldown again", () => {
    let rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    rec = run(rec, [['fail', rec.openedAt + rec.cooldownMs]]); // 240000
    rec = applyOutcome(rec, 'ok', T0 + 10 * MIN);
    rec = run(rec, [['fail', T0 + 11 * MIN], ['fail', T0 + 11 * MIN + 1], ['fail', T0 + 11 * MIN + 2]]);
    assert.equal(rec.state, 'open');
    assert.equal(rec.cooldownMs, 120000);
  });

  test("'ok' on a closed record with fails clears the fails", () => {
    const rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000]]);
    const ok = applyOutcome(rec, 'ok', T0 + 2000);
    assert.equal(ok.state, 'closed');
    assert.deepEqual(ok.fails, []);
    // two more fails after an ok must not open it (the window was reset)
    const after = run(ok, [['fail', T0 + 3000], ['fail', T0 + 4000]]);
    assert.equal(after.state, 'closed');
  });

  test("'neutral' leaves every kind of record unchanged", () => {
    const closedWithFails = run(fresh(), [['fail', T0], ['fail', T0 + 1000]]);
    const open = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    for (const rec of [fresh(), closedWithFails, open]) {
      const before = structuredClone(rec);
      const out = applyOutcome(rec, 'neutral', T0 + 5000, 'removed');
      assert.deepEqual(out, before);
      assert.deepEqual(rec, before, 'applyOutcome mutated its input');
    }
    // neutral in half-open does not decide anything either
    const halfOpenAt = open.openedAt + open.cooldownMs;
    const out = applyOutcome(open, 'neutral', halfOpenAt, 'too-large');
    assert.deepEqual(out, open);
    assert.equal(breakerState(out, halfOpenAt), 'half-open');
  });

  test('applyOutcome never mutates its input (fail, ok, half-open fail)', () => {
    const rec = run(fresh(), [['fail', T0], ['fail', T0 + 1000]]);
    const frozen = structuredClone(rec);
    applyOutcome(rec, 'fail', T0 + 2000, 'down');
    applyOutcome(rec, 'ok', T0 + 2000);
    assert.deepEqual(rec, frozen);
    const open = run(fresh(), [['fail', T0], ['fail', T0 + 1000], ['fail', T0 + 2000]]);
    const openCopy = structuredClone(open);
    applyOutcome(open, 'fail', open.openedAt + open.cooldownMs, 'down');
    assert.deepEqual(open, openCopy);
  });

  test('every fail records lastFailAt and lastError', () => {
    const rec = applyOutcome(fresh(), 'fail', T0 + 7, 'not-media');
    assert.equal(rec.lastFailAt, T0 + 7);
    assert.equal(rec.lastError, 'not-media');
  });
});

describe('outcomeFor (§5 M2)', () => {
  const table = [
    ['ok', 'image', 'ok'], ['ok', 'video', 'ok'],
    ['down', 'image', 'fail'], ['down', 'video', 'fail'],
    ['placeholder', 'image', 'fail'], ['placeholder', 'video', 'fail'],
    ['dummy', 'image', 'fail'], ['dummy', 'video', 'fail'],
    ['not-media', 'image', 'fail'], ['not-media', 'video', 'fail'],
    ['bounced', 'image', 'fail'], ['bounced', 'video', 'fail'],
    ['refused', 'image', 'fail'], ['refused', 'video', 'neutral'],
    ['removed', 'image', 'neutral'], ['removed', 'video', 'neutral'],
    ['too-large', 'image', 'neutral'], ['too-large', 'video', 'neutral']
  ];
  for (const [cls, kind, expected] of table) {
    test(`${cls} (${kind}) → ${expected}`, () => assert.equal(outcomeFor(cls, kind), expected));
  }
});

describe('breakersView', () => {
  test('derives the state of every record without mutating the stored map', () => {
    const stored = {
      a: { ...fresh() },
      b: { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 120000 },
      c: { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 600000 }
    };
    const copy = structuredClone(stored);
    const view = breakersView(stored, T0 + 120000);
    assert.deepEqual(stored, copy, 'breakersView mutated the stored records');
    assert.equal(view.a.state, 'closed');
    assert.equal(view.b.state, 'half-open');
    assert.equal(view.c.state, 'open');
    // every other field is carried over
    assert.equal(view.b.openedAt, T0);
    assert.equal(view.c.cooldownMs, 600000);
    assert.deepEqual(Object.keys(view).sort(), ['a', 'b', 'c']);
  });

  test('an empty map gives an empty view', () => {
    assert.deepEqual(breakersView({}, T0), {});
  });

  test('feeds selectHead: an expired open breaker counts as eligible again', () => {
    const settings = settingsWith();
    const stored = { 'ddg-proxy': { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 120000, lastError: 'down' } };
    assert.equal(selectHead('image', settings, breakersView(stored, T0 + 1000)).id, 'ddg-ext',
      'an open DDG breaker moves the image head to ddg-ext');
    assert.equal(selectHead('image', settings, breakersView(stored, T0 + 120000)).id, 'ddg-proxy',
      'once the cooldown has elapsed the breaker is half-open and ddg-proxy is the head again');
  });

  test('feeds selectHead for video: open imgup with community relays allowed moves the head to jiskey', () => {
    const settings = settingsWith({ backends: { allowCommunity: true } });
    const stored = { imgup: { ...fresh(), state: 'open', openedAt: T0, cooldownMs: 240000 } };
    assert.equal(selectHead('video', settings, breakersView(stored, T0 + 1000)).id, 'jiskey');
    assert.equal(selectHead('video', settings, breakersView(stored, T0 + 240000)).id, 'imgup');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The verify memo resolve.js uses (§5 M2 resolve step 4). A 'removed' or 'too-large' verdict is about one image, so
// sharing it under the backend's '*' key would mark every other placeholder image on any page as removed (review F1).
// ---------------------------------------------------------------------------------------------------------------

describe('isBackendVerdict', () => {
  test('ok and backend failures describe the backend; removed and too-large describe one image', () => {
    for (const cls of ['ok', 'placeholder', 'down', 'bounced', 'dummy', 'not-media']) {
      assert.equal(isBackendVerdict(cls, 'image'), true, cls);
      assert.equal(isBackendVerdict(cls, 'video'), true, `${cls} (video)`);
    }
    for (const cls of ['removed', 'too-large']) {
      assert.equal(isBackendVerdict(cls, 'image'), false, cls);
      assert.equal(isBackendVerdict(cls, 'video'), false, `${cls} (video)`);
    }
    assert.equal(isBackendVerdict('refused', 'image'), true, 'a healthy DDG never refuses a canonical .jpg');
    assert.equal(isBackendVerdict('refused', 'video'), false);
  });
});

describe('createVerifyMemo', () => {
  const A = 'https://i.imgur.com/zzzzzzz.jpg'; // removed on imgur: DDG serves the 503 B "removed" PNG
  const B = 'https://i.imgur.com/z4d4kWk.jpg';
  const C = 'https://i.imgur.com/J5LVHEL.jpg';
  const D = 'https://i.imgur.com/K0qfrNT.jpg';
  const HUGE = 'https://i.imgur.com/00m4Rx0.jpg'; // over DDG's 10 MiB cap: 413

  /** A memo on a manual clock, plus a fake backend that answers per URL after `delay` ms and counts its fetches. */
  function setup({ answers = {}, fallback = 'ok', delay = 5 } = {}) {
    let now = T0;
    const memo = createVerifyMemo({ ttlMs: 60000, placeholderTtlMs: 15000, max: 500, clock: () => now });
    const fetched = [];
    const verify = (canonical, reason = 'placeholder', backendId = 'ddg-proxy') => memo.verify({
      backendId, canonical, kind: 'image', reason,
      run: async () => {
        fetched.push(`${backendId} ${canonical}`);
        await new Promise(r => setTimeout(r, delay));
        const a = answers[canonical] ?? fallback;
        if (a instanceof Error) throw a;
        return a;
      }
    });
    return { memo, verify, fetched, advance: ms => { now += ms; } };
  }

  test('a removed image does not mark the next placeholder image removed (sequential, other tabs alike)', async () => {
    const t = setup({ answers: { [A]: 'removed' } });
    assert.equal(await t.verify(A), 'removed');
    t.advance(2000);
    assert.equal(await t.verify(B), 'ok', 'a healthy image must be verified on its own, not get A\'s verdict');
    t.advance(10000);
    assert.equal(await t.verify(C), 'ok');
    assert.deepEqual(t.fetched, [`ddg-proxy ${A}`, `ddg-proxy ${B}`], 'C reuses the shared backend verdict from B');
  });

  test('a burst of placeholder reports with the removed image first: each image gets its own truth, one fetch at a time', async () => {
    const t = setup({ answers: { [A]: 'removed' } });
    const out = await Promise.all([A, B, C, D].map(u => t.verify(u)));
    assert.deepEqual(out, ['removed', 'ok', 'ok', 'ok']);
    assert.deepEqual(t.fetched, [`ddg-proxy ${A}`, `ddg-proxy ${B}`], 'B takes over the shared slot; C and D reuse its ok');
  });

  test('a run of removed images is verified one by one until a backend verdict is shared again', async () => {
    const E = 'https://i.imgur.com/zzzzzz2.jpg';
    const t = setup({ answers: { [A]: 'removed', [E]: 'removed' } });
    const out = await Promise.all([A, E, B, C].map(u => t.verify(u)));
    assert.deepEqual(out, ['removed', 'removed', 'ok', 'ok']);
    assert.deepEqual(t.fetched, [`ddg-proxy ${A}`, `ddg-proxy ${E}`, `ddg-proxy ${B}`]);
  });

  test('too-large is about one image too: the next image does not skip the backend', async () => {
    const t = setup({ answers: { [HUGE]: 'too-large' } });
    assert.equal(await t.verify(HUGE), 'too-large');
    assert.equal(await t.verify(B), 'ok');
    assert.equal(t.fetched.length, 2);
  });

  test('backend verdicts are shared under backend|* for 15 s (the bound on many placeholders at once)', async () => {
    for (const verdict of ['ok', 'placeholder', 'down', 'bounced']) {
      const t = setup({ fallback: verdict });
      assert.equal(await t.verify(A), verdict);
      t.advance(14999);
      assert.equal(await t.verify(B), verdict, `${verdict}: shared within 15 s`);
      assert.equal(t.fetched.length, 1, `${verdict}: one fetch for both images`);
      t.advance(1);
      assert.equal(await t.verify(C), verdict);
      assert.equal(t.fetched.length, 2, `${verdict}: verified again once 15 s have passed`);
    }
  });

  test('the same image asked again reuses its own verdict, removed included', async () => {
    const t = setup({ answers: { [A]: 'removed' } });
    assert.equal(await t.verify(A), 'removed');
    assert.equal(await t.verify(A), 'removed');
    assert.equal(t.fetched.length, 1);
  });

  test('other reasons are memoized per URL only, for 60 s', async () => {
    const t = setup({ answers: { [A]: 'removed' } });
    assert.equal(await t.verify(A, 'error'), 'removed');
    assert.equal(await t.verify(B, 'error'), 'ok');
    t.advance(59999);
    assert.equal(await t.verify(B, 'error'), 'ok');
    assert.equal(t.fetched.length, 2);
    t.advance(1);
    await t.verify(B, 'error');
    assert.equal(t.fetched.length, 3, 'verified again after 60 s');
  });

  test('a backend verdict for one backend is never reused for another', async () => {
    const t = setup();
    await t.verify(A, 'placeholder', 'ddg-proxy');
    await t.verify(A, 'placeholder', 'imgup');
    assert.deepEqual(t.fetched, [`ddg-proxy ${A}`, `imgup ${A}`]);
  });

  test('a failed run: the starter sees the error, waiters get down, and the next call verifies again', async () => {
    const t = setup({ answers: { [A]: new Error('storage broke') } });
    const first = t.verify(A);
    const waiter = t.verify(B);
    await assert.rejects(first, /storage broke/);
    assert.equal(await waiter, 'down');
    assert.equal(t.memo.size, 0, 'the failed entry is dropped');
    await assert.rejects(t.verify(A), /storage broke/);
    assert.equal(t.fetched.length, 2, 'nothing cached the failure');
  });

  test('the memo is bounded', async () => {
    let now = T0;
    const memo = createVerifyMemo({ ttlMs: 60000, placeholderTtlMs: 15000, max: 3, clock: () => now });
    for (let i = 0; i < 10; i++) {
      await memo.verify({ backendId: 'ddg-proxy', canonical: `https://i.imgur.com/aaaaa${i}a.jpg`, kind: 'image', reason: 'error', run: async () => 'ok' });
      now += 1;
    }
    assert.ok(memo.size <= 4, `size ${memo.size}`);
  });
});
