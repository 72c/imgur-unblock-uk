#!/usr/bin/env node
// Live capture of the unit-test fixtures (SPEC §5 M7 "Fixtures").
//
// Usage (from the project root):
//   node test/fixtures/capture.mjs                 capture every default target
//   node test/fixtures/capture.mjs --missing       capture only targets whose file is not on disk yet
//   node test/fixtures/capture.mjs --only=a,b      capture only the named files (also the opt-in mirror pages)
//   node test/fixtures/capture.mjs --list          print the targets and exit (no network)
//   node test/fixtures/capture.mjs --out=DIR       write into DIR instead of test/fixtures (e.g. to diff a fresh capture)
//
// Rules (SPEC §1.2, §9): plain GET, `Accept: */*`, no cookies, no User-Agent override, one request at a
// time with a pause between them, no retries. The rimgo home pages are volunteer mirrors, so they are
// opt-in only (`--only=rimgo-opnxng.html`) and never part of the default set.
//
// `placeholder.png` can only be captured from a geoblocked (UK) IP: elsewhere imgur serves the real JPEG,
// and the size/sha256 check below rejects it instead of writing a wrong fixture.
//
// Every response is validated before it is written; a file is written atomically (`.part` + rename) and
// only when its checks pass. The exit code is 1 if any selected target failed.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------------------------------------
// Contract constants. The src/lib exports are preferred (so a capture reflects what the extension
// really requests); the literal copies below are SPEC §4.6/§4.7.4/§4.7.6/§4.7.7 and are used only when
// src/lib cannot be imported (for example before M3 has landed). Any disagreement is printed.
// ---------------------------------------------------------------------------------------------
const SPEC = {
  ALBUM_LISTING_URL: (hint, id) =>
    `https://imgup.uk/proxy/?url=${encodeURIComponent(`https://imgur.com/${hint === 'a' ? 'a' : 'gallery'}/${id}`)}`,
  RIMGO_LIST_URL: 'https://rimgo.codeberg.page/api.json',
  DDG_TEMPLATE: 'https://proxy.duckduckgo.com/iu/?u={url}',
  SIG: {
    PLACEHOLDER: { w: 336, h: 478, bytes: 34641, mime: 'image/png',
      sha256: 'faa24ec881e6040655c187a681d6dc496eb8aa41e1bd0652a180b3a40b457187' },
    REMOVED: { w: 161, h: 81, bytes: 503, mime: 'image/png',
      sha256: '9b5936f4006146e4e1e9025b474c02863c0b5614132ad40db4b925a10e8bfbb9' },
    DDG_ERROR: { status: 400, mime: 'image/svg+xml', bytes: 1913, w: 260, h: 180 }
  }
};

async function tryImport(rel) {
  try {
    return await import(pathToFileURL(path.join(ROOT, rel)).href);
  } catch (e) {
    return { __error: e };
  }
}

async function loadConstants() {
  const notes = [];
  const out = { ...SPEC, SIG: { ...SPEC.SIG } };
  const [meta, rimgo, sigs, backends] = await Promise.all([
    tryImport('src/lib/metadata.js'), tryImport('src/lib/rimgo.js'),
    tryImport('src/lib/signatures.js'), tryImport('src/lib/backends.js')
  ]);

  if (typeof meta.ALBUM_LISTING_URL === 'function') {
    const a = meta.ALBUM_LISTING_URL('a', '0gqRnTf');
    const g = meta.ALBUM_LISTING_URL('gallery', 'GlHuw');
    if (a !== SPEC.ALBUM_LISTING_URL('a', '0gqRnTf') || g !== SPEC.ALBUM_LISTING_URL('gallery', 'GlHuw')) {
      notes.push(`WARNING src ALBUM_LISTING_URL differs from SPEC §4.7.6 (${a}); using the src export`);
    }
    out.ALBUM_LISTING_URL = meta.ALBUM_LISTING_URL;
  } else {
    notes.push('src/lib/metadata.js not importable; using the SPEC copy of ALBUM_LISTING_URL');
  }

  if (typeof rimgo.RIMGO_LIST_URL === 'string') {
    if (rimgo.RIMGO_LIST_URL !== SPEC.RIMGO_LIST_URL) notes.push(`WARNING src RIMGO_LIST_URL differs from SPEC: ${rimgo.RIMGO_LIST_URL}`);
    out.RIMGO_LIST_URL = rimgo.RIMGO_LIST_URL;
  } else {
    notes.push('src/lib/rimgo.js not importable; using the SPEC copy of RIMGO_LIST_URL');
  }

  if (sigs.SIG && sigs.SIG.PLACEHOLDER && sigs.SIG.REMOVED && sigs.SIG.DDG_ERROR) {
    for (const k of ['PLACEHOLDER', 'REMOVED', 'DDG_ERROR']) {
      if (JSON.stringify(sigs.SIG[k]) !== JSON.stringify(SPEC.SIG[k])) {
        notes.push(`WARNING src SIG.${k} differs from SPEC §4.7.4; validating against the SPEC values`);
      }
    }
  } else {
    notes.push('src/lib/signatures.js not importable; validating against the SPEC copy of SIG');
  }

  const ddg = Array.isArray(backends.BACKENDS) ? backends.BACKENDS.find(b => b && b.id === 'ddg-proxy') : null;
  if (ddg && typeof ddg.template === 'string') {
    if (ddg.template !== SPEC.DDG_TEMPLATE) notes.push(`WARNING src ddg-proxy template differs from SPEC: ${ddg.template}`);
    out.DDG_TEMPLATE = ddg.template;
  } else {
    notes.push('src/lib/backends.js not importable; using the SPEC copy of the ddg-proxy template');
  }
  return { constants: out, notes };
}

// ---------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const mimeOf = res => (res.headers.get('content-type') || '').toLowerCase();

function pngDims(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || !sig.every((b, i) => buf[i] === b) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

function checkSignatureFile(sig, { status }, hint) {
  return (res, buf) => {
    expect(res.status === status, `status ${res.status}, expected ${status}${hint ? ` (${hint})` : ''}`);
    expect(mimeOf(res).startsWith(sig.mime), `content-type "${mimeOf(res)}", expected ${sig.mime}${hint ? ` (${hint})` : ''}`);
    expect(buf.length === sig.bytes, `${buf.length} B, expected ${sig.bytes} B${hint ? ` (${hint})` : ''}`);
    if (sig.sha256) expect(sha256(buf) === sig.sha256, `sha256 ${sha256(buf)} does not match SIG (${sig.sha256})`);
    if (sig.mime === 'image/png') {
      const d = pngDims(buf);
      expect(d && d.w === sig.w && d.h === sig.h, `PNG is ${d ? `${d.w}x${d.h}` : 'unreadable'}, expected ${sig.w}x${sig.h}`);
    }
  };
}

const checkGifv = id => (res, buf) => {
  expect(res.status === 200, `status ${res.status}, expected 200 (a 3xx means "${id}" is an album or dead id)`);
  expect(mimeOf(res).startsWith('text/html'), `content-type "${mimeOf(res)}", expected text/html`);
  const html = buf.toString('utf8');
  expect(/window\.image_size\s*=\s*'\d+'/.test(html), 'no window.image_size in the page (format changed?)');
  expect(/<title>[^<]*<\/title>/.test(html), 'no <title> in the page');
};

const checkImgup = () => (res, buf) => {
  expect(res.status === 200, `status ${res.status}, expected 200`);
  expect(mimeOf(res).startsWith('text/html'), `content-type "${mimeOf(res)}", expected text/html`);
  expect(/i\.imgur\.com%2F[A-Za-z0-9]{5,8}\.[a-z0-9]{3,4}/.test(buf.toString('utf8')),
    'no encoded i.imgur.com item links (imgup format changed?)');
};

const checkRimgoList = () => (res, buf) => {
  expect(res.status === 200, `status ${res.status}, expected 200`);
  let j;
  try { j = JSON.parse(buf.toString('utf8')); } catch (e) { throw new Error(`not JSON: ${e.message}`); }
  expect(j && Array.isArray(j.clearnet) && j.clearnet.length > 0, 'no non-empty "clearnet" array');
};

const checkRimgoHome = ({ status, title }) => (res, buf) => {
  expect(res.status === status, `status ${res.status}, expected ${status}`);
  if (title) expect(buf.toString('utf8').includes(`<title>${title}</title>`), `no <title>${title}</title>`);
};

// ---------------------------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------------------------
function targets(C) {
  const T = [];
  // .gifv oracle pages (§4.7.6). `?ibx=1` is the marker every internal imgur fetch carries (§4.0).
  for (const id of ['z4d4kWk', '1VkpwcL', 'X4HOGfd', '0XP5I4z', 'GlHuw', 'ymFAV']) {
    T.push({ name: `gifv-${id}.html`, url: `https://i.imgur.com/${id}.gifv?ibx=1`, check: checkGifv(id) });
  }
  // imgup album listings via ALBUM_LISTING_URL (§4.6, §4.7.6)
  for (const [hint, id] of [['a', '0gqRnTf'], ['gallery', '1LklDUr'], ['gallery', '0XP5I4z'], ['gallery', 'GlHuw'],
    ['a', 'GlHuw'], ['a', 'zzzzzzz'], ['gallery', 'ymFAV']]) {
    T.push({ name: `imgup-${hint}-${id}.html`, url: C.ALBUM_LISTING_URL(hint, id), check: checkImgup() });
  }
  T.push({ name: 'rimgo-api.json', url: C.RIMGO_LIST_URL, check: checkRimgoList() });
  // Signature bodies (§4.7.4, §7.1)
  T.push({ name: 'placeholder.png', url: 'https://i.imgur.com/z4d4kWk.jpg',
    check: checkSignatureFile(SPEC.SIG.PLACEHOLDER, { status: 200 }, 'only a geoblocked UK IP receives the placeholder') });
  T.push({ name: 'removed.png', url: C.DDG_TEMPLATE.replace('{url}', 'https://i.imgur.com/zzzzzzz.jpg'),
    check: checkSignatureFile(SPEC.SIG.REMOVED, { status: 200 }) });
  T.push({ name: 'ddg-400.svg', url: C.DDG_TEMPLATE.replace('{url}', 'https://i.imgur.com/1VkpwcL.mp4'),
    check: checkSignatureFile(SPEC.SIG.DDG_ERROR, { status: SPEC.SIG.DDG_ERROR.status }) });
  // rimgo home pages (§4.8 classifyRimgoHome cases). Volunteer servers: opt-in only.
  T.push({ name: 'rimgo-opnxng.html', url: 'https://r.opnxng.com/', optIn: true, check: checkRimgoHome({ status: 200, title: 'rimgo' }) });
  T.push({ name: 'rimgo-artemis.html', url: 'https://imgur.artemislena.eu/', optIn: true, check: checkRimgoHome({ status: 200, title: 'rimgo' }) });
  T.push({ name: 'rimgo-darkness.html', url: 'https://rimgo.darkness.services/', optIn: true, check: checkRimgoHome({ status: 404 }) });
  return T;
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const a = { missing: false, list: false, only: null, out: HERE, gapMs: 400, timeoutMs: 20000 };
  for (const arg of argv) {
    if (arg === '--missing') a.missing = true;
    else if (arg === '--list' || arg === '--dry-run') a.list = true;
    else if (arg.startsWith('--only=')) a.only = arg.slice(7).split(',').map(s => s.trim()).filter(Boolean);
    else if (arg.startsWith('--out=')) a.out = path.resolve(arg.slice(6));
    else if (arg === '--help' || arg === '-h') a.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return a;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function capture(t, args) {
  const res = await fetch(t.url, {
    method: 'GET',
    headers: { Accept: '*/*' },
    redirect: 'follow',
    credentials: 'omit',
    signal: AbortSignal.timeout(args.timeoutMs)
  });
  const buf = Buffer.from(await res.arrayBuffer());
  t.check(res, buf);
  fs.mkdirSync(args.out, { recursive: true });
  const dest = path.join(args.out, t.name);
  const part = `${dest}.part`;
  fs.writeFileSync(part, buf);
  fs.renameSync(part, dest);
  return { status: res.status, bytes: buf.length, sha: sha256(buf), mime: mimeOf(res) };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (args.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).join('\n'));
    return;
  }
  const { constants, notes } = await loadConstants();
  for (const n of notes) console.log(`note: ${n}`);

  const all = targets(constants);
  if (args.only) {
    const unknown = args.only.filter(n => !all.some(t => t.name === n));
    if (unknown.length) {
      console.error(`unknown target(s): ${unknown.join(', ')}\nknown: ${all.map(t => t.name).join(', ')}`);
      process.exit(2);
    }
  }
  const selected = all.filter(t => {
    if (args.only) return args.only.includes(t.name);
    if (t.optIn) return false;
    if (args.missing) return !fs.existsSync(path.join(args.out, t.name));
    return true;
  });

  if (args.list) {
    for (const t of all) {
      const onDisk = fs.existsSync(path.join(args.out, t.name));
      const mark = selected.includes(t) ? 'fetch' : 'skip ';
      console.log(`${mark}  ${onDisk ? 'present' : 'missing'}  ${t.name.padEnd(28)} ${t.url}${t.optIn ? '  (opt-in)' : ''}`);
    }
    return;
  }
  if (!selected.length) {
    console.log('nothing to capture');
    return;
  }

  let failed = 0;
  for (const [i, t] of selected.entries()) {
    if (i) await sleep(args.gapMs);
    try {
      const r = await capture(t, args);
      console.log(`ok    ${t.name.padEnd(28)} ${r.status} ${String(r.bytes).padStart(7)} B  sha256 ${r.sha.slice(0, 16)}  ${r.mime}`);
    } catch (e) {
      failed++;
      const msg = e && e.name === 'TimeoutError' ? `timeout after ${args.timeoutMs} ms` : (e && e.message) || String(e);
      console.log(`FAIL  ${t.name.padEnd(28)} ${msg}  <${t.url}>`);
    }
  }
  console.log(`${selected.length - failed}/${selected.length} captured into ${path.relative(ROOT, args.out) || '.'}`);
  if (failed) process.exitCode = 1;
}

await main();
