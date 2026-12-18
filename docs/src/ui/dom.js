// Primitives d'interface : construction DOM déclarative minimale, contrôles du dock, gestes tactiles.

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}

export function section(title, ...children) {
  const val = h('span', { class: 'val mono' });
  const s = h('div', { class: 'section' }, h('h3', {}, title, val), ...children);
  s.setValue = (t) => { val.textContent = t; };
  return s;
}

export function button(label, onclick, cls = 'btn', title) {
  return h('button', { class: cls, onclick, title: title || undefined, type: 'button' }, label);
}

export function hint(text) { return h('p', { class: 'hint' }, text); }

/** Curseur étiqueté avec valeur monospace. onInput à chaque mouvement, onChange au relâché. */
export function slider({ label, min, max, step = 1, value, fmt = (v) => v, onInput, onChange }) {
  const out = h('output', {}, fmt(value));
  const input = h('input', { type: 'range', min, max, step, value, 'aria-label': label });
  input.addEventListener('input', () => { const v = parseFloat(input.value); out.textContent = fmt(v); if (onInput) onInput(v); });
  input.addEventListener('change', () => { if (onChange) onChange(parseFloat(input.value)); });
  const wrap = h('div', { class: 'slider' }, h('label', {}, h('span', {}, label), out), input);
  wrap.set = (v) => { input.value = v; out.textContent = fmt(v); };
  return wrap;
}

export function toggle({ label, checked, onChange }) {
  const input = h('input', { type: 'checkbox', checked: !!checked, 'aria-label': label });
  input.addEventListener('change', () => onChange(input.checked));
  const wrap = h('label', { class: 'toggle' }, h('span', {}, label), input);
  wrap.set = (v) => { input.checked = !!v; };
  return wrap;
}

/** Contrôle segmenté exclusif. */
export function seg(options, value, onChange) {
  const wrap = h('div', { class: 'seg', role: 'radiogroup' });
  const btns = options.map((o) => {
    const b = h('button', { type: 'button', role: 'radio', title: o.title || undefined, onclick: () => { wrap.set(o.value); onChange(o.value); } }, o.label);
    b.dataset.value = String(o.value);
    return b;
  });
  wrap.append(...btns);
  wrap.set = (v) => btns.forEach((b) => { const on = b.dataset.value === String(v); b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  wrap.set(value);
  return wrap;
}

/** Grille d'outils (icône + libellé court). */
export function toolGrid(list, active, onSelect) {
  const wrap = h('div', { class: 'tools' });
  const btns = list.map((t) => {
    const b = h('button', { type: 'button', title: t.title || t.label, onclick: () => { wrap.set(t.id); onSelect(t.id); } }, h('span', {}, t.icon), h('small', {}, t.label));
    b.dataset.id = t.id;
    return b;
  });
  wrap.append(...btns);
  wrap.set = (id) => btns.forEach((b) => b.classList.toggle('on', b.dataset.id === id));
  wrap.set(active);
  return wrap;
}

let toastTimer = 0;
export function toast(msg, isError = false, ms = 2600) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('err', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/** Barre de progression globale annulable. */
export const progress = {
  signal: null,
  start(text) {
    const p = document.getElementById('progress');
    p.hidden = false;
    this.signal = { cancelled: false };
    p.querySelector('[data-cancel]').onclick = () => { if (this.signal) this.signal.cancelled = true; };
    this.set(0, text);
    return this.signal;
  },
  set(v, text) {
    const p = document.getElementById('progress');
    p.querySelector('.bar').style.width = `${Math.round(v * 100)}%`;
    if (text !== undefined) p.querySelector('span').textContent = text;
  },
  end() { document.getElementById('progress').hidden = true; this.signal = null; },
};

/**
 * Gestes unifiés souris / tactile / stylet.
 * handlers : down(p,e) move(p,e) up(p,e) pinch({scale,rotation,cx,cy,dx,dy}) pinchEnd() wheel(e,p) tap(p)
 * p = {x, y} en pixels CSS relatifs à l'élément, pressure, pointerType, button.
 */
export function gestures(el, handlers) {
  const pts = new Map();
  let pinch = null, dragging = false, downAt = null, moved = false;
  const pos = (e) => { const r = el.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, pressure: e.pressure, pointerType: e.pointerType, button: e.button, shift: e.shiftKey, alt: e.altKey }; };
  const pinchState = () => {
    const [a, b] = [...pts.values()];
    return { d: Math.hypot(b.x - a.x, b.y - a.y), ang: Math.atan2(b.y - a.y, b.x - a.x), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  };
  el.addEventListener('pointerdown', (e) => {
    el.setPointerCapture(e.pointerId);
    const p = pos(e);
    pts.set(e.pointerId, p);
    if (pts.size === 2) {
      if (dragging && handlers.cancel) handlers.cancel();
      dragging = false;
      pinch = { start: pinchState() };
      if (handlers.pinchStart) handlers.pinchStart(pinch.start);
    } else if (pts.size === 1) {
      dragging = true; moved = false; downAt = { ...p, t: performance.now() };
      if (handlers.down) handlers.down(p, e);
    }
  });
  el.addEventListener('pointermove', (e) => {
    const p = pos(e);
    if (pts.has(e.pointerId)) pts.set(e.pointerId, p);
    if (pinch && pts.size >= 2) {
      const s = pinchState();
      if (handlers.pinch) handlers.pinch({ scale: s.d / Math.max(1, pinch.start.d), rotation: s.ang - pinch.start.ang, cx: s.cx, cy: s.cy, dx: s.cx - pinch.start.cx, dy: s.cy - pinch.start.cy });
    } else if (dragging && pts.has(e.pointerId)) {
      if (downAt && Math.hypot(p.x - downAt.x, p.y - downAt.y) > 4) moved = true;
      if (handlers.move) handlers.move(p, e);
    } else if (handlers.hover && !pts.size) handlers.hover(p, e);
  });
  const end = (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = pos(e);
    pts.delete(e.pointerId);
    if (pinch) {
      if (pts.size < 2) { pinch = null; if (handlers.pinchEnd) handlers.pinchEnd(); }
      return;
    }
    if (dragging) {
      dragging = false;
      if (handlers.up) handlers.up(p, e);
      if (!moved && downAt && performance.now() - downAt.t < 350 && handlers.tap) handlers.tap(p, e);
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (e) => { if (handlers.wheel) { e.preventDefault(); handlers.wheel(e, pos(e)); } }, { passive: false });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

/** Charge un fichier image en ImageBitmap orienté (EXIF appliqué). */
export async function fileToBitmap(file) {
  return createImageBitmap(file, { imageOrientation: 'from-image' });
}

/** RGBA → Blob PNG via canvas. */
export function rgbaToPngBlob(data, width, height) {
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  c.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG impossible'))), 'image/png'));
}

export const fmt = {
  int: (v) => String(Math.round(v)),
  f1: (v) => Number(v).toFixed(1),
  f2: (v) => Number(v).toFixed(2),
  pct: (v) => `${Math.round(v * 100)}%`,
  deg: (v) => `${Math.round((v * 180) / Math.PI)}°`,
  px: (v) => `${Math.round(v)} px`,
};
