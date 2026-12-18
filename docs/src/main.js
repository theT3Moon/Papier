// PAPIER·STUDIO — coquille applicative.
// État unique (App) : document, assets, historique, sélection, image courante, overrides Performer.
// Boucle de rendu à la demande (rAF) : on ne redessine que si l'état a changé ou pendant la lecture.
import * as db from './core/db.js';
import { createProject, AssetStore, History, saveProject, loadProject, listProjects, migrate, referencedAssets, setKey, uid } from './core/project.js';
import { Renderer } from './engine/webgl-renderer.js';
import { TimelineApp } from './engine/timeline-app.js';
import { ScanView } from './ui/scan-view.js';
import { RigView } from './ui/rig-view.js';
import { StageView } from './ui/stage-view.js';
import { ExportView } from './ui/export-view.js';
import { h, toast, progress } from './ui/dom.js';
import { importProject } from './io/exporter.js';

const LAST_KEY = 'papier-studio:last';
const DOCK_KEY = 'papier-studio:dock';

class App {
  constructor() {
    this.doc = null;
    this.assets = new AssetStore();
    this.history = new History(160);
    this.frame = 0;
    this.selection = null;
    this.live = new Map();
    this.tab = 'scan';
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.dirty = true;
    this.thumbs = new Map();
    this.dockEl = document.getElementById('dock');
    this.viewport = document.getElementById('viewport');
    this.renderer = new Renderer(document.getElementById('gl-canvas'), { alpha: false });
    this.timeline = new TimelineApp(this);
    this.views = { scan: new ScanView(this), rig: new RigView(this), stage: new StageView(this), export: new ExportView(this) };
  }

  /* ─────────────── Cycle de vie ─────────────── */

  async boot() {
    this.bindChrome();
    if (localStorage.getItem(DOCK_KEY) === 'right') { document.body.classList.replace('dock-left', 'dock-right'); }
    db.requestPersistence();
    const last = localStorage.getItem(LAST_KEY);
    let opened = false;
    if (last) opened = await this.open(last).catch(() => false);
    if (!opened) {
      const list = await listProjects();
      if (list.length) opened = await this.open(list[0].id);
    }
    if (!opened) await this.newProject();
    new ResizeObserver(() => this.resize()).observe(this.viewport);
    new ResizeObserver(() => this.timeline.resize()).observe(document.getElementById('timeline-canvas'));
    this.resize();
    const loop = (now) => {
      const changed = this.timeline.tick(now);
      if (changed) this.dirty = true;
      if (this.dirty) {
        this.dirty = false;
        const v = this.views[this.tab];
        if (v.render) v.render();
        if (this.tab === 'stage') this.timeline.draw();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    this.registerSW();
  }

  registerSW() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:' || globalThis.Capacitor) return;
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w && w.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) {
            toast('Nouvelle version prête — elle s’appliquera au prochain lancement', false, 5000);
            w.postMessage('SKIP_WAITING');
          }
        });
      });
    }).catch(() => { /* hors HTTPS : pas de mode hors ligne */ });
  }

  async newProject(name = 'Sans titre') {
    const doc = createProject(name);
    await this.adopt(doc, null);
    await saveProject(doc, this.history);
    return true;
  }

  async open(id) {
    const rec = await loadProject(id);
    if (!rec) return false;
    this.assets.clear();
    await this.assets.load(id);
    await this.adopt(rec.doc, rec.history);
    return true;
  }

  async adopt(doc, hist) {
    this.timeline.pause();
    this.renderer.reset();
    for (const u of this.thumbs.values()) URL.revokeObjectURL(u);
    this.thumbs.clear();
    this.doc = doc;
    this.frame = 0; this.selection = null; this.live.clear();
    if (hist && hist.stack && hist.stack.length) { this.history.stack = hist.stack; this.history.index = Math.min(hist.index, hist.stack.length - 1); }
    else this.history.reset(JSON.stringify(doc));
    localStorage.setItem(LAST_KEY, doc.id);
    document.getElementById('project-name').value = doc.name;
    await this.timeline.syncAudio();
    this.timeline.syncTransport();
    this.updateUndo();
    this.setTab(doc.elements.length ? 'stage' : 'scan');
  }

  /* ─────────────── Mutations ─────────────── */

  commit(label) {
    if (this.history.push(JSON.stringify(this.doc))) this.lastLabel = label;
    this.updateUndo();
    this.scheduleSave();
    this.timeline.syncTransport();
    this.frameChanged();
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try {
        await saveProject(this.doc, this.history);
        if (++this.saves % 20 === 0) await this.collect();
      } catch (err) { toast(`Sauvegarde impossible : ${err.message}`, true); }
    }, 600);
  }
  saves = 0;

  /** Supprime les assets qui ne sont plus référencés ni par le document ni par l'historique. */
  async collect() {
    const keep = referencedAssets(JSON.stringify(this.doc), ...this.history.stack);
    await this.assets.collect(this.doc.id, keep);
  }

  restore(json) {
    const keepId = this.selection;
    this.doc = migrate(JSON.parse(json));
    this.selection = this.doc.elements.some((e) => e.id === keepId) ? keepId : null;
    this.frame = Math.min(this.frame, this.doc.length - 1);
    this.live.clear();
    this.timeline.syncAudio();
    this.timeline.syncTransport();
    document.getElementById('project-name').value = this.doc.name;
    this.updateUndo(); this.scheduleSave();
    this.refreshActiveView();
  }
  undo() { if (this.timeline.recording) return; const j = this.history.undo(); if (j) { this.restore(j); toast('Annulé'); } }
  redo() { if (this.timeline.recording) return; const j = this.history.redo(); if (j) { this.restore(j); toast('Rétabli'); } }
  updateUndo() {
    document.getElementById('btn-undo').disabled = !this.history.canUndo;
    document.getElementById('btn-redo').disabled = !this.history.canRedo;
  }

  /** Écrit un canal (élément ou 'camera') : override Performer, sinon clé (auto-key) ou valeur de repos. */
  setChannel(target, ch, v) {
    const isCam = target === 'camera';
    const key = isCam ? `camera:${ch}` : `${target.id}:${ch}`;
    if (this.timeline.isLive(key)) { this.live.set(key, v); this.invalidate(); return; }
    const tracks = isCam ? this.doc.camera.tracks : target.tracks;
    const rest = isCam ? this.doc.camera.rest : target.rest;
    if (this.doc.settings.autoKey || (tracks[ch] && tracks[ch].length)) setKey(tracks, ch, this.frame, v, this.doc.settings.ease);
    else rest[ch] = v;
    this.invalidate();
  }
  setBone(el, boneId, v) {
    const key = `${el.id}:bone:${boneId}`;
    if (this.timeline.isLive(key)) { this.live.set(key, v); this.invalidate(); return; }
    setKey(el.boneTracks, boneId, this.frame, v, this.doc.settings.ease);
    this.invalidate();
  }

  async rebindMeshCopy(copy, original, map) {
    const m = this.assets.get(original.mesh);
    if (!m || !m.boneIds) return;
    copy.mesh = await this.assets.putMesh(this.doc.id, { ...m, boneIds: m.boneIds.map((id) => map.get(id) || id) });
    this.commit('Dupliquer');
  }

  /* ─────────────── Sélection & état d'affichage ─────────────── */

  select(id) { this.selection = id; this.frameChanged(); }
  selectedElement() { return this.selection ? this.doc.elements.find((e) => e.id === this.selection) || null : null; }

  invalidate() { this.dirty = true; }
  frameChanged() {
    this.dirty = true;
    this.timeline.syncFrameLabel();
    if (this.tab === 'stage' && !this.timeline.playing) this.views.stage.syncDock();
    if (this.tab === 'rig') this.views.rig.refreshDock();
  }
  refreshActiveView() {
    const v = this.views[this.tab];
    if (this.tab === 'stage') v.syncDock();
    else if (this.tab === 'rig') v.refreshDock();
    else if (this.tab === 'export') v.refresh();
    this.invalidate();
  }

  thumbUrl(id, asset) {
    if (!this.thumbs.has(id) && asset && asset.blob) this.thumbs.set(id, URL.createObjectURL(asset.blob));
    return this.thumbs.get(id) || '';
  }

  setDock(el) { this.dockEl.replaceChildren(el); }

  setTab(tab) {
    if (this.tab === tab && this.views[tab].active) return;
    if (this.timeline.recording) this.timeline.pause();
    const prev = this.views[this.tab];
    if (prev && prev.deactivate) prev.deactivate();
    this.tab = tab;
    document.body.dataset.tab = tab;
    document.querySelectorAll('#tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    const ov = document.getElementById('overlay-canvas');
    ov.getContext('2d').clearRect(0, 0, ov.width, ov.height);
    document.getElementById('viewport-hud').textContent = '';
    this.views[tab].activate();
    this.resize();
    if (tab === 'stage') { this.timeline.syncTransport(); this.timeline.resize(); }
  }

  viewportPx() {
    const r = this.viewport.getBoundingClientRect();
    return { cw: Math.max(1, Math.round(r.width * this.dpr)), ch: Math.max(1, Math.round(r.height * this.dpr)) };
  }
  resize() {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const { cw, ch } = this.viewportPx();
    const ov = document.getElementById('overlay-canvas');
    ov.width = cw; ov.height = ch;
    if (this.tab === 'scan') this.views.scan.resize();
    this.invalidate();
  }

  toggleImmersive() {
    const on = !document.body.classList.contains('immersive');
    document.body.classList.toggle('immersive', on);
    const el = document.documentElement;
    if (on && el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    this.resize();
  }

  busy(text) { progress.start(text); document.querySelector('#progress [data-cancel]').hidden = true; }
  progressText(t) { progress.set(0.5, t); }
  idle() { progress.end(); document.querySelector('#progress [data-cancel]').hidden = false; }

  /* ─────────────── Chrome : barre, raccourcis, fichiers ─────────────── */

  bindChrome() {
    document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => { this.setTab(b.dataset.tab); document.body.classList.remove('dock-open'); }));
    document.getElementById('btn-undo').onclick = () => this.undo();
    document.getElementById('btn-redo').onclick = () => this.redo();
    document.getElementById('btn-swap').onclick = () => {
      const right = document.body.classList.contains('dock-left');
      document.body.classList.toggle('dock-left', !right); document.body.classList.toggle('dock-right', right);
      localStorage.setItem(DOCK_KEY, right ? 'right' : 'left');
      this.resize();
    };
    document.getElementById('btn-full').onclick = () => this.toggleImmersive();
    document.getElementById('dock-toggle').onclick = () => document.body.classList.toggle('dock-open');
    document.getElementById('btn-projects').onclick = () => this.showProjects();
    const name = document.getElementById('project-name');
    name.addEventListener('change', () => { this.doc.name = name.value.trim() || 'Sans titre'; this.commit('Renommer le projet'); });

    document.getElementById('file-input').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) { this.setTab('scan'); this.views.scan.importFile(f); } });
    document.getElementById('camera-input').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) { this.setTab('scan'); this.views.scan.importFile(f); } });
    document.getElementById('audio-input').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.timeline.importAudio(f); });
    document.getElementById('project-input').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importZip(f); });

    const hint = document.getElementById('drop-hint');
    window.addEventListener('dragover', (e) => { e.preventDefault(); hint.hidden = false; });
    window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) hint.hidden = true; });
    window.addEventListener('drop', (e) => {
      e.preventDefault(); hint.hidden = true;
      const f = e.dataTransfer.files[0]; if (!f) return;
      if (f.type.startsWith('image/')) { this.setTab('scan'); this.views.scan.importFile(f); }
      else if (f.type.startsWith('audio/') || /\.(mp3|wav|ogg|m4a)$/i.test(f.name)) this.timeline.importAudio(f);
      else if (/\.zip$/i.test(f.name)) this.importZip(f);
      else toast('Type de fichier non reconnu', true);
    });

    window.addEventListener('keydown', (e) => {
      if (e.target.closest('input, select, textarea, dialog')) return;
      const mod = e.ctrlKey || e.metaKey, k = e.key;
      if (mod && k.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
      if (mod && k.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
      if (mod) return;
      const tl = this.timeline;
      switch (k) {
        case ' ': e.preventDefault(); if (this.tab === 'stage' || this.tab === 'export') tl.toggle(); break;
        case 'ArrowLeft': tl.seek(this.frame - 1); break;
        case 'ArrowRight': tl.seek(this.frame + 1); break;
        case ',': tl.flip(-1); break;
        case '.': tl.flip(1); break;
        case 'k': case 'K': tl.insertKey(); break;
        case 'Delete': case 'Backspace': if (this.tab === 'stage') tl.deleteKey(); break;
        case 'r': case 'R': if (this.tab === 'stage') { if (tl.recording) tl.pause(); else tl.startRecording(); } break;
        case 'o': case 'O': this.doc.settings.onion.enabled = !this.doc.settings.onion.enabled; this.commit('Pelure'); break;
        case 'f': case 'F': this.toggleImmersive(); break;
        case 'Escape': if (tl.recording) tl.pause(); else if (document.body.classList.contains('immersive')) this.toggleImmersive(); break;
        case '1': this.setTab('scan'); break;
        case '2': this.setTab('rig'); break;
        case '3': this.setTab('stage'); break;
        case '4': this.setTab('export'); break;
        default: return;
      }
    });
    window.addEventListener('beforeunload', () => { saveProject(this.doc, this.history); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) { this.timeline.pause(); saveProject(this.doc, this.history); } });
  }

  async importZip(file) {
    try {
      this.busy('Import du projet…');
      const doc = await importProject(file, uid);
      await saveProject(doc, null);
      await this.open(doc.id);
      toast(`Projet « ${doc.name} » importé`);
    } catch (err) { toast(err.message, true); } finally { this.idle(); }
  }

  async showProjects() {
    const dlg = document.getElementById('projects-dialog');
    const list = await listProjects();
    const fmtDate = (t) => new Date(t).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
    const close = () => dlg.close();
    dlg.replaceChildren(
      h('header', {}, 'PROJETS', h('button', { class: 'icon-btn', onclick: close, 'aria-label': 'Fermer' }, '✕')),
      h('div', { class: 'plist' }, ...list.map((p) => h('div', { class: `pitem${p.id === this.doc.id ? ' current' : ''}` },
        h('div', {}, p.name, h('small', {}, `${fmtDate(p.updated)} · ${p.elements} élément${p.elements > 1 ? 's' : ''}`)),
        h('button', { class: 'ghost', onclick: async () => { close(); await this.open(p.id); } }, 'Ouvrir'),
        h('button', { class: 'ghost', onclick: async () => {
          if (p.id === this.doc.id) return toast('Projet ouvert : en ouvrir un autre avant suppression', true);
          if (!confirm(`Supprimer définitivement « ${p.name} » ?`)) return;
          await db.deleteProject(p.id); close(); this.showProjects();
        } }, '✕')))),
      h('footer', {},
        h('button', { class: 'btn primary', onclick: async () => { close(); await this.newProject(); toast('Nouveau projet'); } }, 'Nouveau projet'),
        h('button', { class: 'btn', onclick: () => { close(); document.getElementById('project-input').click(); } }, 'Importer .zip')));
    dlg.showModal();
  }
}

/** Échec au démarrage : message explicite dans le dock et la zone de travail (jamais d'écran vide). */
function fatal(err) {
  console.error(err);
  const msg = /WebGL2/.test(err.message)
    ? 'WebGL2 indisponible : activer l’accélération matérielle du navigateur ou utiliser Chrome, Edge, Firefox ou Safari récents.'
    : err.message;
  document.getElementById('viewport-hud').textContent = `ERREUR · ${msg}`;
  document.getElementById('dock').replaceChildren(h('div', { class: 'section' }, h('h3', {}, 'DÉMARRAGE IMPOSSIBLE'), h('p', { class: 'hint' }, msg)));
  toast(msg, true, 12000);
}

try {
  const app = new App();
  window.__papier = app; // accès console / tests
  app.boot().catch(fatal);
} catch (err) { fatal(err); }
