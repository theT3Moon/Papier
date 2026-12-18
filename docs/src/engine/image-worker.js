// Worker de traitement d'image : garde l'image de travail et ses dérivés en mémoire,
// exécute les opérations lourdes hors du thread d'interface. Protocole requête/réponse par `rid`.
import * as IP from './image-processor.js';

const S = { src: null, sheet: null, bg: null, ink: null, cut: null };

const ops = {
  load({ width, height, buffer }) {
    S.src = { width, height, data: new Uint8ClampedArray(buffer) };
    S.sheet = S.src; S.bg = S.ink = S.cut = null;
    return { width, height };
  },
  detect() {
    if (!S.src) throw new Error('Aucune image chargée');
    return IP.detectSheetQuad(S.src);
  },
  warp({ quad, maxLong, keepAspect }) {
    S.sheet = IP.warpPerspective(S.src, quad, maxLong, keepAspect);
    S.bg = S.ink = S.cut = null;
    const copy = S.sheet.data.slice();
    return { width: S.sheet.width, height: S.sheet.height, buffer: copy.buffer, transfer: [copy.buffer] };
  },
  /** Adopte l'image source telle quelle (scan déjà droit), réduite à maxLong. */
  adopt({ maxLong }) {
    const { img } = IP.downscale(S.src, maxLong);
    S.sheet = img; S.bg = S.ink = S.cut = null;
    const copy = S.sheet.data.slice();
    return { width: S.sheet.width, height: S.sheet.height, buffer: copy.buffer, transfer: [copy.buffer] };
  },
  setSheet({ width, height, buffer }) {
    S.sheet = { width, height, data: new Uint8ClampedArray(buffer) };
    S.bg = S.ink = S.cut = null;
    return { width, height };
  },
  mask({ params, edits }) {
    if (!S.sheet) throw new Error('Aucune feuille');
    const { width: w, height: h } = S.sheet;
    if (!S.bg) S.bg = IP.estimatePaper(S.sheet, { windowFrac: 0.06 });
    S.ink = IP.computeInkAlpha(S.sheet, S.bg, params);
    S.cut = IP.finalizeCut(S.ink.alpha, edits ? new Int8Array(edits) : null, w, h, { clean: params.clean, fill: params.mode !== 'ink' });
    const alpha = S.ink.alpha.slice(), cut = S.cut.cut.slice();
    return {
      alpha: alpha.buffer, cut: cut.buffer,
      comps: S.cut.comps.map(({ id, area, minX, minY, maxX, maxY, cx, cy }) => ({ id, area, minX, minY, maxX, maxY, cx, cy })),
      noise: S.ink.noise, transfer: [alpha.buffer, cut.buffer],
    };
  },
  wand({ x, y, tolerance }) {
    if (!S.bg) S.bg = IP.estimatePaper(S.sheet, { windowFrac: 0.06 });
    const r = IP.magicWand(S.sheet, S.bg, x, y, tolerance);
    return { region: r.buffer, transfer: [r.buffer] };
  },
  extract({ params }) {
    if (!S.cut) throw new Error('Calculer le détourage d’abord');
    const els = IP.extractElements(S.sheet, S.bg, S.ink.alpha, S.cut.labels, S.cut.comps, params);
    return { elements: els.map((e) => ({ ...e, data: e.data.buffer })), transfer: els.map((e) => e.data.buffer) };
  },
};

self.onmessage = (ev) => {
  const { rid, op, args } = ev.data;
  try {
    const res = ops[op](args || {});
    const transfer = (res && res.transfer) || [];
    if (res) delete res.transfer;
    self.postMessage({ rid, ok: true, res }, transfer);
  } catch (err) {
    self.postMessage({ rid, ok: false, error: String(err && err.message || err) });
  }
};
