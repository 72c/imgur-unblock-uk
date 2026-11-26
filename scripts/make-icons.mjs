#!/usr/bin/env node
/**
 * scripts/make-icons.mjs: renders the extension's eight PNG icons into src/icons/ (SPEC §5 M1).
 *
 *   node scripts/make-icons.mjs           write src/icons/{active,idle}-{16,32,48,128}.png
 *                                          (a file whose pixels already match is left untouched)
 *   node scripts/make-icons.mjs --check   verify the committed icons match this script pixel for pixel;
 *                                          exit 1 if any is missing, unreadable or different
 *
 * Design: a rounded square with a white glyph, an open picture frame (its top-right corner is missing)
 * and an arrow leaving the frame through that opening. Active background #2563eb, idle background
 * #9ca3af. It deliberately does not resemble imgur's logo or colours.
 *
 * No dependencies. Shapes are rasterised with 16x16 supersampling per pixel. The PNG encoder writes
 * 8-bit RGBA with per-row adaptive filtering, DEFLATE from node:zlib, and a hand-written CRC-32.
 * The geometry is defined on a 16-unit grid, so one unit is exactly 1, 2, 3 or 8 pixels and every
 * straight edge lands on a pixel boundary at all four sizes. Only the diagonal arrow shaft and the
 * rounded corners are anti-aliased.
 *
 * Exit codes: 0 ok, 1 failure (write error or --check mismatch), 2 usage error.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICON_DIR = path.join(ROOT, 'src', 'icons');

const SIZES = Object.freeze([16, 32, 48, 128]);
const VARIANTS = Object.freeze({ active: '#2563eb', idle: '#9ca3af' });
const GLYPH_COLOR = '#ffffff';
const GRID = 16;         // design units across the icon
const SUPERSAMPLE = 16;  // samples per pixel along each axis (256 per pixel)

// Geometry in design units (x to the right, y down; the icon spans 0..16 on both axes).
const BACKGROUND = Object.freeze({ type: 'roundRect', x0: 0, y0: 0, x1: 16, y1: 16, r: 3.5 });
const GLYPH = Object.freeze([
  // Open frame, outer box 2..12 x 4..14, stroke 2. The top and right sides stop halfway, leaving the
  // top-right corner open.
  { type: 'rect', x0: 2, y0: 4, x1: 4, y1: 14 },   // left side
  { type: 'rect', x0: 2, y0: 12, x1: 12, y1: 14 }, // bottom side
  { type: 'rect', x0: 2, y0: 4, x1: 7, y1: 6 },    // top side, left half
  { type: 'rect', x0: 10, y0: 9, x1: 12, y1: 14 }, // right side, bottom half
  // Arrow leaving through the opening: a two-bar head with its tip at (14, 2), and a shaft from inside
  // the frame. Its clearance from the frame's open ends is about one unit.
  { type: 'rect', x0: 9, y0: 2, x1: 14, y1: 4 },   // head, horizontal bar
  { type: 'rect', x0: 12, y0: 2, x1: 14, y1: 7 },  // head, vertical bar
  { type: 'capsule', ax: 7, ay: 9, bx: 13, by: 3, r: 1 }, // shaft, stroke 2
].map(Object.freeze));

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const USAGE = `Usage: node scripts/make-icons.mjs [--check]

Renders src/icons/{active,idle}-{16,32,48,128}.png.
  --check   compare the committed icons with what this script renders; exit 1 on any difference
  --help    show this help`;

class UsageError extends Error {}

// ---------------------------------------------------------------------------------------------------
// Rasterisation

function hexToRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Bad colour ${hex}`);
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

function inside(shape, x, y) {
  switch (shape.type) {
    case 'rect':
      return x >= shape.x0 && x < shape.x1 && y >= shape.y0 && y < shape.y1;
    case 'roundRect': {
      if (x < shape.x0 || x >= shape.x1 || y < shape.y0 || y >= shape.y1) return false;
      const r = shape.r;
      const cx = Math.min(Math.max(x, shape.x0 + r), shape.x1 - r);
      const cy = Math.min(Math.max(y, shape.y0 + r), shape.y1 - r);
      const dx = x - cx;
      const dy = y - cy;
      return dx * dx + dy * dy <= r * r;
    }
    case 'capsule': {
      const vx = shape.bx - shape.ax;
      const vy = shape.by - shape.ay;
      const t = Math.min(1, Math.max(0, ((x - shape.ax) * vx + (y - shape.ay) * vy) / (vx * vx + vy * vy)));
      const dx = x - (shape.ax + t * vx);
      const dy = y - (shape.ay + t * vy);
      return dx * dx + dy * dy <= shape.r * shape.r;
    }
    default:
      throw new Error(`Unknown shape type ${shape.type}`);
  }
}

/** Renders one icon to non-premultiplied 8-bit RGBA (row-major, top row first). */
function render(size, backgroundHex) {
  const bg = hexToRgb(backgroundHex);
  const fg = hexToRgb(GLYPH_COLOR);
  const unitsPerPixel = GRID / size;
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let inBackground = 0;
      let inGlyph = 0;
      for (let j = 0; j < SUPERSAMPLE; j++) {
        const y = (py + (j + 0.5) / SUPERSAMPLE) * unitsPerPixel;
        for (let i = 0; i < SUPERSAMPLE; i++) {
          const x = (px + (i + 0.5) / SUPERSAMPLE) * unitsPerPixel;
          if (!inside(BACKGROUND, x, y)) continue;
          inBackground++;
          for (const shape of GLYPH) {
            if (inside(shape, x, y)) { inGlyph++; break; }
          }
        }
      }
      if (inBackground === 0) continue; // fully transparent: leave (0, 0, 0, 0)
      // The glyph lies inside the background, so the colour is the background/glyph mix over the covered
      // samples, and the alpha is the background coverage (straight, not premultiplied, alpha).
      const g = inGlyph / inBackground;
      const o = (py * size + px) * 4;
      rgba[o] = Math.round(bg[0] + (fg[0] - bg[0]) * g);
      rgba[o + 1] = Math.round(bg[1] + (fg[1] - bg[1]) * g);
      rgba[o + 2] = Math.round(bg[2] + (fg[2] - bg[2]) * g);
      rgba[o + 3] = Math.round((inBackground / samples) * 255);
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------------------------------
// PNG encoding and decoding (8-bit RGBA, non-interlaced)

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309 / ITU-T V.42, as PNG requires) over the concatenation of the given byte arrays. */
function crc32(...parts) {
  let c = 0xffffffff;
  for (const bytes of parts) {
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  typeBytes.copy(head, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(typeBytes, data), 0);
  return Buffer.concat([head, data, tail]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function predictor(type, a, b, c) {
  switch (type) {
    case 0: return 0;
    case 1: return a;
    case 2: return b;
    case 3: return (a + b) >> 1;
    case 4: return paeth(a, b, c);
    default: throw new Error(`Unsupported PNG filter type ${type}`);
  }
}

/** Filters every scanline with the type (0-4) that minimises the sum of absolute signed residuals. */
function filterScanlines(rgba, width, height) {
  const bpp = 4;
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const zeroRow = new Uint8Array(stride);
  let best = new Uint8Array(stride);
  let candidate = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : zeroRow;
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type <= 4; type++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const c = i >= bpp ? prev[i - bpp] : 0;
        const v = (row[i] - predictor(type, a, prev[i], c)) & 0xff;
        candidate[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        [best, candidate] = [candidate, best];
      }
    }
    const offset = y * (stride + 1);
    out[offset] = bestType;
    out.set(best, offset + 1);
  }
  return out;
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type: RGBA
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter method: adaptive
  ihdr[12] = 0; // interlace: none
  const idat = zlib.deflateSync(filterScanlines(rgba, width, height), { level: 9, memLevel: 9 });
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Decodes a PNG produced by any encoder, as long as it is 8-bit RGBA and non-interlaced (the only
 * format these icons use). It verifies the signature and every chunk CRC. It returns
 * { width, height, rgba }, or { width, height, rgba: null, format } for any other pixel format.
 * It throws on a corrupt file.
 */
function decodePng(buf) {
  if (buf.length < PNG_SIGNATURE.length || !buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file (bad signature)');
  }
  let pos = PNG_SIGNATURE.length;
  let header = null;
  const idat = [];
  let ended = false;
  while (pos < buf.length) {
    if (pos + 12 > buf.length) throw new Error('truncated chunk header');
    const length = buf.readUInt32BE(pos);
    const typeBytes = buf.subarray(pos + 4, pos + 8);
    const type = typeBytes.toString('latin1');
    const dataEnd = pos + 8 + length;
    if (dataEnd + 4 > buf.length) throw new Error(`truncated ${type} chunk`);
    const data = buf.subarray(pos + 8, dataEnd);
    if (buf.readUInt32BE(dataEnd) !== crc32(typeBytes, data)) throw new Error(`CRC mismatch in ${type} chunk`);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('bad IHDR length');
      header = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4),
        bitDepth: data[8], colorType: data[9], interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    pos = dataEnd + 4;
  }
  if (!header) throw new Error('missing IHDR chunk');
  if (!ended) throw new Error('missing IEND chunk');
  const { width, height } = header;
  if (header.bitDepth !== 8 || header.colorType !== 6 || header.interlace !== 0) {
    return { width, height, rgba: null,
      format: `bit depth ${header.bitDepth}, colour type ${header.colorType}, interlace ${header.interlace}` };
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  if (raw.length !== (stride + 1) * height) throw new Error('image data has the wrong length');
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    if (type > 4) throw new Error(`bad filter type ${type} on row ${y}`);
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? row[i - 4] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= 4 ? prev[i - 4] : 0;
      row[i] = (src[i] + predictor(type, a, b, c)) & 0xff;
    }
  }
  return { width, height, rgba };
}

/** Compares a decoded PNG with the expected pixels. Returns null when identical, else a description. */
function pixelDifference(decoded, size, expected) {
  if (decoded.width !== size || decoded.height !== size) {
    return `is ${decoded.width}x${decoded.height}, expected ${size}x${size}`;
  }
  if (!decoded.rgba) return `has an unexpected pixel format (${decoded.format})`;
  let differing = 0;
  let first = null;
  for (let p = 0; p < size * size; p++) {
    const o = p * 4;
    if (decoded.rgba[o] !== expected[o] || decoded.rgba[o + 1] !== expected[o + 1]
      || decoded.rgba[o + 2] !== expected[o + 2] || decoded.rgba[o + 3] !== expected[o + 3]) {
      differing++;
      first ??= `${p % size},${Math.floor(p / size)}`;
    }
  }
  return differing ? `differs in ${differing} of ${size * size} pixels (first at x,y = ${first})` : null;
}

// ---------------------------------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const opts = { check: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new UsageError(`Unknown argument ${JSON.stringify(arg)}.`);
  }
  return opts;
}

const display = p => path.relative(ROOT, p).split(path.sep).join('/');

function writeAtomically(file, bytes) {
  // A dot-prefixed temporary name: scripts/build.mjs never copies hidden files into dist/.
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`make-icons: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  if (!opts.check) fs.mkdirSync(ICON_DIR, { recursive: true });
  let failures = 0;
  const tally = { created: 0, updated: 0, unchanged: 0 };
  for (const [variant, color] of Object.entries(VARIANTS)) {
    for (const size of SIZES) {
      const file = path.join(ICON_DIR, `${variant}-${size}.png`);
      const label = display(file).padEnd(24);
      const expected = render(size, color);

      let existing = null;
      try {
        existing = fs.readFileSync(file);
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.error(`${label} cannot be read (${err.code ?? err.message})`);
          failures++;
          continue;
        }
      }
      let problem = existing ? null : 'is missing';
      if (existing) {
        try {
          problem = pixelDifference(decodePng(existing), size, expected);
        } catch (err) {
          problem = `is not a valid PNG (${err.message})`;
        }
      }

      if (opts.check) {
        if (problem) {
          console.error(`${label} ${problem}`);
          failures++;
        } else {
          console.log(`${label} ok (${size}x${size}, ${existing.length} B)`);
        }
        continue;
      }

      if (!problem) {
        tally.unchanged++;
        console.log(`${label} unchanged (${size}x${size}, ${existing.length} B)`);
        continue;
      }
      const png = encodePng(size, size, expected);
      // Round-trip self-check: the bytes about to be committed must decode to exactly the rendered pixels.
      const roundTrip = pixelDifference(decodePng(png), size, expected);
      if (roundTrip) throw new Error(`internal encoder error: ${display(file)} ${roundTrip}`);
      try {
        writeAtomically(file, png);
      } catch (err) {
        console.error(`${label} cannot be written (${err.code ?? err.message})`);
        failures++;
        continue;
      }
      const action = existing ? 'updated' : 'created';
      tally[action]++;
      console.log(`${label} ${action} (${size}x${size}, ${png.length} B)`);
    }
  }

  const total = SIZES.length * Object.keys(VARIANTS).length;
  if (opts.check) {
    if (failures) {
      console.error(`\n${failures} of ${total} icons are out of date. Run "npm run icons" and commit src/icons/.`);
      return 1;
    }
    console.log(`\nAll ${total} icons match scripts/make-icons.mjs.`);
    return 0;
  }
  if (failures) {
    console.error(`\n${failures} of ${total} icons could not be written.`);
    return 1;
  }
  console.log(`\n${total} icons in ${display(ICON_DIR)}: ${tally.created} created, ${tally.updated} updated, ${tally.unchanged} unchanged.`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`make-icons: unexpected error: ${err?.stack ?? err}`);
  process.exitCode = 1;
}
