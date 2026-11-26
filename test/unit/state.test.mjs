// computeEffective(settings, rt, pausedUntil, now) from background/rules.js: the §5 M2 truth table (§2.1 states).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { computeEffective } from '../../src/background/rules.js';
import { settingsWith, rtWith } from '../fixtures/support.mjs';

const NOW = 1_760_000_000_000;
const s = mode => settingsWith({ mode, lastMode: mode === 'off' ? 'auto' : mode });
const rt = ({ verdict = 'blocked', streak = 1, proxy = 'off' } = {}) =>
  rtWith({ canary: { verdict, streak, at: NOW - 1000, detail: '' }, proxy: { status: proxy } });

describe('computeEffective truth table', () => {
  const rows = [
    // [name, mode, rt options, pausedUntil, expected]
    // off wins over everything, including a pause
    ['off', 'off', {}, 0, 'off'],
    ['off beats a pause until restart', 'off', {}, -1, 'off'],
    ['off beats a timed pause', 'off', {}, NOW + 1, 'off'],
    ['off with a clear canary', 'off', { verdict: 'clear', streak: 5 }, 0, 'off'],
    ['off with own proxy ok', 'off', { proxy: 'ok' }, 0, 'off'],
    // pauses
    ['pause until restart (-1)', 'auto', {}, -1, 'paused'],
    ['timed pause: now + 1', 'auto', {}, NOW + 1, 'paused'],
    ['timed pause: one hour', 'auto', {}, NOW + 3600000, 'paused'],
    ['expired pause: now − 1', 'auto', {}, NOW - 1, 'active'],
    ['expired pause: exactly now', 'auto', {}, NOW, 'active'],
    ['no pause: 0', 'auto', {}, 0, 'active'],
    ['pause beats always', 'always', {}, NOW + 1, 'paused'],
    ['pause beats ownproxy', 'ownproxy', { proxy: 'ok' }, -1, 'paused'],
    ['pause beats standby', 'auto', { verdict: 'clear', streak: 3 }, NOW + 1, 'paused'],
    // own proxy
    ['ownproxy, proxy ok', 'ownproxy', { proxy: 'ok' }, 0, 'ownproxy'],
    ['ownproxy, proxy unknown', 'ownproxy', { proxy: 'unknown' }, 0, 'ownproxy'],
    ['ownproxy, proxy off', 'ownproxy', { proxy: 'off' }, 0, 'ownproxy'],
    ['ownproxy, proxy failed → relay fallback', 'ownproxy', { proxy: 'failed' }, 0, 'active'],
    ['ownproxy failed ignores a clear canary', 'ownproxy', { proxy: 'failed', verdict: 'clear', streak: 9 }, 0, 'active'],
    ['ownproxy ok ignores the canary', 'ownproxy', { proxy: 'ok', verdict: 'blocked', streak: 9 }, 0, 'ownproxy'],
    // always
    ['always, blocked', 'always', {}, 0, 'active'],
    ['always ignores a clear canary', 'always', { verdict: 'clear', streak: 5 }, 0, 'active'],
    ['always ignores a failed proxy status', 'always', { proxy: 'failed' }, 0, 'active'],
    // auto and the canary
    ['auto, blocked', 'auto', { verdict: 'blocked', streak: 4 }, 0, 'active'],
    ['auto, clear ×1 (not confirmed yet)', 'auto', { verdict: 'clear', streak: 1 }, 0, 'active'],
    ['auto, clear ×2 → standby', 'auto', { verdict: 'clear', streak: 2 }, 0, 'standby'],
    ['auto, clear ×7 → standby', 'auto', { verdict: 'clear', streak: 7 }, 0, 'standby'],
    ['auto, vpn-blocked', 'auto', { verdict: 'vpn-blocked', streak: 3 }, 0, 'active'],
    ['auto, unknown', 'auto', { verdict: 'unknown', streak: 3 }, 0, 'active'],
    ['auto, clear ×2 with an expired pause → standby', 'auto', { verdict: 'clear', streak: 2 }, NOW - 1, 'standby'],
    ['auto ignores the proxy status', 'auto', { proxy: 'failed', verdict: 'clear', streak: 2 }, 0, 'standby']
  ];
  for (const [name, mode, opts, pausedUntil, expected] of rows) {
    test(`${name} → ${expected}`, () => {
      assert.equal(computeEffective(s(mode), rt(opts), pausedUntil, NOW), expected);
    });
  }
});

describe('computeEffective details', () => {
  test('now defaults to Date.now()', () => {
    assert.equal(computeEffective(s('auto'), rt(), Date.now() + 60000), 'paused');
    assert.equal(computeEffective(s('auto'), rt(), Date.now() - 60000), 'active');
    assert.equal(computeEffective(s('auto'), rt({ verdict: 'clear', streak: 2 }), 0), 'standby');
  });

  test('pure: inputs are not mutated and the result is one of the five states', () => {
    const settings = s('ownproxy');
    const runtime = rt({ proxy: 'failed' });
    const a = structuredClone(settings);
    const b = structuredClone(runtime);
    const out = computeEffective(settings, runtime, 0, NOW);
    assert.deepEqual(settings, a);
    assert.deepEqual(runtime, b);
    assert.ok(['active', 'standby', 'ownproxy', 'paused', 'off'].includes(out));
  });

  test('the pause comes from the pausedUntil argument, never from settings', () => {
    const withStray = { ...s('auto'), pausedUntil: NOW + 3600000 };
    assert.equal(computeEffective(withStray, rt(), 0, NOW), 'active');
  });
});
