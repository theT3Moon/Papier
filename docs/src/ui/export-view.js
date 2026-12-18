// Atelier 4 — RENDU & EXPORT.
// Aperçu final (cadre caméra seul) + exports déterministes image par image.
import { h, section, button, hint, slider, toggle, seg, toast, progress, fmt } from './dom.js';
import { FORMATS } from '../core/project.js';
import { exportVideo, exportGif, exportPngSequence, exportProject, exportSize, download, Cancelled } from '../io/exporter.js';

export class ExportView {
  constructor(app) {
    this.app = app;
    this.o = { scale: 1, ss: 2, gifWidth: 480, dither: 'fs', strength: 0.8, gifTransparent: false, pngTransparent: true };
    this.dock = this.buildDock();
  }

  buildDock() {
    const app = this.app, o = this.o;
    this.formatSeg = seg(Object.keys(FORMATS).map((k) => ({ value: k, label: k })), '16:9', (v) => { app.doc.format = v; app.commit('Format'); this.refresh(); });
    this.info = h('div', { class: 'kv' });
    const sFormat = section('FORMAT', this.formatSeg,
      seg([{ value: 0.5, label: '½' }, { value: 2 / 3, label: '⅔' }, { value: 1, label: '1080' }, { value: 2, label: '×2' }], o.scale, (v) => { o.scale = v; this.refresh(); }),
      hint('Échelle de sortie (1080 = 1920×1080 en 16:9).'),
      seg([{ value: 1, label: 'SS ×1' }, { value: 2, label: 'SS ×2' }, { value: 4, label: 'SS ×4' }], o.ss, (v) => { o.ss = v; this.refresh(); }),
      hint('Super-échantillonnage : rendu à ×2/×4 puis réduction exacte.'),
      this.info);
    const sVideo = section('VIDÉO',
      h('div', { class: 'row' }, button('MP4 · H.264', () => this.run('mp4'), 'btn primary'), button('WebM · VP9', () => this.run('webm'), 'btn')),
      hint('Encodage WebCodecs image par image : aucune image perdue. Audio AAC / Opus inclus.'));
    const sGif = section('GIF ANIMÉ',
      slider({ label: 'Largeur', min: 160, max: 1080, step: 8, value: o.gifWidth, fmt: fmt.px, onInput: (v) => { o.gifWidth = v; } }),
      seg([{ value: 'none', label: 'Sans' }, { value: 'bayer', label: 'Bayer' }, { value: 'fs', label: 'Floyd-S.' }], o.dither, (v) => { o.dither = v; }),
      slider({ label: 'Intensité du tramage', min: 0, max: 1, step: 0.05, value: o.strength, fmt: fmt.pct, onInput: (v) => { o.strength = v; } }),
      toggle({ label: 'Fond transparent', checked: o.gifTransparent, onChange: (v) => { o.gifTransparent = v; } }),
      h('div', { class: 'row' }, button('Exporter le GIF', () => this.run('gif'), 'btn primary')));
    const sPng = section('SÉQUENCE PNG',
      toggle({ label: 'Fond transparent (compositing)', checked: o.pngTransparent, onChange: (v) => { o.pngTransparent = v; } }),
      h('div', { class: 'row' }, button('Exporter PNG (.zip)', () => this.run('png'), 'btn primary')));
    const sProj = section('PROJET',
      h('div', { class: 'row' }, button('Sauvegarder .zip', () => this.run('project')), button('Importer .zip', () => document.getElementById('project-input').click())),
      hint('Archive complète : document, textures, maillages, poids, audio, feuilles et masques.'));
    return h('div', {}, sFormat, sVideo, sGif, sPng, sProj);
  }

  refresh() {
    const doc = this.app.doc, [w, hgt] = exportSize(doc, this.o.scale);
    this.formatSeg.set(doc.format);
    this.info.replaceChildren(
      h('span', {}, 'Sortie'), h('b', {}, `${w}×${hgt}`),
      h('span', {}, 'Rendu interne'), h('b', {}, `${w * this.o.ss}×${hgt * this.o.ss}`),
      h('span', {}, 'Durée'), h('b', {}, `${doc.length} img · ${(doc.length / doc.fps).toFixed(2)} s`),
      h('span', {}, 'Cadence'), h('b', {}, `${doc.fps} i/s`),
      h('span', {}, 'WebCodecs'), h('b', {}, typeof VideoEncoder !== 'undefined' ? 'oui' : 'non (repli)'));
  }

  activate() { this.active = true; this.app.setDock(this.dock); this.refresh(); this.app.invalidate(); }
  deactivate() { this.active = false; }
  render() { this.app.views.stage.render({ clean: true }); }

  async run(kind) {
    const app = this.app, doc = app.doc, o = this.o;
    if (kind !== 'project' && !doc.elements.length) return toast('Scène vide', true);
    app.timeline.pause();
    const signal = progress.start('Préparation…');
    const onProgress = (p, msg) => progress.set(p, msg);
    const base = (doc.name || 'animation').replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'animation';
    const t0 = performance.now();
    try {
      let res, name;
      if (kind === 'mp4' || kind === 'webm') { res = await exportVideo(doc, app.assets, { container: kind, scale: o.scale, ss: o.ss, onProgress, signal }); name = `${base}.${kind}`; }
      else if (kind === 'gif') { res = await exportGif(doc, app.assets, { width: o.gifWidth, dither: o.dither, strength: o.strength, transparent: o.gifTransparent, ss: o.ss, onProgress, signal }); name = `${base}.gif`; }
      else if (kind === 'png') { res = await exportPngSequence(doc, app.assets, { scale: o.scale, ss: o.ss, transparent: o.pngTransparent, onProgress, signal }); name = `${base}-png.zip`; }
      else { progress.set(0.3, 'Archivage du projet…'); res = { blob: await exportProject(doc, app.assets) }; name = `${base}.papier.zip`; }
      const where = await download(res.blob, name);
      toast(`${where} · ${(res.blob.size / 1048576).toFixed(1)} Mo · ${((performance.now() - t0) / 1000).toFixed(1)} s${res.note ? ` · ${res.note}` : ''}`, false, 5000);
      app.lastExport = { name, size: res.blob.size, type: res.blob.type };
    } catch (err) {
      if (err instanceof Cancelled) toast('Export annulé');
      else { console.error(err); toast(err.message || String(err), true, 6000); }
    } finally { progress.end(); app.invalidate(); }
  }
}
