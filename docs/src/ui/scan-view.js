// Atelier 1 — SCAN & DÉTOURAGE.
// Affichage Canvas2D de la feuille, poignées de coins, retouches (baguette / lasso / pinceau ±) dans une
// couche d'édition Int8 (+1 forcer, -1 exclure) qui survit au recalcul des paramètres automatiques.
import { h, section, button, hint, slider, toggle, seg, toolGrid, toast, gestures, fileToBitmap, rgbaToPngBlob, fmt } from './dom.js';
import { createElement, FORMATS } from '../core/project.js';

const MAX_SOURCE = 4096; // plus grand côté accepté en entrée (mémoire mobile)

class WorkerClient {
  constructor() {
    this.w = new Worker(new URL('../engine/image-worker.js', import.meta.url), { type: 'module' });
    this.rid = 0; this.pending = new Map();
    this.w.onmessage = (e) => {
      const p = this.pending.get(e.data.rid); if (!p) return;
      this.pending.delete(e.data.rid);
      if (e.data.ok) p.resolve(e.data.res); else p.reject(new Error(e.data.error));
    };
    this.w.onerror = (e) => { for (const p of this.pending.values()) p.reject(new Error(e.message || 'Erreur du worker')); this.pending.clear(); };
  }
  call(op, args = {}, transfer = []) {
    const rid = ++this.rid;
    return new Promise((resolve, reject) => { this.pending.set(rid, { resolve, reject }); this.w.postMessage({ rid, op, args }, transfer); });
  }
}

/** Remplissage de polygone par balayage (règle pair-impair) dans un tableau w×h. */
function fillPolygon(target, w, h, poly, value) {
  let minY = Infinity, maxY = -Infinity;
  for (const p of poly) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  const y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(h - 1, Math.ceil(maxY));
  const xs = [];
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5; xs.length = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > cy) !== (yj > cy)) xs.push(xi + ((cy - yi) / (yj - yi)) * (xj - xi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k] - 0.5)), b = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = a; x <= b; x++) target[y * w + x] = value;
    }
  }
}

function stampDisk(target, w, h, cx, cy, r, value) {
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  const r2 = r * r;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r2) target[y * w + x] = value;
}

export class ScanView {
  constructor(app) {
    this.app = app;
    this.canvas = document.getElementById('scan-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.worker = null;
    this.state = 'empty'; // empty | raw | sheet
    this.src = null;      // ImageBitmap source
    this.quad = null;
    this.sheet = null;    // {width, height, bitmap, data}
    this.mask = null;     // {alpha, cut, comps}
    this.edits = null;
    this.overlay = null;  // canvas de surcouche
    this.zoom = 1; this.pan = [0, 0];
    this.tool = 'corners';
    this.brush = 24; this.tolerance = 18;
    this.params = { mode: 'cut', sensitivity: 0.5, chroma: 0.5, softness: 0.5, clean: 3, minAreaFrac: 0.002, margin: 10, torn: false, normalize: true, paperTexture: 0.45, translucency: 0, maxLong: 2480, keepAspect: false, preview: false };
    this.drag = null;
    this.busy = false;
    this.maskTimer = 0;
    this.dock = this.buildDock();
    gestures(this.canvas, {
      down: (p) => this.onDown(p), move: (p) => this.onMove(p), up: (p) => this.onUp(p), tap: (p) => this.onTap(p),
      pinchStart: () => { this.pinch0 = { zoom: this.zoom, pan: [...this.pan] }; },
      pinch: (g) => { this.zoom = Math.max(0.2, Math.min(16, this.pinch0.zoom * g.scale)); this.pan = [this.pinch0.pan[0] + g.dx, this.pinch0.pan[1] + g.dy]; this.draw(); },
      wheel: (e, p) => this.zoomAt(p, Math.exp(-e.deltaY * 0.0015)),
    });
  }

  get w() { return this.worker || (this.worker = new WorkerClient()); }

  /* ─────────────── Dock ─────────────── */

  buildDock() {
    const P = this.params;
    const s1 = section('SOURCE',
      h('div', { class: 'row' },
        button('Importer…', () => document.getElementById('file-input').click(), 'btn primary'),
        button('Caméra', () => document.getElementById('camera-input').click(), 'btn')),
      hint('Glisser-déposer accepté. Photo smartphone ou scan A4.'));
    this.resumeBtn = button('Reprendre la dernière feuille', () => this.resumeLastSheet(), 'btn gold');
    s1.append(h('div', { class: 'row' }, this.resumeBtn));

    const s2 = section('REDRESSEMENT A4',
      h('div', { class: 'row' }, button('Auto-détecter', () => this.detect()), button('Redresser', () => this.rectify(), 'btn primary')),
      h('div', { class: 'row' }, button('Scan déjà droit', () => this.adopt())),
      seg([{ value: 1600, label: '1600' }, { value: 2480, label: '2480' }, { value: 3508, label: '3508' }], P.maxLong, (v) => { P.maxLong = v; }),
      toggle({ label: 'Format libre (non A4)', checked: P.keepAspect, onChange: (v) => { P.keepAspect = v; } }),
      hint('Glisser les 4 coins (outil Coins). Résolution = plus grand côté en px.'));

    const remask = () => this.scheduleMask();
    const s3 = section('DÉTOURAGE',
      seg([{ value: 'cut', label: 'Découpe papier' }, { value: 'ink', label: 'Encre seule' }], P.mode, (v) => { P.mode = v; remask(); }),
      slider({ label: 'Sensibilité (gris / crayon)', min: 0, max: 1, step: 0.01, value: P.sensitivity, fmt: fmt.pct, onInput: (v) => { P.sensitivity = v; remask(); } }),
      slider({ label: 'Couleur (écart HSV)', min: 0, max: 1, step: 0.01, value: P.chroma, fmt: fmt.pct, onInput: (v) => { P.chroma = v; remask(); } }),
      slider({ label: 'Douceur du bord', min: 0, max: 1, step: 0.01, value: P.softness, fmt: fmt.pct, onInput: (v) => { P.softness = v; remask(); } }),
      slider({ label: 'Fermeture (relie les traits)', min: 0, max: 12, step: 1, value: P.clean, fmt: fmt.px, onInput: (v) => { P.clean = v; remask(); } }),
      toggle({ label: 'Aperçu détouré', checked: P.preview, onChange: (v) => { P.preview = v; this.buildOverlay(); this.draw(); } }));

    this.tools = toolGrid([
      { id: 'corners', icon: '⌜⌟', label: 'COINS' }, { id: 'view', icon: '✋', label: 'VUE' },
      { id: 'wand+', icon: '✦+', label: 'BAGUETTE' }, { id: 'wand-', icon: '✦−', label: 'BAGUETTE' },
      { id: 'lasso+', icon: '◌+', label: 'LASSO' }, { id: 'lasso-', icon: '◌−', label: 'LASSO' },
      { id: 'brush+', icon: '●+', label: 'PINCEAU' }, { id: 'brush-', icon: '●−', label: 'GOMME' },
    ], this.tool, (t) => { this.tool = t; this.draw(); });
    const s4 = section('RETOUCHE', this.tools,
      slider({ label: 'Taille pinceau', min: 2, max: 160, step: 1, value: this.brush, fmt: fmt.px, onInput: (v) => { this.brush = v; } }),
      slider({ label: 'Tolérance baguette (ΔE)', min: 3, max: 60, step: 1, value: this.tolerance, fmt: fmt.int, onInput: (v) => { this.tolerance = v; } }),
      h('div', { class: 'row' }, button('Effacer les retouches', () => { if (this.edits) { this.edits.fill(0); this.scheduleMask(0); } })));

    this.countSection = section('EXTRACTION',
      slider({ label: 'Taille minimale', min: 0.0002, max: 0.03, step: 0.0002, value: P.minAreaFrac, fmt: (v) => `${(v * 100).toFixed(2)}%`, onInput: (v) => { P.minAreaFrac = v; this.buildOverlay(); this.draw(); this.updateCount(); } }),
      slider({ label: 'Marge papier', min: 0, max: 48, step: 1, value: P.margin, fmt: fmt.px, onInput: (v) => { P.margin = v; } }),
      toggle({ label: 'Bord papier déchiré', checked: P.torn, onChange: (v) => { P.torn = v; } }),
      toggle({ label: 'Normaliser les blancs', checked: P.normalize, onChange: (v) => { P.normalize = v; } }),
      slider({ label: 'Texture du papier', min: 0, max: 1, step: 0.01, value: P.paperTexture, fmt: fmt.pct, onInput: (v) => { P.paperTexture = v; } }),
      slider({ label: 'Translucidité', min: 0, max: 0.8, step: 0.01, value: P.translucency, fmt: fmt.pct, onInput: (v) => { P.translucency = v; } }));
    this.extractBtn = button('Extraire les éléments', () => this.extract(), 'btn primary');
    this.countSection.append(h('div', { class: 'row' }, this.extractBtn));
    return h('div', {}, s1, s2, s3, s4, this.countSection);
  }

  updateCount() {
    if (!this.mask || !this.sheet) { this.countSection.setValue(''); this.extractBtn.disabled = true; return; }
    const min = this.minArea();
    const n = this.mask.comps.filter((c) => c.area >= min).length;
    this.countSection.setValue(`${n}`);
    this.extractBtn.disabled = !n;
    this.extractBtn.textContent = n ? `Extraire ${n} élément${n > 1 ? 's' : ''} → Scène` : 'Aucun élément';
  }
  minArea() { return this.sheet ? Math.round(this.params.minAreaFrac * this.sheet.width * this.sheet.height) : 0; }

  activate() {
    this.app.setDock(this.dock);
    this.resumeBtn.hidden = !(this.state === 'empty' && this.app.doc.sheets.length);
    this.resize();
  }
  deactivate() {}

  resize() {
    const { cw, ch } = this.app.viewportPx();
    this.canvas.width = cw; this.canvas.height = ch;
    this.draw();
  }

  /* ─────────────── Géométrie d'affichage ─────────────── */

  image() { return this.state === 'sheet' ? this.sheet : this.state === 'raw' ? { width: this.src.width, height: this.src.height } : null; }
  view() {
    const img = this.image(), cw = this.canvas.width, ch = this.canvas.height, dpr = this.app.dpr;
    const k = Math.min(cw / img.width, ch / img.height) * 0.92 * this.zoom;
    return { k, ox: cw / 2 + this.pan[0] * dpr - (img.width * k) / 2, oy: ch / 2 + this.pan[1] * dpr - (img.height * k) / 2 };
  }
  toImage(p) { const v = this.view(), d = this.app.dpr; return [(p.x * d - v.ox) / v.k, (p.y * d - v.oy) / v.k]; }
  toScreen(x, y) { const v = this.view(); return [v.ox + x * v.k, v.oy + y * v.k]; }
  zoomAt(p, f) {
    if (!this.image()) return;
    const before = this.toImage(p);
    this.zoom = Math.max(0.2, Math.min(16, this.zoom * f));
    const [sx, sy] = this.toScreen(...before), d = this.app.dpr;
    this.pan[0] += (p.x * d - sx) / d; this.pan[1] += (p.y * d - sy) / d;
    this.draw();
  }

  /* ─────────────── Chargement ─────────────── */

  async importFile(file) {
    try {
      this.app.busy('Décodage de l’image…');
      let bmp = await fileToBitmap(file);
      const s = Math.min(1, MAX_SOURCE / Math.max(bmp.width, bmp.height));
      const w = Math.round(bmp.width * s), hh = Math.round(bmp.height * s);
      const c = document.createElement('canvas'); c.width = w; c.height = hh;
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0, w, hh);
      if (s < 1) { bmp.close(); bmp = await createImageBitmap(c); }
      const data = cx.getImageData(0, 0, w, hh).data;
      await this.w.call('load', { width: w, height: hh, buffer: data.buffer }, [data.buffer]);
      if (this.src) this.src.close();
      this.src = bmp; this.state = 'raw'; this.sheet = null; this.mask = null; this.edits = null; this.overlay = null;
      this.sheetName = (file.name || 'feuille').replace(/\.[^.]+$/, '');
      this.zoom = 1; this.pan = [0, 0];
      this.tool = 'corners'; this.tools.set('corners');
      this.resumeBtn.hidden = true;
      await this.detect();
    } catch (err) { toast(err.message, true); } finally { this.app.idle(); }
  }

  async detect() {
    if (this.state === 'empty') return toast('Importer une image d’abord', true);
    if (this.state === 'sheet') return toast('Feuille déjà redressée : réimporter pour recommencer');
    const r = await this.w.call('detect');
    this.quad = r.quad;
    toast(r.confident ? 'Feuille détectée — ajuster les coins si besoin' : 'Contour incertain : placer les coins à la main');
    this.draw();
  }

  async setSheetFromResult(r) {
    const data = new Uint8ClampedArray(r.buffer);
    const bitmap = await createImageBitmap(new ImageData(data, r.width, r.height));
    this.sheet = { width: r.width, height: r.height, bitmap, data };
    this.state = 'sheet';
    this.edits = new Int8Array(r.width * r.height);
    this.mask = null; this.overlay = null;
    this.zoom = 1; this.pan = [0, 0];
    this.tool = 'wand+'; this.tools.set('wand+');
  }

  async rectify() {
    if (this.state !== 'raw' || !this.quad) return toast('Importer puis détecter la feuille', true);
    try {
      this.app.busy('Redressement…');
      const r = await this.w.call('warp', { quad: this.quad, maxLong: this.params.maxLong, keepAspect: this.params.keepAspect });
      await this.setSheetFromResult(r);
      await this.computeMask();
    } catch (err) { toast(err.message, true); } finally { this.app.idle(); }
  }

  async adopt() {
    if (this.state !== 'raw') return toast('Importer une image d’abord', true);
    try {
      this.app.busy('Préparation…');
      const r = await this.w.call('adopt', { maxLong: this.params.maxLong });
      await this.setSheetFromResult(r);
      await this.computeMask();
    } catch (err) { toast(err.message, true); } finally { this.app.idle(); }
  }

  async resumeLastSheet() {
    const doc = this.app.doc, rec = doc.sheets[doc.sheets.length - 1];
    if (!rec) return;
    const a = this.app.assets.get(rec.image);
    if (!a) return toast('Feuille introuvable dans le stockage', true);
    try {
      this.app.busy('Chargement de la feuille…');
      const bmp = await createImageBitmap(a.blob);
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      const cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(bmp, 0, 0);
      const data = cx.getImageData(0, 0, bmp.width, bmp.height).data;
      const copy = data.slice();
      await this.w.call('setSheet', { width: bmp.width, height: bmp.height, buffer: copy.buffer }, [copy.buffer]);
      await this.setSheetFromResult({ width: bmp.width, height: bmp.height, buffer: data.buffer });
      const ed = rec.edits && this.app.assets.get(rec.edits);
      if (ed && ed.data && ed.data.length === this.edits.length) this.edits.set(ed.data);
      if (rec.params) Object.assign(this.params, rec.params);
      this.sheetName = rec.name || 'feuille';
      this.resumeBtn.hidden = true;
      await this.computeMask();
    } catch (err) { toast(err.message, true); } finally { this.app.idle(); }
  }

  /* ─────────────── Masque ─────────────── */

  scheduleMask(delay = 220) {
    if (this.state !== 'sheet') return;
    clearTimeout(this.maskTimer);
    this.maskTimer = setTimeout(() => this.computeMask(), delay);
  }

  async computeMask() {
    if (this.state !== 'sheet') return;
    if (this.busy) { this.pendingMask = true; return; }
    this.busy = true;
    try {
      const P = this.params;
      const edits = this.edits.slice();
      const r = await this.w.call('mask', { params: { sensitivity: P.sensitivity, chroma: P.chroma, softness: P.softness, clean: P.clean, mode: P.mode }, edits: edits.buffer }, [edits.buffer]);
      this.mask = { alpha: new Uint8Array(r.alpha), cut: new Uint8Array(r.cut), comps: r.comps };
      this.buildOverlay();
      this.updateCount();
      this.draw();
    } catch (err) { toast(err.message, true); } finally {
      this.busy = false;
      if (this.pendingMask) { this.pendingMask = false; this.computeMask(); }
    }
  }

  buildOverlay() {
    if (!this.mask || !this.sheet) return;
    const { width: w, height: hh } = this.sheet, n = w * hh;
    if (!this.overlay || this.overlay.width !== w) { this.overlay = document.createElement('canvas'); this.overlay.width = w; this.overlay.height = hh; }
    const img = new ImageData(w, hh), d = img.data, cut = this.mask.cut, ed = this.edits, prev = this.params.preview;
    for (let i = 0; i < n; i++) {
      const o = 4 * i;
      if (!cut[i]) {
        if (prev) { const x = i % w, y = (i / w) | 0, c = ((x >> 4) + (y >> 4)) & 1 ? 26 : 18; d[o] = c; d[o + 1] = c; d[o + 2] = c + 6; d[o + 3] = 255; }
        else { d[o] = 10; d[o + 1] = 10; d[o + 2] = 14; d[o + 3] = 178; }
      }
      if (ed[i] > 0) { d[o] = 90; d[o + 1] = 200; d[o + 2] = 120; d[o + 3] = prev ? 0 : 70; }
      else if (ed[i] < 0) { d[o] = 208; d[o + 1] = 69; d[o + 2] = 58; d[o + 3] = prev ? 255 : 110; if (prev) { d[o] = d[o + 1] = 18; d[o + 2] = 24; } }
    }
    this.overlay.getContext('2d').putImageData(img, 0, 0);
  }

  /* ─────────────── Interaction ─────────────── */

  onDown(p) {
    if (this.state === 'empty') return;
    const t = this.tool;
    if (t === 'view' || (p.button === 1)) { this.drag = { kind: 'pan', start: p, pan0: [...this.pan] }; return; }
    if (t === 'corners' && this.state === 'raw' && this.quad) {
      const d = this.app.dpr;
      let best = -1, bd = 36 * d;
      this.quad.forEach((q, i) => { const [sx, sy] = this.toScreen(q[0], q[1]); const dd = Math.hypot(sx - p.x * d, sy - p.y * d); if (dd < bd) { bd = dd; best = i; } });
      if (best >= 0) this.drag = { kind: 'corner', index: best };
      else this.drag = { kind: 'pan', start: p, pan0: [...this.pan] };
      return;
    }
    if (this.state !== 'sheet') { this.drag = { kind: 'pan', start: p, pan0: [...this.pan] }; return; }
    const [x, y] = this.toImage(p);
    if (t.startsWith('lasso')) this.drag = { kind: 'lasso', pts: [[x, y]], value: t.endsWith('+') ? 1 : -1 };
    else if (t.startsWith('brush')) { this.drag = { kind: 'brush', last: [x, y], value: t.endsWith('+') ? 1 : -1 }; this.stamp(x, y); }
    else this.drag = null;
  }

  onMove(p) {
    const d = this.drag; if (!d) return;
    if (d.kind === 'pan') { this.pan = [d.pan0[0] + p.x - d.start.x, d.pan0[1] + p.y - d.start.y]; this.draw(); return; }
    const [x, y] = this.toImage(p);
    if (d.kind === 'corner') { this.quad[d.index] = [Math.max(0, Math.min(this.src.width, x)), Math.max(0, Math.min(this.src.height, y))]; this.draw(); }
    else if (d.kind === 'lasso') { d.pts.push([x, y]); this.draw(); }
    else if (d.kind === 'brush') {
      const [lx, ly] = d.last, r = this.brush / 2, dist = Math.hypot(x - lx, y - ly), steps = Math.max(1, Math.ceil(dist / (r * 0.35)));
      for (let s = 1; s <= steps; s++) this.stamp(lx + ((x - lx) * s) / steps, ly + ((y - ly) * s) / steps);
      d.last = [x, y];
      this.draw();
    }
  }

  onUp() {
    const d = this.drag; this.drag = null;
    if (!d) return;
    if (d.kind === 'lasso' && d.pts.length > 2) {
      fillPolygon(this.edits, this.sheet.width, this.sheet.height, d.pts, d.value);
      this.scheduleMask(0);
    } else if (d.kind === 'brush') this.scheduleMask(0);
    this.draw();
  }

  stamp(x, y) {
    if (!this.edits) return;
    const v = this.drag.value;
    stampDisk(this.edits, this.sheet.width, this.sheet.height, x, y, this.brush / 2, v);
    // Aperçu immédiat dans la surcouche (recalcul complet au relâché).
    if (this.overlay) {
      const c = this.overlay.getContext('2d');
      c.fillStyle = v > 0 ? 'rgba(90,200,120,0.45)' : 'rgba(208,69,58,0.6)';
      c.beginPath(); c.arc(x, y, this.brush / 2, 0, Math.PI * 2); c.fill();
    }
  }

  async onTap(p) {
    if (this.state !== 'sheet' || !this.tool.startsWith('wand')) return;
    const [x, y] = this.toImage(p);
    if (x < 0 || y < 0 || x >= this.sheet.width || y >= this.sheet.height) return;
    try {
      const r = await this.w.call('wand', { x, y, tolerance: this.tolerance });
      const region = new Uint8Array(r.region), v = this.tool === 'wand+' ? 1 : -1;
      for (let i = 0; i < region.length; i++) if (region[i]) this.edits[i] = v;
      this.scheduleMask(0);
    } catch (err) { toast(err.message, true); }
  }

  /* ─────────────── Extraction ─────────────── */

  async extract() {
    if (!this.mask) return;
    const app = this.app, doc = app.doc, P = this.params;
    try {
      app.busy('Extraction des éléments…');
      const r = await this.w.call('extract', { params: { minArea: this.minArea(), margin: P.margin, torn: P.torn, normalize: P.normalize, paperTexture: P.paperTexture, translucency: P.translucency, mode: P.mode } });
      if (!r.elements.length) { toast('Aucun élément au-dessus de la taille minimale', true); return; }
      const [, FH] = FORMATS[doc.format];
      const s = (FH * 0.9) / this.sheet.height;
      const created = [];
      for (let i = 0; i < r.elements.length; i++) {
        const e = r.elements[i];
        app.progressText(`Élément ${i + 1}/${r.elements.length}`);
        const blob = await rgbaToPngBlob(new Uint8ClampedArray(e.data), e.width, e.height);
        const tex = await app.assets.putTexture(doc.id, blob);
        const el = createElement({ name: `${this.sheetName} ${String(doc.elements.length + 1).padStart(2, '0')}`, texture: tex, texW: e.width, texH: e.height,
          x: (e.x + e.width / 2 - this.sheet.width / 2) * s, y: (e.y + e.height / 2 - this.sheet.height / 2) * s, z: 0 });
        el.rest.sx = el.rest.sy = s;
        doc.elements.push(el);
        created.push(el);
      }
      // Persistance de la feuille, des retouches et du masque (reprise ultérieure).
      const sheetBlob = await rgbaToPngBlob(this.sheet.data, this.sheet.width, this.sheet.height);
      const image = await app.assets.putData(doc.id, 'sheet', { blob: sheetBlob, w: this.sheet.width, h: this.sheet.height });
      const edits = await app.assets.putData(doc.id, 'edits', { data: this.edits.slice() });
      const mask = await app.assets.putData(doc.id, 'mask', { data: this.mask.cut.slice(), alpha: this.mask.alpha.slice(), w: this.sheet.width, h: this.sheet.height });
      const { preview, ...params } = P;
      doc.sheets.push({ name: this.sheetName, image, edits, mask, params, created: Date.now(), elements: created.map((e) => e.id) });
      app.select(created[0].id);
      app.commit('Extraction');
      toast(`${created.length} élément${created.length > 1 ? 's' : ''} ajouté${created.length > 1 ? 's' : ''} à la scène`);
    } catch (err) { toast(err.message, true); } finally { app.idle(); }
  }

  /* ─────────────── Dessin ─────────────── */

  draw() {
    const c = this.ctx, cw = this.canvas.width, ch = this.canvas.height, d = this.app.dpr;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = '#0a0a0e'; c.fillRect(0, 0, cw, ch);
    const hud = document.getElementById('viewport-hud');
    if (this.state === 'empty') {
      c.fillStyle = '#5d5850'; c.font = `${12 * d}px ui-monospace, monospace`; c.textAlign = 'center';
      c.fillText('IMPORTER UNE PHOTO OU UN SCAN A4', cw / 2, ch / 2);
      hud.textContent = '';
      return;
    }
    const v = this.view();
    c.imageSmoothingQuality = 'high';
    const img = this.state === 'sheet' ? this.sheet.bitmap : this.src;
    const iw = this.state === 'sheet' ? this.sheet.width : this.src.width, ih = this.state === 'sheet' ? this.sheet.height : this.src.height;
    if (this.state === 'sheet' && this.params.preview) { c.fillStyle = '#16161c'; c.fillRect(v.ox, v.oy, iw * v.k, ih * v.k); }
    c.drawImage(img, v.ox, v.oy, iw * v.k, ih * v.k);
    if (this.state === 'sheet' && this.overlay) c.drawImage(this.overlay, v.ox, v.oy, iw * v.k, ih * v.k);
    if (this.state === 'raw' && this.quad) {
      c.strokeStyle = '#c8a84b'; c.lineWidth = 1.5 * d; c.beginPath();
      this.quad.forEach((q, i) => { const [x, y] = this.toScreen(q[0], q[1]); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
      c.closePath(); c.stroke();
      c.fillStyle = 'rgba(200,168,75,0.08)'; c.fill();
      this.quad.forEach((q, i) => {
        const [x, y] = this.toScreen(q[0], q[1]);
        c.fillStyle = '#0a0a0e'; c.strokeStyle = '#c8a84b';
        c.beginPath(); c.arc(x, y, 11 * d, 0, Math.PI * 2); c.fill(); c.stroke();
        c.fillStyle = '#e8dcc8'; c.font = `${10 * d}px ui-monospace, monospace`; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.fillText(['HG', 'HD', 'BD', 'BG'][i], x, y);
      });
    }
    if (this.state === 'sheet' && this.mask) {
      const min = this.minArea();
      c.lineWidth = 1 * d; c.font = `${10 * d}px ui-monospace, monospace`; c.textAlign = 'left'; c.textBaseline = 'top';
      let k = 0;
      for (const cp of this.mask.comps) {
        const ok = cp.area >= min;
        const [x0, y0] = this.toScreen(cp.minX, cp.minY), [x1, y1] = this.toScreen(cp.maxX + 1, cp.maxY + 1);
        if (!ok && (x1 - x0) < 3 * d) continue;
        c.strokeStyle = ok ? 'rgba(200,168,75,0.9)' : 'rgba(208,69,58,0.7)';
        c.strokeRect(x0, y0, x1 - x0, y1 - y0);
        if (ok) { k++; c.fillStyle = '#c8a84b'; c.fillText(String(k).padStart(2, '0'), x0 + 3 * d, y0 + 3 * d); }
      }
    }
    if (this.drag && this.drag.kind === 'lasso') {
      c.strokeStyle = this.drag.value > 0 ? '#7fae6a' : '#d0453a'; c.lineWidth = 1.5 * d; c.setLineDash([6 * d, 4 * d]);
      c.beginPath(); this.drag.pts.forEach(([x, y], i) => { const [sx, sy] = this.toScreen(x, y); if (i) c.lineTo(sx, sy); else c.moveTo(sx, sy); });
      c.stroke(); c.setLineDash([]);
    }
    hud.textContent = this.state === 'raw'
      ? `SOURCE ${this.src.width}×${this.src.height}  ·  ${this.quad ? 'coins prêts → Redresser' : ''}`
      : `FEUILLE ${this.sheet.width}×${this.sheet.height}  ·  ${this.mask ? `${this.mask.comps.length} composantes` : 'calcul…'}  ·  outil ${this.tool.toUpperCase()}`;
  }
}
