// Integrity of the captured fixtures (test/fixtures/*) and of capture.mjs, independent of src/.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFixture, readFixtureText, fixturePath, sha256Hex, pngSize, ROOT } from '../fixtures/support.mjs';

const GIFV = ['z4d4kWk', '1VkpwcL', 'X4HOGfd', '0XP5I4z', 'GlHuw'];
const IMGUP = [['a', '0gqRnTf', 5], ['gallery', '1LklDUr', 7], ['gallery', '0XP5I4z', 2], ['gallery', 'GlHuw', 18], ['a', 'zzzzzzz', 1]];
const encodedItems = html => [...html.matchAll(/i\.imgur\.com%2F([A-Za-z0-9]{5,8})\.([a-z0-9]{3,4})/g)].map(m => m[1]);

describe('required fixtures (§5 M7)', () => {
  for (const id of GIFV) {
    test(`gifv-${id}.html is an oracle page`, () => {
      const html = readFixtureText(`gifv-${id}.html`);
      assert.match(html, /window\.image_size\s*=\s*'\d+'/);
      assert.match(html, /window\.image_width\s*=\s*'\d+'/);
      assert.match(html, /window\.image_height\s*=\s*'\d+'/);
      assert.match(html, /<title>[^<]*<\/title>/);
    });
  }

  test('oracle pages carry the markers §4.7.6 relies on', () => {
    const has = (id, re) => re.test(readFixtureText(`gifv-${id}.html`));
    assert.ok(!has('z4d4kWk', /var\s+videoItem\s*=/), 'z4d4kWk is a still');
    assert.ok(has('z4d4kWk', /<img src="\/\/i\.imgur\.com\/z4d4kWk\.jpg"/));
    for (const id of ['1VkpwcL', 'X4HOGfd', '0XP5I4z', 'GlHuw']) assert.ok(has(id, /var\s+videoItem\s*=/), `${id} has videoItem`);
    assert.ok(has('1VkpwcL', /<meta property="og:video"/), '1VkpwcL is a native video');
    for (const id of ['X4HOGfd', '0XP5I4z', 'GlHuw']) assert.ok(!has(id, /<meta property="og:video"/), `${id} is GIF-origin`);
  });

  for (const [hint, id, count] of IMGUP) {
    test(`imgup-${hint}-${id}.html lists ${count} encoded item link(s)`, () => {
      assert.equal(encodedItems(readFixtureText(`imgup-${hint}-${id}.html`)).length, count);
    });
  }

  test('rimgo-api.json has the api.json shape', () => {
    const j = JSON.parse(readFixtureText('rimgo-api.json'));
    assert.ok(Array.isArray(j.clearnet) && j.clearnet.length > 0);
    for (const e of j.clearnet) for (const k of ['domain', 'url', 'country', 'provider', 'note']) assert.ok(k in e, `${e.domain} lacks ${k}`);
  });

  test('placeholder.png: 34641 B, 336×478, SIG sha256', () => {
    const b = readFixture('placeholder.png');
    assert.equal(b.length, 34641);
    assert.deepEqual(pngSize(b), { w: 336, h: 478 });
    assert.equal(sha256Hex(b), 'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187');
  });

  test('removed.png: 503 B, 161×81, SIG sha256', () => {
    const b = readFixture('removed.png');
    assert.equal(b.length, 503);
    assert.deepEqual(pngSize(b), { w: 161, h: 81 });
    assert.equal(sha256Hex(b), '9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9');
  });

  test('ddg-400.svg: 1913 B SVG, 260×180', () => {
    const b = readFixture('ddg-400.svg');
    assert.equal(b.length, 1913);
    assert.match(b.toString('utf8'), /^<svg width="260" height="180"/);
  });
});

describe('capture.mjs', () => {
  const run = args => spawnSync(process.execPath, [fixturePath('capture.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });

  test('--list runs offline and names every target', () => {
    const r = run(['--list']);
    assert.equal(r.status, 0, r.stderr);
    for (const name of [...GIFV.map(id => `gifv-${id}.html`), ...IMGUP.map(([h, id]) => `imgup-${h}-${id}.html`),
      'rimgo-api.json', 'placeholder.png', 'removed.png', 'ddg-400.svg']) {
      assert.ok(r.stdout.includes(name), `${name} not listed`);
    }
    assert.match(r.stdout, /rimgo-opnxng\.html.*\(opt-in\)/, 'volunteer mirror pages are opt-in');
  });

  test('--missing --list selects nothing when every default fixture is present', () => {
    const r = run(['--missing', '--list']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!/^fetch\s/m.test(r.stdout), r.stdout);
  });

  test('unknown arguments and unknown targets exit 2 without any request', () => {
    assert.equal(run(['--bogus']).status, 2);
    assert.equal(run(['--only=nope.html']).status, 2);
  });
});
