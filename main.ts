// PNG Squeeze — lossless PNG minimiser (round 4).
// Reads /input/<id>/image.png (i001..i008, 1280x720 RGBA 8-bit), writes
// /output/<id>/image.png. Node 22, plain JavaScript, Node built-ins only.
// Deterministic: fixed candidate order, total-order tie-breaks, no clock,
// no randomness, no environment reads.
//
// Method (keep-if-smaller throughout, so the result can only beat the
// plain fixed-filter baseline):
//   1. Decode the input PNG (colour types 0/2/3/4/6, bit depth 8).
//   2. Analyse: unique colours (cap 257), all-grey?, all-opaque?, and the
//      single transparent value a tRNS key could name.
//   3. Forms: palette (count order, luminance order) when <= 256 colours;
//      grey (type 0) / grey+alpha (type 4); RGB (type 2) / RGBA (type 6);
//      type 0/2 with a tRNS key when the alpha is one transparent value.
//   4. Filter plans per form: fixed None (0), fixed Paeth (4), minsum
//      (least signed-sum row), brute4 (per-row level-4 deflate length with
//      the previous 32 KiB of filtered bytes as dictionary — the kit's
//      brute-force filter choice). Screen every form x plan with one
//      deflate (level 6, memLevel 8); the level-1-cost plan was measured
//      and never wins, so it is not run.
//   5. Extra candidate: brute6 (same as brute4 at level 6) on the winning
//      form only.
//   6. Re-deflate sweep on the winning filtered stream: level 9, both
//      strategies at memLevel 6, then memLevel 5 of the winning strategy.
//      Keep the smallest bytes.
//   7. Write PNG with only IHDR / PLTE / tRNS / IDAT / IEND, CRC-32,
//      bit depth 8, non-interlaced. One zlib stream in IDAT.
// Fallback: any image that fails is written as fixed-Paeth RGBA level 9,
// so every instance is always answered in format.

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG's, ISO 3309) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG writing ----
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- PNG decoding (colour types 0/2/3/4/6, bit depth 8) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 0;
  let palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      let pred = 0;
      if (ft === 1) pred = a;
      else if (ft === 2) pred = b;
      else if (ft === 3) pred = (a + b) >> 1;
      else if (ft === 4) pred = paeth(a, b, c);
      samples[o + i] = (v + pred) & 0xff;
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns !== null ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---- Image analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word, count,
      r: word & 255, g: (word >>> 8) & 255, b: (word >>> 16) & 255, a: (word >>> 24) & 255,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) a tRNS key could name:
// every non-opaque pixel is that exact value at alpha 0, and no opaque
// pixel holds the same value. Null when there is none.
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

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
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
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({ colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns });
  return forms;
}

function chunkBytes(form) {
  return (form.plte !== null ? 12 + form.plte.length : 0) + (form.trns !== null ? 12 + form.trns.length : 0);
}

// ---- Filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev !== null ? prev[i] : 0;
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[i] = (cur[i] - pred) & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// plan: 0 | 4 | 'minsum' | 'cost' | { brute: level }
// Returns the filtered byte stream (filter byte + samples per row).
function planFiltered(samples, width, height, bpp, plan) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const bruteLevel = plan !== null && typeof plan === 'object' ? plan.brute : 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let t;
    if (typeof plan === 'number') {
      t = plan;
    } else {
      let best = Infinity;
      t = 0;
      for (let k = 0; k < 5; k++) {
        filterRow(k, cur, prev, bpp, trials[k]);
        let cost;
        if (plan === 'minsum') {
          cost = signedSum(trials[k]);
        } else if (plan === 'cost') {
          cost = deflateSync(trials[k], { level: 1 }).length;
        } else {
          // brute: level-N deflate of this row with the previous 32 KiB
          // of filtered bytes as dictionary.
          const dict = raw.subarray(Math.max(0, at - 32768), at);
          const trial = new Uint8Array(stride + 1);
          trial[0] = k;
          trial.set(trials[k], 1);
          cost = deflateSync(trial, {
            level: bruteLevel, memLevel: 9,
            dictionary: dict.length > 0 ? dict : undefined,
          }).length;
        }
        if (cost < best) { best = cost; t = k; }
      }
    }
    raw[at] = t;
    filterRow(t, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---- Per-image encode ----
function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const plans = [0, 4, 'minsum', { brute: 4 }];
  // Screen every form x plan at level 6 (fast). The level-6 ranking can
  // disagree with level 9, so keep the best TWO candidates and let the
  // level-9 sweep below decide between them.
  const ranked = [];
  for (const form of forms) {
    for (const plan of plans) {
      const raw = planFiltered(form.samples, width, height, form.bpp, plan);
      const zlib = deflateSync(raw, { level: 6, memLevel: 8 });
      ranked.push({ form, raw, bytes: zlib.length + chunkBytes(form) });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes || 0);
  const candidates = ranked.slice(0, 2);
  // Extra candidate: brute at level 6 on the winning form only.
  const raw6 = planFiltered(candidates[0].form.samples, width, height, candidates[0].form.bpp, { brute: 6 });
  candidates.push({ form: candidates[0].form, raw: raw6, bytes: Infinity });
  // Level-9 sweep on each candidate stream: both strategies at memLevel 6.
  let best = null; // { form, raw, zlib, bytes }
  let winStrategy = constants.Z_DEFAULT_STRATEGY;
  for (const cand of candidates) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const z = deflateSync(cand.raw, { level: 9, memLevel: 6, strategy });
      if (best === null || z.length + chunkBytes(cand.form) < best.bytes) {
        best = { form: cand.form, raw: cand.raw, zlib: z, bytes: z.length + chunkBytes(cand.form) };
        winStrategy = strategy;
      }
    }
  }
  // memLevel 5 of the winning strategy on the winning stream.
  const z5 = deflateSync(best.raw, { level: 9, memLevel: 5, strategy: winStrategy });
  if (z5.length + chunkBytes(best.form) < best.bytes) {
    best = { form: best.form, raw: best.raw, zlib: z5, bytes: z5.length + chunkBytes(best.form) };
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function fallbackPng(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, 4, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const zlib = deflateSync(raw, { level: 9 });
  return pngOf([['IHDR', ihdrOf(width, height, 6)], ['IDAT', zlib], ['IEND', new Uint8Array(0)]]);
}

for (const id of IDS) {
  const input = readFileSync(join('/input', id, 'image.png'));
  const { width, height, rgba } = decodePng(new Uint8Array(input));
  let out;
  try {
    out = encodeImage(rgba, width, height);
  } catch {
    out = fallbackPng(rgba, width, height);
  }
  mkdirSync(join('/output', id), { recursive: true });
  writeFileSync(join('/output', id, 'image.png'), out);
}
