// Muxer MP4 (ISO BMFF) non fragmenté, « faststart » (moov avant mdat), pour flux WebCodecs :
// vidéo H.264 (avcC fourni par VideoEncoder, format 'avc') + audio AAC-LC optionnel.
// Profil Constrained Baseline imposé côté encodeur → aucune image B → pas de table ctts.

const te = new TextEncoder();
function concat(parts) {
  const len = parts.reduce((s, p) => s + p.length, 0), out = new Uint8Array(len);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u8 = (...v) => Uint8Array.from(v);
function u16(v) { return u8((v >>> 8) & 255, v & 255); }
function u32(v) { return u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); }
const fourcc = (s) => te.encode(s);
function box(type, ...parts) {
  const body = concat(parts.flat());
  return concat([u32(8 + body.length), fourcc(type), body]);
}
function fullbox(type, version, flags, ...parts) {
  return box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
}
const MATRIX = concat([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
const zeros = (n) => new Uint8Array(n);

function descr(tag, payload) {
  // Longueur sur 4 octets (forme étendue) : toujours valide quelle que soit la taille.
  const n = payload.length;
  return concat([u8(tag, 0x80 | ((n >> 21) & 127), 0x80 | ((n >> 14) & 127), 0x80 | ((n >> 7) & 127), n & 127), payload]);
}

export class MP4Muxer {
  /** @param {{video:{width:number,height:number,fps:number}, audio?:{sampleRate:number,channels:number}}} o */
  constructor({ video, audio = null }) {
    this.video = video; this.audio = audio;
    this.v = []; this.a = []; this.avcC = null; this.asc = null;
  }
  addVideo(chunk, meta) {
    if (meta && meta.decoderConfig && meta.decoderConfig.description && !this.avcC) this.avcC = new Uint8Array(meta.decoderConfig.description);
    const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
    this.v.push({ data, key: chunk.type === 'key', t: chunk.timestamp });
  }
  addAudio(chunk, meta) {
    if (meta && meta.decoderConfig && meta.decoderConfig.description && !this.asc) this.asc = new Uint8Array(meta.decoderConfig.description);
    const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
    this.a.push({ data, t: chunk.timestamp, d: chunk.duration });
  }

  _trak(id, kind, samples, timescale, delta, movieDur, mediaDur, stsd, offsets) {
    const tkhd = fullbox('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(movieDur), zeros(8), u16(0), u16(0),
      u16(kind === 'soun' ? 0x0100 : 0), u16(0), MATRIX,
      u32(kind === 'vide' ? this.video.width << 16 : 0), u32(kind === 'vide' ? this.video.height << 16 : 0));
    const mdhd = fullbox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(mediaDur), u16(0x55c4), u16(0));
    const hdlr = fullbox('hdlr', 0, 0, u32(0), fourcc(kind), zeros(12), te.encode(kind === 'vide' ? 'VideoHandler\0' : 'SoundHandler\0'));
    const xmhd = kind === 'vide' ? fullbox('vmhd', 0, 1, zeros(8)) : fullbox('smhd', 0, 0, u16(0), u16(0));
    const dinf = box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('url ', 0, 1)));
    const stts = fullbox('stts', 0, 0, u32(1), u32(samples.length), u32(delta));
    const stsc = fullbox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
    const stsz = fullbox('stsz', 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.data.length)));
    const stco = fullbox('stco', 0, 0, u32(offsets.length), ...offsets.map((o) => u32(o)));
    const parts = [stsd, stts, stsc, stsz, stco];
    if (kind === 'vide') {
      const keys = []; samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
      if (keys.length < samples.length) parts.splice(2, 0, fullbox('stss', 0, 0, u32(keys.length), ...keys.map((k) => u32(k))));
    }
    const stbl = box('stbl', ...parts);
    return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', xmhd, dinf, stbl)));
  }

  _moov(vOffsets, aOffsets) {
    const { video, audio } = this;
    const vts = 90000, vdelta = Math.round(vts / video.fps);
    const vMedia = this.v.length * vdelta;
    const movieDur = Math.round((vMedia / vts) * 1000);
    const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(video.width), u16(video.height),
      u32(0x00480000), u32(0x00480000), u32(0), u16(1), zeros(32), u16(0x0018), u16(0xffff), box('avcC', this.avcC));
    const traks = [this._trak(1, 'vide', this.v, vts, vdelta, movieDur, vMedia, fullbox('stsd', 0, 0, u32(1), avc1), vOffsets)];
    if (audio && this.a.length && this.asc) {
      const ats = audio.sampleRate, adelta = 1024, aMedia = this.a.length * adelta;
      const esds = fullbox('esds', 0, 0, descr(0x03, concat([u16(1), u8(0),
        descr(0x04, concat([u8(0x40, 0x15), u8(0, 0, 0), u32(192000), u32(128000), descr(0x05, this.asc)])),
        descr(0x06, u8(0x02))])));
      const mp4a = box('mp4a', zeros(6), u16(1), zeros(8), u16(audio.channels), u16(16), u16(0), u16(0), u32(ats << 16), esds);
      traks.push(this._trak(2, 'soun', this.a, ats, adelta, Math.round((aMedia / ats) * 1000), aMedia, fullbox('stsd', 0, 0, u32(1), mp4a), aOffsets));
    }
    const mvhd = fullbox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDur), u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(traks.length + 1));
    return box('moov', mvhd, ...traks);
  }

  finish() {
    if (!this.avcC) throw new Error('Configuration H.264 (avcC) absente : encodeur non initialisé');
    const ftyp = box('ftyp', fourcc('isom'), u32(0x200), fourcc('isom'), fourcc('iso2'), fourcc('avc1'), fourcc('mp41'));
    const useAudio = this.audio && this.a.length && this.asc;
    const samples = this.v.concat(useAudio ? this.a : []);
    const mdatSize = 8 + samples.reduce((s, x) => s + x.data.length, 0);
    // Passe 1 : taille du moov avec offsets fictifs (stco = 4 octets fixes → taille identique en passe 2).
    const zeroV = this.v.map(() => 0), zeroA = useAudio ? this.a.map(() => 0) : [];
    const moovSize = this._moov(zeroV, zeroA).length;
    let off = ftyp.length + moovSize + 8;
    const vOff = this.v.map((s) => { const o = off; off += s.data.length; return o; });
    const aOff = useAudio ? this.a.map((s) => { const o = off; off += s.data.length; return o; }) : [];
    const moov = this._moov(vOff, aOff);
    if (moov.length !== moovSize) throw new Error('Incohérence de taille moov');
    return new Blob([ftyp, moov, u32(mdatSize), fourcc('mdat'), ...samples.map((s) => s.data)], { type: 'video/mp4' });
  }
}
