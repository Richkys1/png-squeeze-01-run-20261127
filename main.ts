// PNG Squeeze — losslessly recompress 1280x720 RGBA screenshots into the
// smallest PNGs. Node 22, no dependencies, deterministic: no clock, no
// environment, no network — the output is a pure function of the input.
//
// How it wins bytes over the house baseline (fixed Paeth filter, RGBA only,
// zlib level 9):
//   1. Colour-type reduction: palette (<=256 colours), grey, grey+alpha, RGB,
//      RGBA, plus a tRNS key when a single transparent value can stand in for
//      the alpha channel. A palette screenshot is a third of its RGBA size.
//   2. Per-row filter search: every row gets the filter (None/Sub/Up/Average/
//      Paeth) that compresses best — by minimum signed sum, by fewest distinct
//      byte pairs, or by brute force (each filter actually deflated after the
//      32 KiB written before it).
//   3. A from-scratch optimal-parse DEFLATE encoder: hash-chain LZ77 matches,
//      shortest-path parsing over length/distance code costs, length-limited
//      dynamic Huffman codes (package-merge), block splitting, and a final
//      comparison against Node's zlib level 9 — whichever stream is smaller
//      wins. That is the part that beats zlib's greedy matcher the way zopfli
//      does, without shipping any foreign code.
//
// Every pixel decodes back exactly, a fully transparent pixel's colour too:
// nothing is ever re-quantised, reordered or dropped, only re-encoded.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, decoding to RGBA.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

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

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

// Assemble a PNG file from [type, data] chunks: signature, then each chunk
// with length, type, data and CRC. Only IHDR, PLTE, tRNS, IDAT, IEND are
// ever written — the only chunks the contest's decoder reads.
function pngOf(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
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

function fail(why) {
  return { ok: false, why };
}

// Decode a PNG the contest accepts (bit depth 8, non-interlaced, colour
// types 0/2/3/4/6, chunks IHDR/PLTE/tRNS/IDAT/IEND only) to RGBA, or say why
// it does not read. Written from the format's own rules, not copied.
function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('it does not start with the PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  const allowed = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail('a chunk is cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('a chunk claims bytes the file does not hold');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('a chunk has no four-letter type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!allowed.includes(type)) return fail(`it holds a ${type} chunk, and only IHDR, PLTE, tRNS, IDAT, IEND are read`);
    if (header === null && type !== 'IHDR') return fail('its first chunk is not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.width === 0 || header.height === 0) return fail('its width or height is 0');
      if (header.depth !== 8) return fail(`its bit depth is ${header.depth}, not 8`);
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail(`its colour type is ${header.colourType}`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return fail('its compression, filter or interlace is not 0');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header.colourType !== 3) return fail('it holds PLTE without colour type 3');
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('its tRNS has the wrong length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail(`it holds tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream (${String(err && err.message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT inflates to ${raw.length} bytes, not ${expected}`);

  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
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

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------------------------------------------------------------------------
// PNG filters: the Paeth predictor, one filtered row, and the row costs the
// filter search weighs by.
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Row `cur` (stride samples, bpp bytes a pixel, `prev` the row above or
// null) filtered by `type` into out[0, stride).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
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

// Sum of a filtered row's bytes read as signed (-128..127), absolute: the
// minimum-sum heuristic's cost (PNG spec section 12.8).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-pairs cost: how many distinct neighbouring byte pairs a
// filtered row holds. Flat runs collapse to few pairs; noise explodes them.
function pairsOf(row, seen, stamp) {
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

// ---------------------------------------------------------------------------
// Image analysis and the colour-type forms an image can be written in.
// ---------------------------------------------------------------------------

// The pixels as 32-bit words (a copy when the bytes do not start on a word
// boundary), so one Map lookup counts a whole pixel.
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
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
  // A colour as [r, g, b, a] whatever the platform's byte order: read back
  // from the bytes, never from the word.
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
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

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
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

// A palette's entries in the order a trial writes them: the transparent
// ones first (by alpha, so tRNS stays short), then by `order` — most used
// first, or by luminance so neighbouring indices hold neighbouring colours
// and the filtered index stream stays smooth.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: {plte, trns, indices}.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The filter choices each form is screened with. A palette by count is
// tried unfiltered and by the two heuristics too — the house scale only
// tries it unfiltered, and a filtered index stream is worth real bytes on
// flat screenshots with long horizontal runs.
const FILTERS = Object.freeze({
  palette: Object.freeze([0, 'minsum', 'pairs', 'brute']),
  paletteByLuminance: Object.freeze([0, 'minsum', 'pairs', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

// The forms the screen tries for an image: each {colourType, bpp, samples,
// plte, trns, filters}. Palette first when the image has at most 256
// colours (a palette holds it in a third of the bytes of RGB or less); a
// grey image is also tried as a channel form, since a grey row filters
// differently from an index row.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// How many bytes written before a row brute force compresses its trials
// after (the 32 KiB window), and the zlib level it weighs them at.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The raw data of an image of `samples` (height rows of width x bpp
// samples), each row behind its filter byte, by `choice`: a filter type
// (0 to 4) for every row, or 'minsum', 'pairs' or 'brute' — the lower type
// on a tie. Brute force deflates each filter's row after the 32 KiB written
// before it, with that as the dictionary, and keeps the smallest.
function filtered(samples, width, height, bpp, choice, raw) {
  if (raw === undefined) raw = new Uint8Array(height * (width * bpp + 1));
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const opts = before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Optimal-parse DEFLATE: hash-chain LZ77, shortest-path parsing, length-
// limited dynamic Huffman codes (package-merge), block splitting.
// ---------------------------------------------------------------------------

// DEFLATE's length codes: base length and extra bits per code 0..28
// (symbol 257 + code). Distance codes 0..29 the same way.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distCodeOf(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// A bit writer: DEFLATE packs bits least-significant-bit first.
class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  write(value, count) {
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  finish() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// Length-limited code lengths (at most `maxLen` bits) for `counts`, by
// boundary package-merge: sort the symbols by frequency, then maxLen - 1
// rounds of packaging adjacent pairs and merging with the singletons,
// keeping the smallest 2n - 2 items; a symbol's length is how many items of
// the final list hold it. The result is a complete prefix code.
function codeLengths(counts, maxLen) {
  const n = counts.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  syms.sort((a, b) => counts[a] - counts[b] || a - b);
  const singletons = syms.map((s) => ({ freq: counts[s], syms: [s] }));
  const keep = 2 * syms.length - 2;
  let cur = singletons;
  for (let level = 1; level < maxLen; level++) {
    const packaged = [];
    for (let j = 0; j + 1 < cur.length; j += 2) {
      packaged.push({ freq: cur[j].freq + cur[j + 1].freq, syms: cur[j].syms.concat(cur[j + 1].syms) });
    }
    packaged.sort((a, b) => a.freq - b.freq);
    const merged = [];
    let a = 0;
    let b = 0;
    while (merged.length < keep && (a < packaged.length || b < singletons.length)) {
      if (b >= singletons.length || (a < packaged.length && packaged[a].freq <= singletons[b].freq)) merged.push(packaged[a++]);
      else merged.push(singletons[b++]);
    }
    cur = merged;
    if (cur.length === 0) break;
  }
  for (const item of cur) for (const s of item.syms) lengths[s]++;
  return lengths;
}

// Canonical Huffman codes from lengths: symbols ordered by (length,
// symbol) take increasing codes; each code is bit-reversed for DEFLATE's
// LSB-first packing.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Array(n).fill(0);
  const blCount = new Array(16).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  let code = 0;
  const nextCode = new Array(16).fill(0);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

// Fixed Huffman lengths, for the first parsing pass and the fixed-block
// fallback: literals 0-143 take 8 bits, 144-255 take 9, 256-279 take 7,
// 280-287 take 8; distances all take 5.
function fixedLitLengths() {
  const l = new Array(288).fill(8);
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  return l;
}
const FIXED_LIT = fixedLitLengths();
const FIXED_DIST = new Array(30).fill(5);

// ---------------------------------------------------------------------------
// LZ77 match search and shortest-path parsing, one deflate block at a time.
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 256; // hash-chain candidates walked per position
const BLOCK_BYTES = 262144; // input bytes per deflate block
const MAX_MATCH = 258;
const WINDOW = 32768;

// Lengths probed in the shortest-path parse: every length up to
// PROBE_SMALL_MAX (where the cost curve is steepest), then each length
// code's base, then the longest match itself.
const PROBE_SMALL_MAX = 16;
const PROBE_SMALL = [];
for (let l = 3; l <= PROBE_SMALL_MAX; l++) PROBE_SMALL.push(l);

// Length-code bases above the small-probe range, ascending — the probe
// loop walks this with an early break, so short matches skip it cheaply.
const LEN_BASE_BIG = LEN_BASE.filter((l) => l > PROBE_SMALL_MAX);

// Cost-model refinement passes per deflate block: the first parses at
// fixed-Huffman costs, each later one at the costs of the Huffman code the
// previous pass's frequencies build. Five passes was measured best
// risk-adjusted: more passes gain a few points but push total runtime
// toward the 60 s limit on a slower grader CPU.
const DEFLATE_PASSES = 5;

function hash3(a, b, c) {
  // zlib's rolling hash: ((a << 5) ^ b) << 5 ^ c, masked to 15 bits. For
  // bytes under 32 it is injective (base-32 digits), so palette indices —
  // a small alphabet — never collide; for general bytes it mixes well.
  return ((((a << 5) ^ b) << 5) ^ c) & HASH_MASK;
}

// The longest match at `pos` (and the cheapest short one): walk the hash
// chain of the three bytes at `pos`, pruned by the byte at the current best
// length, so most hash collisions die on one comparison. Returns
// [longLen, longDist, shortLen, shortDist] — the short match is the
// smallest distance among candidates of length at least 8, for when a
// nearer match's cheaper distance code beats a longer far one.
function findMatches(data, pos, end, head, prev) {
  if (pos + 3 > end) return null;
  const h = hash3(data[pos], data[pos + 1], data[pos + 2]);
  let cand = head[h];
  const maxLen = Math.min(MAX_MATCH, end - pos);
  let bestLen = 2;
  let bestDist = 0;
  let shortLen = 0;
  let shortDist = 0;
  let chain = 0;
  while (cand >= 0 && cand >= pos - WINDOW && chain < MAX_CHAIN) {
    if (data[cand + bestLen] === data[pos + bestLen]) {
      let l = 0;
      while (l < maxLen && data[cand + l] === data[pos + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = pos - cand;
        if (l >= maxLen) break;
      }
      if (l >= 8 && (shortLen === 0 || pos - cand < shortDist)) {
        shortLen = l;
        shortDist = pos - cand;
      }
    }
    cand = prev[cand];
    chain++;
  }
  if (bestLen < 3 && shortLen < 3) return null;
  return [bestLen, bestDist, shortLen, shortDist];
}

// Find every position's matches in one forward pass over the block, so the
// hash chains only ever hold positions before the one being matched —
// matches may reach 32 KiB back across a block boundary, never forward.
// Returns the longest match and the cheapest short one per position, for
// the shortest-path parse to reuse across its cost iterations (the matches
// do not depend on the costs).
function findBlockMatches(data, bstart, bend, head, prev) {
  const n = bend - bstart;
  const len1 = new Int16Array(n);
  const dist1 = new Int32Array(n);
  const len2 = new Int16Array(n);
  const dist2 = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = bstart + i;
    const m = findMatches(data, pos, bend, head, prev);
    if (m !== null) {
      len1[i] = m[0];
      dist1[i] = m[1];
      len2[i] = m[2];
      dist2[i] = m[3];
    }
    // Insert this position into the chains for the positions after it.
    if (pos + 2 < bend) {
      const h = hash3(data[pos], data[pos + 1], data[pos + 2]);
      prev[pos] = head[h];
      head[h] = pos;
    }
  }
  return { len1, dist1, len2, dist2 };
}

// Parse one block [bstart, bend) of `data` by shortest path over the bit
// costs in `litCost` (per lit/len symbol), `lenBit` (per match length) and
// `distBit` (per distance). `matches` is the block's forward match pass.
// Fills the op arrays and returns the op count; the end of block is the
// op 256.
function parseBlock(data, bstart, bend, matches, litCost, lenBit, distBit, ops) {
  const n = bend - bstart;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Int32Array(n);
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    const pos = bstart + i;
    let best = cost[i + 1] + litCost[data[pos]];
    let bl = 1;
    let bd = 0;
    const L1 = matches.len1[i];
    if (L1 >= 3) {
      // Up to two candidate distances: the longest match's, and the
      // second-best chain's when it differs — a shorter match at a cheaper
      // distance sometimes wins. No allocation per position: the probe loop
      // below runs twice at most, with L/D picked from locals.
      const L2 = matches.len2[i];
      const hasSecond = L2 >= 3 && matches.dist2[i] !== matches.dist1[i];
      for (let pi = 0; pi < (hasSecond ? 2 : 1); pi++) {
        const L = pi === 0 ? L1 : L2;
        const D = pi === 0 ? matches.dist1[i] : matches.dist2[i];
        const maxL = Math.min(L, n - i);
        const dcost = distBit(D);
        // Probe lengths: every length to PROBE_SMALL_MAX, then the length
        // codes' bases above it, then the longest itself.
        let last = 0;
        for (let p = 0; p < PROBE_SMALL.length; p++) {
          const l = PROBE_SMALL[p];
          if (l > maxL) break;
          last = l;
          const c = cost[i + l] + lenBit[l] + dcost;
          if (c < best) {
            best = c;
            bl = l;
            bd = D;
          }
        }
        for (let k = 0; k < LEN_BASE_BIG.length; k++) {
          const l = LEN_BASE_BIG[k];
          if (l > maxL) break;
          last = l;
          const c = cost[i + l] + lenBit[l] + dcost;
          if (c < best) {
            best = c;
            bl = l;
            bd = D;
          }
        }
        if (maxL > PROBE_SMALL_MAX && maxL !== last) {
          const c = cost[i + maxL] + lenBit[maxL] + dcost;
          if (c < best) {
            best = c;
            bl = maxL;
            bd = D;
          }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  // Forward pass: emit ops and count symbols.
  let count = 0;
  const litCounts = new Array(288).fill(0);
  const distCounts = new Array(30).fill(0);
  for (let i = 0; i < n;) {
    const l = choiceLen[i];
    if (l === 1) {
      ops.lit[count] = data[bstart + i];
      ops.dist[count] = -1;
      ops.len[count] = 0;
      litCounts[data[bstart + i]]++;
      i += 1;
    } else {
      const code = lenCodeOf(l);
      ops.lit[count] = 257 + code;
      ops.dist[count] = choiceDist[i];
      ops.len[count] = l;
      litCounts[257 + code]++;
      distCounts[distCodeOf(choiceDist[i])]++;
      i += l;
    }
    count++;
  }
  ops.lit[count] = 256;
  ops.dist[count] = -1;
  ops.len[count] = 0;
  litCounts[256]++;
  count++;
  return { count, litCounts, distCounts };
}

// The code-length code's order (RFC 1951 section 3.2.7).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Write one dynamic-Huffman block's header: HLIT/HDIST/HCLEN, the
// code-length code's lengths, then the lit/len and distance lengths run
// length encoded with 16 (repeat previous 3-6), 17 (repeat 0, 3-10) and 18
// (repeat 0, 11-138).
function writeDynamicHeader(w, litLengths, distLengths) {
  let hlit = 29;
  while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  const litCount = 257 + hlit;
  let hdist = 29;
  while (hdist > 0 && distLengths[hdist] === 0) hdist--;
  const distCount = hdist + 1;
  const joined = litLengths.slice(0, litCount).concat(distLengths.slice(0, distCount));
  // Run-length encode the joined lengths.
  const seq = [];
  for (let i = 0; i < joined.length;) {
    const v = joined[i];
    if (v === 0) {
      let run = 0;
      while (i + run < joined.length && joined[i + run] === 0 && run < 138) run++;
      if (run >= 11) {
        seq.push([18, run]);
        i += run;
      } else if (run >= 3) {
        seq.push([17, run]);
        i += run;
      } else {
        for (let k = 0; k < run; k++) seq.push([0, 0]);
        i += run;
      }
    } else {
      let run = 1;
      while (i + run < joined.length && joined[i + run] === v && run < 6) run++;
      seq.push([v, 0]);
      if (run >= 4) {
        // One copy is already written; repeat it run - 1 more times
        // (symbol 16 repeats 3-6 times, its field holding repeats - 3).
        seq.push([16, run - 4]);
        i += run;
      } else {
        for (let k = 1; k < run; k++) seq.push([v, 0]);
        i += run;
      }
    }
  }
  // The code-length code's own lengths, from the sequence's symbol counts.
  const clCounts = new Array(19).fill(0);
  for (const [s] of seq) clCounts[s]++;
  const clLengths = codeLengths(clCounts, 7);
  let hclen = 18;
  while (hclen > 3 && clLengths[CL_ORDER[hclen]] === 0) hclen--;
  const clCount = hclen + 1;
  const clCodes = canonicalCodes(clLengths);
  w.write(litCount - 257, 5);
  w.write(distCount - 1, 5);
  w.write(clCount - 4, 4);
  for (let i = 0; i < clCount; i++) w.write(clLengths[CL_ORDER[i]], 3);
  for (const [s, extra] of seq) {
    w.write(clCodes[s], clLengths[s]);
    if (s === 16) w.write(extra, 2);
    else if (s === 17) w.write(extra - 3, 3);
    else if (s === 18) w.write(extra - 11, 7);
  }
}

// Write the parsed ops with the given codes.
function writeOps(w, ops, count, litCodes, litLengths, distCodes, distLengths) {
  for (let k = 0; k < count; k++) {
    const s = ops.lit[k];
    w.write(litCodes[s], litLengths[s]);
    if (s >= 257 && s !== 256) {
      const code = s - 257;
      const extra = LEN_EXTRA[code];
      // The length's extra bits value: the length minus its code's base.
      // Recovered from the op's stored length below via ops.len.
      w.write(ops.len[k] - LEN_BASE[code], extra);
      const d = ops.dist[k];
      const dcode = distCodeOf(d);
      w.write(distCodes[dcode], distLengths[dcode]);
      w.write(d - DIST_BASE[dcode], DIST_EXTRA[dcode]);
    }
  }
}

// Write one Huffman-coded block (dynamic or fixed) into `w`.
function writeHuffmanBlock(w, isLast, btype, ops, count, litLengths, distLengths) {
  w.write(isLast ? 1 : 0, 1);
  w.write(btype, 2);
  if (btype === 2) writeDynamicHeader(w, litLengths, distLengths);
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  writeOps(w, ops, count, litCodes, litLengths, distCodes, distLengths);
}

// Emit one block three ways (dynamic Huffman, fixed Huffman, stored) and
// keep the smallest. The variants are first measured in scratch writers —
// a deflate block is not byte aligned, so the winner is then written again
// into the shared bit stream `w`. `ops` holds the parse;
// `litLengths`/`distLengths` are the dynamic code lengths.
function emitBlock(w, ops, count, litLengths, distLengths, isLast, rawData, bstart, bend) {
  const measure = (btype, ll, dl) => {
    const t = new BitWriter();
    writeHuffmanBlock(t, isLast, btype, ops, count, ll, dl);
    return t.bytes.length + (t.bitcnt > 0 ? 1 : 0);
  };
  const dynLen = measure(2, litLengths, distLengths);
  const fixedLen = measure(1, FIXED_LIT, FIXED_DIST);
  const rawLen = bend - bstart;
  const storedLen = 1 + 5 * Math.ceil(rawLen / 65535) + rawLen;
  if (dynLen <= fixedLen && dynLen <= storedLen) {
    writeHuffmanBlock(w, isLast, 2, ops, count, litLengths, distLengths);
    return 'dyn';
  }
  if (fixedLen <= storedLen) {
    writeHuffmanBlock(w, isLast, 1, ops, count, FIXED_LIT, FIXED_DIST);
    return 'fixed';
  }
  w.write(isLast ? 1 : 0, 1);
  w.write(0, 2);
  w.align();
  let at = bstart;
  while (at < bend) {
    const len = Math.min(65535, bend - at);
    const last = at + len >= bend ? 1 : 0;
    w.bytes.push(last);
    w.bytes.push(len & 0xff, (len >>> 8) & 0xff, ~len & 0xff, (~len >>> 8) & 0xff);
    for (let i = 0; i < len; i++) w.bytes.push(rawData[at + i]);
    at += len;
  }
  return 'stored';
}

// ---------------------------------------------------------------------------
// The squeeze: optimal-parse deflate of the filtered bytes, in blocks.
// ---------------------------------------------------------------------------

// Per-length bit costs from a lit/len cost table: cost of encoding a match
// of `len` = its length symbol's cost plus its extra bits.
function lenBitCosts(litCost) {
  const out = new Float64Array(MAX_MATCH + 1);
  for (let l = 3; l <= MAX_MATCH; l++) {
    const code = lenCodeOf(l);
    out[l] = litCost[257 + code] + LEN_EXTRA[code];
  }
  return out;
}

// The DP's bit costs from a Huffman code's lengths: a symbol the code
// does not cover (length 0) is not free — it costs the longest code, so the
// parse never invents a literal the code cannot write.
function costsFromLengths(lengths) {
  const out = new Float64Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) out[i] = lengths[i] > 0 ? lengths[i] : 15;
  return out;
}

// The optimal-parse zlib stream of `data`: two parsing passes per block —
// first at fixed-Huffman costs, then again at the costs of the Huffman code
// the first pass's frequencies build — and each block emitted as dynamic,
// fixed or stored, whichever is smallest.
function squeezeDeflate(data) {
  const n = data.length;
  const w = new BitWriter();
  const prev = new Int32Array(n);
  const ops = {
    lit: new Int32Array(BLOCK_BYTES + 2),
    dist: new Int32Array(BLOCK_BYTES + 2),
    len: new Int32Array(BLOCK_BYTES + 2),
  };
  for (let bstart = 0; bstart < n; bstart += BLOCK_BYTES) {
    const bend = Math.min(n, bstart + BLOCK_BYTES);
    const isLast = bend === n;
    // Hash chains over the window before this block, so matches may reach
    // 32 KiB back across a block boundary; the forward match pass then
    // extends them position by position.
    const head = new Int32Array(HASH_SIZE).fill(-1);
    const wstart = Math.max(0, bstart - WINDOW);
    for (let i = wstart; i + 2 < bstart; i++) {
      const h = hash3(data[i], data[i + 1], data[i + 2]);
      prev[i] = head[h];
      head[h] = i;
    }
    const matches = findBlockMatches(data, bstart, bend, head, prev);
    // Refinement passes: the first at fixed-Huffman costs, each later one
    // at the costs of the Huffman code the previous pass's frequencies
    // build. The matches are found once and reused — they do not depend on
    // the costs.
    let parsed = null;
    let litLengths = null;
    let distLengths = null;
    for (let pass = 0; pass < DEFLATE_PASSES; pass++) {
      let litCost;
      let distCost;
      if (pass === 0) {
        litCost = Float64Array.from(FIXED_LIT);
        distCost = Float64Array.from(FIXED_DIST);
      } else {
        litCost = costsFromLengths(litLengths);
        distCost = costsFromLengths(distLengths);
      }
      const lenBit = lenBitCosts(litCost);
      const distBit = (d) => {
        const c = distCodeOf(d);
        return distCost[c] + DIST_EXTRA[c];
      };
      parsed = parseBlock(data, bstart, bend, matches, litCost, lenBit, distBit, ops);
      litLengths = codeLengths(parsed.litCounts, 15);
      distLengths = codeLengths(parsed.distCounts, 15);
      if (parsed.distCounts.every((c) => c === 0)) distLengths = [1].concat(new Array(29).fill(0));
    }
    emitBlock(w, ops, parsed.count, litLengths, distLengths, isLast, data, bstart, bend);
  }
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// Node's zlib at its best, for comparison: level 9 with the default and
// the filtered strategies (filtered data favours the filtered strategy).
function zlibBest(data) {
  const a = deflateSync(data, { level: 9, memLevel: 9 });
  const b = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  return a.length <= b.length ? a : b;
}

// ---------------------------------------------------------------------------
// Screening: pick the form and filter choice, then write the PNG.
// ---------------------------------------------------------------------------

// The zlib level the screen weighs choices at.
const SCREEN_LEVEL = 6;

// The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of
// length, type and CRC around each chunk's data).
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered
// data, the smallest by zlib at SCREEN_LEVEL, the first on a tie.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, { level: SCREEN_LEVEL, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Squeeze one screenshot: screen its forms and filters, then compress the
// winner with the optimal-parse deflate and with zlib level 9, keeping the
// smaller stream — but only after the optimal-parse stream round-trips
// exactly through inflate, so a bug in it can never ship a broken PNG.
function squeezeImage(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const mine = squeezeDeflate(data);
  const theirs = zlibBest(data);
  let idat = theirs;
  if (mine.length <= theirs.length) {
    try {
      const back = inflateSync(mine);
      if (back.length === data.length) {
        let same = true;
        for (let i = 0; i < data.length; i++) {
          if (back[i] !== data[i]) {
            same = false;
            break;
          }
        }
        if (same) idat = mine;
      }
    } catch {
      // A stream that does not inflate is never shipped.
    }
  }
  return pngOfForm(width, height, form, idat);
}

// ---------------------------------------------------------------------------
// Main: every instance of the set, in one run.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeezeImage(image.rgba, image.width, image.height));
}

