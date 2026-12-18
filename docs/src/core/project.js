// Modèle de document, évaluation des pistes, scène, historique et magasin d'assets.
// Principe : le document (doc) est un JSON léger (transformations, clés, os) ; tout ce qui est lourd
// (textures PNG, maillages, poids, audio, masques) est un asset *immuable* adressé par identifiant.
// Une modification d'asset crée un nouvel identifiant : l'historique d'annulation n'a donc à stocker
// que des instantanés JSON du document, les assets étant partagés entre instantanés.
import * as db from './db.js';
import { mul, trs, translate, identity, hash01, hashString } from './math2d.js';
import { poseBones, skinPalette, sortBones } from '../engine/rig-engine.js';

export const ELEMENT_CHANNELS = ['x', 'y', 'rot', 'sx', 'sy', 'z', 'opacity'];
export const CAMERA_CHANNELS = ['x', 'y', 'zoom', 'rot', 'dolly', 'focus'];
export const EASE = Object.freeze({ STEP: 0, LINEAR: 1, SMOOTH: 2 });
export const FOCAL = 20;           // distance focale du multiplan, en unités Z
export const Z_MIN = -10, Z_MAX = 10;
export const FPS_CHOICES = [8, 12, 24];
export const FORMATS = Object.freeze({ '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:3': [1440, 1080] });

export function uid(prefix) {
  const r = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
  return `${prefix}_${r.slice(0, 16)}`;
}

export function createProject(name = 'Sans titre') {
  const now = Date.now();
  return {
    version: 1, id: uid('prj'), name, created: now, updated: now,
    fps: 12, length: 96, format: '16:9',
    camera: { rest: { x: 0, y: 0, zoom: 1, rot: 0, dolly: 0, focus: 0 }, tracks: {} },
    elements: [],
    sheets: [],
    audio: null,
    settings: {
      background: '#e8dcc8',
      ease: EASE.SMOOTH,
      autoKey: true,
      loop: true,
      onion: { enabled: false, before: 2, after: 1, opacity: 0.32, prevTint: '#c8503c', nextTint: '#3c78c8' },
      boil: { enabled: true, fps: 8, amp: 1.1, jitter: 0.5 },
      dof: { enabled: false, strength: 0.45 },
    },
  };
}

export function createElement({ name, texture, texW, texH, x = 0, y = 0, z = 0 }) {
  return {
    id: uid('el'), name, texture, texW, texH,
    mode: 'rigid', mesh: null,
    parent: null, pivot: [texW / 2, texH / 2],
    rest: { x, y, rot: 0, sx: 1, sy: 1, z, opacity: 1 },
    tracks: {}, bones: [], boneTracks: {},
    boil: true, visible: true, locked: false,
  };
}

/* ───────────────────────────── Pistes ───────────────────────────── */

export function evalTrack(keys, f, def) {
  if (!keys || keys.length === 0) return def;
  const n = keys.length;
  if (f <= keys[0].f) return keys[0].v;
  if (f >= keys[n - 1].f) return keys[n - 1].v;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (keys[m].f <= f) lo = m; else hi = m; }
  const a = keys[lo], b = keys[hi], t = (f - a.f) / (b.f - a.f);
  if (a.e === EASE.STEP) return a.v;
  if (a.e === EASE.LINEAR) return a.v + (b.v - a.v) * t;
  const s = t * t * (3 - 2 * t);
  return a.v + (b.v - a.v) * s;
}

export function setKey(tracks, ch, f, v, e) {
  const keys = tracks[ch] || (tracks[ch] = []);
  let lo = 0, hi = keys.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (keys[m].f < f) lo = m + 1; else hi = m; }
  if (keys[lo] && keys[lo].f === f) { keys[lo].v = v; if (e !== undefined) keys[lo].e = e; }
  else keys.splice(lo, 0, { f, v, e: e === undefined ? EASE.SMOOTH : e });
}

export function deleteKeysAt(tracks, f) {
  let n = 0;
  for (const ch of Object.keys(tracks)) {
    const before = tracks[ch].length;
    tracks[ch] = tracks[ch].filter((k) => k.f !== f);
    n += before - tracks[ch].length;
    if (!tracks[ch].length) delete tracks[ch];
  }
  return n;
}

export function moveKeys(tracks, from, to) {
  if (from === to) return;
  for (const ch of Object.keys(tracks)) {
    const keys = tracks[ch];
    const k = keys.find((q) => q.f === from); if (!k) continue;
    const clash = keys.findIndex((q) => q.f === to);
    if (clash >= 0) keys.splice(clash, 1);
    k.f = to; keys.sort((a, b) => a.f - b.f);
  }
}

/** Ensemble trié des images portant au moins une clé. */
export function keyFrames(...trackObjs) {
  const s = new Set();
  for (const t of trackObjs) if (t) for (const ch of Object.keys(t)) for (const k of t[ch]) s.add(k.f);
  return [...s].sort((a, b) => a - b);
}
export function elementKeyFrames(el) { return keyFrames(el.tracks, el.boneTracks); }

export function deleteElementKeysAt(el, f) {
  let n = deleteKeysAt(el.tracks, f);
  for (const id of Object.keys(el.boneTracks)) {
    const before = el.boneTracks[id].length;
    el.boneTracks[id] = el.boneTracks[id].filter((k) => k.f !== f);
    n += before - el.boneTracks[id].length;
    if (!el.boneTracks[id].length) delete el.boneTracks[id];
  }
  return n;
}
export function moveElementKeys(el, from, to) {
  moveKeys(el.tracks, from, to);
  moveKeys(el.boneTracks, from, to);
}

/* ───────────────────────────── Évaluation de scène ───────────────────────────── */

/** Valeur d'un canal : override live (Performer) > piste > repos. */
export function channelValue(el, ch, f, live) {
  if (live) { const o = live.get(`${el.id}:${ch}`); if (o !== undefined) return o; }
  return evalTrack(el.tracks[ch], f, el.rest[ch]);
}
export function boneDelta(el, boneId, f, live) {
  if (live) { const o = live.get(`${el.id}:bone:${boneId}`); if (o !== undefined) return o; }
  return evalTrack(el.boneTracks[boneId], f, 0);
}
export function cameraAt(doc, f, live) {
  const c = {};
  for (const ch of CAMERA_CHANNELS) {
    const o = live ? live.get(`camera:${ch}`) : undefined;
    c[ch] = o !== undefined ? o : evalTrack(doc.camera.tracks[ch], f, doc.camera.rest[ch]);
  }
  return c;
}

/** Matrice locale élément : T(x,y)·R(rot)·S(sx,sy)·T(-pivot). */
function localMatrix(el, f, live, jitter) {
  const x = channelValue(el, 'x', f, live) + jitter[0];
  const y = channelValue(el, 'y', f, live) + jitter[1];
  const r = channelValue(el, 'rot', f, live) + jitter[2];
  return mul(trs(x, y, r, channelValue(el, 'sx', f, live), channelValue(el, 'sy', f, live)), translate(-el.pivot[0], -el.pivot[1]));
}

/** Jitter « remise en place du papier » : constant par pas de boil, déterministe. */
function boilJitter(doc, el, boilFrame) {
  const b = doc.settings.boil;
  if (!b.enabled || !el.boil || b.jitter <= 0) return [0, 0, 0];
  const h = hashString(el.id) ^ Math.imul(boilFrame + 1, 0x9e3779b1);
  const a = b.jitter;
  return [(hash01(h) - 0.5) * 2 * a, (hash01(h ^ 0x51ed27) - 0.5) * 2 * a, (hash01(h ^ 0x2c1b3c6d) - 0.5) * 0.006 * a];
}

export function boilFrameAt(doc, f) { return Math.floor((f / doc.fps) * doc.settings.boil.fps); }

/**
 * Évalue la scène à l'image f.
 * @returns {{camera:Object, items:Array, boilFrame:number}}
 *  items : éléments visibles triés du plus lointain au plus proche, avec matrice monde,
 *          palette de skinning et graine de boil.
 */
export function evaluateScene(doc, f, assets, { live = null, boil = true } = {}) {
  const camera = cameraAt(doc, f, live);
  const boilFrame = boil ? boilFrameAt(doc, f) : 0;
  const byId = new Map(doc.elements.map((e) => [e.id, e]));
  const worldCache = new Map();
  const world = (el, depth = 0) => {
    if (worldCache.has(el.id)) return worldCache.get(el.id);
    const L = localMatrix(el, f, live, boil ? boilJitter(doc, el, boilFrame) : [0, 0, 0]);
    let M = L;
    if (el.parent && byId.has(el.parent) && depth < 32) {
      const P = byId.get(el.parent);
      M = mul(world(P, depth + 1), L);
    }
    worldCache.set(el.id, M);
    return M;
  };
  const items = [];
  doc.elements.forEach((el, order) => {
    const M = world(el);
    if (!el.visible) return;
    const z = channelValue(el, 'z', f, live);
    const opacity = channelValue(el, 'opacity', f, live);
    let palette = null, mesh = null;
    if (el.mode === 'mesh' && el.mesh) {
      mesh = assets.get(el.mesh) || null;
      if (mesh && mesh.boneIds && mesh.boneIds.length && el.bones.length) {
        const bones = sortBones(el.bones.slice());
        const w = poseBones(bones, (id) => boneDelta(el, id, f, live));
        palette = skinPalette(mesh.boneIds, bones, w);
      }
    }
    const seed = boil && doc.settings.boil.enabled && el.boil ? (hash01(hashString(el.id) ^ Math.imul(boilFrame + 7, 0x85ebca6b)) * 97.0) : 0;
    items.push({ el, model: M, z, opacity, palette, mesh, boilSeed: seed, order });
  });
  items.sort((a, b) => (b.z - a.z) || (a.order - b.order));
  return { camera, items, boilFrame };
}

/** Facteur de parallaxe d'un plan de profondeur z pour une caméra donnée (null si derrière la caméra). */
export function parallaxScale(camera, z) {
  const denom = FOCAL + z - camera.dolly;
  if (denom <= 0.25) return null;
  return camera.zoom * FOCAL / denom;
}

/**
 * Matrice affine monde → espace « cadre » (pixels du format, origine au centre) pour un plan z.
 * view = R(-rot)·S(s)·T(-cam)
 */
export function viewMatrix(camera, z) {
  const s = parallaxScale(camera, z);
  if (s === null) return null;
  return mul(trs(0, 0, -camera.rot, s, s), translate(-camera.x, -camera.y));
}

/* ───────────────────────────── Historique ───────────────────────────── */

export class History {
  constructor(limit = 160) { this.stack = []; this.index = -1; this.limit = limit; }
  reset(json) { this.stack = [json]; this.index = 0; }
  push(json) {
    if (this.stack[this.index] === json) return false;
    this.stack.length = this.index + 1;
    this.stack.push(json);
    if (this.stack.length > this.limit) this.stack.splice(0, this.stack.length - this.limit);
    this.index = this.stack.length - 1;
    return true;
  }
  undo() { return this.index > 0 ? this.stack[--this.index] : null; }
  redo() { return this.index < this.stack.length - 1 ? this.stack[++this.index] : null; }
  get canUndo() { return this.index > 0; }
  get canRedo() { return this.index < this.stack.length - 1; }
  current() { return this.stack[this.index]; }
}

const ASSET_RE = /ast_[0-9a-f]{16}/g;
export function referencedAssets(...jsonStrings) {
  const s = new Set();
  for (const j of jsonStrings) for (const m of j.matchAll(ASSET_RE)) s.add(m[0]);
  return s;
}

/* ───────────────────────────── Assets ───────────────────────────── */

async function decodeAlpha(bitmap) {
  const w = bitmap.width, h = bitmap.height;
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const d = ctx.getImageData(0, 0, w, h).data;
  const a = new Uint8Array(w * h);
  for (let i = 0; i < a.length; i++) a[i] = d[4 * i + 3];
  return a;
}

/**
 * Magasin d'assets : cache mémoire + persistance IndexedDB.
 * Types : texture {blob, w, h, bitmap, alpha}, mesh {vertices, indices, …}, audio {blob}, sheet {blob}, mask {data}.
 */
export class AssetStore {
  constructor() { this.mem = new Map(); this.listeners = new Set(); }
  get(id) { return this.mem.get(id); }
  has(id) { return this.mem.has(id); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(id) { for (const fn of this.listeners) fn(id); }

  async putTexture(projectId, blob) {
    const id = uid('ast');
    const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' });
    const alpha = await decodeAlpha(bitmap);
    const rec = { id, projectId, kind: 'texture', blob, w: bitmap.width, h: bitmap.height };
    await db.put('assets', rec);
    this.mem.set(id, { ...rec, bitmap, alpha });
    this.emit(id);
    return id;
  }
  async putData(projectId, kind, data) {
    const id = uid('ast');
    const rec = { ...data, id, projectId, kind }; // identité en dernier : un asset dérivé (…ancien) ne doit jamais hériter de l’id source
    await db.put('assets', rec);
    this.mem.set(id, rec);
    this.emit(id);
    return id;
  }
  putMesh(projectId, mesh) { return this.putData(projectId, 'mesh', mesh); }

  async load(projectId) {
    this.clear();
    const recs = await db.getAllByProject(projectId);
    await Promise.all(recs.map(async (r) => {
      if (r.kind === 'texture') {
        const bitmap = await createImageBitmap(r.blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' });
        this.mem.set(r.id, { ...r, bitmap, alpha: await decodeAlpha(bitmap) });
      } else this.mem.set(r.id, r);
    }));
  }
  clear() {
    for (const a of this.mem.values()) if (a.bitmap && a.bitmap.close) a.bitmap.close();
    this.mem.clear();
  }
  /** Supprime les assets non référencés par le document ni par l'historique. */
  async collect(projectId, keep) {
    const keys = await db.keysByProject(projectId);
    for (const k of keys) if (!keep.has(k)) { await db.del('assets', k); const a = this.mem.get(k); if (a && a.bitmap && a.bitmap.close) a.bitmap.close(); this.mem.delete(k); }
  }
}

/* ───────────────────────────── Persistance projet ───────────────────────────── */

export async function saveProject(doc, history) {
  doc.updated = Date.now();
  await db.put('projects', { id: doc.id, name: doc.name, updated: doc.updated, doc: JSON.parse(JSON.stringify(doc)) });
  if (history) await db.put('history', { projectId: doc.id, stack: history.stack, index: history.index });
}
export async function loadProject(id) {
  const rec = await db.get('projects', id);
  if (!rec) return null;
  const hist = await db.get('history', id);
  return { doc: migrate(rec.doc), history: hist || null };
}
export async function listProjects() {
  const all = await db.getAll('projects');
  return all.map((p) => ({ id: p.id, name: p.name, updated: p.updated, elements: p.doc.elements.length })).sort((a, b) => b.updated - a.updated);
}

/** Normalise un document chargé (valeurs par défaut des versions futures). */
export function migrate(doc) {
  const base = createProject(doc.name);
  doc.settings = { ...base.settings, ...(doc.settings || {}) };
  for (const k of ['onion', 'boil', 'dof']) doc.settings[k] = { ...base.settings[k], ...(doc.settings[k] || {}) };
  doc.camera = doc.camera || base.camera;
  doc.camera.rest = { ...base.camera.rest, ...(doc.camera.rest || {}) };
  doc.camera.tracks = doc.camera.tracks || {};
  doc.sheets = doc.sheets || [];
  for (const el of doc.elements) {
    el.rest = { x: 0, y: 0, rot: 0, sx: 1, sy: 1, z: 0, opacity: 1, ...(el.rest || {}) };
    el.tracks = el.tracks || {}; el.bones = el.bones || []; el.boneTracks = el.boneTracks || {};
    if (el.boil === undefined) el.boil = true;
    if (el.visible === undefined) el.visible = true;
  }
  return doc;
}

export { identity };
