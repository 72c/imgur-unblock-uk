// src/ui/tokens.css and the page stylesheets, read as text (CSS is data, never executed): WCAG 2.2 contrast of the token
// pairs the pages actually use (review F22), and keyboard focus that stays visible (review F23).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../fixtures/support.mjs';

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');
const TOKENS = stripComments(read('src/ui/tokens.css'));

/** { name: '#rrggbb' } of the --ibx-* colour declarations in one block of tokens.css. */
function colours(block) {
  const out = {};
  for (const m of block.matchAll(/--ibx-([a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}

const darkStart = TOKENS.indexOf('@media (prefers-color-scheme: dark)');
const LIGHT = colours(TOKENS.slice(0, darkStart));
const DARK = { ...LIGHT, ...colours(TOKENS.slice(darkStart)) };

const channel = c => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const luminance = hex => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

describe('tokens.css contrast (WCAG 2.2)', () => {
  test('premise: both themes define every token checked here', () => {
    for (const t of [LIGHT, DARK]) {
      for (const k of ['bg', 'card', 'fg', 'accent', 'ok', 'warn', 'bad', 'subtle', 'input', 'input-border', 'track',
        'accent-soft', 'ok-soft', 'warn-soft', 'bad-soft', 'focus']) {
        assert.match(t[k] ?? '', /^#[0-9a-f]{6}$/, `--ibx-${k}`);
      }
    }
    assert.deepEqual([LIGHT.ok, LIGHT.warn, LIGHT.bad], ['#15803d', '#b45309', '#b91c1c'], 'the SPEC §5 M6 light status colours');
  });

  for (const [theme, t] of [['light', LIGHT], ['dark', DARK]]) {
    test(`${theme}: small text on the tinted fills is at least 4.5:1 (1.4.3)`, () => {
      // tags, the Options TOC, the popup reload strip and item labels, onboarding step numbers, the proxy grant row
      for (const [fg, bg] of [['accent', 'accent-soft'], ['ok', 'ok-soft'], ['warn', 'warn-soft'], ['bad', 'bad-soft'],
        ['ok', 'accent-soft'], ['warn', 'accent-soft'], ['bad', 'accent-soft'], ['fg', 'accent-soft'], ['accent', 'card']]) {
        const r = contrast(t[fg], t[bg]);
        assert.ok(r >= 4.5, `--ibx-${fg} ${t[fg]} on --ibx-${bg} ${t[bg]} is ${r.toFixed(2)}:1`);
      }
    });

    test(`${theme}: an off switch and the text-field borders are at least 3:1 against what surrounds them (1.4.11)`, () => {
      for (const [a, b] of [['track', 'card'], ['track', 'bg'], ['input-border', 'input'], ['input-border', 'card'], ['input-border', 'bg']]) {
        const r = contrast(t[a], t[b]);
        assert.ok(r >= 3, `--ibx-${a} ${t[a]} against --ibx-${b} ${t[b]} is ${r.toFixed(2)}:1`);
      }
      const thumb = contrast('#ffffff', t.track);
      assert.ok(thumb >= 3, `the white switch thumb on --ibx-track ${t.track} is ${thumb.toFixed(2)}:1`);
    });

    test(`${theme}: the focus ring is at least 3:1 on cards and on a hovered menu item`, () => {
      for (const b of ['card', 'subtle', 'bg']) {
        const r = contrast(t.focus, t[b]);
        assert.ok(r >= 3, `--ibx-focus ${t.focus} on --ibx-${b} ${t[b]} is ${r.toFixed(2)}:1`);
      }
    });
  }
});

describe('keyboard focus stays visible (2.4.7)', () => {
  const sheets = ['src/pages/popup.css', 'src/pages/options.css', 'src/pages/onboarding.css', 'src/pages/viewer.css'];
  test('no :focus-visible rule removes the outline', () => {
    for (const f of sheets) {
      const css = stripComments(read(f));
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = m[1].trim();
        if (!selector.includes(':focus-visible')) continue;
        assert.ok(!/(?:^|;)\s*outline\s*:\s*(?:none|0)\s*(?:;|$)/.test(m[2].trim()), `${f}: "${selector}" removes the focus outline`);
      }
    }
  });

  test('the menu items the arrow keys move through draw an outline when focused', () => {
    for (const [f, sel] of [['src/pages/popup.css', '.menu-item:focus-visible'], ['src/pages/viewer.css', '.v-menu-item:focus-visible']]) {
      const css = stripComments(read(f));
      const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(m => m[1].split(',').map(s => s.trim()).includes(sel));
      assert.ok(rule, `${f}: no rule for ${sel}`);
      assert.match(rule[2], /outline\s*:\s*2px solid/, `${f}: ${sel} has no visible outline`);
    }
  });
});
