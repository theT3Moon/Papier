// Atelier 3 — SCÈNE : manipulation directe des marionnettes, punaises, pose, caméra multiplan.
// Toute manipulation passe par app.setChannel / app.setBone, qui gèrent auto-key et Performer.
import { h, section, button, hint, slider, toggle, seg, toolGrid, toast, gestures, fmt } from './dom.js';
import { evaluateScene, viewMatrix, FORMATS, channelValue, boneDelta, Z_MIN, Z_MAX, uid, ELEMENT_CHANNELS } from '../core/project.js';
import { clipMatrix, hexToRgb } from '../engine/webgl-renderer.js';
import { mul, apply, applyVec, invert, trs, angleOf, scaleOf, translate } from '../core/math2d.js';
import { sortBones, poseBones, posedSegment, skinVertices, solveIK2 } from '../engine/rig-engine.js';

export class StageView {
  constructor(app) {
    this.app = app;
    this.overlay = document.getElementById('overlay-canvas');
    this.tool = 'move';
    this.zoom = 1; this.pan = [0, 0];
    this.drag = null;
    this.scene = null;
    this.dock = this.buildDock();
    gestures(document.getElementById('gl-canvas'), {
      down: (p) => this.active && this.onDown(p), move: (p) => this.active && this.onMove(p), up: (p) => this.active && this.onUp(p),
      tap: (p) => this.active && this.onTap(p), cancel: () => { if (this.active) this.endDrag(); },
      pinchStart: () => this.active && this.onPinchStart(), pinch: (g) => this.active && this.onPinch(g), pinchEnd: () => this.active && this.onPinchEnd(),
      wheel: (e, p) => this.active && this.zoomAt(p, Math.exp(-e.deltaY * 0.0015)),
    });
  }

  get doc() { return this.app.doc; }

  /* ─────────────── Dock ─────────────── */

  buildDock() {
    const app = this.app;
    this.tools = toolGrid([
      { id: 'move', icon: '✥', label: 'DÉPLACER' }, { id: 'rotate', icon: '⟳', label: 'TOURNER' },
      { id: 'scale', icon: '⤢', label: 'ÉCHELLE' }, { id: 'pivot', icon: '⊕', label: 'PIVOT' },
      { id: 'pin', icon: '⊙', label: 'PUNAISE' }, { id: 'pose', icon: '☍', label: 'POSE' },
      { id: 'camera', icon: '◎', label: 'CAMÉRA' }, { id: 'view', icon: '✋', label: 'VUE' },
    ], this.tool, (t) => { this.tool = t; app.invalidate(); });
    const sTools = section('OUTILS', this.tools, hint('Deux doigts : tourner/zoomer l’élément (DÉPLACER) ou la caméra (CAMÉRA). PUNAISE : taper sur le chevauchement de deux pièces.'));
    this.layers = h('div', {});
    const sLayers = section('CALQUES · PROFONDEUR Z', this.layers);
    this.selName = h('input', { class: 'field mono', spellcheck: false, onchange: () => { const el = app.selectedElement(); if (el) { el.name = this.selName.value; app.commit('Renommer'); this.refreshLayers(); } } });
    this.zSlider = slider({ label: 'Profondeur Z (+ = loin)', min: Z_MIN, max: Z_MAX, step: 0.25, value: 0, fmt: fmt.f2, onInput: (v) => this.liveSet('z', v), onChange: () => app.commit('Profondeur') });
    this.opSlider = slider({ label: 'Opacité', min: 0, max: 1, step: 0.01, value: 1, fmt: fmt.pct, onInput: (v) => this.liveSet('opacity', v), onChange: () => app.commit('Opacité') });
    this.boilToggle = toggle({ label: 'Boil papier sur cet élément', checked: true, onChange: (v) => { const el = app.selectedElement(); if (el) { el.boil = v; app.commit('Boil'); } } });
    this.unpinBtn = button('Retirer la punaise', () => { const el = app.selectedElement(); if (el) this.unpin(el); });
    this.sSel = section('SÉLECTION', this.selName, this.zSlider, this.opSlider, this.boilToggle,
      h('div', { class: 'row' }, button('Dupliquer', () => this.duplicate()), button('Effacer anim.', () => this.clearAnim())),
      h('div', { class: 'row' }, this.unpinBtn, button('Supprimer', () => this.remove(), 'btn rec')));
    const cam = (ch) => (v) => app.setChannel('camera', ch, v);
    this.camZoom = slider({ label: 'Zoom optique', min: 0.25, max: 4, step: 0.01, value: 1, fmt: (v) => `×${v.toFixed(2)}`, onInput: cam('zoom'), onChange: () => app.commit('Caméra') });
    this.camDolly = slider({ label: 'Travelling avant (dolly, Z)', min: -12, max: 12, step: 0.05, value: 0, fmt: fmt.f2, onInput: cam('dolly'), onChange: () => app.commit('Caméra') });
    this.camRot = slider({ label: 'Roulis', min: -Math.PI / 4, max: Math.PI / 4, step: 0.005, value: 0, fmt: fmt.deg, onInput: cam('rot'), onChange: () => app.commit('Caméra') });
    this.camFocus = slider({ label: 'Mise au point (Z)', min: Z_MIN, max: Z_MAX, step: 0.1, value: 0, fmt: fmt.f1, onInput: cam('focus'), onChange: () => app.commit('Caméra') });
    const S = () => app.doc.settings;
    this.dofToggle = toggle({ label: 'Profondeur de champ', checked: false, onChange: (v) => { S().dof.enabled = v; app.commit('DoF'); } });
    this.dofSlider = slider({ label: 'Intensité du flou', min: 0.05, max: 1.2, step: 0.01, value: 0.45, fmt: fmt.f2, onInput: (v) => { S().dof.strength = v; app.invalidate(); }, onChange: () => app.commit('DoF') });
    const sCam = section('CAMÉRA MULTIPLAN', this.camZoom, this.camDolly, this.camRot, this.camFocus, this.dofToggle, this.dofSlider,
      h('div', { class: 'row' }, button('Recentrer', () => { for (const [ch, v] of [['x', 0], ['y', 0], ['zoom', 1], ['rot', 0], ['dolly', 0]]) app.setChannel('camera', ch, v); app.commit('Caméra'); })));
    this.boilEnabled = toggle({ label: 'Boil / tremblement papier', checked: true, onChange: (v) => { S().boil.enabled = v; app.commit('Boil'); } });
    this.boilFps = seg([{ value: 8, label: '8 i/s' }, { value: 12, label: '12 i/s' }], 8, (v) => { S().boil.fps = v; app.commit('Boil'); });
    this.boilAmp = slider({ label: 'Ondulation du trait', min: 0, max: 4, step: 0.05, value: 1.1, fmt: (v) => `${v.toFixed(2)} px`, onInput: (v) => { S().boil.amp = v; app.invalidate(); }, onChange: () => app.commit('Boil') });
    this.boilJit = slider({ label: 'Remise en place (jitter)', min: 0, max: 4, step: 0.05, value: 0.5, fmt: (v) => `${v.toFixed(2)} px`, onInput: (v) => { S().boil.jitter = v; app.invalidate(); }, onChange: () => app.commit('Boil') });
    this.onionToggle = toggle({ label: 'Pelure d’oignon', checked: false, onChange: (v) => { S().onion.enabled = v; app.commit('Pelure'); app.timeline.syncTransport(); } });
    this.onionBefore = slider({ label: 'Images avant', min: 0, max: 6, step: 1, value: 2, fmt: fmt.int, onInput: (v) => { S().onion.before = v; app.invalidate(); }, onChange: () => app.commit('Pelure') });
    this.onionAfter = slider({ label: 'Images après', min: 0, max: 6, step: 1, value: 1, fmt: fmt.int, onInput: (v) => { S().onion.after = v; app.invalidate(); }, onChange: () => app.commit('Pelure') });
    this.onionOp = slider({ label: 'Opacité pelure', min: 0.05, max: 0.8, step: 0.01, value: 0.32, fmt: fmt.pct, onInput: (v) => { S().onion.opacity = v; app.invalidate(); }, onChange: () => app.commit('Pelure') });
    this.prevTint = h('input', { type: 'color', class: 'field', onchange: (e) => { S().onion.prevTint = e.target.value; app.commit('Pelure'); } });
    this.nextTint = h('input', { type: 'color', class: 'field', onchange: (e) => { S().onion.nextTint = e.target.value; app.commit('Pelure'); } });
    this.bgColor = h('input', { type: 'color', class: 'field', onchange: (e) => { S().background = e.target.value; app.commit('Fond'); } });
    const sFx = section('RENDU PAPIER', this.boilEnabled, this.boilFps, this.boilAmp, this.boilJit, this.onionToggle, this.onionBefore, this.onionAfter, this.onionOp,
      h('div', { class: 'row' }, this.prevTint, this.nextTint), hint('Teinte avant / après'),
      h('div', { class: 'row' }, h('span', { class: 'hint' }, 'Fond de scène'), this.bgColor));
    return h('div', {}, sTools, sLayers, this.sSel, sCam, sFx);
  }

  refreshLayers() {
    const app = this.app, doc = this.doc, f = app.frame, sel = app.selectedElement();
    const rows = doc.elements.map((el) => ({ el, z: channelValue(el, 'z', f, app.live) })).sort((a, b) => a.z - b.z);
    this.layers.replaceChildren(...rows.map(({ el, z }) => {
      const zIn = h('input', { type: 'number', step: 0.25, min: Z_MIN, max: Z_MAX, value: z.toFixed(2), onchange: (e) => { app.setChannel(el, 'z', Math.max(Z_MIN, Math.min(Z_MAX, parseFloat(e.target.value) || 0))); app.commit('Profondeur'); this.refreshLayers(); } });
      return h('div', { class: `layer-row${el === sel ? ' on' : ''}` },
        h('button', { type: 'button', title: 'Visibilité', onclick: () => { el.visible = !el.visible; app.commit('Visibilité'); this.refreshLayers(); } }, el.visible ? '●' : '○'),
        h('span', { style: { cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, onclick: () => { app.select(el.id); } }, (el.parent ? '⊙ ' : '') + el.name),
        zIn,
        h('button', { type: 'button', title: 'Verrouiller', onclick: () => { el.locked = !el.locked; app.commit('Verrou'); this.refreshLayers(); } }, el.locked ? '🔒︎' : '·'));
    }));
  }

  syncDock() {
    const app = this.app, doc = this.doc, f = app.frame, el = app.selectedElement(), s = doc.settings;
    this.sSel.hidden = !el;
    if (el) {
      this.selName.value = el.name;
      this.zSlider.set(channelValue(el, 'z', f, app.live));
      this.opSlider.set(channelValue(el, 'opacity', f, app.live));
      this.boilToggle.set(el.boil);
      this.unpinBtn.disabled = !el.parent;
    }
    const cam = this.scene ? this.scene.camera : { zoom: 1, dolly: 0, rot: 0, focus: 0 };
    this.camZoom.set(cam.zoom); this.camDolly.set(cam.dolly); this.camRot.set(cam.rot); this.camFocus.set(cam.focus);
    this.dofToggle.set(s.dof.enabled); this.dofSlider.set(s.dof.strength);
    this.boilEnabled.set(s.boil.enabled); this.boilFps.set(s.boil.fps); this.boilAmp.set(s.boil.amp); this.boilJit.set(s.boil.jitter);
    this.onionToggle.set(s.onion.enabled); this.onionBefore.set(s.onion.before); this.onionAfter.set(s.onion.after); this.onionOp.set(s.onion.opacity);
    this.prevTint.value = s.onion.prevTint; this.nextTint.value = s.onion.nextTint; this.bgColor.value = s.background;
    this.refreshLayers();
  }

  liveSet(ch, v) { const el = this.app.selectedElement(); if (el) this.app.setChannel(el, ch, v); }

  activate() { this.active = true; this.app.setDock(this.dock); this.scene = null; this.app.invalidate(); this.syncDock(); }
  deactivate() { this.active = false; }

  /* ─────────────── Actions ─────────────── */

  duplicate() {
    const app = this.app, el = app.selectedElement(); if (!el) return;
    const c = JSON.parse(JSON.stringify(el));
    c.id = uid('el'); c.name = `${el.name} copie`; c.parent = null;
    const map = new Map();
    for (const b of c.bones) { const nid = uid('bone'); map.set(b.id, nid); b.id = nid; }
    for (const b of c.bones) if (b.parent) b.parent = map.get(b.parent) || null;
    const bt = {}; for (const [k, v] of Object.entries(c.boneTracks)) if (map.has(k)) bt[map.get(k)] = v; c.boneTracks = bt;
    // Les poids référencent les os par identifiant : la copie recalcule les siens.
    if (c.mesh && c.bones.length) app.rebindMeshCopy(c, el, map);
    c.rest.x += 40; c.rest.y += 40;
    if (c.tracks.x) c.tracks.x.forEach((k) => { k.v += 40; });
    if (c.tracks.y) c.tracks.y.forEach((k) => { k.v += 40; });
    app.doc.elements.push(c);
    app.select(c.id); app.commit('Dupliquer');
  }
  remove() {
    const app = this.app, el = app.selectedElement(); if (!el) return;
    for (const o of app.doc.elements) if (o.parent === el.id) this.unpin(o, true);
    app.doc.elements = app.doc.elements.filter((e) => e !== el);
    app.select(null); app.commit('Supprimer');
  }
  clearAnim() {
    const app = this.app, el = app.selectedElement(); if (!el) return;
    for (const ch of ELEMENT_CHANNELS) { if (el.tracks[ch] && el.tracks[ch].length) el.rest[ch] = channelValue(el, ch, app.frame, null); }
    el.tracks = {}; el.boneTracks = {};
    app.commit('Effacer l’animation');
  }

  /* ─────────────── Géométrie ─────────────── */

  frameXform() {
    const { cw, ch } = this.app.viewportPx(), d = this.app.dpr, [FW, FH] = FORMATS[this.doc.format];
    const k = Math.min((cw * 0.9) / FW, (ch * 0.88) / FH) * this.zoom;
    const ox = this.pan[0] * d, oy = this.pan[1] * d;
    return { k, ox, oy, cw, ch, FW, FH, Screen: [k, 0, 0, k, cw / 2 + ox, ch / 2 + oy] };
  }
  itemScreen(item, fx = this.frameXform(), camera = this.scene.camera) {
    const v = viewMatrix(camera, item.z);
    return v ? mul(fx.Screen, mul(v, item.model)) : null;
  }
  worldToScreenAt(z, fx = this.frameXform(), camera = this.scene.camera) {
    const v = viewMatrix(camera, z); return v ? mul(fx.Screen, v) : null;
  }
  dev(p) { const d = this.app.dpr; return [p.x * d, p.y * d]; }
  zoomAt(p, f) {
    const [px, py] = this.dev(p), fx = this.frameXform();
    const ix = (px - fx.Screen[4]) / fx.k, iy = (py - fx.Screen[5]) / fx.k;
    this.zoom = Math.max(0.15, Math.min(10, this.zoom * f));
    const nf = this.frameXform();
    this.pan[0] += (px - (nf.Screen[4] + ix * nf.k)) / this.app.dpr;
    this.pan[1] += (py - (nf.Screen[5] + iy * nf.k)) / this.app.dpr;
    this.app.invalidate();
  }

  meshOf(item) {
    const a = this.app.assets.get(item.el.texture);
    return item.mesh || { vertices: new Float32Array([0, 0, a.w, 0, a.w, a.h, 0, a.h]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]), boundaryCount: 4 };
  }

  /** Éléments sous un point écran, du plus proche au plus lointain (test alpha texel exact). */
  hitAll(px, py) {
    if (!this.scene) return [];
    const fx = this.frameXform(), out = [];
    for (let i = this.scene.items.length - 1; i >= 0; i--) {
      const it = this.scene.items[i], M = this.itemScreen(it, fx);
      if (!M) continue;
      const tex = this.app.assets.get(it.el.texture);
      if (!tex) continue;
      const mesh = this.meshOf(it), B = mesh.vertices, P = skinVertices(mesh, it.palette), I = mesh.indices;
      for (let t = 0; t < I.length; t += 3) {
        const [ax, ay] = apply(M, P[2 * I[t]], P[2 * I[t] + 1]), [bx, by] = apply(M, P[2 * I[t + 1]], P[2 * I[t + 1] + 1]), [cx, cy] = apply(M, P[2 * I[t + 2]], P[2 * I[t + 2] + 1]);
        const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(den) < 1e-9) continue;
        const l1 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den, l2 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den, l3 = 1 - l1 - l2;
        if (l1 < 0 || l2 < 0 || l3 < 0) continue;
        const u = l1 * B[2 * I[t]] + l2 * B[2 * I[t + 1]] + l3 * B[2 * I[t + 2]];
        const v = l1 * B[2 * I[t] + 1] + l2 * B[2 * I[t + 1] + 1] + l3 * B[2 * I[t + 2] + 1];
        const ux = Math.max(0, Math.min(tex.w - 1, Math.floor(u))), vy = Math.max(0, Math.min(tex.h - 1, Math.floor(v)));
        if (tex.alpha[vy * tex.w + ux] > 24) { out.push({ item: it, M, u, v }); break; }
      }
    }
    return out;
  }

  /* ─────────────── Interaction ─────────────── */

  onDown(p) {
    const app = this.app, [px, py] = this.dev(p);
    if (this.tool === 'view' || p.button === 1) { this.drag = { kind: 'view', p0: [px, py], pan0: [...this.pan] }; return; }
    if (this.tool === 'camera') {
      const cam = this.scene.camera, W = invert(this.worldToScreenAt(0));
      this.drag = { kind: 'camera', W, w0: apply(W, px, py), x0: cam.x, y0: cam.y, keys: ['camera:x', 'camera:y'] };
      app.timeline.touchStart(this.drag.keys);
      return;
    }
    if (this.tool === 'pin') return; // action au tap
    const hits = this.hitAll(px, py);
    let el = app.selectedElement();
    if (this.tool === 'pose') {
      const target = this.poseHit(px, py);
      if (target) { this.beginPose(target, px, py); return; }
    }
    if (hits.length) { el = hits[0].item.el; if (el !== app.selectedElement()) app.select(el.id); }
    else if (this.tool !== 'pivot') { this.drag = { kind: 'view', p0: [px, py], pan0: [...this.pan] }; return; }
    if (!el || el.locked) return;
    const item = this.scene.items.find((i) => i.el === el);
    if (!item) return;
    const f = app.frame, live = app.live;
    const vals = Object.fromEntries(['x', 'y', 'rot', 'sx', 'sy'].map((c) => [c, channelValue(el, c, f, live)]));
    const M = this.itemScreen(item);
    const pivotScreen = apply(M, el.pivot[0], el.pivot[1]);
    if (this.tool === 'move') {
      const W = invert(this.worldToScreenAt(item.z)), parentInv = this.parentWorldInv(el, item);
      this.drag = { kind: 'move', el, W, parentInv, w0: apply(W, px, py), vals, keys: [`${el.id}:x`, `${el.id}:y`] };
    } else if (this.tool === 'rotate') {
      this.drag = { kind: 'rotate', el, c: pivotScreen, a0: Math.atan2(py - pivotScreen[1], px - pivotScreen[0]), vals, keys: [`${el.id}:rot`] };
    } else if (this.tool === 'scale') {
      this.drag = { kind: 'scale', el, c: pivotScreen, d0: Math.max(4, Math.hypot(px - pivotScreen[0], py - pivotScreen[1])), vals, keys: [`${el.id}:sx`, `${el.id}:sy`] };
    } else if (this.tool === 'pivot') {
      this.drag = { kind: 'pivot', el, Minv: invert(M) };
      return;
    } else return;
    app.timeline.touchStart(this.drag.keys);
  }

  parentWorldInv(el, item) {
    if (!el.parent) return null;
    // monde(enfant) = monde(parent)·local → delta local = linéaire(monde(parent))⁻¹ · delta monde
    const parent = this.scene.items.find((i) => i.el.id === el.parent);
    return parent ? invert(parent.model) : null;
  }

  onMove(p) {
    const d = this.drag; if (!d) return;
    const app = this.app, [px, py] = this.dev(p);
    if (d.kind === 'view') { this.pan = [d.pan0[0] + (px - d.p0[0]) / app.dpr, d.pan0[1] + (py - d.p0[1]) / app.dpr]; app.invalidate(); return; }
    if (d.kind === 'camera') {
      const w = apply(d.W, px, py);
      app.setChannel('camera', 'x', d.x0 - (w[0] - d.w0[0]));
      app.setChannel('camera', 'y', d.y0 - (w[1] - d.w0[1]));
      return;
    }
    if (d.kind === 'move') {
      const w = apply(d.W, px, py);
      let dx = w[0] - d.w0[0], dy = w[1] - d.w0[1];
      if (d.parentInv) [dx, dy] = applyVec(d.parentInv, dx, dy);
      app.setChannel(d.el, 'x', d.vals.x + dx);
      app.setChannel(d.el, 'y', d.vals.y + dy);
    } else if (d.kind === 'rotate') {
      let a = Math.atan2(py - d.c[1], px - d.c[0]) - d.a0;
      if (p.shift) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
      app.setChannel(d.el, 'rot', d.vals.rot + a);
    } else if (d.kind === 'scale') {
      const s = Math.hypot(px - d.c[0], py - d.c[1]) / d.d0;
      app.setChannel(d.el, 'sx', d.vals.sx * s);
      app.setChannel(d.el, 'sy', d.vals.sy * s);
    } else if (d.kind === 'pivot') {
      d.preview = apply(d.Minv, px, py);
      app.invalidate();
    } else if (d.kind === 'pose') this.movePose(d, px, py);
  }

  onUp() { this.endDrag(true); }

  endDrag(commit = true) {
    const d = this.drag; this.drag = null;
    if (!d) return;
    const app = this.app;
    if (d.keys) app.timeline.touchEnd(d.keys);
    if (!commit) return;
    if (d.kind === 'pivot' && d.preview) { this.setPivot(d.el, d.preview); return; }
    if (['move', 'rotate', 'scale', 'camera', 'pose'].includes(d.kind) && !app.timeline.recording) app.commit(d.kind === 'camera' ? 'Caméra' : d.kind === 'pose' ? 'Pose' : 'Transformer');
  }

  onPinchStart() {
    this.endDrag(false);
    const app = this.app, el = app.selectedElement(), f = app.frame;
    if (this.tool === 'camera') {
      const c = this.scene.camera;
      this.pinch = { kind: 'camera', zoom: c.zoom, rot: c.rot, keys: ['camera:zoom', 'camera:rot'] };
    } else if (el && !el.locked && (this.tool === 'move' || this.tool === 'rotate' || this.tool === 'scale')) {
      this.pinch = { kind: 'el', el, sx: channelValue(el, 'sx', f, app.live), sy: channelValue(el, 'sy', f, app.live), rot: channelValue(el, 'rot', f, app.live), keys: [`${el.id}:sx`, `${el.id}:sy`, `${el.id}:rot`] };
    } else this.pinch = { kind: 'view', zoom: this.zoom, pan: [...this.pan] };
    if (this.pinch.keys) app.timeline.touchStart(this.pinch.keys);
  }
  onPinch(g) {
    const app = this.app, P = this.pinch; if (!P) return;
    if (P.kind === 'camera') { app.setChannel('camera', 'zoom', Math.max(0.1, P.zoom * g.scale)); app.setChannel('camera', 'rot', P.rot - g.rotation); }
    else if (P.kind === 'el') { app.setChannel(P.el, 'sx', P.sx * g.scale); app.setChannel(P.el, 'sy', P.sy * g.scale); app.setChannel(P.el, 'rot', P.rot + g.rotation); }
    else { this.zoom = Math.max(0.15, Math.min(10, P.zoom * g.scale)); this.pan = [P.pan[0] + g.dx, P.pan[1] + g.dy]; app.invalidate(); }
  }
  onPinchEnd() {
    const app = this.app, P = this.pinch; this.pinch = null; if (!P) return;
    if (P.keys) { app.timeline.touchEnd(P.keys); if (!app.timeline.recording) app.commit('Transformer'); }
  }

  onTap(p) {
    const app = this.app, [px, py] = this.dev(p);
    if (this.tool !== 'pin') {
      if (this.tool === 'move' && !this.hitAll(px, py).length) app.select(null);
      return;
    }
    const hits = this.hitAll(px, py);
    if (!hits.length) return;
    const top = hits[0];
    const pivotScreen = apply(top.M, top.item.el.pivot[0], top.item.el.pivot[1]);
    if (top.item.el.parent && Math.hypot(pivotScreen[0] - px, pivotScreen[1] - py) < 22 * app.dpr) { this.unpin(top.item.el); return; }
    const isDesc = (cand, anc) => { let c = cand; for (let i = 0; i < 64 && c; i++) { if (c.parent === anc.id) return true; c = app.doc.elements.find((e) => e.id === c.parent); } return false; };
    const under = hits.slice(1).find((h2) => h2.item.el !== top.item.el && !isDesc(h2.item.el, top.item.el));
    if (!under) return toast('Punaise : poser sur le chevauchement de deux pièces', true);
    this.pin(top, under);
  }

  /** Punaise A (dessus) sur B (dessous) au point touché : A devient enfant de B, pivot au point. */
  pin(a, b) {
    const app = this.app, A = a.item.el, B = b.item.el;
    const worldA = a.item.model, worldB = b.item.model;
    A.parent = B.id;
    A.pivot = [a.u, a.v];
    A.rest.x = b.u; A.rest.y = b.v;
    A.rest.rot = angleOf(worldA) - angleOf(worldB);
    const [sa] = scaleOf(worldA), [sb] = scaleOf(worldB);
    A.rest.sx = A.rest.sy = sa / sb;
    for (const ch of ['x', 'y', 'rot', 'sx', 'sy']) delete A.tracks[ch];
    app.select(A.id);
    app.commit('Punaise');
    toast(`${A.name} punaisé sur ${B.name}`);
  }

  unpin(el, silent = false) {
    const app = this.app;
    const scene = evaluateScene(app.doc, app.frame, app.assets, { boil: false });
    const it = scene.items.find((i) => i.el === el) || { model: null };
    let W = it.model;
    if (!W) { // élément invisible : recomposer sa matrice monde
      const all = evaluateScene({ ...app.doc, elements: app.doc.elements.map((e) => (e === el ? { ...e, visible: true } : e)) }, app.frame, app.assets, { boil: false });
      W = all.items.find((i) => i.el.id === el.id).model;
    }
    const [x, y] = apply(W, el.pivot[0], el.pivot[1]), [sx, sy] = scaleOf(W);
    el.parent = null;
    Object.assign(el.rest, { x, y, rot: angleOf(W), sx, sy });
    for (const ch of ['x', 'y', 'rot', 'sx', 'sy']) delete el.tracks[ch];
    if (!silent) { app.commit('Retirer la punaise'); toast('Punaise retirée'); }
  }

  /** Déplace le pivot en conservant la position visuelle (compense x/y au repos et à chaque clé). */
  setPivot(el, p) {
    const app = this.app, dpx = p[0] - el.pivot[0], dpy = p[1] - el.pivot[1];
    const comp = (f) => {
      const r = channelValue(el, 'rot', f, null), sx = channelValue(el, 'sx', f, null), sy = channelValue(el, 'sy', f, null);
      return applyVec(trs(0, 0, r, sx, sy), dpx, dpy);
    };
    const [rx, ry] = applyVec(trs(0, 0, el.rest.rot, el.rest.sx, el.rest.sy), dpx, dpy);
    el.rest.x += rx; el.rest.y += ry;
    for (const ch of ['x', 'y']) if (el.tracks[ch]) for (const k of el.tracks[ch]) { const c = comp(k.f); k.v += ch === 'x' ? c[0] : c[1]; }
    el.pivot = [p[0], p[1]];
    app.commit('Pivot');
  }

  /* ─────────────── Pose (os) avec clés ─────────────── */

  poseHit(px, py) {
    const app = this.app, fx = this.frameXform();
    const order = [...this.scene.items].reverse();
    const sel = app.selectedElement();
    if (sel) order.sort((a, b) => (b.el === sel) - (a.el === sel));
    for (const it of order) {
      const el = it.el;
      if (!el.bones.length || el.mode !== 'mesh' || el.locked) continue;
      const M = this.itemScreen(it, fx); if (!M) continue;
      const bones = sortBones(el.bones.slice());
      const world = poseBones(bones, (id) => boneDelta(el, id, app.frame, app.live));
      let best = null, bd = 20 * app.dpr;
      for (const b of bones) {
        const [hx, hy, tx, ty] = posedSegment(b, world);
        const [ax, ay] = apply(M, hx, hy), [bx, by] = apply(M, tx, ty);
        const vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
        let t = l2 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0; t = Math.max(0, Math.min(1, t));
        const dd = Math.hypot(px - ax - t * vx, py - ay - t * vy);
        if (dd < bd) { bd = dd; best = b; }
      }
      if (best) return { item: it, bone: best, M, bones, world };
    }
    return null;
  }

  beginPose({ item, bone, M, world }, px, py) {
    const app = this.app, el = item.el;
    if (el !== app.selectedElement()) app.select(el.id);
    const Minv = invert(M), [tx, ty] = apply(Minv, px, py), [hx, hy] = posedSegment(bone, world);
    const ik = bone.ik && bone.parent;
    const keys = ik ? [`${el.id}:bone:${bone.id}`, `${el.id}:bone:${bone.parent}`] : [`${el.id}:bone:${bone.id}`];
    this.drag = { kind: 'pose', el, bone, Minv, a0: Math.atan2(ty - hy, tx - hx), d0: boneDelta(el, bone.id, app.frame, app.live), hx, hy, keys, ik };
    app.timeline.touchStart(keys);
  }

  movePose(d, px, py) {
    const app = this.app, el = d.el, [tx, ty] = apply(d.Minv, px, py);
    if (d.ik) {
      const sol = solveIK2(sortBones(el.bones.slice()), d.bone.id, tx, ty, (id) => boneDelta(el, id, app.frame, app.live));
      if (sol) for (const [id, v] of Object.entries(sol)) app.setBone(el, id, v);
    } else app.setBone(el, d.bone.id, d.d0 + Math.atan2(ty - d.hy, tx - d.hx) - d.a0);
  }

  /* ─────────────── Rendu ─────────────── */

  /** @param {{clean?:boolean}} o clean = aperçu final (export) sans aide visuelle */
  render(o = {}) {
    const app = this.app, doc = this.doc, r = app.renderer;
    const fx = this.frameXform(), { cw, ch } = fx;
    const f = app.frame;
    this.scene = evaluateScene(doc, f, app.assets, { live: app.live });
    const bg = hexToRgb(doc.settings.background);
    const clip = clipMatrix(cw, ch, fx.k, fx.ox, fx.oy);
    const playing = app.timeline.playing;
    r.renderSupersampled(cw, ch, 1, () => {
      r.clear(0.04, 0.04, 0.055, 1);
      r.fillRect(fx.Screen[4] - (fx.FW * fx.k) / 2, fx.Screen[5] - (fx.FH * fx.k) / 2, fx.FW * fx.k, fx.FH * fx.k, bg[0], bg[1], bg[2], 1);
      const s = doc.settings, boilAmp = s.boil.enabled ? s.boil.amp : 0;
      if (s.onion.enabled && !playing && !o.clean) {
        const tints = [[hexToRgb(s.onion.prevTint), -1, s.onion.before], [hexToRgb(s.onion.nextTint), 1, s.onion.after]];
        for (const [tint, dir, count] of tints) {
          for (let k = count; k >= 1; k--) {
            const ff = f + dir * k;
            if (ff < 0 || ff >= doc.length) continue;
            const sc = evaluateScene(doc, ff, app.assets, { boil: false });
            r.drawScene(sc, clip, app.assets, { tint: [...tint, 0.85], alpha: s.onion.opacity * (1 - (k - 1) / (count + 1)), dof: s.dof });
          }
        }
      }
      r.drawScene(this.scene, clip, app.assets, { boilAmp, dof: s.dof });
    });
    this.drawOverlay(fx, o);
  }

  drawOverlay(fx, o) {
    const app = this.app, c = this.overlay.getContext('2d'), d = app.dpr, { cw, ch } = fx;
    this.overlay.width = cw; this.overlay.height = ch;
    const x0 = fx.Screen[4] - (fx.FW * fx.k) / 2, y0 = fx.Screen[5] - (fx.FH * fx.k) / 2, fw = fx.FW * fx.k, fh = fx.FH * fx.k;
    c.fillStyle = o.clean ? 'rgba(10,10,14,1)' : 'rgba(10,10,14,0.62)';
    c.beginPath(); c.rect(0, 0, cw, ch); c.rect(x0, y0, fw, fh); c.fill('evenodd');
    const rec = app.timeline.recording;
    c.strokeStyle = rec ? '#d0453a' : '#c8a84b'; c.lineWidth = (rec ? 3 : 1) * d;
    c.strokeRect(x0, y0, fw, fh);
    const hud = document.getElementById('viewport-hud');
    if (o.clean) { hud.textContent = ''; return; }
    c.strokeStyle = 'rgba(200,168,75,0.22)'; c.lineWidth = 1;
    c.strokeRect(x0 + fw * 0.05, y0 + fh * 0.05, fw * 0.9, fh * 0.9);
    const sel = app.selectedElement();
    for (const it of this.scene.items) {
      const M = this.itemScreen(it, fx); if (!M) continue;
      const el = it.el;
      if (el.parent) { // punaise
        const [px, py] = apply(M, el.pivot[0], el.pivot[1]);
        c.fillStyle = '#d0453a'; c.strokeStyle = '#0a0a0e'; c.lineWidth = 1.5 * d;
        c.beginPath(); c.arc(px, py, 5 * d, 0, Math.PI * 2); c.fill(); c.stroke();
      }
      if (el !== sel) continue;
      const mesh = this.meshOf(it), P = skinVertices(mesh, it.palette), nb = mesh.boundaryCount || 4;
      c.strokeStyle = '#c8a84b'; c.lineWidth = 1.2 * d; c.setLineDash([5 * d, 4 * d]);
      c.beginPath();
      for (let i = 0; i < nb; i++) { const [x, y] = apply(M, P[2 * i], P[2 * i + 1]); if (i) c.lineTo(x, y); else c.moveTo(x, y); }
      c.closePath(); c.stroke(); c.setLineDash([]);
      const piv = this.drag && this.drag.kind === 'pivot' && this.drag.preview ? this.drag.preview : el.pivot;
      const [px, py] = apply(M, piv[0], piv[1]);
      c.strokeStyle = '#e8dcc8'; c.lineWidth = 1.2 * d;
      c.beginPath(); c.moveTo(px - 9 * d, py); c.lineTo(px + 9 * d, py); c.moveTo(px, py - 9 * d); c.lineTo(px, py + 9 * d); c.stroke();
      c.beginPath(); c.arc(px, py, 4 * d, 0, Math.PI * 2); c.stroke();
      if ((this.tool === 'pose' || el.bones.length) && el.mode === 'mesh') {
        const bones = sortBones(el.bones.slice()), world = poseBones(bones, (id) => boneDelta(el, id, app.frame, app.live));
        for (const b of bones) {
          const [hx, hy, tx, ty] = posedSegment(b, world), [ax, ay] = apply(M, hx, hy), [bx, by] = apply(M, tx, ty);
          c.strokeStyle = this.tool === 'pose' ? (b.ik ? '#d0453a' : '#e8dcc8') : 'rgba(232,220,200,0.35)';
          c.lineWidth = (this.tool === 'pose' ? 2 : 1) * d;
          c.beginPath(); c.moveTo(ax, ay); c.lineTo(bx, by); c.stroke();
          c.beginPath(); c.arc(ax, ay, 3 * d, 0, Math.PI * 2); c.stroke();
        }
      }
    }
    const cam = this.scene.camera, f = app.frame;
    hud.textContent = `${rec ? '● REC  ' : ''}IMAGE ${String(f).padStart(4, '0')} · ${(f / this.doc.fps).toFixed(2)} s · ${this.doc.fps} i/s\nCAM x${cam.x.toFixed(0)} y${cam.y.toFixed(0)} ×${cam.zoom.toFixed(2)} dolly ${cam.dolly.toFixed(2)} · outil ${this.tool.toUpperCase()}`;
  }
}
