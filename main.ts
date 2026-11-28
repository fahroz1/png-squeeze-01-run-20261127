// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Strategy, per image:
//   1. Decode the input PNG to raw RGBA (own decoder: inflate + unfilter).
//   2. Analyse the pixels: how many distinct colours (<=256 -> palette),
//      whether every pixel is grey, whether every pixel is opaque, and
//      whether a single fully-transparent colour can be keyed with tRNS
//      instead of an alpha channel.
//   3. Screen candidate encodings (colour type + palette order + per-row
//      filter choice) by compressing the filtered bytes with zlib level 6
//      and keeping the smallest, PLTE/tRNS overhead included.
//   4. Refine the winning form with per-row brute-force filter selection:
//      each row tries all five filters and keeps the one whose zlib level 4
//      stream (seeded with the previous 32 KiB as dictionary) is smallest.
//   5. Write the winner with zlib level 9, trying the default and the
//      filtered strategy, and emit only IHDR / PLTE / tRNS / IDAT / IEND.
//
// Everything is deterministic: fixed work per image, no clock, no random
// input, no environment-dependent branching, so two runs write identical
// bytes. Only Node built-ins are used; nothing is installed at run time.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const resolveHere = (p) => (p.startsWith('/') ? p : resolve(SCRIPT_DIR, p));
const INPUT_DIR = resolveHere(process.env.MAKEFUN_INPUT_DIR ?? '/input');
const OUTPUT_DIR = resolveHere(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and chunk writing
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, from, to) {
  let c = -1;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunkBytes('IHDR', ihdr)];
  if (plte !== null) parts.push(chunkBytes('PLTE', plte));
  if (trns !== null) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const type = raw[src++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : out.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[src++];
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev === null ? 0 : prev[x];
      const upLeft = prev === null || x < bpp ? 0 : prev[x - bpp];
      if (type === 0) row[x] = v;
      else if (type === 1) row[x] = (v + left) & 0xff;
      else if (type === 2) row[x] = (v + up) & 0xff;
      else if (type === 3) row[x] = (v + ((left + up) >> 1)) & 0xff;
      else if (type === 4) row[x] = (v + paeth(left, up, upLeft)) & 0xff;
      else throw new Error(`bad filter type ${type}`);
    }
  }
  return out;
}

function decodePngToRgba(file) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= file.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(
      file[at + 4], file[at + 5], file[at + 6], file[at + 7],
    );
    const data = file.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    z.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(z);
  const bpp = CHANNELS[colourType];
  const samples = unfilter(raw, width, height, bpp);
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0, s = 0, d = 0; i < n; i++, d += 4) {
    if (colourType === 6) {
      rgba[d] = samples[s++];
      rgba[d + 1] = samples[s++];
      rgba[d + 2] = samples[s++];
      rgba[d + 3] = samples[s++];
    } else if (colourType === 2) {
      rgba[d] = samples[s++];
      rgba[d + 1] = samples[s++];
      rgba[d + 2] = samples[s++];
      rgba[d + 3] = 255;
    } else if (colourType === 0) {
      const g = samples[s++];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    } else if (colourType === 4) {
      const g = samples[s++];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s++];
    } else {
      // palette: PLTE gives RGB, tRNS (if present) gives alpha per entry.
      const idx = samples[s++];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Pixel analysis
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size >= 256) tooMany = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  const colours = tooMany
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        r: word & 0xff,
        g: (word >>> 8) & 0xff,
        b: (word >>> 16) & 0xff,
        a: (word >>> 24) & 0xff,
        word,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key with tRNS: every
// non-opaque pixel is exactly that value at alpha 0, and no opaque pixel
// shares its colour. Returns the key value or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// PNG row filters
// ---------------------------------------------------------------------------

function filterInto(type, cur, prev, bpp, out) {
  const stride = cur.length;
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev === null ? 0 : prev[x];
    const upLeft = prev === null || x < bpp ? 0 : prev[x - bpp];
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

// Sum of signed byte values: the PNG spec's minimum-sum-of-absolute-values
// heuristic, used to pick a filter cheaply.
function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : v - 256;
  }
  return Math.abs(sum);
}

// Count of distinct adjacent byte pairs: a cheap proxy for how well the
// row will compress (few distinct pairs -> repetitive -> small deflate).
function distinctPairs(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filter every row of `samples` (height rows of width*bpp) by `choice`:
// a fixed filter 0..4, or 'minsum' / 'pairs' (per-row heuristic), or
// 'brute' (per-row: compress each filtered row with zlib level 4 seeded
// with the previous 32 KiB of filtered output as dictionary, keep smallest).
function filterAll(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterInto(t, cur, prev, bpp, trials[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trials[t]);
      } else if (choice === 'pairs') {
        cost = distinctPairs(trials[t], seen, ++stamp);
      } else {
        // brute: weigh the row after the context already written.
        const before = raw.subarray(Math.max(0, at - 32768), at);
        const probe = new Uint8Array(stride + 1);
        probe[0] = t;
        probe.set(trials[t], 1);
        cost = deflateSync(probe, {
          level: 4,
          memLevel: 9,
          dictionary: before.length === 0 ? undefined : before,
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Candidate encodings (forms)
// ---------------------------------------------------------------------------

function luminance(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// Order palette entries: transparent ones first (by alpha), then by the
// requested order. Transparent-first keeps tRNS short.
function orderPalette(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    if (order === 'first') return 0; // stable sort keeps first-seen order
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const indices = new Uint8Array(rgba.length >>> 2);
  for (let i = 0; i < indices.length; i++) indices[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Per-image compression
// ---------------------------------------------------------------------------

function compressImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const candidates = []; // {form, choice}

  if (colours !== null) {
    candidates.push({ form: paletteForm(rgba, colours, 'count'), choice: 0 });
    candidates.push({ form: paletteForm(rgba, colours, 'first'), choice: 0 });
    const lum = paletteForm(rgba, colours, 'luminance');
    for (const choice of [0, 'minsum', 'pairs']) candidates.push({ form: lum, choice });
  }
  if (colours === null || grey) {
    const key = opaque ? null : transparentKey(rgba, grey);
    let ct;
    let trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Uint8Array.of(0, key);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    const form = { colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns };
    for (const choice of [0, 1, 2, 3, 4, 'minsum', 'pairs']) {
      candidates.push({ form, choice });
    }
  }

  // Screen: filter + zlib level 6, smallest total file cost wins.
  let best = null;
  for (const cand of candidates) {
    const data = filterAll(cand.form.samples, width, height, cand.form.bpp, cand.choice);
    const z = deflateSync(data, SCREEN);
    const bytes = z.length + chunkOverhead(cand.form) + 8 + 25 + 12; // sig + IHDR + IEND
    if (best === null || bytes < best.bytes) best = { form: cand.form, data, bytes };
  }

  // Refine the winner with per-row brute-force filter selection.
  const bruteData = filterAll(best.form.samples, width, height, best.form.bpp, 'brute');
  const bruteZ = deflateSync(bruteData, SCREEN);
  const bruteBytes = bruteZ.length + chunkOverhead(best.form) + 45;
  if (bruteBytes < best.bytes) best = { form: best.form, data: bruteData, bytes: bruteBytes };

  // Final encode: try several zlib level-9 variants (memLevel 8 sometimes
  // beats 9, and the filtered strategy sometimes wins on photo-like rows),
  // plus level 6 as a fallback; keep the smallest stream.
  let idat = null;
  const finals = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  for (const opts of finals) {
    const z = deflateSync(best.data, opts);
    if (idat === null || z.length < idat.length) idat = z;
  }
  return assemblePng(width, height, best.form.colourType, best.form.plte, best.form.trns, idat);
}

// ---------------------------------------------------------------------------
// Driver: /input/<id>/image.png -> /output/<id>/image.png
// ---------------------------------------------------------------------------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = join(INPUT_DIR, id, 'image.png');
  const { rgba, width, height } = decodePngToRgba(new Uint8Array(readFileSync(src)));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: unexpected size ${width}x${height}`);
  const out = compressImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
