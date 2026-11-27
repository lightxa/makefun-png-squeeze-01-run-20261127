// PNG squeeze: a strong lossless PNG encoder in pure Node stdlib,
// written from scratch for this competition.
//
// Pipeline per screenshot:
//  1. Decode the stored RGBA input (inflate, strip filter bytes).
//  2. Pick the smallest exact representation: palette (<=256 distinct
//     colours, tRNS when any alpha < 255), grey (type 0), grey+alpha
//     (type 4), RGB (type 2) or RGBA (type 6). Palette index order is
//     tried both first-appearance and luminance-sorted.
//  3. Filter rows with the best of five global strategies (None, Sub, Up,
//     Average, Paeth), scored by real zlib level 9 size, plus a
//     Z_FILTERED retry on the winner. Filter None often wins outright on
//     flat screenshots, where raw runs compress better than deltas.
//  4. Re-compress the winning filtered stream with a hand-written
//     DEFLATE: lazy hash-chain matching (longest match wins, defer when
//     the next position starts a longer one), length-limited dynamic
//     Huffman tables, fixed-size block splitting, fixed-vs-dynamic
//     choice per block. zlib level 9 is kept as a fallback and the
//     smaller stream wins.
// Everything is deterministic: no clock, no randomness, no network.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;
const NPIX = W * H;

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG input
// The input is a stored RGBA PNG: colour type 6, bit depth 8, every row
// unfiltered, IDAT one stored zlib stream. Parse it directly.
function decodeStoredPng(buf) {
  if (buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) throw new Error('bad signature');
  let p = 8;
  let w = 0, h = 0, ctype = 0;
  const idat = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (p < buf.length) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    if (type === 'IHDR') {
      w = view.getUint32(p + 8);
      h = view.getUint32(p + 12);
      ctype = buf[p + 17];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(p + 8, p + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  if (w !== W || h !== H || ctype !== 6) throw new Error(`unexpected input ${w}x${h} type ${ctype}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const rgba = new Uint8Array(NPIX * 4);
  for (let y = 0; y < H; y++) {
    const src = y * (stride + 1) + 1; // skip the filter byte (0)
    rgba.set(raw.subarray(src, src + stride), y * stride);
  }
  return rgba;
}

// ---------------------------------------------------------------- Analysis
// One pass: distinct colours (capped at 257), grey?, opaque?
function analyse(rgba) {
  const seen = new Set();
  let grey = true;
  let opaque = true;
  let distinct = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (distinct <= 256) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      if (!seen.has(key)) { seen.add(key); distinct++; }
    }
  }
  return { distinct, grey, opaque, colours: distinct <= 256 ? [...seen] : null };
}

// ------------------------------------------------------- Representation
// Convert RGBA into the chosen plane layout. Returns { bpp, ctype, data,
// palette (RGB bytes, type 3 only), trns (alpha bytes, type 3 only) }.
function toPlane(rgba, info, sortPalette) {
  if (info.colours) {
    const cols = sortPalette
      ? [...info.colours].sort((a, b) => {
          const la = 0.299 * ((a >>> 24) & 255) + 0.587 * ((a >>> 16) & 255) + 0.114 * ((a >>> 8) & 255);
          const lb = 0.299 * ((b >>> 24) & 255) + 0.587 * ((b >>> 16) & 255) + 0.114 * ((b >>> 8) & 255);
          return la - lb || a - b;
        })
      : info.colours;
    const indexOf = new Map();
    const pal = new Uint8Array(cols.length * 3);
    const trns = new Uint8Array(cols.length);
    let needTrns = false;
    for (let i = 0; i < cols.length; i++) {
      const k = cols[i];
      indexOf.set(k, i);
      const a = k & 255, b = (k >>> 8) & 255, g = (k >>> 16) & 255, r = (k >>> 24) & 255;
      pal[i * 3] = r; pal[i * 3 + 1] = g; pal[i * 3 + 2] = b;
      trns[i] = a;
      if (a !== 255) needTrns = true;
    }
    const data = new Uint8Array(NPIX);
    for (let p = 0, i = 0; p < NPIX; p++, i += 4) {
      const key = ((rgba[i] * 256 + rgba[i + 1]) * 256 + rgba[i + 2]) * 256 + rgba[i + 3];
      data[p] = indexOf.get(key);
    }
    let trnsLen = needTrns ? cols.length : 0;
    while (trnsLen > 0 && trns[trnsLen - 1] === 255) trnsLen--;
    return { bpp: 1, ctype: 3, data, palette: pal, trns: needTrns ? trns.subarray(0, trnsLen) : null };
  }
  if (info.grey) {
    if (info.opaque) {
      const data = new Uint8Array(NPIX);
      for (let p = 0, i = 0; p < NPIX; p++, i += 4) data[p] = rgba[i];
      return { bpp: 1, ctype: 0, data, palette: null, trns: null };
    }
    const data = new Uint8Array(NPIX * 2);
    for (let p = 0, i = 0, j = 0; p < NPIX; p++, i += 4, j += 2) {
      data[j] = rgba[i]; data[j + 1] = rgba[i + 3];
    }
    return { bpp: 2, ctype: 4, data, palette: null, trns: null };
  }
  if (info.opaque) {
    const data = new Uint8Array(NPIX * 3);
    for (let p = 0, i = 0, j = 0; p < NPIX; p++, i += 4, j += 3) {
      data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2];
    }
    return { bpp: 3, ctype: 2, data, palette: null, trns: null };
  }
  return { bpp: 4, ctype: 6, data: rgba, palette: null, trns: null };
}

// Grey plane on its own (type 0 / type 4), also worth trying when the
// image is grey but has few enough colours for a palette: the two
// representations compress almost identically and either can win.
function toGreyPlane(rgba, info) {
  if (info.opaque) {
    const data = new Uint8Array(NPIX);
    for (let p = 0, i = 0; p < NPIX; p++, i += 4) data[p] = rgba[i];
    return { bpp: 1, ctype: 0, data, palette: null, trns: null };
  }
  const data = new Uint8Array(NPIX * 2);
  for (let p = 0, i = 0, j = 0; p < NPIX; p++, i += 4, j += 2) {
    data[j] = rgba[i]; data[j + 1] = rgba[i + 3];
  }
  return { bpp: 2, ctype: 4, data, palette: null, trns: null };
}

// ---------------------------------------------------------------- Filters
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row (raw bytes, bpp bytes per pixel) against the previous row.
// Writes the filtered row into out (length rowLen).
function filterRow(row, prev, bpp, ftype, out) {
  const n = row.length;
  if (ftype === 0) { out.set(row); return; }
  if (ftype === 1) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - left) & 255;
    }
    return;
  }
  if (ftype === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - prev[i]) & 255;
    return;
  }
  if (ftype === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((left + prev[i]) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] - paeth(left, up, upLeft)) & 255;
  }
}

// Build the filtered byte stream (filter byte + filtered row per row) for a
// single global filter choice (0..4).
function buildFiltered(data, bpp, choice) {
  const rowLen = W * bpp;
  const out = new Uint8Array(H * (rowLen + 1));
  const prev = new Uint8Array(rowLen);
  const tmp = new Uint8Array(rowLen);
  for (let y = 0; y < H; y++) {
    const row = data.subarray(y * rowLen, (y + 1) * rowLen);
    const dst = y * (rowLen + 1);
    filterRow(row, prev, bpp, choice, tmp);
    out[dst] = choice;
    out.set(tmp, dst + 1);
    prev.set(row);
  }
  return out;
}

// ------------------------------------------------------- DEFLATE tables
// RFC 1951 length and distance codes.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l < (s < 28 ? LEN_BASE[s + 1] : 259); l++) LEN_SYM[l] = 257 + s;
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) for (let d = DIST_BASE[s]; d < (s < 29 ? DIST_BASE[s + 1] : 32769); d++) DIST_SYM[d] = s;
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ---- Bit writer (LSB-first) ----
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bit = 0; this.acc = 0; }
  write(code, len) {
    this.acc |= code << this.bit;
    this.bit += len;
    while (this.bit >= 8) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length * 2);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8; this.bit -= 8;
    }
  }
  align() {
    if (this.bit > 0) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length * 2);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 255; this.acc = 0; this.bit = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// ---- Huffman code-length construction (length-limited) ----
// freq: Uint32Array of symbol frequencies. Returns Uint8Array of lengths.
// Two-queue Huffman tree, then the standard overflow redistribution, then
// a repair that moves length-14 leaves down until the Kraft sum is exactly
// 1. The caller verifies the Kraft sum and falls back to fixed codes when
// it is not 1 (a pathological parity case).
function buildLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const nodes = [];
  let li = 0;
  const combined = [];
  let ci = 0;
  const takeSmallest = () => {
    const lf = li < order.length ? freq[order[li]] : Infinity;
    const cf = ci < combined.length ? nodes[combined[ci] - n].f : Infinity;
    if (lf <= cf) { const id = order[li++]; return { id, f: lf }; }
    const id = combined[ci++]; return { id, f: nodes[id - n].f };
  };
  let total = syms.length;
  while (total > 1) {
    const a = takeSmallest(), b = takeSmallest();
    const id = n + nodes.length;
    nodes.push({ f: a.f + b.f, l: a, r: b });
    combined.push(id);
    total--;
  }
  const root = combined[combined.length - 1];
  const depth = new Int16Array(n + nodes.length);
  const stack = [[root, 0]];
  while (stack.length) {
    const [id, d] = stack.pop();
    depth[id] = d;
    if (id >= n) {
      const nd = nodes[id - n];
      stack.push([nd.l.id, d + 1]);
      stack.push([nd.r.id, d + 1]);
    }
  }
  const bl = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (const s of syms) {
    let l = depth[s];
    if (l > maxLen) { overflow++; l = maxLen; }
    bl[l]++;
    lens[s] = l;
  }
  const assignFromBl = () => {
    const byFreq = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let len = 1; len <= maxLen; len++) {
      for (let c = 0; c < bl[len]; c++) lens[byFreq[k++]] = len;
    }
  };
  if (overflow > 0) {
    do {
      let bits = maxLen - 1;
      while (bl[bits] === 0) bits--;
      bl[bits]--; bl[bits + 1] += 2; bl[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
    assignFromBl();
  }
  // Repair: Kraft sum must be exactly 1 (in units of 2^-maxLen).
  let K = 0;
  for (let l = 1; l <= maxLen; l++) K += bl[l] * (1 << (maxLen - l));
  const target = 1 << maxLen;
  let guard = 0;
  while (K > target && bl[maxLen - 1] > 0 && guard++ < 100000) {
    bl[maxLen - 1]--; bl[maxLen]++;
    K -= 1;
  }
  if (K === target) assignFromBl();
  return lens;
}

// Kraft sum of a length table, in units of 2^-maxLen.
function kraftUnits(lens, maxLen) {
  let K = 0;
  for (let i = 0; i < lens.length; i++) {
    if (lens[i] > 0) K += 1 << (maxLen - lens[i]);
  }
  return K;
}

// Canonical codes from lengths (bit-reversed for LSB-first output).
function canonicalCodes(lens) {
  const n = lens.length;
  const maxLen = Math.max(...lens);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l > 0) { codes[i] = nextCode[l]; nextCode[l]++; }
  }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l > 0) {
      let c = codes[i], r = 0;
      for (let b = 0; b < l; b++) { r = (r << 1) | (c & 1); c >>>= 1; }
      codes[i] = r;
    }
  }
  return { codes, lens };
}

// RLE-encode a code-length sequence into [symbol, extraValue, extraBits].
function rleLengths(all) {
  const toks = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const use = Math.min(left, 138); toks.push([18, use - 11, 7]); left -= use; }
      if (left >= 3) { toks.push([17, left - 3, 3]); left = 0; }
      while (left > 0) { toks.push([0, 0, 0]); left--; }
    } else {
      toks.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) { const use = Math.min(left, 6); toks.push([16, use - 3, 2]); left -= use; }
      while (left > 0) { toks.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  return toks;
}

// ------------------------------------------------------- LZ77 matching
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 4096;
const SKIP_LEN = 32; // do not bother with lazy deferral for long matches

function hash3(d, p) { return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK); }

// Find the longest match at pos (tie: shortest distance). Returns
// [len, dist] (len 0 = no match of length >= 3). `head`/`prev` hold the
// hash chains of positions before pos; pos itself is never in them.
function findMatch(d, n, pos, head, prev) {
  if (pos + 3 > n) return [0, 0];
  const h = hash3(d, pos);
  let cand = head[h];
  let bestLen = 2, bestDist = 0, steps = 0;
  const limit = pos > 32768 ? pos - 32768 : 0;
  const b0 = d[pos], b1 = d[pos + 1];
  while (cand >= limit && steps < MAX_CHAIN) {
    steps++;
    const dist = pos - cand;
    if (d[cand + bestLen] === d[pos + bestLen] && d[cand] === b0 && d[cand + 1] === b1) {
      let len = 2;
      const maxLen = Math.min(258, n - pos);
      while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= 258) break;
      } else if (len === bestLen && dist < bestDist) {
        bestDist = dist;
      }
    }
    cand = prev[cand];
  }
  if (bestLen < 3) return [0, 0];
  return [bestLen, bestDist];
}

// Lazy-by-length parse: defer a match when the next position starts a
// longer one, so the parse keeps long matches and pays literals instead
// of short matches.
function parse(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const syms = new Int32Array(n + 1);
  const extras = new Int32Array(n + 1);
  const dists = new Int32Array(n + 1);
  const draw = new Int32Array(n + 1);
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  const starts = new Int32Array(n + 1);
  let nsym = 0;
  let pos = 0;
  const insert = (q) => {
    if (q + 3 <= n) {
      const h = hash3(data, q);
      prev[q] = head[h];
      head[h] = q;
    }
  };
  while (pos < n) {
    const [len, dist] = findMatch(data, n, pos, head, prev);
    insert(pos);
    if (len >= 3 && len < SKIP_LEN) {
      const [len1] = findMatch(data, n, pos + 1, head, prev);
      if (len1 > len) {
        starts[nsym] = pos;
        syms[nsym] = data[pos]; freqLit[data[pos]]++; nsym++;
        pos++;
        continue;
      }
    }
    if (len >= 3) {
      const sym = LEN_SYM[len];
      starts[nsym] = pos;
      syms[nsym] = sym;
      extras[nsym] = len - LEN_BASE[sym - 257];
      dists[nsym] = DIST_SYM[dist];
      draw[nsym] = dist;
      freqLit[sym]++; freqDist[DIST_SYM[dist]]++;
      nsym++;
      for (let k = 1; k < len; k++) insert(pos + k);
      pos += len;
    } else {
      starts[nsym] = pos;
      syms[nsym] = data[pos]; freqLit[data[pos]]++; nsym++;
      pos++;
    }
  }
  freqLit[256] = 1;
  return {
    syms: syms.subarray(0, nsym), extras: extras.subarray(0, nsym),
    dists: dists.subarray(0, nsym), draw: draw.subarray(0, nsym),
    starts: starts.subarray(0, nsym), freqLit, freqDist,
  };
}

// ------------------------------------------------------- Block encoding
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Prepare a dynamic block header: RLE tokens, code-length code, trims.
function prepareDynamic(parsed, litLens, distLens) {
  let lastLit = 285;
  while (lastLit > 256 && litLens[lastLit] === 0) lastLit--;
  let lastDist = 29;
  while (lastDist > 0 && distLens[lastDist] === 0) lastDist--;
  const all = new Uint8Array(lastLit + 1 + lastDist + 1);
  all.set(litLens.subarray(0, lastLit + 1), 0);
  all.set(distLens.subarray(0, lastDist + 1), lastLit + 1);
  const toks = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (const [s] of toks) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  const { codes: clCodes } = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  return { lastLit, lastDist, toks, clLens, clCodes, hclen };
}

function dynamicBlockBits(parsed, litLens, distLens, prep) {
  let bits = 3 + 5 + 5 + 4 + prep.hclen * 3;
  for (const [s, , eb] of prep.toks) bits += prep.clLens[s] + eb;
  const { syms, dists } = parsed;
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bits += litLens[s];
    if (s >= 257) {
      bits += LEN_EXT[s - 257];
      const ds = dists[k];
      bits += distLens[ds] + DIST_EXT[ds];
    }
  }
  bits += litLens[256];
  return bits;
}

function fixedBlockBits(parsed) {
  let bits = 3;
  const { syms, dists } = parsed;
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bits += FIXED_LITLEN[s];
    if (s >= 257) {
      bits += LEN_EXT[s - 257];
      bits += 5 + DIST_EXT[dists[k]];
    }
  }
  bits += 7;
  return bits;
}

function writeDynamicBlock(parsed, litLens, distLens, bw, isLast, prep) {
  const { codes: litCodes } = canonicalCodes(litLens);
  const { codes: distCodes } = canonicalCodes(distLens);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(prep.lastLit - 256, 5);
  bw.write(prep.lastDist, 5);
  bw.write(prep.hclen - 4, 4);
  for (let i = 0; i < prep.hclen; i++) bw.write(prep.clLens[CL_ORDER[i]], 3);
  for (const [s, ev, eb] of prep.toks) { bw.write(prep.clCodes[s], prep.clLens[s]); if (eb) bw.write(ev, eb); }
  const { syms, extras, dists, draw } = parsed;
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bw.write(litCodes[s], litLens[s]);
    if (s >= 257) {
      const eb = LEN_EXT[s - 257];
      if (eb) bw.write(extras[k], eb);
      const ds = dists[k];
      bw.write(distCodes[ds], distLens[ds]);
      const deb = DIST_EXT[ds];
      if (deb) bw.write(draw[k] - DIST_BASE[ds], deb);
    }
  }
  bw.write(litCodes[256], litLens[256]);
}

function writeFixedBlock(parsed, bw, isLast) {
  const { codes: litCodes } = canonicalCodes(FIXED_LITLEN);
  const { codes: distCodes } = canonicalCodes(FIXED_DIST);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2);
  const { syms, extras, dists, draw } = parsed;
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    bw.write(litCodes[s], FIXED_LITLEN[s]);
    if (s >= 257) {
      const eb = LEN_EXT[s - 257];
      if (eb) bw.write(extras[k], eb);
      const ds = dists[k];
      bw.write(distCodes[ds], 5);
      const deb = DIST_EXT[ds];
      if (deb) bw.write(draw[k] - DIST_BASE[ds], deb);
    }
  }
  bw.write(litCodes[256], 7);
}

// Encode one block (dynamic if valid and smaller, else fixed).
function encodeBlockSlice(sub, isLast, bw) {
  const litLens = buildLengths(sub.freqLit, 15);
  const distLens = buildLengths(sub.freqDist, 15);
  const nDist = sub.freqDist.filter((f) => f > 0).length;
  if (nDist === 0) distLens[0] = 1; // no matches: still name one dist code
  const litOk = kraftUnits(litLens, 15) === (1 << 15);
  const distOk = kraftUnits(distLens, 15) === (1 << 15);
  const fixBits = fixedBlockBits(sub);
  if (litOk && distOk) {
    const prep = prepareDynamic(sub, litLens, distLens);
    if (kraftUnits(prep.clLens, 7) === (1 << 7)) {
      if (dynamicBlockBits(sub, litLens, distLens, prep) <= fixBits) {
        writeDynamicBlock(sub, litLens, distLens, bw, isLast, prep);
        return;
      }
    }
  }
  writeFixedBlock(sub, bw, isLast);
}

// Split a parse into blocks by input position and encode each with its
// own Huffman table. Blocks are bit-continuous; only the stream end is
// byte-aligned.
function encodeParsed(parsed, blockBytes) {
  const n = parsed.syms.length;
  const bounds = [0];
  for (let k = 1; k < n; k++) {
    if (Math.floor(parsed.starts[k] / blockBytes) !== Math.floor(parsed.starts[k - 1] / blockBytes)) bounds.push(k);
  }
  bounds.push(n);
  const bw = new BitWriter(4000000);
  for (let b = 0; b < bounds.length - 1; b++) {
    const s0 = bounds[b], s1 = bounds[b + 1];
    const isLast = b === bounds.length - 2;
    const freqLit = new Uint32Array(288);
    const freqDist = new Uint32Array(30);
    for (let k = s0; k < s1; k++) {
      freqLit[parsed.syms[k]]++;
      if (parsed.syms[k] >= 257) freqDist[parsed.dists[k]]++;
    }
    freqLit[256] = 1;
    const sub = {
      syms: parsed.syms.subarray(s0, s1),
      extras: parsed.extras.subarray(s0, s1),
      dists: parsed.dists.subarray(s0, s1),
      draw: parsed.draw.subarray(s0, s1),
      freqLit, freqDist,
    };
    encodeBlockSlice(sub, isLast, bw);
  }
  bw.align();
  return bw.bytes();
}

// zlib wrapper (header + Adler-32) around a raw deflate stream.
function wrapZlib(raw, data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  out[out.length - 4] = (adler >>> 24) & 255;
  out[out.length - 3] = (adler >>> 16) & 255;
  out[out.length - 2] = (adler >>> 8) & 255;
  out[out.length - 1] = adler & 255;
  return out;
}

// Compress one filtered stream: lazy parse once, then try several block
// sizes and keep the smallest encoding.
function optimalDeflate(data) {
  const parsed = parse(data);
  let best = null;
  for (const bb of [65536, 131072, 262144, 524288]) {
    const raw = encodeParsed(parsed, bb);
    if (best === null || raw.length < best.length) best = raw;
  }
  return wrapZlib(best, data);
}

// ---------------------------------------------------------------- PNG write
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writePng(plane, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, W); v.setUint32(4, H);
  ihdr[8] = 8; ihdr[9] = plane.ctype; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plane.ctype === 3) parts.push(chunk('PLTE', plane.palette));
  if (plane.trns) parts.push(chunk('tRNS', plane.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ------------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const rgba = decodeStoredPng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const info = analyse(rgba);
  // Plane candidates: palette images try both index orderings, grey
  // images also try the plain grey plane, every other image has one.
  const planes = [];
  if (info.colours) planes.push(toPlane(rgba, info, false), toPlane(rgba, info, true));
  if (info.grey) planes.push(toGreyPlane(rgba, info));
  if (planes.length === 0) planes.push(toPlane(rgba, info, false));
  let best = null; // { z, plane, filtered } with the smallest zlib stream
  for (const plane of planes) {
    // Try every global filter with zlib level 9 and keep the smallest.
    let planeBest = null, planeBestFilter = 0, planeBestFiltered = null;
    for (const choice of [0, 1, 2, 3, 4]) {
      const filtered = buildFiltered(plane.data, plane.bpp, choice);
      const z = deflateSync(filtered, { level: 9 });
      if (planeBest === null || z.length < planeBest.length) { planeBest = z; planeBestFilter = choice; planeBestFiltered = filtered; }
    }
    if (best === null || planeBest.length < best.z.length) best = { z: planeBest, plane, filtered: planeBestFiltered };
    // Z_FILTERED sometimes beats the default strategy on photographic
    // rows; retry only the winning filter with it.
    const filtered = buildFiltered(plane.data, plane.bpp, planeBestFilter);
    const zf = deflateSync(filtered, { level: 9, strategy: 1 /* Z_FILTERED */ });
    if (zf.length < best.z.length) best = { z: zf, plane, filtered };
  }
  // Re-compress the winning filtered stream with the hand-written
  // optimal-parsing DEFLATE; keep whichever stream is smaller.
  const opt = optimalDeflate(best.filtered);
  if (opt.length < best.z.length) best = { z: opt, plane: best.plane, filtered: best.filtered };
  const png = writePng(best.plane, best.z);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
