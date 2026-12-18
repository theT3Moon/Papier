// Rendu hors ligne et exports : MP4 (H.264+AAC), WebM (VP9+Opus), GIF, séquence PNG (ZIP), projet (ZIP).
// Le rendu est déterministe : chaque image est calculée à son index exact (aucune dépendance au temps réel),
// encodée par WebCodecs avec horodatage explicite → zéro image perdue, quelle que soit la machine.
// Repli sans WebCodecs : MediaRecorder sur captureStream(0) piloté image par image (requestFrame).
import { evaluateScene, FORMATS, migrate } from '../core/project.js';
import { Renderer, clipMatrix, hexToRgb } from '../engine/webgl-renderer.js';
import { ZipWriter, readZip } from './zip.js';
import { GifEncoder, gifDelays } from './gif-encoder.js';
import { WebMMuxer } from './webm-muxer.js';
import { MP4Muxer } from './mp4-muxer.js';
import * as db from '../core/db.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class Cancelled extends Error { constructor() { super('Export annulé'); } }

/** Dimensions d'export (paires, requis par H.264 4:2:0). */
export function exportSize(doc, scale = 1) {
  const [W, H] = FORMATS[doc.format];
  return [Math.max(2, Math.round((W * scale) / 2) * 2), Math.max(2, Math.round((H * scale) / 2) * 2)];
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** Dessine l'image f du document dans le tampon du renderer (w×h, super-échantillonnage ss). */
export function renderDocFrame(renderer, doc, assets, f, w, h, ss, { transparent = false } = {}) {
  const [FW] = FORMATS[doc.format];
  const scene = evaluateScene(doc, f, assets);
  const bg = hexToRgb(doc.settings.background);
  renderer.renderSupersampled(w, h, ss, (sw, sh) => {
    if (transparent) renderer.clear(0, 0, 0, 0); else renderer.clear(bg[0], bg[1], bg[2], 1);
    const k = sw / FW;
    renderer.drawScene(scene, clipMatrix(sw, sh, k), assets, {
      boilAmp: doc.settings.boil.enabled ? doc.settings.boil.amp : 0,
      dof: doc.settings.dof,
    });
  });
}

async function decodeAudioAsset(assets, id) {
  const a = assets.get(id);
  if (!a || !a.blob) return null;
  const buf = await a.blob.arrayBuffer();
  const ctx = new OfflineAudioContext(2, 1, 48000);
  return ctx.decodeAudioData(buf);
}

/** Mixe la piste audio sur la durée exacte de l'animation (offset en secondes, négatif = rogne le début). */
export async function renderAudio(doc, assets, sampleRate = 48000) {
  if (!doc.audio || !doc.audio.asset) return null;
  const src = await decodeAudioAsset(assets, doc.audio.asset);
  if (!src) return null;
  const dur = doc.length / doc.fps;
  const ctx = new OfflineAudioContext(2, Math.ceil(dur * sampleRate), sampleRate);
  const node = ctx.createBufferSource();
  node.buffer = src;
  const gain = ctx.createGain(); gain.gain.value = doc.audio.gain ?? 1;
  node.connect(gain).connect(ctx.destination);
  const off = doc.audio.offset || 0;
  if (off >= 0) node.start(off); else node.start(0, -off);
  return ctx.startRendering();
}

function audioChunks(buffer, frames = 1024) {
  const out = [], ch = buffer.numberOfChannels, n = buffer.length, sr = buffer.sampleRate;
  const chans = Array.from({ length: ch }, (_, c) => buffer.getChannelData(c));
  for (let s = 0; s < n; s += frames) {
    const len = Math.min(frames, n - s), planar = new Float32Array(len * ch);
    for (let c = 0; c < ch; c++) planar.set(chans[c].subarray(s, s + len), c * len);
    out.push(new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: len, numberOfChannels: ch, timestamp: Math.round((s / sr) * 1e6), data: planar }));
  }
  return out;
}

function h264Codec(w, h) {
  const mbps = Math.ceil(w / 16) * Math.ceil(h / 16);
  const level = mbps <= 3600 ? '1f' : mbps <= 8192 ? '28' : mbps <= 22080 ? '32' : '33';
  return [`avc1.42E0${level}`, `avc1.4D40${level}`, `avc1.6400${level}`];
}

async function pickVideoConfig(container, w, h, fps) {
  const bitrate = Math.round(w * h * fps * 0.12);
  const candidates = container === 'mp4'
    ? h264Codec(w, h).map((codec) => ({ codec, avc: { format: 'avc' } }))
    : [{ codec: 'vp09.00.40.08' }, { codec: 'vp09.00.10.08' }, { codec: 'vp8' }];
  for (const c of candidates) {
    const cfg = { ...c, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality' };
    try { const s = await VideoEncoder.isConfigSupported(cfg); if (s.supported) return cfg; } catch { /* suivant */ }
  }
  return null;
}

async function pickAudioConfig(container, sr) {
  const codec = container === 'mp4' ? 'mp4a.40.2' : 'opus';
  const cfg = { codec, sampleRate: sr, numberOfChannels: 2, bitrate: 160000 };
  try { const s = await AudioEncoder.isConfigSupported(cfg); return s.supported ? cfg : null; } catch { return null; }
}

/**
 * Exporte une vidéo image par image.
 * @param {{container:'mp4'|'webm', scale:number, ss:number, onProgress?:(p:number,msg:string)=>void, signal?:{cancelled:boolean}}} o
 * @returns {Promise<{blob:Blob, note?:string}>}
 */
export async function exportVideo(doc, assets, { container = 'mp4', scale = 1, ss = 2, onProgress = () => {}, signal = {} } = {}) {
  const [w, h] = exportSize(doc, scale);
  const fps = doc.fps, total = doc.length;
  const canvas = makeCanvas(w, h);
  const renderer = new Renderer(canvas, { preserve: true, alpha: false, antialias: false });
  try {
    if (typeof VideoEncoder === 'undefined') {
      if (container === 'mp4') throw new Error('MP4 indisponible : ce navigateur ne fournit pas WebCodecs. Choisir WebM.');
      return { blob: await recordFallback(doc, assets, renderer, canvas, w, h, ss, onProgress, signal), note: 'Repli MediaRecorder (sans WebCodecs)' };
    }
    const vcfg = await pickVideoConfig(container, w, h, fps);
    if (!vcfg) throw new Error(`Aucun encodeur ${container === 'mp4' ? 'H.264' : 'VP9/VP8'} disponible pour ${w}×${h}`);
    let audioBuf = null, acfg = null, note;
    if (doc.audio && typeof AudioEncoder !== 'undefined') {
      audioBuf = await renderAudio(doc, assets, 48000);
      acfg = audioBuf ? await pickAudioConfig(container, 48000) : null;
      if (audioBuf && !acfg) note = 'Audio non encodable par ce navigateur : vidéo exportée sans son';
    }
    const muxer = container === 'mp4'
      ? new MP4Muxer({ video: { width: w, height: h, fps }, audio: acfg ? { sampleRate: 48000, channels: 2 } : null })
      : new WebMMuxer({ video: { codec: vcfg.codec.startsWith('vp8') ? 'V_VP8' : 'V_VP9', width: w, height: h, fps }, audio: acfg ? { sampleRate: 48000, channels: 2 } : null });
    let encErr = null;
    const venc = new VideoEncoder({ output: (c, m) => muxer.addVideo(c, m), error: (e) => { encErr = e; } });
    venc.configure(vcfg);
    const gop = fps * 2;
    for (let f = 0; f < total; f++) {
      if (signal.cancelled) throw new Cancelled();
      if (encErr) throw encErr;
      renderDocFrame(renderer, doc, assets, f, w, h, ss);
      const frame = new VideoFrame(canvas, { timestamp: Math.round((f * 1e6) / fps), duration: Math.round(1e6 / fps) });
      venc.encode(frame, { keyFrame: f % gop === 0 });
      frame.close();
      while (venc.encodeQueueSize > 3) await sleep(1);
      if (f % 2 === 0) { onProgress((f + 1) / total * 0.92, `Image ${f + 1}/${total}`); await sleep(0); }
    }
    await venc.flush(); venc.close();
    if (encErr) throw encErr;
    if (acfg && audioBuf) {
      onProgress(0.95, 'Audio');
      const aenc = new AudioEncoder({ output: (c, m) => muxer.addAudio(c, m), error: (e) => { encErr = e; } });
      aenc.configure(acfg);
      for (const d of audioChunks(audioBuf, container === 'mp4' ? 1024 : 960)) { aenc.encode(d); d.close(); }
      await aenc.flush(); aenc.close();
      if (encErr) throw encErr;
    }
    onProgress(1, 'Assemblage');
    return { blob: muxer.finish(), note };
  } finally {
    const lose = renderer.gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
  }
}

async function recordFallback(doc, assets, renderer, canvas, w, h, ss, onProgress, signal) {
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0];
  const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.round(w * h * doc.fps * 0.12) });
  const parts = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start();
  const dt = 1000 / doc.fps;
  for (let f = 0; f < doc.length; f++) {
    if (signal.cancelled) { rec.stop(); throw new Cancelled(); }
    const t0 = performance.now();
    renderDocFrame(renderer, doc, assets, f, w, h, ss);
    track.requestFrame();
    onProgress((f + 1) / doc.length, `Image ${f + 1}/${doc.length} (temps réel)`);
    await sleep(Math.max(0, dt - (performance.now() - t0)));
  }
  rec.stop(); await done;
  return new Blob(parts, { type: 'video/webm' });
}

/**
 * GIF animé : largeur cible, tramage contrôlé, transparence optionnelle.
 * @param {{width:number, dither:'none'|'bayer'|'fs', strength:number, transparent:boolean, ss:number}} o
 */
export async function exportGif(doc, assets, { width = 480, dither = 'fs', strength = 0.8, transparent = false, ss = 2, onProgress = () => {}, signal = {} } = {}) {
  const [FW, FH] = FORMATS[doc.format];
  const w = Math.round(width), h = Math.round((width * FH) / FW);
  const canvas = makeCanvas(w, h);
  const renderer = new Renderer(canvas, { preserve: true, alpha: transparent, antialias: false });
  try {
    const gif = new GifEncoder(w, h, { loop: 0, dither, strength, transparent });
    const delays = gifDelays(doc.length, doc.fps);
    for (let f = 0; f < doc.length; f++) {
      if (signal.cancelled) throw new Cancelled();
      renderDocFrame(renderer, doc, assets, f, w, h, ss, { transparent });
      gif.addFrame(renderer.readPixels(w, h), delays[f]);
      onProgress((f + 1) / doc.length, `Image ${f + 1}/${doc.length}`);
      await sleep(0);
    }
    return { blob: gif.finish() };
  } finally {
    const lose = renderer.gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
  }
}

function canvasBlob(canvas, type = 'image/png') {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Encodage PNG impossible'))), type));
}

/** Séquence PNG (transparente si demandé), empaquetée en ZIP « nom_0000.png ». */
export async function exportPngSequence(doc, assets, { scale = 1, ss = 2, transparent = true, onProgress = () => {}, signal = {} } = {}) {
  const [w, h] = exportSize(doc, scale);
  const canvas = makeCanvas(w, h);
  const renderer = new Renderer(canvas, { preserve: true, alpha: true, antialias: false });
  try {
    const zip = new ZipWriter();
    const base = doc.name.replace(/[^\p{L}\p{N}_-]+/gu, '_') || 'frame';
    for (let f = 0; f < doc.length; f++) {
      if (signal.cancelled) throw new Cancelled();
      renderDocFrame(renderer, doc, assets, f, w, h, ss, { transparent });
      await zip.add(`${base}_${String(f).padStart(4, '0')}.png`, await canvasBlob(canvas));
      onProgress((f + 1) / doc.length, `Image ${f + 1}/${doc.length}`);
    }
    return { blob: zip.finish() };
  } finally {
    const lose = renderer.gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
  }
}

/* ───────────────────────────── Projet ⇄ ZIP ───────────────────────────── */

const TYPED = { Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Uint8ClampedArray };

/** Sérialise le document et tous ses assets (PNG/blobs bruts, tableaux typés en binaire). */
export async function exportProject(doc, assets) {
  const zip = new ZipWriter();
  await zip.add('project.json', JSON.stringify(doc), { compress: true });
  const ids = [...assets.mem.keys()];
  const manifest = [];
  for (const id of ids) {
    const a = assets.get(id);
    const meta = {};
    for (const [k, v] of Object.entries(a)) {
      if (k === 'bitmap' || k === 'alpha' || k === 'projectId') continue;
      if (v instanceof Blob) { const f = `assets/${id}.${k}.bin`; await zip.add(f, v); meta[k] = { __blob: v.type, file: f }; }
      else if (ArrayBuffer.isView(v)) { const f = `assets/${id}.${k}.bin`; await zip.add(f, new Uint8Array(v.buffer, v.byteOffset, v.byteLength), { compress: true }); meta[k] = { __typed: v.constructor.name, file: f }; }
      else meta[k] = v;
    }
    manifest.push(meta);
  }
  await zip.add('assets.json', JSON.stringify(manifest), { compress: true });
  return zip.finish();
}

/**
 * Importe un projet ZIP : nouveaux identifiants (projet + assets) pour éviter toute collision.
 * @returns {Promise<Object>} document migré, assets écrits en base
 */
export async function importProject(blob, newId) {
  const files = await readZip(blob);
  if (!files.has('project.json')) throw new Error('project.json absent de l’archive');
  let json = await files.get('project.json').text();
  const manifest = files.has('assets.json') ? JSON.parse(await files.get('assets.json').text()) : [];
  const remap = new Map(manifest.map((m) => [m.id, newId('ast')]));
  for (const [o, n] of remap) json = json.split(o).join(n);
  const doc = migrate(JSON.parse(json));
  doc.id = newId('prj');
  doc.name = `${doc.name} (import)`;
  const recs = [];
  for (const m of manifest) {
    const rec = { id: remap.get(m.id), projectId: doc.id };
    for (const [k, v] of Object.entries(m)) {
      if (k === 'id') continue;
      if (v && v.__blob !== undefined) rec[k] = new Blob([await files.get(v.file).bytes()], { type: v.__blob });
      else if (v && v.__typed) { const b = await files.get(v.file).bytes(); const C = TYPED[v.__typed]; rec[k] = new C(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }
      else rec[k] = v;
    }
    recs.push(rec);
  }
  await db.putMany('assets', recs);
  return doc;
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * Enregistre un Blob.
 * - Navigateur / PWA : ancre de téléchargement.
 * - APK Capacitor : la WebView Android ignore l'attribut download → écriture via le plugin natif
 *   Filesystem (dossier Documents) puis feuille de partage système via le plugin Share.
 * @returns {Promise<string>} emplacement lisible par l'utilisateur
 */
export async function download(blob, filename) {
  const cap = globalThis.Capacitor;
  if (cap && cap.isNativePlatform && cap.isNativePlatform() && cap.Plugins && cap.Plugins.Filesystem) {
    const { Filesystem, Share } = cap.Plugins;
    const res = await Filesystem.writeFile({ path: `PapierStudio/${filename}`, data: await blobToBase64(blob), directory: 'DOCUMENTS', recursive: true });
    if (Share) { try { await Share.share({ title: filename, url: res.uri }); } catch { /* partage annulé */ } }
    return `Documents/PapierStudio/${filename}`;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return filename;
}
