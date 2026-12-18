// ZIP minimal (PKWARE APPNOTE 6.3) : écriture store/deflate, lecture store/deflate.
// Deflate via CompressionStream('deflate-raw') natif quand disponible ; sinon stockage brut.
// Pas de ZIP64 : chaque entrée et l'archive restent < 4 Go (largement suffisant ici).

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();

export function crc32(u8, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

const enc = new TextEncoder();
async function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return enc.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  throw new Error('Type de donnée ZIP non supporté');
}

async function streamBytes(u8, Stream, fmt) {
  const s = new Blob([u8]).stream().pipeThrough(new Stream(fmt));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
const canDeflate = typeof CompressionStream !== 'undefined';

function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

export class ZipWriter {
  constructor() { this.parts = []; this.central = []; this.offset = 0; this.count = 0; }

  /** @param {string} name chemin dans l'archive (UTF-8) @param {{compress?:boolean}} o */
  async add(name, data, { compress = false } = {}) {
    const raw = await toBytes(data);
    const crc = crc32(raw);
    let body = raw, method = 0;
    if (compress && canDeflate && raw.length > 64) {
      const z = await streamBytes(raw, CompressionStream, 'deflate-raw');
      if (z.length < raw.length) { body = z; method = 8; }
    }
    const nameBytes = enc.encode(name);
    const [time, date] = dosDateTime();
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, method, true); lh.setUint16(10, time, true); lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, body.length, true); lh.setUint32(22, raw.length, true);
    lh.setUint16(26, nameBytes.length, true); lh.setUint16(28, 0, true);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, method, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, body.length, true); ch.setUint32(24, raw.length, true);
    ch.setUint16(28, nameBytes.length, true); ch.setUint32(42, this.offset, true);
    this.parts.push(new Blob([lh.buffer, nameBytes, body]));
    this.central.push(new Uint8Array(ch.buffer), nameBytes);
    this.offset += 30 + nameBytes.length + body.length;
    this.count++;
  }

  finish() {
    const cdSize = this.central.reduce((s, p) => s + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, this.count, true); end.setUint16(10, this.count, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, this.offset, true);
    return new Blob([...this.parts, ...this.central, end.buffer], { type: 'application/zip' });
  }
}

/**
 * Lit une archive ZIP.
 * @returns {Promise<Map<string, {bytes:()=>Promise<Uint8Array>, text:()=>Promise<string>}>>}
 */
export async function readZip(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Archive ZIP invalide');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = new Map();
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Répertoire central corrompu');
    const method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    const dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const slice = buf.subarray(dataStart, dataStart + csize);
    const bytes = async () => {
      let raw;
      if (method === 0) raw = slice;
      else if (method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('Deflate non supporté par ce navigateur');
        raw = await streamBytes(slice, DecompressionStream, 'deflate-raw');
      } else throw new Error(`Méthode ZIP ${method} non supportée`);
      if (crc32(raw) !== crc) throw new Error(`CRC invalide : ${name}`);
      return raw;
    };
    out.set(name, { bytes, text: async () => dec.decode(await bytes()) });
  }
  return out;
}
