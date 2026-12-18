// Atelier 2 — MAILLAGE & SQUELETTE.
// Vue centrée sur un élément, en espace texture. Les os sont édités en pose de liaison (bind) ;
// toute modification de liaison recalcule les poids (diffusion thermique) et crée un nouvel asset maillage.
// L'outil POSE teste la déformation sans écrire de clé (aperçu local, IK compris).
import { h, section, button, hint, slider, toggle, seg, toolGrid, toast, gestures, fmt } from './dom.js';
import { buildMesh, rebuildMesh, computeWeights, paintWeights, makeBone, boneTail, sortBones, poseBones, skinPalette, skinVertices, solveIK2, posedSegment, MAX_BONES } from '../engine/rig-engine.js';
import { clipMatrix } from '../engine/webgl-renderer.js';
import { mul, apply, invert, translate } from '../core/math2d.js';
import { uid } from '../core/project.js';

export class RigView {
  constructor(app) {
    this.app = app;
    this.overlay = document.getElementById('overlay-canvas');
    this.tool = 'bone-create';
    this.zoom = 1; this.pan = [0, 0];
    this.pose = new Map();
    this.selectedBone = null;
    this.density = 'medium';
    this.brush = { radius: 40, strength: 0.25 };
    this.showWeights = true;
    this.showMesh = true;
    this.work = null; // maillage en cours de peinture
    this.drag = null;
    this.dock = this.buildDock();
    gestures(document.getElementById('gl-canvas'), {
      down: (p) => this.active && this.onDown(p), move: (p) => this.active && this.onMove(p), up: (p) => this.active && this.onUp(p),
      tap: (p) => this.active && this.onTap(p),
      pinchStart: () => { this.pinch0 = { zoom: this.zoom, pan: [...this.pan] }; },
      pinch: (g) => { if (!this.active) return; this.zoom = Math.max(0.2, Math.min(12, this.pinch0.zoom * g.scale)); this.pan = [this.pinch0.pan[0] + g.dx, this.pinch0.pan[1] + g.dy]; this.app.invalidate(); },
      wheel: (e, p) => { if (!this.active) return; this.zoomAt(p, Math.exp(-e.deltaY * 0.0015)); },
    });
  }

  get el() { return this.app.selectedElement(); }

  buildDock() {
    this.list = h('div', { class: 'elist' });
    const sList = section('ÉLÉMENT', this.list);
    this.modeSeg = seg([{ value: 'rigid', label: 'Rigide' }, { value: 'mesh', label: 'Maillage' }], 'rigid', (v) => this.setMode(v));
    const sMode = section('ANIMATION', this.modeSeg, hint('Rigide : pantin cut-out classique. Maillage : déformation par os (skinning 2D).'));
    this.meshInfo = section('MAILLAGE DELAUNAY',
      seg([{ value: 'low', label: 'Faible' }, { value: 'medium', label: 'Moyen' }, { value: 'high', label: 'Détaillé' }], this.density, (v) => { this.density = v; }),
      h('div', { class: 'row' }, button('Générer le maillage', () => this.generateMesh(), 'btn primary')),
      toggle({ label: 'Afficher le maillage', checked: this.showMesh, onChange: (v) => { this.showMesh = v; this.app.invalidate(); } }));
    this.tools = toolGrid([
      { id: 'bone-create', icon: '╱', label: 'OS +' }, { id: 'bone-edit', icon: '⤧', label: 'ÉDITER' },
      { id: 'pose', icon: '☍', label: 'POSE' }, { id: 'view', icon: '✋', label: 'VUE' },
      { id: 'vtx-add', icon: '·+', label: 'SOMMET' }, { id: 'vtx-del', icon: '·−', label: 'SOMMET' },
      { id: 'weight+', icon: '◐+', label: 'POIDS' }, { id: 'weight-', icon: '◐−', label: 'POIDS' },
    ], this.tool, (t) => { this.tool = t; this.app.invalidate(); });
    const sTools = section('OUTILS', this.tools,
      hint('OS + : taper-tirer. Partir de la queue d’un os crée un enfant. ÉDITER : déposer la tête d’un os sur la queue d’un autre pour le reparenter.'));
    this.boneSection = section('OS SÉLECTIONNÉ',
      this.ikToggle = toggle({ label: 'IK 2 os (chaîne avec le parent)', checked: false, onChange: (v) => this.setIK(v) }),
      h('div', { class: 'row' }, button('Inverser la flexion', () => this.flipBend()), button('Détacher', () => this.unparent())),
      h('div', { class: 'row' }, button('Supprimer l’os', () => this.deleteBone(), 'btn rec')));
    const sWeights = section('POIDS',
      toggle({ label: 'Carte de poids (os sélectionné)', checked: this.showWeights, onChange: (v) => { this.showWeights = v; this.app.invalidate(); } }),
      slider({ label: 'Rayon du pinceau', min: 4, max: 200, step: 1, value: this.brush.radius, fmt: fmt.px, onInput: (v) => { this.brush.radius = v; } }),
      slider({ label: 'Force', min: 0.02, max: 1, step: 0.01, value: this.brush.strength, fmt: fmt.pct, onInput: (v) => { this.brush.strength = v; } }),
      h('div', { class: 'row' }, button('Recalculer (auto)', () => this.reweight(true))));
    const sPose = section('TEST DE POSE', h('div', { class: 'row' }, button('Remettre au repos', () => { this.pose.clear(); this.app.invalidate(); })),
      hint('La pose de test n’écrit aucune clé. Animer dans l’atelier SCÈNE.'));
    return h('div', {}, sList, sMode, this.meshInfo, sTools, this.boneSection, sWeights, sPose);
  }

  refreshDock() {
    const app = this.app, el = this.el;
    this.list.replaceChildren(...app.doc.elements.map((e) => {
      const a = app.assets.get(e.texture);
      const b = h('button', { type: 'button', class: e === el ? 'on' : '', title: e.name, onclick: () => { app.select(e.id); this.selectedBone = null; this.pose.clear(); this.refreshDock(); app.invalidate(); } },
        h('img', { src: app.thumbUrl(e.texture, a), alt: e.name }), h('span', {}, e.bones.length ? `${e.bones.length}◇` : ''));
      return b;
    }));
    this.modeSeg.set(el ? el.mode : 'rigid');
    const b = this.bone();
    this.boneSection.hidden = !b;
    if (b) { this.ikToggle.set(b.ik); this.boneSection.setValue(b.name); }
    this.meshInfo.setValue(el && el.mesh && app.assets.get(el.mesh) ? `${app.assets.get(el.mesh).vertices.length / 2} v` : '');
  }

  activate() { this.active = true; this.app.setDock(this.dock); this.refreshDock(); this.app.invalidate(); }
  deactivate() { this.active = false; this.pose.clear(); }

  bone() { const el = this.el; return el && this.selectedBone ? el.bones.find((b) => b.id === this.selectedBone) || null : null; }

  /* ─────────────── Géométrie de vue ─────────────── */

  viewTransform() {
    const el = this.el; if (!el) return null;
    const { cw, ch } = this.app.viewportPx(), d = this.app.dpr;
    const k = Math.min((cw * 0.84) / el.texW, (ch * 0.84) / el.texH) * this.zoom;
    const ox = this.pan[0] * d, oy = this.pan[1] * d;
    // texture → écran (px physiques)
    const S = [k, 0, 0, k, cw / 2 + ox - (el.texW * k) / 2, ch / 2 + oy - (el.texH * k) / 2];
    return { k, ox, oy, cw, ch, S, Si: invert(S) };
  }
  toTex(p) { const v = this.viewTransform(), d = this.app.dpr; return apply(v.Si, p.x * d, p.y * d); }
  zoomAt(p, f) {
    const before = this.toTex(p);
    this.zoom = Math.max(0.2, Math.min(12, this.zoom * f));
    const v = this.viewTransform(), d = this.app.dpr, [sx, sy] = apply(v.S, before[0], before[1]);
    this.pan[0] += (p.x * d - sx) / d; this.pan[1] += (p.y * d - sy) / d;
    this.app.invalidate();
  }

  mesh() { const el = this.el; return el && el.mesh ? this.work || this.app.assets.get(el.mesh) : null; }

  /* ─────────────── Opérations ─────────────── */

  async setMode(mode) {
    const el = this.el; if (!el) return;
    if (mode === 'mesh' && !el.mesh) { await this.generateMesh(); return; }
    el.mode = mode;
    this.app.commit(mode === 'mesh' ? 'Mode maillage' : 'Mode rigide');
    this.refreshDock();
  }

  async generateMesh() {
    const el = this.el, app = this.app; if (!el) return toast('Sélectionner un élément', true);
    const tex = app.assets.get(el.texture);
    try {
      const t0 = performance.now();
      let mesh = buildMesh(tex.alpha, tex.w, tex.h, { density: this.density });
      if (el.bones.length) mesh = { ...mesh, ...computeWeights(mesh, sortBones(el.bones.slice())) };
      el.mesh = await app.assets.putMesh(app.doc.id, mesh);
      el.mode = 'mesh';
      app.commit('Maillage');
      this.refreshDock();
      toast(`${mesh.vertices.length / 2} sommets · ${mesh.indices.length / 3} triangles · ${Math.round(performance.now() - t0)} ms`);
    } catch (err) { toast(err.message, true); }
  }

  async ensureMesh() {
    const el = this.el;
    if (el.mesh) { if (el.mode !== 'mesh') el.mode = 'mesh'; return true; }
    await this.generateMesh();
    return !!el.mesh;
  }

  /** Recalcule les poids automatiques et enregistre un nouvel asset maillage. */
  async reweight(announce = false) {
    const el = this.el, app = this.app; if (!el || !el.mesh) return;
    const base = app.assets.get(el.mesh);
    const bones = sortBones(el.bones.slice());
    const w = bones.length ? computeWeights(base, bones) : { boneIds: [], joints: null, weights: null };
    el.mesh = await app.assets.putMesh(app.doc.id, { ...base, ...w });
    if (announce) toast('Poids recalculés');
  }

  async afterBindChange(label) {
    await this.reweight();
    this.app.commit(label);
    this.refreshDock();
  }

  setIK(v) {
    const b = this.bone(); if (!b) return;
    if (v && !b.parent) { this.ikToggle.set(false); return toast('L’IK nécessite un os parent', true); }
    b.ik = v; this.app.commit('IK'); this.app.invalidate();
  }
  flipBend() { const b = this.bone(); if (!b) return; b.bend = b.bend === -1 ? 1 : -1; this.app.commit('Flexion IK'); this.app.invalidate(); }
  async unparent() { const b = this.bone(); if (!b || !b.parent) return; b.parent = null; b.ik = false; await this.afterBindChange('Détacher l’os'); }
  async deleteBone() {
    const el = this.el, b = this.bone(); if (!el || !b) return;
    for (const c of el.bones) if (c.parent === b.id) { c.parent = b.parent; if (!c.parent) c.ik = false; }
    el.bones = el.bones.filter((x) => x !== b);
    delete el.boneTracks[b.id];
    this.selectedBone = null;
    await this.afterBindChange('Supprimer l’os');
  }

  /* ─────────────── Pose de test ─────────────── */

  world() { const el = this.el; return poseBones(sortBones(el.bones.slice()), (id) => this.pose.get(id) || 0); }

  /** Os le plus proche d'un point texture (distance au segment posé), en px écran. */
  hitBone(tx, ty, world) {
    const el = this.el, v = this.viewTransform();
    let best = null, bd = 18 * this.app.dpr / v.k;
    for (const b of el.bones) {
      const [hx, hy, ex, ey] = posedSegment(b, world);
      const vx = ex - hx, vy = ey - hy, l2 = vx * vx + vy * vy;
      let t = l2 ? ((tx - hx) * vx + (ty - hy) * vy) / l2 : 0; t = Math.max(0, Math.min(1, t));
      const dd = Math.hypot(tx - hx - t * vx, ty - hy - t * vy);
      if (dd < bd) { bd = dd; best = b; }
    }
    return best;
  }

  /* ─────────────── Interaction ─────────────── */

  onDown(p) {
    const el = this.el; if (!el) return;
    const [tx, ty] = this.toTex(p), v = this.viewTransform(), tol = (16 * this.app.dpr) / v.k;
    const t = this.tool;
    if (t === 'view' || p.button === 1) { this.drag = { kind: 'pan', start: p, pan0: [...this.pan] }; return; }
    if (t === 'bone-create') {
      if (el.bones.length >= MAX_BONES) return toast(`Maximum ${MAX_BONES} os`, true);
      let parent = null, hx = tx, hy = ty;
      for (const b of el.bones) { const [ex, ey] = boneTail(b); if (Math.hypot(ex - tx, ey - ty) < tol) { parent = b.id; hx = ex; hy = ey; break; } }
      this.drag = { kind: 'new-bone', hx, hy, tx, ty, parent };
    } else if (t === 'bone-edit') {
      for (const b of el.bones) {
        const [ex, ey] = boneTail(b);
        if (Math.hypot(ex - tx, ey - ty) < tol) { this.selectedBone = b.id; this.drag = { kind: 'tail', bone: b }; this.refreshDock(); return; }
        if (Math.hypot(b.hx - tx, b.hy - ty) < tol) { this.selectedBone = b.id; this.drag = { kind: 'head', bone: b, dx: b.hx - tx, dy: b.hy - ty, tail: boneTail(b) }; this.refreshDock(); return; }
      }
      this.drag = { kind: 'pan', start: p, pan0: [...this.pan] };
    } else if (t === 'pose') {
      if (!el.bones.length) return;
      const world = this.world(), b = this.hitBone(tx, ty, world);
      if (!b) { this.drag = { kind: 'pan', start: p, pan0: [...this.pan] }; return; }
      this.selectedBone = b.id; this.refreshDock();
      const [hx, hy] = posedSegment(b, world);
      this.drag = { kind: 'pose', bone: b, a0: Math.atan2(ty - hy, tx - hx), d0: this.pose.get(b.id) || 0, hx, hy };
    } else if (t === 'weight+' || t === 'weight-') {
      const m = this.mesh();
      if (!m || !m.weights || !this.bone()) return toast('Sélectionner un os d’un élément maillé', true);
      this.work = { ...m, joints: m.joints.slice(), weights: m.weights.slice() };
      this.drag = { kind: 'paint', sub: t === 'weight-' };
      this.paintAt(tx, ty);
    }
  }

  onMove(p) {
    const d = this.drag; if (!d) return;
    if (d.kind === 'pan') { this.pan = [d.pan0[0] + p.x - d.start.x, d.pan0[1] + p.y - d.start.y]; this.app.invalidate(); return; }
    const [tx, ty] = this.toTex(p);
    if (d.kind === 'new-bone') { d.tx = tx; d.ty = ty; }
    else if (d.kind === 'tail') { const b = d.bone; b.angle = Math.atan2(ty - b.hy, tx - b.hx); b.length = Math.max(2, Math.hypot(tx - b.hx, ty - b.hy)); }
    else if (d.kind === 'head') {
      const b = d.bone; b.hx = tx + d.dx; b.hy = ty + d.dy;
      b.angle = Math.atan2(d.tail[1] - b.hy, d.tail[0] - b.hx); b.length = Math.max(2, Math.hypot(d.tail[0] - b.hx, d.tail[1] - b.hy));
    } else if (d.kind === 'pose') {
      const el = this.el, b = d.bone;
      if (b.ik && b.parent) {
        const sol = solveIK2(sortBones(el.bones.slice()), b.id, tx, ty, (id) => this.pose.get(id) || 0);
        if (sol) for (const [id, v] of Object.entries(sol)) this.pose.set(id, v);
      } else this.pose.set(b.id, d.d0 + Math.atan2(ty - d.hy, tx - d.hx) - d.a0);
    } else if (d.kind === 'paint') this.paintAt(tx, ty);
    this.app.invalidate();
  }

  async onUp(p) {
    const d = this.drag; this.drag = null;
    if (!d) return;
    const el = this.el;
    if (d.kind === 'new-bone') {
      if (Math.hypot(d.tx - d.hx, d.ty - d.hy) < 4) { this.app.invalidate(); return; }
      if (!(await this.ensureMesh())) return;
      const b = makeBone(uid('bone'), d.hx, d.hy, d.tx, d.ty, d.parent);
      b.name = `os ${el.bones.length + 1}`;
      el.bones.push(b);
      this.selectedBone = b.id;
      await this.afterBindChange('Créer un os');
    } else if (d.kind === 'head') {
      // Reparentage par dépôt de la tête sur la queue d'un autre os.
      const v = this.viewTransform(), tol = (16 * this.app.dpr) / v.k, b = d.bone;
      const isDesc = (candidate) => { let c = candidate; for (let i = 0; i < 64 && c; i++) { if (c.parent === b.id) return true; c = el.bones.find((x) => x.id === c.parent); } return false; };
      for (const o of el.bones) {
        if (o === b || isDesc(o)) continue;
        const [ex, ey] = boneTail(o);
        if (Math.hypot(ex - b.hx, ey - b.hy) < tol) {
          b.parent = o.id; b.hx = ex; b.hy = ey;
          b.angle = Math.atan2(d.tail[1] - ey, d.tail[0] - ex); b.length = Math.max(2, Math.hypot(d.tail[0] - ex, d.tail[1] - ey));
          toast(`${b.name} → enfant de ${o.name}`);
          break;
        }
      }
      await this.afterBindChange('Déplacer l’os');
    } else if (d.kind === 'tail') await this.afterBindChange('Orienter l’os');
    else if (d.kind === 'paint' && this.work) {
      const { joints, weights } = this.work;
      this.work = null;
      el.mesh = await this.app.assets.putMesh(this.app.doc.id, { ...this.app.assets.get(el.mesh), joints, weights });
      this.app.commit('Peinture de poids');
    }
    this.app.invalidate();
  }

  async onTap(p) {
    const el = this.el; if (!el) return;
    const [tx, ty] = this.toTex(p);
    if (this.tool === 'bone-edit' || this.tool === 'pose') {
      const b = this.hitBone(tx, ty, this.tool === 'pose' ? this.world() : poseBones(sortBones(el.bones.slice()), () => 0));
      this.selectedBone = b ? b.id : null; this.refreshDock(); this.app.invalidate();
      return;
    }
    if (this.tool !== 'vtx-add' && this.tool !== 'vtx-del') return;
    const m = this.mesh(); if (!m || !m.seeds) return toast('Générer un maillage d’abord', true);
    const seeds = Array.from(m.seeds);
    if (this.tool === 'vtx-add') seeds.push(tx, ty);
    else {
      let best = -1, bd = (20 * this.app.dpr) / this.viewTransform().k;
      for (let i = 0; i < seeds.length; i += 2) { const dd = Math.hypot(seeds[i] - tx, seeds[i + 1] - ty); if (dd < bd) { bd = dd; best = i; } }
      if (best < 0) return;
      seeds.splice(best, 2);
    }
    try {
      let mesh = rebuildMesh(m, seeds);
      if (el.bones.length) mesh = { ...mesh, ...computeWeights(mesh, sortBones(el.bones.slice())) };
      el.mesh = await this.app.assets.putMesh(this.app.doc.id, mesh);
      this.app.commit(this.tool === 'vtx-add' ? 'Ajouter un sommet' : 'Retirer un sommet');
      this.refreshDock(); this.app.invalidate();
    } catch (err) { toast(err.message, true); }
  }

  paintAt(tx, ty) {
    const r = paintWeights(this.work, this.selectedBone, tx, ty, this.brush.radius, this.brush.strength, this.drag.sub);
    if (r) { this.work.joints = r.joints; this.work.weights = r.weights; }
  }

  /* ─────────────── Rendu ─────────────── */

  render() {
    const app = this.app, r = app.renderer, el = this.el;
    const { cw, ch } = app.viewportPx();
    const o = this.overlay.getContext('2d');
    r.renderSupersampled(cw, ch, 1, () => {
      r.clear(0.055, 0.055, 0.075, 1);
      if (!el) return;
      const v = this.viewTransform();
      // Damier sous l'élément (lisibilité de l'alpha).
      r.fillRect(v.S[4], v.S[5], el.texW * v.k, el.texH * v.k, 0.09, 0.09, 0.115, 1);
      const mesh = el.mode === 'mesh' && el.mesh ? app.assets.get(el.mesh) : null;
      let palette = null;
      if (mesh && mesh.boneIds && mesh.boneIds.length && el.bones.length) palette = skinPalette(mesh.boneIds, sortBones(el.bones.slice()), this.world());
      const clip = clipMatrix(cw, ch, 1, 0, 0);
      // clip attend des px « cadre centrés » : on passe S décalé au centre du tampon.
      const view = mul(translate(-cw / 2, -ch / 2), v.S);
      r.drawScene({ camera: { focus: 0 }, items: [{ el, model: [1, 0, 0, 1, 0, 0], z: 0, opacity: 1, palette, mesh, boilSeed: 0 }] }, clip, app.assets, { viewOverride: view });
    });
    this.drawOverlay(o, cw, ch);
  }

  drawOverlay(o, cw, ch) {
    const app = this.app, el = this.el, d = app.dpr;
    this.overlay.width = cw; this.overlay.height = ch;
    o.clearRect(0, 0, cw, ch);
    const hud = document.getElementById('viewport-hud');
    if (!el) { hud.textContent = 'Aucun élément — extraire depuis SCAN'; return; }
    const v = this.viewTransform(), S = v.S;
    const sorted = sortBones(el.bones.slice());
    const world = this.world();
    const mesh = this.mesh();
    // Maillage (déformé si pose de test) + carte de poids.
    if (mesh && (this.showMesh || this.showWeights) && el.mode === 'mesh') {
      const pal = mesh.boneIds && mesh.boneIds.length && el.bones.length ? skinPalette(mesh.boneIds, sorted, world) : null;
      const P = skinVertices(mesh, pal), I = mesh.indices;
      const bIdx = mesh.boneIds && this.selectedBone ? mesh.boneIds.indexOf(this.selectedBone) : -1;
      const wOf = (i) => { if (bIdx < 0 || !mesh.weights) return 0; let s = 0; for (let k = 0; k < 4; k++) if (mesh.joints[4 * i + k] === bIdx) s += mesh.weights[4 * i + k]; return s; };
      if (this.showWeights && bIdx >= 0) {
        for (let t = 0; t < I.length; t += 3) {
          const a = I[t], b = I[t + 1], c = I[t + 2];
          const w = (wOf(a) + wOf(b) + wOf(c)) / 3;
          if (w < 0.01) continue;
          o.fillStyle = `hsla(${Math.round(220 - 200 * w)}, 80%, 52%, ${0.18 + 0.42 * w})`;
          o.beginPath();
          for (const q of [a, b, c]) { const [x, y] = apply(S, P[2 * q], P[2 * q + 1]); if (q === a) o.moveTo(x, y); else o.lineTo(x, y); }
          o.closePath(); o.fill();
        }
      }
      if (this.showMesh) {
        o.strokeStyle = 'rgba(232,220,200,0.28)'; o.lineWidth = 1;
        o.beginPath();
        for (let t = 0; t < I.length; t += 3) {
          const [ax, ay] = apply(S, P[2 * I[t]], P[2 * I[t] + 1]), [bx, by] = apply(S, P[2 * I[t + 1]], P[2 * I[t + 1] + 1]), [cx, cy] = apply(S, P[2 * I[t + 2]], P[2 * I[t + 2] + 1]);
          o.moveTo(ax, ay); o.lineTo(bx, by); o.lineTo(cx, cy); o.closePath();
        }
        o.stroke();
        if (this.tool === 'vtx-add' || this.tool === 'vtx-del') {
          o.fillStyle = '#c8a84b';
          for (let i = 0; i < (mesh.seeds ? mesh.seeds.length : 0); i += 2) { const [x, y] = apply(S, mesh.seeds[i], mesh.seeds[i + 1]); o.fillRect(x - 2 * d, y - 2 * d, 4 * d, 4 * d); }
        }
      }
    }
    // Os.
    const drawBone = (hx, hy, tx, ty, sel, ik) => {
      const [ax, ay] = apply(S, hx, hy), [bx, by] = apply(S, tx, ty);
      const len = Math.hypot(bx - ax, by - ay) || 1, nx = -(by - ay) / len, ny = (bx - ax) / len, wdt = Math.min(10 * d, len * 0.18);
      const mx = ax + (bx - ax) * 0.2, my = ay + (by - ay) * 0.2;
      o.beginPath(); o.moveTo(ax, ay); o.lineTo(mx + nx * wdt, my + ny * wdt); o.lineTo(bx, by); o.lineTo(mx - nx * wdt, my - ny * wdt); o.closePath();
      o.fillStyle = sel ? 'rgba(200,168,75,0.55)' : 'rgba(232,220,200,0.25)'; o.fill();
      o.strokeStyle = sel ? '#c8a84b' : '#e8dcc8'; o.lineWidth = 1.2 * d; o.stroke();
      o.beginPath(); o.arc(ax, ay, 4 * d, 0, Math.PI * 2); o.fillStyle = '#0a0a0e'; o.fill(); o.stroke();
      if (ik) { o.beginPath(); o.arc(bx, by, 6 * d, 0, Math.PI * 2); o.strokeStyle = '#d0453a'; o.stroke(); }
    };
    for (const b of sorted) {
      const seg = this.tool === 'pose' ? posedSegment(b, world) : [b.hx, b.hy, ...boneTail(b)];
      if (b.parent && this.tool !== 'pose') {
        const p = el.bones.find((x) => x.id === b.parent);
        if (p) { const [px, py] = apply(S, ...boneTail(p)), [cx, cy] = apply(S, b.hx, b.hy); o.setLineDash([3 * d, 3 * d]); o.strokeStyle = 'rgba(232,220,200,0.4)'; o.beginPath(); o.moveTo(px, py); o.lineTo(cx, cy); o.stroke(); o.setLineDash([]); }
      }
      drawBone(seg[0], seg[1], seg[2], seg[3], b.id === this.selectedBone, b.ik);
    }
    if (this.drag && this.drag.kind === 'new-bone') drawBone(this.drag.hx, this.drag.hy, this.drag.tx, this.drag.ty, true, false);
    hud.textContent = `${el.name}  ·  ${el.texW}×${el.texH}  ·  ${el.mode === 'mesh' ? 'MAILLAGE' : 'RIGIDE'}  ·  ${el.bones.length} os  ·  outil ${this.tool.toUpperCase()}`;
  }
}
