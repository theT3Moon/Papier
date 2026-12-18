// PAPIER·STUDIO — contrôleur de timeline.
// Horloge de lecture (maître = AudioContext si une piste son existe, sinon performance.now),
// mode Performer (capture temps réel → lissage gaussien → réduction RDP temps/valeur → clés),
// pistes visuelles (caméra, éléments, audio avec forme d'onde), navigation « Flip » entre clés.
import { h, toast, gestures } from '../ui/dom.js';
import { setKey, elementKeyFrames, keyFrames, deleteElementKeysAt, moveElementKeys, deleteKeysAt, moveKeys, FPS_CHOICES, EASE, CAMERA_CHANNELS, ELEMENT_CHANNELS, channelValue, boneDelta, cameraAt } from '../core/project.js';

// Tolérances de réduction des prises Performer, par nature de canal (unités du canal).
const TOLERANCE = { x: 1.2, y: 1.2, rot: 0.004, sx: 0.004, sy: 0.004, z: 0.02, opacity: 0.01, zoom: 0.003, dolly: 0.02, focus: 0.02, bone: 0.004 };
const LABEL_W = 116, RULER_H = 22, ROW_H = 26;

/** Lissage gaussien σ = 1 image (extrémités conservées). */
function smooth(values) {
  const k = [0.0545, 0.2442, 0.4026, 0.2442, 0.0545], n = values.length, out = values.slice();
  for (let i = 1; i < n - 1; i++) {
    let s = 0, w = 0;
    for (let j = -2; j <= 2; j++) { const q = i + j; if (q < 0 || q >= n) continue; s += values[q] * k[j + 2]; w += k[j + 2]; }
    out[i] = s / w;
  }
  return out;
}
/** Ramer-Douglas-Peucker sur la courbe (image, valeur) avec tolérance verticale. */
function reduceCurve(fs, vs, tol) {
  const keep = new Uint8Array(fs.length); keep[0] = keep[fs.length - 1] = 1;
  const rec = (a, b) => {
    let m = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const t = (fs[i] - fs[a]) / (fs[b] - fs[a]), d = Math.abs(vs[i] - (vs[a] + (vs[b] - vs[a]) * t));
      if (d > m) { m = d; idx = i; }
    }
    if (m > tol) { keep[idx] = 1; rec(a, idx); rec(idx, b); }
  };
  if (fs.length > 2) rec(0, fs.length - 1);
  const out = [];
  for (let i = 0; i < fs.length; i++) if (keep[i]) out.push([fs[i], vs[i]]);
  return out;
}

export class TimelineApp {
  constructor(app) {
    this.app = app;
    this.canvas = document.getElementById('timeline-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.playing = false; this.recording = false;
    this.ppf = 14; this.scroll = 0; this.scrollY = 0;
    this.touching = new Set(); this.takes = new Map(); this.takeChanged = false;
    this.selKey = null; this.drag = null; this.lastTap = null;
    this.audio = { ctx: null, buffer: null, peaks: null, asset: null, source: null, startCtx: 0, startFrame: 0 };
    this.buildTransport();
    gestures(this.canvas, {
      down: (p) => this.onDown(p), move: (p) => this.onMove(p), up: () => this.onUp(), tap: (p) => this.onTap(p),
      pinchStart: () => { this.pinch0 = this.ppf; }, pinch: (g) => { this.ppf = Math.max(2, Math.min(60, this.pinch0 * g.scale)); this.draw(); },
      wheel: (e, p) => {
        if (e.ctrlKey || e.metaKey) { this.ppf = Math.max(2, Math.min(60, this.ppf * Math.exp(-e.deltaY * 0.002))); }
        else if (p.x < LABEL_W || e.shiftKey) this.scrollY = Math.max(0, this.scrollY + e.deltaY * 0.5);
        else this.scroll = Math.max(0, this.scroll + (e.deltaY + e.deltaX) / this.ppf);
        this.draw();
      },
    });
  }

  get doc() { return this.app.doc; }

  /* ─────────────── Transport ─────────────── */

  buildTransport() {
    const app = this.app, T = document.getElementById('transport');
    const ib = (label, title, fn, cls = 'icon-btn') => h('button', { class: cls, title, 'aria-label': title, type: 'button', onclick: fn }, label);
    this.btnPlay = ib('▶', 'Lecture / pause (Espace)', () => this.toggle());
    this.btnRec = h('button', { class: 'chip rec', type: 'button', title: 'Performer : enregistrer le geste en temps réel (R)', onclick: () => (this.recording ? this.pause() : this.startRecording()) }, '● REC');
    this.frameLabel = h('span', { class: 'frame mono' });
    this.fpsSel = h('select', { title: 'Cadence', onchange: (e) => { this.retime(parseInt(e.target.value, 10)); } }, ...FPS_CHOICES.map((f) => h('option', { value: f }, `${f} i/s`)));
    this.lenIn = h('input', { type: 'number', class: 'field mono', min: 1, max: 14400, step: 1, title: 'Durée (images)', style: { width: '76px', minHeight: '30px' }, onchange: (e) => { app.doc.length = Math.max(1, Math.min(14400, parseInt(e.target.value, 10) || 1)); app.frame = Math.min(app.frame, app.doc.length - 1); app.commit('Durée'); } });
    this.easeSel = h('select', { title: 'Interpolation des nouvelles clés', onchange: (e) => { app.doc.settings.ease = parseInt(e.target.value, 10); app.commit('Interpolation'); } },
      h('option', { value: EASE.STEP }, 'Pas (image/image)'), h('option', { value: EASE.LINEAR }, 'Linéaire'), h('option', { value: EASE.SMOOTH }, 'Doux'));
    this.chipAuto = h('button', { class: 'chip', type: 'button', title: 'Auto-key : toute manipulation crée une clé', onclick: () => { app.doc.settings.autoKey = !app.doc.settings.autoKey; app.commit('Auto-key'); this.syncTransport(); } }, 'AUTO');
    this.chipLoop = h('button', { class: 'chip', type: 'button', title: 'Lecture en boucle', onclick: () => { app.doc.settings.loop = !app.doc.settings.loop; app.commit('Boucle'); this.syncTransport(); } }, 'BOUCLE');
    this.chipOnion = h('button', { class: 'chip', type: 'button', title: 'Pelure d’oignon (O)', onclick: () => { app.doc.settings.onion.enabled = !app.doc.settings.onion.enabled; app.commit('Pelure'); this.syncTransport(); } }, 'PELURE');
    T.append(
      ib('⏮', 'Début', () => this.seek(0)),
      ib('◂◆', 'Clé précédente — Flip (,)', () => this.flip(-1)),
      ib('◂', 'Image précédente (←)', () => this.seek(app.frame - 1)),
      this.btnPlay,
      ib('▸', 'Image suivante (→)', () => this.seek(app.frame + 1)),
      ib('◆▸', 'Clé suivante — Flip (.)', () => this.flip(1)),
      h('span', { class: 'sep' }), this.btnRec, this.frameLabel,
      h('span', { class: 'sep' }),
      ib('◆+', 'Poser une clé complète (K)', () => this.insertKey()),
      ib('◆−', 'Supprimer les clés à cette image (Suppr)', () => this.deleteKey()),
      this.easeSel, h('span', { class: 'sep' }), this.fpsSel, this.lenIn,
      this.chipAuto, this.chipLoop, this.chipOnion,
      h('span', { class: 'sep' }),
      ib('♪', 'Importer une piste audio (MP3/WAV)', () => document.getElementById('audio-input').click()),
      ib('⛶', 'Plein écran zéro distraction (F)', () => app.toggleImmersive()));
  }

  syncTransport() {
    const s = this.doc.settings;
    this.btnPlay.textContent = this.playing ? '❚❚' : '▶';
    this.btnRec.classList.toggle('on', this.recording);
    this.fpsSel.value = String(this.doc.fps);
    this.lenIn.value = String(this.doc.length);
    this.easeSel.value = String(s.ease);
    this.chipAuto.classList.toggle('on', s.autoKey);
    this.chipLoop.classList.toggle('on', s.loop);
    this.chipOnion.classList.toggle('on', s.onion.enabled);
    this.syncFrameLabel();
  }
  syncFrameLabel() {
    const f = this.app.frame, d = this.doc;
    this.frameLabel.textContent = `${String(f).padStart(3, '0')} / ${String(d.length).padStart(3, '0')}  ${(f / d.fps).toFixed(2)}s`;
  }

  /** Change la cadence en conservant le minutage des clés (rééchantillonnage des index d'image). */
  retime(fps) {
    const doc = this.doc, k = fps / doc.fps;
    if (k === 1) return;
    const scaleTracks = (tracks) => {
      for (const ch of Object.keys(tracks)) {
        const seen = new Map();
        for (const key of tracks[ch]) { key.f = Math.round(key.f * k); seen.set(key.f, key); }
        tracks[ch] = [...seen.values()].sort((a, b) => a.f - b.f);
      }
    };
    scaleTracks(doc.camera.tracks);
    for (const el of doc.elements) { scaleTracks(el.tracks); scaleTracks(el.boneTracks); }
    doc.length = Math.max(1, Math.round(doc.length * k));
    doc.fps = fps;
    this.app.frame = Math.min(doc.length - 1, Math.round(this.app.frame * k));
    this.app.commit('Cadence');
    toast(`Cadence ${fps} i/s — clés recalées sur le temps`);
  }

  seek(f) {
    if (this.playing && !this.recording) this.pause();
    const app = this.app;
    app.frame = Math.max(0, Math.min(this.doc.length - 1, Math.round(f)));
    this.ensureVisible(app.frame);
    this.syncFrameLabel();
    app.frameChanged();
  }
  ensureVisible(f) {
    const w = this.canvas.clientWidth - LABEL_W, visible = w / this.ppf;
    if (f < this.scroll) this.scroll = Math.max(0, f - 2);
    else if (f > this.scroll + visible - 2) this.scroll = f - visible + 4;
  }

  /** Images clés de la sélection (ou caméra + tous les éléments sans sélection). */
  keyList() {
    const el = this.app.selectedElement();
    if (el) return elementKeyFrames(el);
    return keyFrames(this.doc.camera.tracks, ...this.doc.elements.flatMap((e) => [e.tracks, e.boneTracks]));
  }
  flip(dir) {
    const keys = this.keyList(), f = this.app.frame;
    const target = dir < 0 ? [...keys].reverse().find((k) => k < f) : keys.find((k) => k > f);
    if (target !== undefined) this.seek(target);
  }

  insertKey() {
    const app = this.app, doc = this.doc, f = app.frame, el = app.selectedElement(), e = doc.settings.ease;
    if (el) {
      for (const ch of ELEMENT_CHANNELS) setKey(el.tracks, ch, f, channelValue(el, ch, f, null), e);
      for (const b of el.bones) setKey(el.boneTracks, b.id, f, boneDelta(el, b.id, f, null), e);
    } else {
      const c = cameraAt(doc, f, null);
      for (const ch of CAMERA_CHANNELS) setKey(doc.camera.tracks, ch, f, c[ch], e);
    }
    app.commit('Clé');
  }
  deleteKey() {
    const app = this.app, f = app.frame, el = app.selectedElement();
    const n = el ? deleteElementKeysAt(el, f) : deleteKeysAt(this.doc.camera.tracks, f);
    if (n) app.commit('Supprimer clé'); else toast('Aucune clé à cette image');
  }

  /* ─────────────── Lecture ─────────────── */

  toggle() { if (this.playing) this.pause(); else this.play(); }

  play() {
    if (this.playing) return;
    const app = this.app;
    if (app.frame >= this.doc.length - 1) app.frame = 0;
    this.playing = true; this.f0 = app.frame; this.t0 = performance.now();
    this.startAudio(app.frame);
    this.syncTransport();
    app.invalidate();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.stopAudio();
    if (this.recording) this.stopRecording();
    this.syncTransport();
    this.app.frameChanged();
  }

  /** Appelé à chaque requestAnimationFrame. @returns {boolean} vrai si l'image a changé */
  tick(now) {
    if (!this.playing) return false;
    const app = this.app, doc = this.doc;
    const elapsed = this.audio.source ? this.audio.ctx.currentTime - this.audio.startCtx : (now - this.t0) / 1000;
    let f = this.f0 + Math.floor(elapsed * doc.fps + 1e-6);
    if (f >= doc.length) {
      if (this.recording || !doc.settings.loop) {
        if (this.recording) for (let k = app.frame + 1; k < doc.length; k++) this.sampleFrame(k);
        app.frame = doc.length - 1; this.pause(); return true;
      }
      this.stopAudio(); this.f0 = 0; this.t0 = now; f = 0; this.startAudio(0);
    }
    if (f === app.frame) return false;
    if (this.recording) for (let k = app.frame + 1; k <= f; k++) this.sampleFrame(k);
    app.frame = f;
    this.ensureVisible(f);
    this.syncFrameLabel();
    return true;
  }

  /* ─────────────── Performer ─────────────── */

  startRecording() {
    const app = this.app;
    if (!this.doc.elements.length) return toast('Rien à animer : extraire des éléments d’abord', true);
    if (app.tab !== 'stage') app.setTab('stage');
    this.recording = true; this.takes.clear(); this.touching.clear(); this.takeChanged = false;
    document.body.classList.add('immersive');
    app.resize();
    toast('REC — manipuler un élément, un os ou la caméra pendant la lecture');
    this.play();
  }

  stopRecording() {
    const app = this.app;
    for (const k of [...this.touching]) this.endSegment(k);
    this.recording = false;
    app.live.clear();
    document.body.classList.remove('immersive');
    app.resize();
    if (this.takeChanged) { app.commit('Performer'); toast('Prise enregistrée'); }
    this.syncTransport();
  }

  isLive(key) { return this.recording && this.touching.has(key); }

  touchStart(keys) {
    if (!this.recording) return;
    for (const k of keys) { this.touching.add(k); this.takes.set(k, new Map()); }
  }
  touchEnd(keys) {
    if (!this.recording) return;
    for (const k of keys) if (this.touching.has(k)) this.endSegment(k);
  }
  sampleFrame(f) {
    for (const k of this.touching) {
      const v = this.app.live.get(k);
      if (v !== undefined) this.takes.get(k).set(f, v);
    }
  }

  /** Clôt un segment de geste : lissage, réduction, écriture des clés sur l'intervalle capturé. */
  endSegment(key) {
    this.touching.delete(key);
    const samples = this.takes.get(key);
    const app = this.app;
    const last = app.live.get(key);
    if (last !== undefined && samples && !samples.has(app.frame)) samples.set(app.frame, last);
    app.live.delete(key);
    if (!samples || !samples.size) return;
    const frames = [...samples.keys()].sort((a, b) => a - b);
    const values = smooth(frames.map((f) => samples.get(f)));
    const parts = key.split(':');
    let tracks, ch, kind;
    if (parts[0] === 'camera') { tracks = this.doc.camera.tracks; ch = parts[1]; kind = ch; }
    else {
      const el = this.doc.elements.find((e) => e.id === parts[0]); if (!el) return;
      if (parts[1] === 'bone') { tracks = el.boneTracks; ch = parts[2]; kind = 'bone'; }
      else { tracks = el.tracks; ch = parts[1]; kind = ch; }
    }
    const reduced = reduceCurve(frames, values, TOLERANCE[kind] || 0.01);
    const f0 = frames[0], f1 = frames[frames.length - 1];
    tracks[ch] = (tracks[ch] || []).filter((k) => k.f < f0 || k.f > f1);
    for (const [f, v] of reduced) setKey(tracks, ch, f, v, EASE.LINEAR);
    this.takeChanged = true;
  }

  /* ─────────────── Audio ─────────────── */

  ensureCtx() {
    if (!this.audio.ctx) this.audio.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.audio.ctx.state === 'suspended') this.audio.ctx.resume();
    return this.audio.ctx;
  }

  async importAudio(file) {
    const app = this.app, doc = this.doc;
    try {
      app.busy('Décodage audio…');
      const ctx = this.ensureCtx();
      const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
      const asset = await app.assets.putData(doc.id, 'audio', { blob: file, name: file.name });
      doc.audio = { asset, offset: 0, gain: 1, name: file.name };
      this.setBuffer(asset, buffer);
      const needed = Math.ceil(buffer.duration * doc.fps);
      if (needed > doc.length) { doc.length = needed; toast(`Durée étendue à ${needed} images pour couvrir l’audio`); }
      app.commit('Audio');
    } catch (err) { toast(`Audio illisible : ${err.message}`, true); } finally { app.idle(); }
  }

  setBuffer(asset, buffer) {
    this.audio.asset = asset; this.audio.buffer = buffer;
    const sr = buffer.sampleRate, step = Math.max(1, Math.round(sr / 200)), n = Math.ceil(buffer.length / step);
    const peaks = new Float32Array(n), chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    for (let i = 0; i < n; i++) {
      let m = 0;
      for (const d of chans) for (let s = i * step, e = Math.min(d.length, s + step); s < e; s++) { const a = Math.abs(d[s]); if (a > m) m = a; }
      peaks[i] = m;
    }
    this.audio.peaks = peaks; this.audio.peakRate = sr / step;
    this.draw();
  }

  /** Recharge la piste du document courant (ouverture de projet, annulation). */
  async syncAudio() {
    const doc = this.doc;
    if (!doc.audio) { this.audio.buffer = null; this.audio.peaks = null; this.audio.asset = null; return; }
    if (this.audio.asset === doc.audio.asset && this.audio.buffer) return;
    const a = this.app.assets.get(doc.audio.asset);
    if (!a) return;
    try {
      const buffer = await this.ensureCtx().decodeAudioData(await a.blob.arrayBuffer());
      this.setBuffer(doc.audio.asset, buffer);
    } catch { /* fichier audio corrompu : timeline muette */ }
  }

  startAudio(frame) {
    const doc = this.doc;
    if (!doc.audio || !this.audio.buffer) return;
    const ctx = this.ensureCtx();
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = this.audio.buffer; gain.gain.value = doc.audio.gain ?? 1;
    src.connect(gain).connect(ctx.destination);
    const t = frame / doc.fps - (doc.audio.offset || 0), now = ctx.currentTime + 0.03;
    if (t >= 0) { if (t < this.audio.buffer.duration) src.start(now, t); }
    else src.start(now - t);
    this.audio.source = src; this.audio.startCtx = now; this.f0 = frame;
  }
  stopAudio() {
    if (this.audio.source) { try { this.audio.source.stop(); } catch { /* déjà arrêté */ } this.audio.source.disconnect(); this.audio.source = null; }
  }

  /* ─────────────── Pistes : géométrie & interaction ─────────────── */

  rows() {
    const doc = this.doc, rows = [{ kind: 'camera', label: 'CAMÉRA' }];
    for (const el of doc.elements) rows.push({ kind: 'el', el, label: el.name });
    if (doc.audio) rows.push({ kind: 'audio', label: `♪ ${doc.audio.name || 'audio'}` });
    return rows;
  }
  xOf(f) { return LABEL_W + (f - this.scroll) * this.ppf; }
  fOf(x) { return this.scroll + (x - LABEL_W) / this.ppf; }
  rowAt(y) { if (y < RULER_H) return -1; return Math.floor((y - RULER_H + this.scrollY) / ROW_H); }
  keysOfRow(row) {
    if (row.kind === 'camera') return keyFrames(this.doc.camera.tracks);
    if (row.kind === 'el') return elementKeyFrames(row.el);
    return [];
  }

  onDown(p) {
    const app = this.app, rows = this.rows(), ri = this.rowAt(p.y), row = rows[ri];
    if (p.x < LABEL_W) {
      if (row && row.kind === 'el') app.select(row.el.id);
      else if (row && row.kind === 'camera') app.select(null);
      this.drag = { kind: 'vscroll', y0: p.y, s0: this.scrollY };
      return;
    }
    if (row && row.kind === 'audio') { this.drag = { kind: 'audio', x0: p.x, off0: this.doc.audio.offset || 0 }; return; }
    if (row && ri >= 0) {
      const keys = this.keysOfRow(row), f = this.fOf(p.x);
      const hit = keys.find((k) => Math.abs(this.xOf(k) - p.x) <= Math.max(7, this.ppf / 2));
      if (hit !== undefined) {
        this.selKey = { row: ri, f: hit };
        if (row.kind === 'el') app.select(row.el.id);
        this.drag = { kind: 'key', row, from: hit, to: hit };
        this.draw();
        return;
      }
      void f;
    }
    this.drag = { kind: 'scrub' };
    this.seek(this.fOf(p.x));
  }

  onMove(p) {
    const d = this.drag; if (!d) return;
    if (d.kind === 'scrub') this.seek(this.fOf(p.x));
    else if (d.kind === 'vscroll') { this.scrollY = Math.max(0, d.s0 - (p.y - d.y0)); this.draw(); }
    else if (d.kind === 'key') { d.to = Math.max(0, Math.round(this.fOf(p.x))); this.draw(); }
    else if (d.kind === 'audio') {
      const doc = this.doc, df = Math.round((p.x - d.x0) / this.ppf);
      doc.audio.offset = d.off0 + df / doc.fps; this.draw();
    }
  }

  onUp() {
    const d = this.drag; this.drag = null;
    if (!d) return;
    const app = this.app;
    if (d.kind === 'key' && d.to !== d.from) {
      if (d.row.kind === 'el') moveElementKeys(d.row.el, d.from, d.to); else moveKeys(this.doc.camera.tracks, d.from, d.to);
      this.selKey = { row: this.selKey.row, f: d.to };
      app.commit('Déplacer clé');
      this.seek(d.to);
    } else if (d.kind === 'audio') app.commit('Décalage audio');
    this.draw();
  }

  onTap(p) {
    const now = performance.now();
    if (this.selKey && this.lastTap && now - this.lastTap.t < 320 && Math.abs(p.x - this.lastTap.x) < 10) {
      const rows = this.rows(), row = rows[this.selKey.row];
      if (row) {
        const n = row.kind === 'el' ? deleteElementKeysAt(row.el, this.selKey.f) : deleteKeysAt(this.doc.camera.tracks, this.selKey.f);
        if (n) { this.app.commit('Supprimer clé'); toast('Clé supprimée'); }
      }
      this.selKey = null; this.lastTap = null; this.draw();
      return;
    }
    this.lastTap = { t: now, x: p.x };
  }

  /* ─────────────── Dessin ─────────────── */

  resize() {
    const d = this.app.dpr, w = this.canvas.clientWidth, hh = this.canvas.clientHeight;
    if (!w || !hh) return;
    this.canvas.width = Math.round(w * d); this.canvas.height = Math.round(hh * d);
    this.draw();
  }

  draw() {
    const c = this.ctx, d = this.app.dpr, W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    if (!W || !H || !this.app.doc) return;
    const doc = this.doc, app = this.app, rows = this.rows();
    c.setTransform(d, 0, 0, d, 0, 0);
    c.fillStyle = '#111118'; c.fillRect(0, 0, W, H);
    const fEnd = doc.length;
    // Zone hors durée.
    const xEnd = this.xOf(fEnd);
    if (xEnd < W) { c.fillStyle = '#0c0c11'; c.fillRect(Math.max(LABEL_W, xEnd), 0, W - Math.max(LABEL_W, xEnd), H); }
    // Pelure d'oignon (plage).
    if (doc.settings.onion.enabled) {
      const o = doc.settings.onion;
      c.fillStyle = 'rgba(200,168,75,0.07)';
      const a = this.xOf(app.frame - o.before), b = this.xOf(app.frame + o.after + 1);
      c.fillRect(Math.max(LABEL_W, a), RULER_H, b - a, H - RULER_H);
    }
    // Règle.
    c.fillStyle = '#0a0a0e'; c.fillRect(LABEL_W, 0, W - LABEL_W, RULER_H);
    const step = this.ppf >= 12 ? 1 : this.ppf >= 5 ? 2 : this.ppf >= 3 ? 4 : 8;
    c.font = '10px ui-monospace, monospace'; c.textBaseline = 'middle';
    const f0 = Math.max(0, Math.floor(this.scroll)), f1 = Math.ceil(this.fOf(W));
    for (let f = f0; f <= f1; f++) {
      const x = this.xOf(f);
      if (x < LABEL_W) continue;
      if (f % doc.fps === 0) {
        c.fillStyle = '#4a4a5c'; c.fillRect(x, 0, 1, H);
        c.fillStyle = '#9a917f'; c.fillText(`${f / doc.fps}s`, x + 3, RULER_H / 2);
      } else if (f % step === 0) { c.fillStyle = '#2c2c3a'; c.fillRect(x, RULER_H - 6, 1, 6); }
    }
    // Pistes.
    c.save();
    c.beginPath(); c.rect(0, RULER_H, W, H - RULER_H); c.clip();
    rows.forEach((row, i) => {
      const y = RULER_H + i * ROW_H - this.scrollY;
      if (y + ROW_H < RULER_H || y > H) return;
      const sel = row.kind === 'el' ? row.el === app.selectedElement() : row.kind === 'camera' && !app.selectedElement();
      c.fillStyle = sel ? '#181822' : i % 2 ? '#121219' : '#111118';
      c.fillRect(0, y, W, ROW_H);
      c.fillStyle = '#2c2c3a'; c.fillRect(0, y + ROW_H - 1, W, 1);
      c.fillStyle = sel ? '#c8a84b' : row.kind === 'camera' ? '#9a917f' : '#e8dcc8';
      c.font = '11px ui-sans-serif, system-ui, sans-serif';
      const label = row.label.length > 16 ? `${row.label.slice(0, 15)}…` : row.label;
      c.fillText(label, 8, y + ROW_H / 2);
      if (row.kind === 'audio') this.drawWave(c, y, W);
      else {
        const keys = this.keysOfRow(row);
        for (const k of keys) {
          let f = k;
          if (this.drag && this.drag.kind === 'key' && this.drag.row === row && k === this.drag.from) f = this.drag.to;
          const x = this.xOf(f);
          if (x < LABEL_W - 6 || x > W + 6) continue;
          const isSel = this.selKey && this.selKey.row === i && this.selKey.f === k;
          c.fillStyle = isSel ? '#c8a84b' : '#e8dcc8';
          const r = Math.min(5, Math.max(3, this.ppf / 2.6));
          c.beginPath(); c.moveTo(x, y + ROW_H / 2 - r); c.lineTo(x + r, y + ROW_H / 2); c.lineTo(x, y + ROW_H / 2 + r); c.lineTo(x - r, y + ROW_H / 2); c.closePath(); c.fill();
        }
      }
    });
    c.restore();
    c.fillStyle = '#2c2c3a'; c.fillRect(LABEL_W - 1, 0, 1, H);
    // Tête de lecture.
    const px = this.xOf(app.frame) + this.ppf / 2;
    if (px >= LABEL_W) {
      c.fillStyle = this.recording ? '#d0453a' : '#c8a84b';
      c.fillRect(px - 0.5, 0, 1.5, H);
      c.beginPath(); c.moveTo(px - 5, 0); c.lineTo(px + 5, 0); c.lineTo(px, 7); c.closePath(); c.fill();
    }
  }

  drawWave(c, y, W) {
    const a = this.audio, doc = this.doc;
    if (!a.peaks) return;
    const mid = y + ROW_H / 2, amp = ROW_H / 2 - 3, off = doc.audio.offset || 0;
    c.fillStyle = 'rgba(200,168,75,0.75)';
    for (let x = LABEL_W; x < W; x++) {
      const t0 = this.fOf(x) / doc.fps - off, t1 = this.fOf(x + 1) / doc.fps - off;
      if (t1 < 0) continue;
      const i0 = Math.max(0, Math.floor(t0 * a.peakRate)), i1 = Math.min(a.peaks.length, Math.ceil(t1 * a.peakRate));
      if (i0 >= a.peaks.length) break;
      let m = 0; for (let i = i0; i < i1; i++) if (a.peaks[i] > m) m = a.peaks[i];
      const hgt = Math.max(0.5, m * amp);
      c.fillRect(x, mid - hgt, 1, hgt * 2);
    }
  }
}
