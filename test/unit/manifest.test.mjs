// The manifest sources (src/manifest.*.json), read as JSON data.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../fixtures/support.mjs';

const manifest = name => JSON.parse(fs.readFileSync(path.join(ROOT, 'src', name), 'utf8'));

describe('incognito / private windows', () => {
  // Review F8: in Chromium's default "spanning" mode an extension page cannot be the top-level document of an InPrivate
  // tab (every Viewer hop ended on ERR_BLOCKED_BY_CLIENT), and tabs.create from InPrivate opened in a normal window.
  test('Chromium: the extension does not run in InPrivate/Incognito windows', () => {
    assert.equal(manifest('manifest.chromium.json').incognito, 'not_allowed');
    assert.equal(manifest('manifest.base.json').incognito, undefined, 'the shared base leaves Firefox alone');
  });

  test('Firefox: private windows stay available on opt-in (moz-extension pages load there)', () => {
    assert.equal(manifest('manifest.firefox.json').incognito, undefined);
  });
});
