// Contract surface of src/lib/* and the two pure background modules (SPEC §3 import graph, §4.0, §4.7, §5 M2/M3):
//  - every module imports in Node 24 with no browser globals (M3 acceptance);
//  - every export named in §4.7 / §5 M2 exists with the right type;
//  - background code uses static imports only and no DOM APIs; only lib/api.js names chrome./browser.;
//  - lib/* imports only ./*.js; rules.js and breaker.js import only ../lib/*.js and never lib/api.js.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../fixtures/support.mjs';
import { installFetchStub } from '../fixtures/stubs.mjs';

// Importing every module must not touch the network either: any fetch at import time fails loudly.
const net = installFetchStub();

const kind = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : v instanceof RegExp ? 'regexp' : typeof v);

const SURFACE = {
  'src/lib/api.js': { api: 'undefined', family: 'function', viewerUrl: 'function', extOrigin: 'function' },
  'src/lib/imgur-url.js': {
    DNR_MARKER_RE: 'string', DNR_IMAGE_RE: 'string', DNR_VIDEO_RE: 'string', DNR_PAGE_RE: 'string', DNR_REQUEST_DOMAINS: 'array',
    MEDIA_HOSTS: 'array', PAGE_HOSTS: 'array', ID_RE: 'regexp', RESERVED_SINGLE: 'array', UNSUPPORTED_FIRST: 'array',
    isImgurHost: 'function', parseImgurUrl: 'function', directUrl: 'function'
  },
  'src/lib/backends.js': {
    BACKENDS: 'array', allBackends: 'function', getBackend: 'function', isEligible: 'function', chainFor: 'function',
    selectHead: 'function', nextBackend: 'function', buildBackendUrl: 'function', dnrSubstitution: 'function',
    fixupRegexFor: 'function', backendForUrl: 'function', wouldBeDnrSafe: 'function'
  },
  'src/lib/signatures.js': {
    SIG: 'object', RIMGO_TITLES: 'object', CHALLENGE_MARKERS: 'array', SHUTDOWN_MARKER: 'string', classifyDims: 'function',
    isPlaceholderResponse: 'function', classifyMediaResponse: 'function', classifyCanary: 'function', classifyRimgoHome: 'function'
  },
  'src/lib/settings.js': {
    SETTINGS_VERSION: 'number', DEFAULT_SETTINGS: 'object', migrate: 'function', validateSettings: 'function', getSettings: 'function',
    saveSettings: 'function', onSettingsChanged: 'function', getPause: 'function', setPause: 'function', onPauseChanged: 'function',
    validateRelayTemplate: 'function', validateProxyConfig: 'function', normalizeSite: 'function', isSiteDisabled: 'function',
    effectiveSiteKey: 'function'
  },
  'src/lib/metadata.js': {
    ORACLE_URL: 'function', ALBUM_LISTING_URL: 'function', parseGifvHtml: 'function', fetchMediaInfo: 'function',
    parseImgupAlbumHtml: 'function', fetchAlbumItems: 'function'
  },
  'src/lib/rimgo.js': {
    RIMGO_LIST_URL: 'string', SAFE_PATH_RE: 'regexp', rimgoPaths: 'function', forwardUrl: 'function', loadBundledInstances: 'function',
    listInstances: 'function', checkInstance: 'function', pickInstance: 'function', refreshRemoteList: 'function', reportRimgo: 'function'
  },
  'src/lib/net.js': {
    isImgurUrl: 'function', addMarker: 'function', fetchWithTimeout: 'function', internalFetch: 'function', bytesToBase64: 'function', sha256Hex: 'function'
  },
  'src/lib/messages.js': { MSG: 'object', EMBED_SIZE: 'string', send: 'function' },
  'src/lib/diag.js': { diag: 'function', readDiag: 'function', clearDiag: 'function' },
  'src/lib/secrets.js': { loadRememberedCreds: 'function', saveRememberedCreds: 'function', clearRememberedCreds: 'function' },
  'src/background/rules.js': { computeEffective: 'function', buildRules: 'function' },
  'src/background/breaker.js': { BREAKER: 'object', breakerState: 'function', applyOutcome: 'function', outcomeFor: 'function', breakersView: 'function' }
};

describe('importable in Node with no browser globals', () => {
  test('premise: no extension or DOM globals in this process', () => {
    for (const g of ['chrome', 'browser', 'document', 'window', 'indexedDB', 'localStorage', 'DOMParser', 'XMLHttpRequest', 'Image']) {
      assert.equal(typeof globalThis[g], 'undefined', g);
    }
  });

  for (const [file, exportsSpec] of Object.entries(SURFACE)) {
    test(`${file} imports and exports the contract surface`, async () => {
      const m = await import(pathToFileURL(path.join(ROOT, file)).href);
      for (const [name, expected] of Object.entries(exportsSpec)) {
        assert.ok(name in m, `${file} does not export ${name}`);
        assert.equal(kind(m[name]), expected, `${file}: ${name} is ${kind(m[name])}, expected ${expected}`);
      }
    });
  }

  test('no module made a network request while being imported', () => {
    assert.deepEqual(net.calls.map(c => c.url), []);
  });

  test('the bundled rimgo list is plain JSON', () => {
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/data/rimgo-instances.json'), 'utf8'));
    assert.ok(Array.isArray(list) && list.length > 0);
  });
});

/** Source text without comments and string/template literals (for conservative pattern scans). */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
}

/** Static import specifiers (`import … from 'x'`, `import 'x'`, `export … from 'x'`). */
function importSpecifiers(src) {
  const out = [];
  const re = /^\s*(?:import|export)\b[^'"`;]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;
  for (const m of src.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(re)) out.push(m[1] ?? m[2]);
  return out;
}

describe('the scanner itself', () => {
  test('codeOnly keeps code, drops comments and strings; importSpecifiers finds static imports', () => {
    assert.ok(/\bimport\s*\(/.test(codeOnly("const m = await import('./x.js');")));
    assert.ok(!/\bimport\s*\(/.test(codeOnly('// a comment about import(x)\nconst a = 1;')));
    assert.ok(/\bdocument\s*\./.test(codeOnly('const d = document.createElement("a");')));
    assert.ok(!/\bwindow\s*\./.test(codeOnly("const re = /window\\.image_size/; const s = 'window.x'; /* window.y */")));
    assert.ok(codeOnly("const u = 'https://x.example/a'; const b = 2;").includes('const b = 2'), 'a URL in a string is not a comment');
    assert.deepEqual(importSpecifiers("import { a } from './a.js';\nimport './b.js';\nexport { c } from \"./c.js\";\nimport {\n  d,\n  e\n} from '../lib/d.js';"),
      ['./a.js', './b.js', './c.js', '../lib/d.js']);
  });
});

describe('background-code constraints (§4.0) and the import graph (§3)', () => {
  const libDir = path.join(ROOT, 'src', 'lib');
  const libFiles = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter(f => f.endsWith('.js')).map(f => `src/lib/${f}`) : [];
  const bgFiles = ['src/background/rules.js', 'src/background/breaker.js'].filter(f => fs.existsSync(path.join(ROOT, f)));
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

  test('all eleven lib modules exist', () => {
    for (const f of Object.keys(SURFACE).filter(f => f.startsWith('src/lib/'))) assert.ok(libFiles.includes(f), `${f} is missing`);
  });

  test('no dynamic import() and no JSON import attributes', () => {
    for (const f of [...libFiles, ...bgFiles]) {
      const code = codeOnly(read(f));
      assert.ok(!/\bimport\s*\(/.test(code), `${f} uses import(), which a Chromium service worker does not support`);
      assert.ok(!/\b(?:with|assert)\s*\{\s*type\s*:/.test(read(f)), `${f} uses import attributes`);
    }
  });

  test('no DOM-only APIs (document, window, DOMParser, XMLHttpRequest, localStorage, Image)', () => {
    const patterns = [/\bdocument\s*\./, /\bwindow\s*\./, /\bDOMParser\b/, /\bXMLHttpRequest\b/, /\blocalStorage\b/, /\bnew\s+Image\s*\(/];
    for (const f of [...libFiles, ...bgFiles]) {
      const code = codeOnly(read(f));
      for (const p of patterns) assert.ok(!p.test(code), `${f} uses ${p} (not available in the Chromium service worker)`);
    }
  });

  test('only lib/api.js names the chrome./browser. namespaces', () => {
    const p = /\b(?:chrome|browser)\s*\.\s*(?:runtime|storage|declarativeNetRequest|tabs|alarms|permissions|proxy|webRequest|action|i18n|scripting)\b/;
    for (const f of [...libFiles, ...bgFiles].filter(f => f !== 'src/lib/api.js')) {
      assert.ok(!p.test(codeOnly(read(f))), `${f} references chrome./browser. directly; use lib/api.js`);
    }
  });

  test('lib/* imports only ./*.js', () => {
    for (const f of libFiles) {
      for (const s of importSpecifiers(read(f))) assert.match(s, /^\.\/[\w.-]+\.js$/, `${f} imports ${s}`);
    }
  });

  test('rules.js and breaker.js import only ../lib/*.js, and never lib/api.js', () => {
    for (const f of bgFiles) {
      for (const s of importSpecifiers(read(f))) {
        assert.match(s, /^\.\.\/lib\/[\w.-]+\.js$/, `${f} imports ${s}`);
        assert.notEqual(s, '../lib/api.js', `${f} must not import lib/api.js (pure module)`);
      }
    }
  });
});
