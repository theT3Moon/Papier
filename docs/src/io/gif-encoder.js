// Encodeur GIF89a autonome.
// - Palette locale par image : coupe médiane (median cut) sur histogramme RGB555 pondéré.
// - Tramage contrôlé : aucun | Bayer 4×4 ordonné | Floyd-Steinberg serpentin, intensité réglable.
// - Transparence binaire (alpha < 128 → index réservé 255), disposition « restaurer le fond ».
// - LZW à table directe (préfixe·256 + octet) avec tampons de génération : pas de réinitialisation coûteuse.
// - Délais cumulés exacts : 12 i/s → 8,9,8,8,9,8… cs, sans dérive.

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function medianCut(rgba, n, maxColors, transparent) {
  const hist = new Uint32Array(32768);
  for (let i = 0; i < n; i++) {
    if (transparent && rgba[4 * i + 3] < 128) continue;
    hist[((rgba[4 * i] >> 3) << 10) | ((rgba[4 * i + 1] >> 3) << 5) | (rgba[4 * i + 2] >> 3)]++;
  }
  const bins = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) bins.push(k);
  if (!bins.length) return [[0, 0, 0]];
  const ch = (k, c) => (c === 0 ? (k >> 10) & 31 : c === 1 ? (k >> 5) & 31 : k & 31);
  const makeBox = (list) => {
    let lo = [31, 31, 31], hi = [0, 0, 0], count = 0;
    for (const k of list) { for (let c = 0; c < 3; c++) { const v = ch(k, c); if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; } count += hist[k]; }
    return { list, lo, hi, count };
  };
  const boxes = [makeBox(bins)];
  while (boxes.length < maxColors) {
    let best = -1, score = 0;
    boxes.forEach((b, i) => {
      if (b.list.length < 2) return;
      const r = Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1], b.hi[2] - b.lo[2]);
      const s = r * Math.sqrt(b.count);
      if (s > score) { score = s; best = i; }
    });
    if (best < 0) break;
    const b = boxes[best];
    const ranges = [0, 1, 2].map((c) => b.hi[c] - b.lo[c]);
    const c = ranges.indexOf(Math.max(...ranges));
    b.list.sort((p, q) => ch(p, c) - ch(q, c));
    let acc = 0, cut = 0;
    for (; cut < b.list.length - 1; cut++) { acc += hist[b.list[cut]]; if (acc >= b.count / 2) break; }
    cut = Math.min(cut, b.list.length - 2); // un bac dominant (fond papier) ne doit jamais vider la moitié droite
    const left = b.list.slice(0, cut + 1), right = b.list.slice(cut + 1);
    if (!right.length) break;
    boxes.splice(best, 1, makeBox(left), makeBox(right));
  }
  return boxes.map((b) => {
    let r = 0, g = 0, bl = 0;
    for (const k of b.list) { const w = hist[k]; r += (((k >> 10) & 31) * 8 + 4) * w; g += (((k >> 5) & 31) * 8 + 4) * w; bl += ((k & 31) * 8 + 4) * w; }
    return [Math.round(r / b.count), Math.round(g / b.count), Math.round(bl / b.count)];
  });
}

class Nearest {
  constructor(palette) { this.p = palette; this.cache = new Int16Array(32768).fill(-1); }
  find(r, g, b) {
    r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; b = b < 0 ? 0 : b > 255 ? 255 : b;
    const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let c = this.cache[k];
    if (c >= 0) return c;
    const p = this.p; let bd = Infinity;
    const rr = (r & 0xf8) + 4, gg = (g & 0xf8) + 4, bb = (b & 0xf8) + 4;
    for (let i = 0; i < p.length; i++) {
      const dr = rr - p[i][0], dg = gg - p[i][1], db = bb - p[i][2];
      const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < bd) { bd = d; c = i; }
    }
    this.cache[k] = c;
    return c;
  }
}

class ByteSink {
  constructor() { this.chunks = []; this.buf = new Uint8Array(1 << 16); this.n = 0; }
  byte(b) { if (this.n === this.buf.length) this.flush(); this.buf[this.n++] = b; }
  bytes(arr) { for (let i = 0; i < arr.length; i++) this.byte(arr[i]); }
  u16(v) { this.byte(v & 255); this.byte((v >> 8) & 255); }
  flush() { if (this.n) { this.chunks.push(this.buf.slice(0, this.n)); this.n = 0; } }
  blob() { this.flush(); return new Blob(this.chunks, { type: 'image/gif' }); }
}

function lzw(indices, minCode, sink) {
  const clear = 1 << minCode, eoi = clear + 1;
  const table = new Int32Array(4096 * 256), gen = new Uint16Array(4096 * 256);
  let generation = 1, next = eoi + 1, size = minCode + 1;
  let acc = 0, bits = 0;
  const block = new Uint8Array(255); let bl = 0;
  const outByte = (b) => { block[bl++] = b; if (bl === 255) { sink.byte(255); sink.bytes(block); bl = 0; } };
  const emit = (code) => { acc |= code << bits; bits += size; while (bits >= 8) { outByte(acc & 255); acc >>>= 8; bits -= 8; } };
  sink.byte(minCode);
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = prefix * 256 + k;
    if (gen[key] === generation) { prefix = table[key]; continue; }
    emit(prefix);
    if (next < 4096) {
      table[key] = next; gen[key] = generation;
      if (next === (1 << size) && size < 12) size++;
      next++;
    } else {
      emit(clear);
      generation++; if (generation === 65535) { gen.fill(0); generation = 1; }
      next = eoi + 1; size = minCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) outByte(acc & 255);
  if (bl) { sink.byte(bl); sink.bytes(block.subarray(0, bl)); }
  sink.byte(0);
}

export class GifEncoder {
  /**
   * @param {number} width @param {number} height
   * @param {{loop?:number, dither?:'none'|'bayer'|'fs', strength?:number, transparent?:boolean}} o
   */
  constructor(width, height, { loop = 0, dither = 'fs', strength = 0.8, transparent = false } = {}) {
    Object.assign(this, { width, height, dither, strength, transparent });
    this.sink = new ByteSink();
    const s = this.sink;
    s.bytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    s.u16(width); s.u16(height);
    s.byte(0x00); s.byte(0); s.byte(0); // pas de palette globale
    s.bytes([0x21, 0xff, 0x0b, ...'NETSCAPE2.0'.split('').map((c) => c.charCodeAt(0)), 0x03, 0x01]);
    s.u16(loop); s.byte(0);
  }

  /** @param {Uint8ClampedArray} rgba non prémultiplié @param {number} delayCs */
  addFrame(rgba, delayCs) {
    const { width: w, height: h, transparent } = this, n = w * h;
    const palette = medianCut(rgba, n, transparent ? 255 : 256, transparent);
    const near = new Nearest(palette);
    const idx = new Uint8Array(n);
    const tIndex = 255;
    if (this.dither === 'fs') {
      const s = this.strength;
      let cur = new Float32Array((w + 2) * 3), nxt = new Float32Array((w + 2) * 3);
      for (let y = 0; y < h; y++) {
        const ltr = (y & 1) === 0;
        for (let k = 0; k < w; k++) {
          const x = ltr ? k : w - 1 - k, i = y * w + x, e = (x + 1) * 3;
          if (transparent && rgba[4 * i + 3] < 128) { idx[i] = tIndex; continue; }
          const r = rgba[4 * i] + cur[e], g = rgba[4 * i + 1] + cur[e + 1], b = rgba[4 * i + 2] + cur[e + 2];
          const c = near.find(Math.round(r), Math.round(g), Math.round(b));
          idx[i] = c;
          const er = (r - palette[c][0]) * s, eg = (g - palette[c][1]) * s, eb = (b - palette[c][2]) * s;
          const dir = ltr ? 3 : -3;
          for (let q = 0; q < 3; q++) {
            const err = q === 0 ? er : q === 1 ? eg : eb;
            cur[e + dir + q] += err * 7 / 16;
            nxt[e - dir + q] += err * 3 / 16;
            nxt[e + q] += err * 5 / 16;
            nxt[e + dir + q] += err / 16;
          }
        }
        [cur, nxt] = [nxt, cur]; nxt.fill(0);
      }
    } else {
      const amp = this.dither === 'bayer' ? 24 * this.strength : 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (transparent && rgba[4 * i + 3] < 128) { idx[i] = tIndex; continue; }
        const t = amp ? (BAYER4[(y & 3) * 4 + (x & 3)] / 16 - 0.47) * amp : 0;
        idx[i] = near.find(Math.round(rgba[4 * i] + t), Math.round(rgba[4 * i + 1] + t), Math.round(rgba[4 * i + 2] + t));
      }
    }
    const s = this.sink;
    s.bytes([0x21, 0xf9, 0x04, transparent ? (2 << 2) | 1 : (1 << 2)]);
    s.u16(Math.max(2, Math.round(delayCs)));
    s.byte(transparent ? tIndex : 0); s.byte(0);
    s.byte(0x2c); s.u16(0); s.u16(0); s.u16(w); s.u16(h);
    s.byte(0x80 | 7); // palette locale 256 entrées
    for (let i = 0; i < 256; i++) { const c = palette[i] || [0, 0, 0]; s.byte(c[0]); s.byte(c[1]); s.byte(c[2]); }
    lzw(idx, 8, s);
  }

  finish() { this.sink.byte(0x3b); return this.sink.blob(); }
}

/** Délais GIF (centièmes) sans dérive cumulée pour une cadence donnée. */
export function gifDelays(count, fps) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(Math.round(((i + 1) * 100) / fps) - Math.round((i * 100) / fps));
  return out;
}
