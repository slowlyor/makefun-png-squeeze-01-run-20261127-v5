// PNG Squeezer v5 — lossless PNG re-encoder for make.fun's png-squeeze-01-run-20261127.
// Reads /input/<id>/image.png (1280x720 RGBA), writes the identical image as the
// smallest PNG it can within a fixed work budget (no clock reads, fully deterministic).
// Strategy: pick the best colour form per image (palette / grey / grey+alpha / RGB /
// RGBA, with a tRNS key when the image has a single transparent colour), choose each
// row's filter by brute force (real zlib cost against the preceding 32 KiB, plus the
// minimum-sum and fewest-pairs heuristics computed in the same pass), screen every
// candidate with zlib level 6, and finish the best ones with zlib level 9 (default
// and filtered strategies, memLevel 9) and with streaming deflates that force-flush
// at several intervals so the Huffman tables re-adapt per band, keeping the
// smallest stream of all variants. On brute/pairs-filtered data it also tries a
// two-pass optimal-parse deflate (zopfli-style, written here), which beats zlib
// there by a few percent, and keeps whichever stream is smaller.
// Node 22, standard library only, no network, no wall-clock reads.

import { inflateSync, deflateSync, createDeflate, constants } from 'node:zlib';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC-32 ----------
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

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------- PNG decode to RGBA ----------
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
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const firstAt = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) { many = true; counts.clear(); firstAt.clear(); }
        else { counts.set(c, 1); firstAt.set(c, d); }
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [word, count] of counts) {
      const d = firstAt.get(word);
      colours.push({ word, count, rgba: [rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]] });
    }
  }
  return { opaque, grey, colours };
}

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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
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

// Build the four filterings (fixed 0, minsum, fewest-pairs, brute) of one form's
// samples in a single pass: every row is filtered all five ways once, and the
// three heuristic costs plus the brute zlib cost are all read off those trials.
function buildFilterings(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const raws = {
    fixed0: new Uint8Array(size),
    minsum: new Uint8Array(size),
    pairs: new Uint8Array(size),
    brute: new Uint8Array(size),
  };
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    let minType = 0; let minCost = Infinity;
    let pairType = 0; let pairCost = Infinity;
    let bruteType = 0; let bruteCost = Infinity;
    const before = raws.brute.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      const row = trial[t];
      filterRow(t, cur, prev, bpp, row.subarray(1));
      const s = signedSum(row.subarray(1));
      if (s < minCost) { minCost = s; minType = t; }
      let pairs = 0;
      const st = ++stamp;
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== st) { seen[pair] = st; pairs++; }
      }
      if (pairs < pairCost) { pairCost = pairs; pairType = t; }
      const cost = before.length === 0
        ? deflateSync(row, { level: 4, memLevel: 9 }).length
        : deflateSync(row, { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < bruteCost) { bruteCost = cost; bruteType = t; }
    }
    raws.fixed0.set(trial[0], at);
    raws.minsum.set(trial[minType], at);
    raws.pairs.set(trial[pairType], at);
    raws.brute.set(trial[bruteType], at);
  }
  return raws;
}

// ---------- Optimal-parse deflate (zopfli-style, deterministic) ----------
// A second compressor used only when the winning filtering is brute/pairs: on
// filtered data it beats zlib level 9 by a few percent (on unfiltered data zlib
// wins, so it is never tried there). Two passes per 256 KiB block: the first
// with fixed-Huffman costs, the second with Huffman lengths built from the
// first pass's symbol frequencies. Matches come from hash chains (an 8-byte
// hash for long matches, a 3-byte chain keeping the longest and the cheapest
// match per byte), and the parse is a forward dynamic program over literal and
// match transitions. All work is bounded by fixed counts, never by the clock,
// so two runs produce identical bytes. RFC 1951 length code 285 is length 258
// alone (code 284 covers 227-257); getting that wrong wastes 5 bits per
// 258-length match.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSymbol(len) {
  if (len === 258) return 28;
  for (let s = 0; s < 28; s++) {
    if (len <= LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1) return s;
  }
  return 28;
}
function distSymbol(dist) {
  for (let s = 0; s < 30; s++) {
    if (dist <= DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1) return s;
  }
  return 29;
}

function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const out = new Int32Array(n);
  const items = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push(i);
  if (items.length === 0) return out;
  if (items.length === 1) { out[items[0]] = 1; return out; }
  items.sort((a, b) => freq[a] - freq[b] || a - b);
  let cur = items.map((s) => ({ w: freq[s], syms: [s] }));
  for (let lvl = 1; lvl < maxLen; lvl++) {
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms) });
    }
    const merged = [];
    let a = 0, b = 0;
    const singles = items.map((s) => ({ w: freq[s], syms: [s] }));
    while (a < packaged.length && b < singles.length) {
      if (packaged[a].w <= singles[b].w) merged.push(packaged[a++]);
      else merged.push(singles[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < singles.length) merged.push(singles[b++]);
    cur = merged;
  }
  const take = 2 * items.length - 2;
  for (let i = 0; i < take && i < cur.length; i++) {
    for (const s of cur[i].syms) out[s]++;
  }
  return out;
}

function canonicalCodes(lengths) {
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  const blCount = new Int32Array(max + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(max + 1);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const OP_HASH_SIZE = 1 << 16, OP_HASH_MASK = OP_HASH_SIZE - 1;
const OP_HASH8_SIZE = 1 << 17, OP_HASH8_MASK = OP_HASH8_SIZE - 1;
function opU32(d, i) { return d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24); }
function opMatchLen(d, a, b, max) {
  let l = 0;
  while (l + 4 <= max) {
    if (opU32(d, a + l) !== opU32(d, b + l)) break;
    l += 4;
  }
  while (l < max && d[a + l] === d[b + l]) l++;
  return l;
}
function opPrimeTables(d, from, to, head, prev, head8, prev8) {
  for (let p = from; p < to; p++) {
    if (p + 3 <= d.length) {
      const h = ((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & OP_HASH_MASK;
      prev[p] = head[h];
      head[h] = p;
    }
    if (p + 8 <= d.length) {
      const h8 = ((opU32(d, p) ^ Math.imul(opU32(d, p + 4), 0x9e3779b1)) >>> 0) & OP_HASH8_MASK;
      prev8[p] = head8[h8];
      head8[h8] = p;
    }
  }
}

function opCostsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 12;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) { const ls = lenSymbol(len); lenCost[len] = litLen[257 + ls] + LEN_EXTRA[ls]; }
  const distCost = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) { const ds = distSymbol(dist); distCost[dist] = distLen[ds] + DIST_EXTRA[ds]; }
  return { litCost, lenCost, distCost };
}
function opFixedLengths() {
  const lit = new Int32Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  return { lit, dist: new Int32Array(30).fill(5) };
}

// One optimal-parse pass over a block [bs, be). Tables are inserted into as the
// sweep advances, so a match only ever looks backwards.
function opParse(d, bs, be, litCost, lenCost, distCost, head, prev, head8, prev8) {
  const B = be - bs;
  const cost = new Float64Array(B + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choiceLen = new Int32Array(B + 1);
  const choiceDist = new Int32Array(B + 1);
  for (let i = 0; i < B; i++) {
    const p = bs + i;
    const c = cost[i];
    if (c === Infinity) continue;
    const lc = c + litCost[d[p]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 1; choiceDist[i + 1] = 0; }
    if (p + 3 > be) continue;
    const maxLen = Math.min(258, be - p);
    const matches = [];
    if (p + 8 <= be) {
      const h8 = ((opU32(d, p) ^ Math.imul(opU32(d, p + 4), 0x9e3779b1)) >>> 0) & OP_HASH8_MASK;
      let cand = head8[h8];
      let n8 = 0;
      while (cand >= 0 && n8 < 2 && p - cand <= 32768) {
        const l = opMatchLen(d, p, cand, maxLen);
        if (l >= 8) { matches.push([l, p - cand]); break; }
        cand = prev8[cand];
        n8++;
      }
      prev8[p] = head8[h8];
      head8[h8] = p;
    }
    const h = ((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & OP_HASH_MASK;
    let cand = head[h];
    let bestLen = 0, bestDist = 0;
    let cheapLen = 0, cheapDist = 0, cheapScore = Infinity;
    let n = 0;
    while (cand >= 0 && n < 8 && p - cand <= 32768) {
      const l = opMatchLen(d, p, cand, maxLen);
      if (l > bestLen || (l === bestLen && p - cand < bestDist)) { bestLen = l; bestDist = p - cand; }
      if (l >= 3) {
        const score = (lenCost[l] + distCost[p - cand]) / l;
        if (score < cheapScore) { cheapScore = score; cheapLen = l; cheapDist = p - cand; }
      }
      if (bestLen >= 258) break;
      cand = prev[cand];
      n++;
    }
    if (bestLen >= 3) matches.push([bestLen, bestDist]);
    if (cheapLen >= 3 && (cheapLen !== bestLen || cheapDist !== bestDist)) matches.push([cheapLen, cheapDist]);
    for (const [mLen, mDist] of matches) {
      const dc = distCost[mDist];
      const lens = [3, 4, 5, 6, 7, 8, 16, 32, mLen - 2, mLen - 1, mLen];
      let prevL = -1;
      for (const len of lens) {
        if (len < 3 || len > mLen || len === prevL) continue;
        prevL = len;
        const nc = c + lenCost[len] + dc;
        const t = i + len;
        if (nc < cost[t]) { cost[t] = nc; choiceLen[t] = len; choiceDist[t] = mDist; }
      }
    }
    prev[p] = head[h];
    head[h] = p;
  }
  const syms = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let i = B;
  while (i > 0) {
    const len = choiceLen[i];
    const dist = choiceDist[i];
    if (len === 1) {
      const b = d[bs + i - 1];
      syms.push(b);
      litFreq[b]++;
      i -= 1;
    } else {
      syms.push({ len, dist });
      litFreq[257 + lenSymbol(len)]++;
      distFreq[distSymbol(dist)]++;
      i -= len;
    }
  }
  syms.reverse();
  litFreq[256]++;
  return { syms, litFreq, distFreq };
}

class OpBitWriter {
  constructor(cap) { this.out = new Uint8Array(cap); this.pos = 0; this.bitBuf = 0; this.bitCnt = 0; }
  bits(code, len) {
    this.bitBuf |= (code << this.bitCnt) >>> 0;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  finish() {
    if (this.bitCnt > 0) { this.out[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitCnt = 0; }
    return this.out.subarray(0, this.pos);
  }
}

function opEmitBlock(bw, syms, litLen, distLen, last) {
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const rle = [];
  let j = 0;
  while (j < all.length) {
    const v = all[j];
    let run = 1;
    while (j + run < all.length && all[j + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push({ sym: 18, extra: take - 11, extraBits: 7 }); r -= take; }
      if (r >= 3) { rle.push({ sym: 17, extra: r - 3, extraBits: 3 }); r = 0; }
      while (r > 0) { rle.push({ sym: 0, extra: 0, extraBits: 0 }); r--; }
    } else {
      rle.push({ sym: v, extra: 0, extraBits: 0 });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push({ sym: 16, extra: take - 3, extraBits: 2 }); r -= take; }
      while (r > 0) { rle.push({ sym: v, extra: 0, extraBits: 0 }); r--; }
    }
    j += run;
  }
  const clFreq = new Int32Array(19);
  for (const e of rle) clFreq[e.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLen);
  bw.bits(last ? 1 : 0, 1);
  bw.bits(2, 2);
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLen[order[k]], 3);
  for (const e of rle) {
    bw.bits(reverseBits(clCodes[e.sym], clLen[e.sym]), clLen[e.sym]);
    if (e.extraBits > 0) bw.bits(e.extra, e.extraBits);
  }
  for (const s of syms) {
    if (typeof s === 'number') {
      bw.bits(reverseBits(litCodes[s], litLen[s]), litLen[s]);
    } else {
      const ls = lenSymbol(s.len);
      const sym = 257 + ls;
      bw.bits(reverseBits(litCodes[sym], litLen[sym]), litLen[sym]);
      const eb = LEN_EXTRA[ls];
      if (eb > 0) bw.bits(s.len - LEN_BASE[ls], eb);
      const ds = distSymbol(s.dist);
      bw.bits(reverseBits(distCodes[ds], distLen[ds]), distLen[ds]);
      const ed = DIST_EXTRA[ds];
      if (ed > 0) bw.bits(s.dist - DIST_BASE[ds], ed);
    }
  }
  bw.bits(reverseBits(litCodes[256], litLen[256]), litLen[256]);
}

// Two-pass optimal-parse deflate of `data`, returned as a zlib stream.
function opDeflate(data) {
  const n = data.length;
  const head = new Int32Array(OP_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const head8 = new Int32Array(OP_HASH8_SIZE).fill(-1);
  const prev8 = new Int32Array(n);
  const bw = new OpBitWriter(n + 1024);
  const { lit: fLit, dist: fDist } = opFixedLengths();
  const fixed = opCostsFromLengths(fLit, fDist);
  const BLOCK = 262144;
  let off = 0;
  while (off < n) {
    const be = Math.min(n, off + BLOCK);
    const last = be === n;
    const p1 = opParse(data, off, be, fixed.litCost, fixed.lenCost, fixed.distCost, head, prev, head8, prev8);
    const litLen1 = huffmanLengths(p1.litFreq, 15);
    const distLen1 = huffmanLengths(p1.distFreq, 15);
    if (distLen1.every((v) => v === 0)) distLen1[0] = 1;
    // Pass 2 rebuilds the tables incrementally (pass 1's heads point at the
    // block's end, past every position pass 2 visits). Prime with the 32 KiB
    // before the block so its first rows can still match the previous block.
    head.fill(-1);
    head8.fill(-1);
    opPrimeTables(data, Math.max(0, off - 32768), off, head, prev, head8, prev8);
    const c1 = opCostsFromLengths(litLen1, distLen1);
    const p2 = opParse(data, off, be, c1.litCost, c1.lenCost, c1.distCost, head, prev, head8, prev8);
    const litLen2 = huffmanLengths(p2.litFreq, 15);
    const distLen2 = huffmanLengths(p2.distFreq, 15);
    if (distLen2.every((v) => v === 0)) distLen2[0] = 1;
    opEmitBlock(bw, p2.syms, litLen2, distLen2, last);
    off = be;
  }
  const raw = bw.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------- Encode one image ----------
// Screen every candidate with zlib level 6, take the best three, and finish them
// with zlib level 9 (default and filtered strategies, memLevel 9). The winner is
// then also written through a streaming deflate that force-flushes (Z_SYNC_FLUSH)
// at several fixed intervals, which lets the Huffman tables re-adapt to each band
// of the image; the smallest stream of all the variants is kept.
function streamDeflate(data, flushEvery, opts) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 8, ...opts });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('end', () => resolve(Buffer.concat(chunks)));
    d.on('error', reject);
    for (let off = 0; off < data.length; off += flushEvery) {
      const end = Math.min(data.length, off + flushEvery);
      d.write(data.subarray(off, end));
      if (end < data.length) d.flush(constants.Z_SYNC_FLUSH);
    }
    d.end();
  });
}

async function encodeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const candidates = [];
  for (const form of forms) {
    const raws = buildFilterings(form.samples, width, height, form.bpp);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of ['fixed0', 'minsum', 'pairs', 'brute']) {
      const data = raws[choice];
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      candidates.push({ form, data, chunks, choice, bytes: z.length + chunks });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const top = candidates.slice(0, 3);
  // Level-9 streams for the three best screened candidates. Comparisons always
  // use total file bytes (zlib stream + PLTE/tRNS chunks), never the raw stream
  // alone: a palette stream can be smaller in zlib yet bigger in the file.
  const total = (c) => c.z.length + c.chunks;
  const finals = top.map((cand) => ({ form: cand.form, data: cand.data, chunks: cand.chunks, choice: cand.choice, z: deflateSync(cand.data, { level: 9, memLevel: 8 }) }));
  finals.sort((a, b) => total(a) - total(b));
  let best = finals[0];
  // Strategy variants on the level-9 winner.
  const extra = [
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ];
  for (const opts of extra) {
    const z = deflateSync(best.data, opts);
    if (z.length + best.chunks < total(best)) best = { form: best.form, data: best.data, chunks: best.chunks, choice: best.choice, z };
  }
  // Optimal-parse deflate on brute/pairs-filtered data, where it beats zlib;
  // on unfiltered data zlib wins, so it is never tried there. When the winner
  // is pairs, the brute filtering is tried as well (on some images the DP
  // compresses the brute data better than the pairs data). When the DP wins,
  // the force-flush variants below are skipped (they cannot beat it).
  let dpWon = false;
  if (best.choice === 'brute' || best.choice === 'pairs') {
    const dpTargets = [best];
    if (best.choice === 'pairs') {
      const b = finals.find((c) => c.choice === 'brute' && c.data !== best.data);
      if (b) dpTargets.push(b);
    }
    for (const t of dpTargets) {
      const z = opDeflate(t.data);
      if (z.length + t.chunks < total(best)) {
        best = { form: t.form, data: t.data, chunks: t.chunks, choice: t.choice, z };
        dpWon = true;
      }
    }
  }
  if (!dpWon) {
    // Force-flush variants on every top candidate's data: flush points let the
    // Huffman tables re-adapt per band, and the best interval differs per image.
    for (const cand of finals) {
      const rowLen = width * cand.form.bpp + 1;
      for (const fe of [131072, 262144, 128 * rowLen]) {
        const z = await streamDeflate(cand.data, fe, {});
        if (z.length + cand.chunks < total(best)) best = { form: cand.form, data: cand.data, chunks: cand.chunks, choice: cand.choice, z };
      }
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.z.buffer, best.z.byteOffset, best.z.length)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------
// The mounts: the grader's container leaves both variables unset (so the
// program reads /input and writes /output); a run on a machine sets both.
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(INPUT_DIR).filter((n) => n.startsWith('i')).sort();
for (const id of ids) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = await encodeImage(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
