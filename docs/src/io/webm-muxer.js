// Muxer WebM (Matroska) en mémoire pour flux WebCodecs : vidéo VP8/VP9/AV1 + audio Opus optionnel.
// Structure écrite : EBML › Segment { Info, Tracks, Cues, Cluster* } avec tailles connues
// (tout est en mémoire → index Cues placé avant les clusters, recherche immédiate dans les lecteurs).

const te = new TextEncoder();

function concat(parts) {
  const len = parts.reduce((s, p) => s + p.length, 0), out = new Uint8Array(len);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function vintSize(n) {
  for (let l = 1; l <= 8; l++) if (n < 2 ** (7 * l) - 1) {
    const out = new Uint8Array(l);
    let v = n;
    for (let i = l - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
    out[0] |= 1 << (8 - l);
    return out;
  }
  throw new Error('Élément EBML trop grand');
}
function idBytes(id) {
  const b = []; let v = id;
  while (v > 0) { b.unshift(v & 255); v = Math.floor(v / 256); }
  return Uint8Array.from(b);
}
function el(id, payload) {
  const body = Array.isArray(payload) ? concat(payload) : payload;
  return concat([idBytes(id), vintSize(body.length), body]);
}
function uint(n, width = 0) {
  const b = []; let v = n;
  do { b.unshift(v % 256); v = Math.floor(v / 256); } while (v > 0);
  while (b.length < width) b.unshift(0);
  return Uint8Array.from(b);
}
function f64(x) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, x); return b; }
const str = (s) => te.encode(s);

function opusHead(channels, sampleRate, preSkip = 312) {
  const b = new Uint8Array(19), dv = new DataView(b.buffer);
  b.set(te.encode('OpusHead')); b[8] = 1; b[9] = channels;
  dv.setUint16(10, preSkip, true); dv.setUint32(12, sampleRate, true); dv.setInt16(16, 0, true); b[18] = 0;
  return b;
}

export class WebMMuxer {
  /**
   * @param {{video:{codec:string,width:number,height:number,fps:number}, audio?:{sampleRate:number,channels:number}}} o
   *  codec : 'V_VP9' | 'V_VP8' | 'V_AV1'
   */
  constructor({ video, audio = null }) {
    this.video = video; this.audio = audio;
    this.v = []; this.a = []; this.audioPrivate = null;
  }
  /** @param {EncodedVideoChunk} chunk */
  addVideo(chunk) {
    const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
    this.v.push({ t: chunk.timestamp / 1000, key: chunk.type === 'key', data, track: 1 });
  }
  /** @param {EncodedAudioChunk} chunk @param {EncodedAudioChunkMetadata} meta */
  addAudio(chunk, meta) {
    if (meta && meta.decoderConfig && meta.decoderConfig.description && !this.audioPrivate) this.audioPrivate = new Uint8Array(meta.decoderConfig.description);
    const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
    this.a.push({ t: chunk.timestamp / 1000, key: true, data, track: 2 });
  }

  finish() {
    const { video, audio } = this;
    const frameNs = Math.round(1e9 / video.fps);
    const durationMs = this.v.length ? this.v[this.v.length - 1].t + 1000 / video.fps : 0;
    const ebml = el(0x1a45dfa3, [
      el(0x4286, uint(1)), el(0x42f7, uint(1)), el(0x42f2, uint(4)), el(0x42f3, uint(8)),
      el(0x4282, str('webm')), el(0x4287, uint(4)), el(0x4285, uint(2)),
    ]);
    const info = el(0x1549a966, [el(0x2ad7b1, uint(1000000)), el(0x4d80, str('PAPIER-STUDIO')), el(0x5741, str('PAPIER-STUDIO')), el(0x4489, f64(durationMs))]);
    const tracks = [el(0xae, [
      el(0xd7, uint(1)), el(0x73c5, uint(1)), el(0x83, uint(1)), el(0x86, str(video.codec)),
      el(0x23e383, uint(frameNs)), el(0x9c, uint(0)),
      el(0xe0, [el(0xb0, uint(video.width)), el(0xba, uint(video.height))]),
    ])];
    if (audio && this.a.length) {
      tracks.push(el(0xae, [
        el(0xd7, uint(2)), el(0x73c5, uint(2)), el(0x83, uint(2)), el(0x86, str('A_OPUS')),
        el(0x63a2, this.audioPrivate || opusHead(audio.channels, audio.sampleRate)),
        el(0x56aa, uint(6500000)), el(0x56bb, uint(80000000)),
        el(0xe1, [el(0xb5, f64(audio.sampleRate)), el(0x9f, uint(audio.channels))]),
      ]));
    }
    const tracksEl = el(0x1654ae6b, tracks);
    // Entrelacement par horodatage ; nouveau cluster à chaque image clé vidéo ou tous les 30 s.
    const all = this.v.concat(audio ? this.a : []).sort((p, q) => p.t - q.t || p.track - q.track);
    const clusters = [];
    let cur = null;
    for (const s of all) {
      const isVKey = s.track === 1 && s.key;
      if (!cur || isVKey || s.t - cur.t0 > 30000) {
        if (cur) clusters.push(cur);
        cur = { t0: Math.floor(s.t), blocks: [], cue: isVKey };
      }
      const rel = Math.round(s.t - cur.t0);
      const head = new Uint8Array(4);
      head[0] = 0x80 | s.track; head[1] = (rel >> 8) & 255; head[2] = rel & 255; head[3] = s.key ? 0x80 : 0;
      cur.blocks.push(el(0xa3, concat([head, s.data])));
    }
    if (cur) clusters.push(cur);
    const clusterBytes = clusters.map((c) => el(0x1f43b675, [el(0xe7, uint(c.t0)), ...c.blocks]));
    // Cues : positions relatives au début des données du Segment (taille fixe 8 octets → calcul en une passe).
    const cuePoint = (t, pos) => el(0xbb, [el(0xb3, uint(t)), el(0xb7, [el(0xf7, uint(1)), el(0xf1, uint(pos, 8))])]);
    const cueEntries = clusters.map((c, i) => (c.cue ? i : -1)).filter((i) => i >= 0);
    const cuesSize = el(0x1c53bb6b, cueEntries.map((i) => cuePoint(clusters[i].t0, 0))).length;
    let pos = info.length + tracksEl.length + cuesSize;
    const offsets = clusterBytes.map((b) => { const p = pos; pos += b.length; return p; });
    const cues = el(0x1c53bb6b, cueEntries.map((i) => cuePoint(clusters[i].t0, offsets[i])));
    const segment = el(0x18538067, [info, tracksEl, cues, ...clusterBytes]);
    return new Blob([ebml, segment], { type: audio && this.a.length ? 'video/webm;codecs="vp9,opus"' : 'video/webm' });
  }
}
