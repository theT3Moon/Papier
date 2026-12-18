// PAPIER·STUDIO — traitement d'image déterministe (aucune IA, aucun réseau).
// Toutes les fonctions sont pures et opèrent sur des images {width, height, data: Uint8ClampedArray RGBA}.
// Elles tournent dans un Web Worker (image-worker.js) pour ne jamais bloquer le rendu.
//
// Chaîne :
//  1. detectSheetQuad   : Otsu sur luminance basse résolution → plus grande composante claire →
//                         enveloppe convexe → approximation polygonale à 4 sommets.
//  2. warpPerspective   : homographie (DLT 8×8) quad → rectangle A4 (1:√2), échantillonnage bilinéaire inverse.
//  3. estimatePaper     : modèle d'éclairement du papier = moyenne locale *masquée* (pixels papier seulement),
//                         grille basse résolution, comblement + flou pondéré, raffinement en 2 passes.
//  4. computeInkAlpha   : correction flat-field (pixel / papier local) puis, dans l'espace corrigé,
//                         assombrissement relatif (V) et saturation (S) en HSV ; seuils adaptatifs
//                         calés sur le bruit mesuré du papier (médiane + 3·MAD) → alpha doux (grain conservé).
//  5. finalizeCut       : binarisation, retouches utilisateur, fermeture morphologique (EDT exacte),
//                         comblement des trous (découpe papier), étiquetage 8-connexe (union-find).
//  6. extractElements   : un calque par composante, marge « papier » (EDT + bruit pour bord déchiré),
//                         normalisation des blancs, translucidité.

/* ───────────────────────────── Utilitaires ───────────────────────────── */

export function createImage(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

/** Réduction par moyenne de blocs entiers (anti-crénelage exact pour un facteur entier). */
export function downscale(img, maxSide) {
  const k = Math.max(1, Math.ceil(Math.max(img.width, img.height) / maxSide));
  if (k === 1) return { img, k };
  const w = Math.floor(img.width / k), h = Math.floor(img.height / k);
  const out = createImage(w, h), s = img.data, o = out.data, W = img.width, kk = k * k;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < k; j++) {
        let p = ((y * k + j) * W + x * k) * 4;
        for (let i = 0; i < k; i++, p += 4) { r += s[p]; g += s[p + 1]; b += s[p + 2]; a += s[p + 3]; }
      }
      const q = (y * w + x) * 4;
      o[q] = r / kk; o[q + 1] = g / kk; o[q + 2] = b / kk; o[q + 3] = a / kk;
    }
  }
  return { img: out, k };
}

/** Luminance 8 bits (pondérations Rec.709 entières). */
export function luminance(img) {
  const n = img.width * img.height, d = img.data, Y = new Uint8Array(n);
  for (let i = 0; i < n; i++) Y[i] = (54 * d[4 * i] + 183 * d[4 * i + 1] + 19 * d[4 * i + 2]) >> 8;
  return Y;
}

/** Seuil d'Otsu sur un histogramme 256 classes. */
export function otsu(hist) {
  let total = 0, sum = 0;
  for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
  let sumB = 0, wB = 0, best = 0, t = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; t = i; }
  }
  return t;
}

function boxBlur3(Y, w, h) {
  const out = new Uint8Array(Y.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, c = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const xx = x + i, yy = y + j;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { s += Y[yy * w + xx]; c++; }
    }
    out[y * w + x] = s / c;
  }
  return out;
}

/* ───────────────────────────── Composantes connexes ───────────────────────────── */

/**
 * Étiquetage 8-connexe en deux passes avec union-find (compression de chemin).
 * @returns {{labels: Int32Array, comps: Array<{id,area,minX,minY,maxX,maxY,cx,cy}>}}
 */
export function labelComponents(bin, w, h) {
  const labels = new Int32Array(w * h);
  const parent = [0];
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) { if (a < b) parent[b] = a; else parent[a] = b; } };
  let next = 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!bin[i]) continue;
      const a = x > 0 ? labels[i - 1] : 0;
      const b = y > 0 ? labels[i - w] : 0;
      const c = y > 0 && x > 0 ? labels[i - w - 1] : 0;
      const d = y > 0 && x < w - 1 ? labels[i - w + 1] : 0;
      let l = 0;
      if (a) l = a;
      if (b && (!l || b < l)) l = b;
      if (c && (!l || c < l)) l = c;
      if (d && (!l || d < l)) l = d;
      if (!l) { l = next++; parent.push(l); }
      else { if (a) union(l, a); if (b) union(l, b); if (c) union(l, c); if (d) union(l, d); }
      labels[i] = l;
    }
  }
  const remap = new Int32Array(next);
  const comps = [];
  for (let l = 1; l < next; l++) {
    const r = find(l);
    if (!remap[r]) { comps.push({ id: comps.length + 1, area: 0, minX: w, minY: h, maxX: -1, maxY: -1, sx: 0, sy: 0 }); remap[r] = comps.length; }
    remap[l] = remap[r];
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = labels[i];
    if (!l) continue;
    const id = remap[l]; labels[i] = id;
    const c = comps[id - 1];
    c.area++; c.sx += x; c.sy += y;
    if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x;
    if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
  }
  for (const c of comps) { c.cx = c.sx / c.area; c.cy = c.sy / c.area; delete c.sx; delete c.sy; }
  return { labels, comps };
}

/* ───────────────────────────── Distance euclidienne exacte ───────────────────────────── */

const INF = 1e20;
function edt1d(f, n, d, v, z) {
  let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
}
/**
 * Transformée de distance euclidienne exacte (Felzenszwalb & Huttenlocher 2012).
 * @param {Uint8Array} feature 1 = pixel source
 * @returns {Float32Array} distance² au pixel source le plus proche
 */
export function edtSquared(feature, w, h) {
  const out = new Float32Array(w * h);
  const n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = feature[y * w + x] ? 0 : INF;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) out[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) f[x] = out[o + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[o + x] = d[x];
  }
  return out;
}

export function dilateDisk(bin, w, h, r) {
  if (r <= 0) return bin.slice();
  const D = edtSquared(bin, w, h), out = new Uint8Array(w * h), r2 = r * r;
  for (let i = 0; i < out.length; i++) out[i] = D[i] <= r2 ? 1 : 0;
  return out;
}
export function erodeDisk(bin, w, h, r) {
  if (r <= 0) return bin.slice();
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < inv.length; i++) inv[i] = bin[i] ? 0 : 1;
  const D = edtSquared(inv, w, h), out = new Uint8Array(w * h), r2 = r * r;
  for (let i = 0; i < out.length; i++) out[i] = D[i] > r2 ? 1 : 0;
  return out;
}
export const closeDisk = (bin, w, h, r) => (r > 0 ? erodeDisk(dilateDisk(bin, w, h, r), w, h, r) : bin.slice());

/** Comble les trous : tout fond non atteint depuis le bord (4-connexité) devient forme. */
export function fillHoles(bin, w, h) {
  const out = new Uint8Array(w * h).fill(1), stack = new Int32Array(w * h);
  let sp = 0;
  const seed = (i) => { if (!bin[i] && out[i]) { out[i] = 0; stack[sp++] = i; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (sp) {
    const i = stack[--sp], x = i % w, y = (i / w) | 0;
    if (x > 0) seed(i - 1); if (x < w - 1) seed(i + 1);
    if (y > 0) seed(i - w); if (y < h - 1) seed(i + w);
  }
  return out;
}

/* ───────────────────────────── Détection et redressement A4 ───────────────────────────── */

export function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

function rdpClosed(pts, eps) {
  const n = pts.length;
  if (n <= 4) return pts.slice();
  const seg = (p, a, b) => {
    const vx = b[0] - a[0], vy = b[1] - a[1], l2 = vx * vx + vy * vy;
    let t = l2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2 : 0; t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - a[0] - t * vx, p[1] - a[1] - t * vy);
  };
  const rec = (arr) => {
    let m = -1, idx = 0;
    for (let i = 1; i < arr.length - 1; i++) { const d = seg(arr[i], arr[0], arr[arr.length - 1]); if (d > m) { m = d; idx = i; } }
    if (m > eps) return rec(arr.slice(0, idx + 1)).slice(0, -1).concat(rec(arr.slice(idx)));
    return [arr[0], arr[arr.length - 1]];
  };
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > fd) { fd = d; far = i; } }
  const a = rec(pts.slice(0, far + 1)), b = rec(pts.slice(far).concat([pts[0]]));
  return a.slice(0, -1).concat(b.slice(0, -1));
}

/** Ordonne 4 points en HG, HD, BD, BG (repère y-bas). */
export function orderQuad(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const sorted = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let start = 0, best = Infinity;
  sorted.forEach((p, i) => { if (p[0] + p[1] < best) { best = p[0] + p[1]; start = i; } });
  return [0, 1, 2, 3].map((k) => sorted[(start + k) % 4]);
}

/**
 * Affine un quadrilatère approché : chaque côté est remplacé par la droite des moindres carrés (ACP)
 * des points de bord qui lui sont proches, puis les coins = intersections des côtés adjacents.
 * Insensible aux coins arrondis par le flou et aux coins légèrement cornés.
 */
function refineQuad(q, pts, diag) {
  const lines = [];
  for (let k = 0; k < 4; k++) {
    const a = q[k], b = q[(k + 1) % 4];
    const vx = b[0] - a[0], vy = b[1] - a[1], len = Math.hypot(vx, vy) || 1;
    const ux = vx / len, uy = vy / len, tol = Math.max(2.5, 0.03 * len);
    let n = 0, mx = 0, my = 0;
    const sel = [];
    for (const p of pts) {
      const rx = p[0] - a[0], ry = p[1] - a[1];
      const t = (rx * ux + ry * uy) / len, dist = Math.abs(rx * uy - ry * ux);
      if (t > 0.12 && t < 0.88 && dist < tol) { sel.push(p); mx += p[0]; my += p[1]; n++; }
    }
    if (n < 8) { lines.push([a[0], a[1], ux, uy]); continue; }
    mx /= n; my /= n;
    let sxx = 0, sxy = 0, syy = 0;
    for (const p of sel) { const dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    lines.push([mx, my, Math.cos(ang), Math.sin(ang)]);
  }
  const out = [];
  for (let k = 0; k < 4; k++) {
    const [px, py, dx, dy] = lines[(k + 3) % 4], [qx, qy, ex, ey] = lines[k];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-6) return q;
    const t = ((qx - px) * ey - (qy - py) * ex) / den;
    const c = [px + t * dx, py + t * dy];
    if (Math.hypot(c[0] - q[k][0], c[1] - q[k][1]) > 0.15 * diag) return q;
    out.push(c);
  }
  return out;
}

/**
 * Détecte la feuille (plus grande zone claire) et renvoie ses 4 coins dans le repère de l'image source.
 * @returns {{quad:number[][], confident:boolean}}
 */
export function detectSheetQuad(img) {
  const { img: small } = downscale(img, 360);
  const w = small.width, h = small.height;
  const Y = boxBlur3(boxBlur3(luminance(small), w, h), w, h);
  const hist = new Uint32Array(256);
  for (let i = 0; i < Y.length; i++) hist[Y[i]]++;
  const t = otsu(hist);
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < Y.length; i++) bin[i] = Y[i] > t ? 1 : 0;
  const { labels, comps } = labelComponents(bin, w, h);
  const full = [[0, 0], [img.width, 0], [img.width, img.height], [0, img.height]];
  if (!comps.length) return { quad: full, confident: false };
  const big = comps.reduce((a, b) => (b.area > a.area ? b : a));
  if (big.area < 0.12 * w * h) return { quad: full, confident: false };
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (labels[i] !== big.id) continue;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || labels[i - 1] !== big.id || labels[i + 1] !== big.id || labels[i - w] !== big.id || labels[i + w] !== big.id) pts.push([x + 0.5, y + 0.5]);
  }
  const hull = convexHull(pts);
  let quad = null;
  let lo = 0.5, hi = Math.hypot(w, h) / 4;
  for (let it = 0; it < 32; it++) {
    const eps = (lo + hi) / 2, poly = rdpClosed(hull, eps);
    if (poly.length === 4) { quad = poly; break; }
    if (poly.length > 4) lo = eps; else hi = eps;
  }
  if (!quad) {
    const ext = (f) => hull.reduce((a, b) => (f(b) > f(a) ? b : a));
    quad = [ext((p) => -p[0] - p[1]), ext((p) => p[0] - p[1]), ext((p) => p[0] + p[1]), ext((p) => -p[0] + p[1])];
  }
  quad = refineQuad(orderQuad(quad), pts, Math.hypot(w, h));
  const sx = img.width / w, sy = img.height / h;
  const ordered = orderQuad(quad).map(([x, y]) => [Math.min(img.width, Math.max(0, x * sx)), Math.min(img.height, Math.max(0, y * sy))]);
  return { quad: ordered, confident: true };
}

/**
 * Homographie H (3×3, h33 = 1) telle que H·src_i ∝ dst_i. Élimination de Gauss à pivot partiel.
 */
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) throw new Error('Quadrilatère dégénéré');
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < 8; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const h = new Float64Array(9);
  for (let r = 7; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k];
    h[r] = s / A[r][r];
  }
  h[8] = 1;
  return h;
}

/**
 * Redresse le quadrilatère vers un rectangle au ratio A4 (orientation déduite des côtés).
 * @param {number} maxLong plus grand côté de sortie (px) ; pas de sur-échantillonnage au-delà de la source.
 * @param {boolean} keepAspect true : ratio mesuré au lieu de 1:√2 (scans non-A4)
 */
export function warpPerspective(img, quad, maxLong = 2480, keepAspect = false) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const wq = Math.max(d(quad[0], quad[1]), d(quad[3], quad[2]));
  const hq = Math.max(d(quad[0], quad[3]), d(quad[1], quad[2]));
  const long = Math.max(400, Math.min(maxLong, Math.round(Math.max(wq, hq))));
  let ow, oh;
  if (keepAspect) { const s = long / Math.max(wq, hq); ow = Math.round(wq * s); oh = Math.round(hq * s); }
  else if (hq >= wq) { oh = long; ow = Math.round(long / Math.SQRT2); }
  else { ow = long; oh = Math.round(long / Math.SQRT2); }
  // Pré-réduction si la source est beaucoup plus grande (évite l'aliasing du bilinéaire).
  let src = img, q = quad;
  const ratio = Math.max(wq / ow, hq / oh);
  if (ratio >= 2) {
    const r = downscale(img, Math.max(img.width, img.height) / Math.floor(ratio));
    src = r.img; q = quad.map(([x, y]) => [x * src.width / img.width, y * src.height / img.height]);
  }
  const H = homography([[0, 0], [ow, 0], [ow, oh], [0, oh]], q); // sortie → source
  const out = createImage(ow, oh), o = out.data, s = src.data, W = src.width, Hh = src.height;
  for (let v = 0; v < oh; v++) {
    const vy = v + 0.5;
    let nx = H[0] * 0.5 + H[1] * vy + H[2], ny = H[3] * 0.5 + H[4] * vy + H[5], dz = H[6] * 0.5 + H[7] * vy + H[8];
    for (let u = 0; u < ow; u++) {
      const x = nx / dz - 0.5, y = ny / dz - 0.5;
      const x0 = Math.max(0, Math.min(W - 1, Math.floor(x))), y0 = Math.max(0, Math.min(Hh - 1, Math.floor(y)));
      const x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(Hh - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, x - x0)), fy = Math.max(0, Math.min(1, y - y0));
      const p00 = (y0 * W + x0) * 4, p10 = (y0 * W + x1) * 4, p01 = (y1 * W + x0) * 4, p11 = (y1 * W + x1) * 4;
      const q4 = (v * ow + u) * 4;
      for (let c = 0; c < 3; c++) {
        const top = s[p00 + c] + (s[p10 + c] - s[p00 + c]) * fx;
        const bot = s[p01 + c] + (s[p11 + c] - s[p01 + c]) * fx;
        o[q4 + c] = top + (bot - top) * fy;
      }
      o[q4 + 3] = 255;
      nx += H[0]; ny += H[3]; dz += H[6];
    }
  }
  return out;
}

/* ───────────────────────────── Modèle du papier ───────────────────────────── */

function boxBlurGrid(a, gw, gh, r) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let s = 0; for (let k = Math.max(0, x - r); k <= Math.min(gw - 1, x + r); k++) s += a[y * gw + k];
    t[y * gw + x] = s;
  }
  for (let x = 0; x < gw; x++) for (let y = 0; y < gh; y++) {
    let s = 0; for (let k = Math.max(0, y - r); k <= Math.min(gh - 1, y + r); k++) s += t[k * gw + x];
    o[y * gw + x] = s;
  }
  return o;
}

/**
 * Estime la couleur locale du papier (éclairement + teinte) en ignorant le dessin.
 * @param {number} windowFrac taille de la fenêtre locale relative au plus grand côté
 * @returns {Uint8Array} fond RGB pleine résolution (3 octets / pixel)
 */
export function estimatePaper(img, { windowFrac = 0.06 } = {}) {
  const w = img.width, h = img.height, n = w * h, d = img.data;
  const GRID = 160;
  const B = Math.max(4, Math.ceil(Math.max(w, h) / GRID));
  const gw = Math.ceil(w / B), gh = Math.ceil(h / B), gn = gw * gh;
  const r = Math.max(1, Math.round(windowFrac * GRID));
  const Y = luminance(img);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[Y[i]]++;
  const t = otsu(hist);
  let gR = new Float32Array(gn), gG = new Float32Array(gn), gB = new Float32Array(gn);
  let bgY = null;
  for (let pass = 0; pass < 2; pass++) {
    const sR = new Float32Array(gn), sG = new Float32Array(gn), sB = new Float32Array(gn), cnt = new Float32Array(gn);
    for (let y = 0; y < h; y++) {
      const gy = (y / B) | 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const paper = pass === 0 ? Y[i] > t : Y[i] > 0.84 * bgY[i];
        if (!paper) continue;
        const g = gy * gw + ((x / B) | 0);
        sR[g] += d[4 * i]; sG[g] += d[4 * i + 1]; sB[g] += d[4 * i + 2]; cnt[g]++;
      }
    }
    // Comblement des cellules sans papier par propagation des voisines.
    const filled = new Uint8Array(gn);
    for (let g = 0; g < gn; g++) if (cnt[g] > (B * B) * 0.05) { sR[g] /= cnt[g]; sG[g] /= cnt[g]; sB[g] /= cnt[g]; filled[g] = 1; cnt[g] = Math.min(1, cnt[g] / (B * B)) + 0.05; } else cnt[g] = 0;
    let remaining = gn - filled.reduce((a, v) => a + v, 0);
    if (remaining === gn) { sR.fill(235); sG.fill(232); sB.fill(225); filled.fill(1); remaining = 0; }
    while (remaining > 0) {
      const add = [];
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        const g = y * gw + x; if (filled[g]) continue;
        let r0 = 0, g0 = 0, b0 = 0, c = 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
          const q = yy * gw + xx; if (!filled[q]) continue;
          r0 += sR[q]; g0 += sG[q]; b0 += sB[q]; c++;
        }
        if (c) add.push([g, r0 / c, g0 / c, b0 / c]);
      }
      if (!add.length) break;
      for (const [g, a, b, c] of add) { sR[g] = a; sG[g] = b; sB[g] = c; filled[g] = 1; cnt[g] = 0.02; remaining--; }
    }
    // Flou pondéré par la proportion de papier observée.
    const wR = new Float32Array(gn), wG = new Float32Array(gn), wB = new Float32Array(gn);
    for (let g = 0; g < gn; g++) { wR[g] = sR[g] * cnt[g]; wG[g] = sG[g] * cnt[g]; wB[g] = sB[g] * cnt[g]; }
    const bw = boxBlurGrid(cnt, gw, gh, r), bR = boxBlurGrid(wR, gw, gh, r), bG = boxBlurGrid(wG, gw, gh, r), bB = boxBlurGrid(wB, gw, gh, r);
    for (let g = 0; g < gn; g++) { const k = bw[g] > 1e-6 ? 1 / bw[g] : 0; gR[g] = k ? bR[g] * k : sR[g]; gG[g] = k ? bG[g] * k : sG[g]; gB[g] = k ? bB[g] * k : sB[g]; }
    if (pass === 0) {
      bgY = new Float32Array(n);
      upsampleGrid([gR, gG, gB], gw, gh, B, w, h, (i, r0, g0, b0) => { bgY[i] = (54 * r0 + 183 * g0 + 19 * b0) / 256; });
    }
  }
  const bg = new Uint8Array(3 * n);
  upsampleGrid([gR, gG, gB], gw, gh, B, w, h, (i, r0, g0, b0) => { bg[3 * i] = r0; bg[3 * i + 1] = g0; bg[3 * i + 2] = b0; });
  return bg;
}

function upsampleGrid([R, G, Bc], gw, gh, B, w, h, cb) {
  for (let y = 0; y < h; y++) {
    const fy = Math.max(0, Math.min(gh - 1, (y + 0.5) / B - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.max(0, Math.min(gw - 1, (x + 0.5) / B - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      const a = y0 * gw + x0, b = y0 * gw + x1, c = y1 * gw + x0, d = y1 * gw + x1;
      const lerp2 = (A) => (A[a] + (A[b] - A[a]) * tx) * (1 - ty) + (A[c] + (A[d] - A[c]) * tx) * ty;
      cb(y * w + x, lerp2(R), lerp2(G), lerp2(Bc));
    }
  }
}

/* ───────────────────────────── Alpha d'encre ───────────────────────────── */

function smoothstep(e0, e1, x) { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); }
function medianMad(arr) {
  const s = Float32Array.from(arr).sort();
  const med = s[s.length >> 1] || 0;
  const dev = Float32Array.from(s, (v) => Math.abs(v - med)).sort();
  return [med, (dev[dev.length >> 1] || 0) * 1.4826];
}

/**
 * Alpha doux du dessin, préservant le grain (crayon, encre, gouache).
 * @param {{sensitivity:number, chroma:number, softness:number}} p valeurs dans [0,1]
 * @returns {{alpha:Uint8Array, noise:{L:number,S:number}}}
 */
export function computeInkAlpha(img, bg, { sensitivity = 0.5, chroma = 0.5, softness = 0.5 } = {}) {
  const n = img.width * img.height, d = img.data;
  const dark = new Float32Array(n), sat = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = Math.min(1.25, d[4 * i] / Math.max(8, bg[3 * i]));
    const g = Math.min(1.25, d[4 * i + 1] / Math.max(8, bg[3 * i + 1]));
    const b = Math.min(1.25, d[4 * i + 2] / Math.max(8, bg[3 * i + 2]));
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    dark[i] = 1 - (0.2126 * r + 0.7152 * g + 0.0722 * b);
    sat[i] = mx > 1e-3 ? (mx - mn) / mx : 0;
  }
  // Bruit du papier : statistiques robustes sur un sous-échantillon de pixels « clairement papier ».
  const sL = [], sS = [];
  for (let i = 0; i < n; i += 7) if (dark[i] < 0.12 && sat[i] < 0.15) { sL.push(dark[i]); sS.push(sat[i]); }
  const [mL, dL] = sL.length > 32 ? medianMad(sL) : [0, 0.02];
  const [mS, dS] = sS.length > 32 ? medianMad(sS) : [0, 0.02];
  const nL = mL + 3 * dL, nS = mS + 3 * dS;
  const hiL = 0.30 + (0.03 - 0.30) * sensitivity, loL = hiL * (1 - 0.85 * softness);
  const hiS = 0.36 + (0.05 - 0.36) * chroma, loS = hiS * (1 - 0.85 * softness);
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(smoothstep(nL + loL, nL + hiL, dark[i]), smoothstep(nS + loS, nS + hiS, sat[i]) * smoothstep(0.0, 0.08, 1 - dark[i] + 0.08));
    alpha[i] = Math.round(a * 255);
  }
  return { alpha, noise: { L: nL, S: nS } };
}

/**
 * Masque de découpe final : binarisation + retouches + fermeture + comblement + composantes.
 * @param {Int8Array} edits +1 forcer, -1 exclure, 0 auto
 */
export function finalizeCut(alpha, edits, w, h, { clean = 3, fill = true } = {}) {
  let bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = edits && edits[i] ? (edits[i] > 0 ? 1 : 0) : alpha[i] >= 128 ? 1 : 0;
  bin = closeDisk(bin, w, h, clean);
  if (fill) bin = fillHoles(bin, w, h);
  if (edits) for (let i = 0; i < bin.length; i++) if (edits[i] < 0) bin[i] = 0;
  const { labels, comps } = labelComponents(bin, w, h);
  return { cut: bin, labels, comps };
}

/* ───────────────────────────── Baguette magique ───────────────────────────── */

const SRGB_LIN = new Float32Array(256).map((_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
function labOf(r, g, b, out) {
  const R = SRGB_LIN[r], G = SRGB_LIN[g], B = SRGB_LIN[b];
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047, y = 0.2126 * R + 0.7152 * G + 0.0722 * B, z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
  return out;
}

/** Remplissage par diffusion (4-connexe) sur couleurs corrigées, tolérance en ΔE*ab. */
export function magicWand(img, bg, sx, sy, tolerance = 18) {
  const w = img.width, h = img.height, d = img.data;
  const norm = (i) => [0, 1, 2].map((c) => Math.min(255, Math.round(d[4 * i + c] / Math.max(8, bg[3 * i + c]) * 245)));
  const out = new Uint8Array(w * h);
  const x0 = Math.floor(sx), y0 = Math.floor(sy);
  if (x0 < 0 || y0 < 0 || x0 >= w || y0 >= h) return out;
  const seed = labOf(...norm(y0 * w + x0), new Float32Array(3));
  const tmp = new Float32Array(3), visited = new Uint8Array(w * h), stack = new Int32Array(w * h);
  const t2 = tolerance * tolerance;
  let sp = 0; stack[sp++] = y0 * w + x0; visited[y0 * w + x0] = 1;
  while (sp) {
    const i = stack[--sp];
    const [r, g, b] = norm(i);
    labOf(r, g, b, tmp);
    const dl = tmp[0] - seed[0], da = tmp[1] - seed[1], db = tmp[2] - seed[2];
    if (dl * dl + da * da + db * db > t2) continue;
    out[i] = 1;
    const x = i % w, y = (i / w) | 0;
    if (x > 0 && !visited[i - 1]) { visited[i - 1] = 1; stack[sp++] = i - 1; }
    if (x < w - 1 && !visited[i + 1]) { visited[i + 1] = 1; stack[sp++] = i + 1; }
    if (y > 0 && !visited[i - w]) { visited[i - w] = 1; stack[sp++] = i - w; }
    if (y < h - 1 && !visited[i + w]) { visited[i + w] = 1; stack[sp++] = i + w; }
  }
  return out;
}

/* ───────────────────────────── Extraction des calques ───────────────────────────── */

function valueNoise(x, y, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
  const hsh = (a, b) => { let k = Math.imul(a, 374761393) + Math.imul(b, 668265263) + Math.imul(seed, 1442695041); k = Math.imul(k ^ (k >>> 13), 1274126177); return ((k ^ (k >>> 16)) >>> 0) / 4294967296; };
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hsh(xi, yi), b = hsh(xi + 1, yi), c = hsh(xi, yi + 1), d = hsh(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/**
 * Découpe chaque composante en calque RGBA (non prémultiplié).
 * @param {{minArea:number, margin:number, torn:boolean, normalize:boolean, paperTexture:number, translucency:number, mode:'cut'|'ink'}} p
 * @returns {Array<{x:number,y:number,width:number,height:number,data:Uint8ClampedArray,area:number}>}
 */
export function extractElements(img, bg, alpha, labels, comps, p) {
  const W = img.width, H = img.height, src = img.data;
  const margin = p.mode === 'ink' ? 0 : Math.max(0, p.margin);
  const pad = Math.ceil(margin) + 6;
  const white = 246;
  const keep = comps.filter((c) => c.area >= p.minArea);
  const band = Math.max(1, H / 10);
  keep.sort((a, b) => Math.floor(a.cy / band) - Math.floor(b.cy / band) || a.cx - b.cx);
  const out = [];
  keep.forEach((c, idx) => {
    const x0 = Math.max(0, c.minX - pad), y0 = Math.max(0, c.minY - pad);
    const x1 = Math.min(W - 1, c.maxX + pad), y1 = Math.min(H - 1, c.maxY + pad);
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const region = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) region[y * w + x] = labels[(y + y0) * W + x + x0] === c.id ? 1 : 0;
    const D = edtSquared(region, w, h);
    const data = new Uint8ClampedArray(w * h * 4);
    const nf1 = 1 / Math.max(2, margin * 1.6), nf2 = 1 / Math.max(1, margin * 0.35);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, gi = (y + y0) * W + (x + x0);
      const dist = Math.sqrt(D[i]);
      let a;
      let fiber = 0;
      if (p.mode === 'ink') {
        a = dist <= 2.5 ? alpha[gi] / 255 : 0;
      } else if (region[i]) {
        a = 1;
      } else if (margin > 0) {
        const nz = p.torn ? 0.7 * valueNoise(x * nf1, y * nf1, 17 + idx) + 0.3 * valueNoise(x * nf2, y * nf2, 91 + idx) : 1;
        const rEff = p.torn ? margin * (0.45 + 0.55 * nz) : margin;
        a = Math.max(0, Math.min(1, rEff - dist + 0.5));
        if (p.torn && a > 0) fiber = Math.max(0, 1 - (rEff - dist) / 2.2);
      } else {
        a = Math.max(0, Math.min(1, 1.5 - dist)) * (alpha[gi] / 255);
      }
      if (a <= 0) continue;
      const ink = alpha[gi] / 255;
      let r = src[4 * gi], g = src[4 * gi + 1], b = src[4 * gi + 2];
      if (p.normalize) {
        r = Math.min(255, r / Math.max(8, bg[3 * gi]) * white);
        g = Math.min(255, g / Math.max(8, bg[3 * gi + 1]) * white);
        b = Math.min(255, b / Math.max(8, bg[3 * gi + 2]) * white);
        const keepGrain = p.paperTexture + (1 - p.paperTexture) * ink;
        r = white + (r - white) * keepGrain; g = white + (g - white) * keepGrain; b = white + (b - white) * keepGrain;
      }
      if (fiber > 0) { const f = 0.4 * fiber; r += (255 - r) * f; g += (255 - g) * f; b += (255 - b) * f; }
      if (p.mode !== 'ink' && p.translucency > 0) a *= ink + (1 - ink) * (1 - p.translucency);
      data[4 * i] = r; data[4 * i + 1] = g; data[4 * i + 2] = b; data[4 * i + 3] = Math.round(a * 255);
    }
    out.push({ x: x0, y: y0, width: w, height: h, data, area: c.area });
  });
  return out;
}
