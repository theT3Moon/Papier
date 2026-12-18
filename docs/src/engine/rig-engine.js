// PAPIER·STUDIO — moteur de rig.
// 1. Contour : traçage de Moore sur l'alpha dilaté → simplification Ramer-Douglas-Peucker → densification.
// 2. Maillage : triangulation de Delaunay (Bowyer-Watson) rendue *conforme* au contour par insertion
//    de points de Steiner (milieux) sur les segments de bord absents, puis rejet des triangles extérieurs.
// 3. Squelette : os = (tête, angle, longueur) en espace texture ; pose = rotations delta par os.
// 4. Poids : diffusion thermique (Baran & Popović 2007) avec laplacien uniforme, résolue par Gauss-Seidel,
//    tronquée à 4 influences / sommet.
// 5. IK analytique 2 os (loi des cosinus).
import { mul, invert, trs, apply, angleOf, identity, rotate } from '../core/math2d.js';

export const MAX_BONES = 64;
export const MAX_INFLUENCES = 4;
export const DENSITY_TARGETS = { low: 60, medium: 180, high: 480 }; // sommets intérieurs visés

/* ───────────────────────────── Contour ───────────────────────────── */

/** Dilatation binaire par un disque de rayon r (distance de Chebyshev séparable, O(n·r) borné). */
function dilate(bin, w, h, r) {
  if (r <= 0) return bin;
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let k = Math.max(0, x - r), e = Math.min(w - 1, x + r); k <= e && !v; k++) v = bin[o + k];
      tmp[o + x] = v;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let v = 0;
      for (let k = Math.max(0, y - r), e = Math.min(h - 1, y + r); k <= e && !v; k++) v = tmp[k * w + x];
      out[y * w + x] = v;
    }
  }
  return out;
}

// Voisinage de Moore, sens horaire dans un repère y-bas : E, SE, S, SO, O, NO, N, NE.
const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const DIR_OF = [5, 6, 7, 4, -1, 0, 3, 2, 1]; // index (dy+1)*3+(dx+1) → direction

/**
 * Trace le contour extérieur de la plus grande composante 8-connexe de (alpha > threshold).
 * @returns {Float64Array} polygone fermé [x0,y0,x1,y1,…] en centres de pixels.
 */
export function traceOutline(alpha, w, h, { threshold = 8, dilation = 2 } = {}) {
  let bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = alpha[i] > threshold ? 1 : 0;
  bin = dilate(bin, w, h, dilation);
  // Plus grande composante (BFS).
  const lab = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let best = -1, bestArea = 0, cur = 0, bestStart = -1;
  for (let i = 0; i < bin.length; i++) {
    if (!bin[i] || lab[i]) continue;
    cur++; let sp = 0, area = 0; stack[sp++] = i; lab[i] = cur;
    while (sp) {
      const p = stack[--sp]; area++;
      const px = p % w, py = (p / w) | 0;
      for (let d = 0; d < 8; d++) {
        const nx = px + DX[d], ny = py + DY[d];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (bin[q] && !lab[q]) { lab[q] = cur; stack[sp++] = q; }
      }
    }
    if (area > bestArea) { bestArea = area; best = cur; bestStart = i; }
  }
  if (best < 0) return new Float64Array(0);
  const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h && lab[y * w + x] === best;
  // bestStart est le premier pixel en ordre raster → son voisin Ouest est hors composante.
  const sx = bestStart % w, sy = (bestStart / w) | 0;
  const pts = [sx + 0.5, sy + 0.5];
  let px = sx, py = sy, bx = sx - 1, by = sy;
  const startBx = bx, startBy = by;
  const maxIter = 4 * w * h + 16;
  for (let it = 0; it < maxIter; it++) {
    let bdir = DIR_OF[(by - py + 1) * 3 + (bx - px + 1)];
    let found = false;
    for (let k = 1; k <= 8; k++) {
      const d = (bdir + k) & 7;
      const qx = px + DX[d], qy = py + DY[d];
      if (inside(qx, qy)) {
        const pd = (d + 7) & 7; // position examinée juste avant (fond)
        bx = px + DX[pd]; by = py + DY[pd];
        px = qx; py = qy; found = true; break;
      }
    }
    if (!found) break; // composante d'un pixel
    if (px === sx && py === sy && bx === startBx && by === startBy) break;
    if (px === sx && py === sy && pts.length > 4) {
      // Critère de Jacob : retour au départ en provenant du même côté.
      break;
    }
    pts.push(px + 0.5, py + 0.5);
  }
  return Float64Array.from(pts);
}

/** Distance point-segment. */
export function distSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const l2 = vx * vx + vy * vy;
  let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - (ax + t * vx), dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

function rdpRange(P, i0, i1, eps, keep) {
  let maxD = -1, idx = -1;
  const ax = P[2 * i0], ay = P[2 * i0 + 1], bx = P[2 * i1], by = P[2 * i1 + 1];
  for (let i = i0 + 1; i < i1; i++) {
    const d = distSeg(P[2 * i], P[2 * i + 1], ax, ay, bx, by);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > eps) { keep[idx] = 1; rdpRange(P, i0, idx, eps, keep); rdpRange(P, idx, i1, eps, keep); }
}

/** Ramer-Douglas-Peucker sur polygone fermé (ancré sur le point 0 et son point le plus éloigné). */
export function simplifyRDP(P, eps) {
  const n = P.length / 2;
  if (n < 4) return Float64Array.from(P);
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) { const d = Math.hypot(P[2 * i] - P[0], P[2 * i + 1] - P[1]); if (d > fd) { fd = d; far = i; } }
  const ext = new Float64Array(2 * (n + 1)); ext.set(P); ext[2 * n] = P[0]; ext[2 * n + 1] = P[1];
  const keep = new Uint8Array(n + 1); keep[0] = keep[far] = keep[n] = 1;
  rdpRange(ext, 0, far, eps, keep); rdpRange(ext, far, n, eps, keep);
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(P[2 * i], P[2 * i + 1]);
  return Float64Array.from(out);
}

/** Subdivise chaque arête pour qu'aucune ne dépasse `step`. Conserve les sommets RDP (coins). */
export function densify(P, step) {
  const n = P.length / 2, out = [];
  for (let i = 0; i < n; i++) {
    const ax = P[2 * i], ay = P[2 * i + 1], j = (i + 1) % n, bx = P[2 * j], by = P[2 * j + 1];
    const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let s = 0; s < k; s++) out.push(ax + (bx - ax) * s / k, ay + (by - ay) * s / k);
  }
  return Float64Array.from(out);
}

export function polygonArea(P) {
  let a = 0; const n = P.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) a += P[2 * j] * P[2 * i + 1] - P[2 * i] * P[2 * j + 1];
  return a / 2;
}

export function pointInPolygon(P, x, y) {
  let inside = false; const n = P.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = P[2 * i], yi = P[2 * i + 1], xj = P[2 * j], yj = P[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToPolygon(P, x, y) {
  let m = Infinity; const n = P.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const d = distSeg(x, y, P[2 * j], P[2 * j + 1], P[2 * i], P[2 * i + 1]);
    if (d < m) m = d;
  }
  return m;
}

/* ───────────────────────────── Delaunay ───────────────────────────── */

/**
 * Triangulation de Delaunay par Bowyer-Watson. Entrées : coordonnées X, Y (n points distincts).
 * Les points doivent être légèrement perturbés en amont pour éviter les cas cocycliques exacts.
 * @returns {Int32Array} triangles [a,b,c,…] orientés de façon quelconque.
 */
export function delaunay(X0, Y0) {
  const n = X0.length;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    if (X0[i] < minX) minX = X0[i]; if (X0[i] > maxX) maxX = X0[i];
    if (Y0[i] < minY) minY = Y0[i]; if (Y0[i] > maxY) maxY = Y0[i];
  }
  const dmax = Math.max(maxX - minX, maxY - minY, 1), mx = (minX + maxX) / 2, my = (minY + maxY) / 2;
  const X = new Float64Array(n + 3), Y = new Float64Array(n + 3);
  X.set(X0); Y.set(Y0);
  X[n] = mx - 30 * dmax; Y[n] = my - 30 * dmax;
  X[n + 1] = mx + 30 * dmax; Y[n + 1] = my - 30 * dmax;
  X[n + 2] = mx; Y[n + 2] = my + 30 * dmax;

  let A = [], B = [], C = [], CX = [], CY = [], R2 = [];
  const addTri = (a, b, c) => {
    const ax = X[a], ay = Y[a], bx = X[b], by = Y[b], cx = X[c], cy = Y[c];
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    let ux, uy, r2;
    if (Math.abs(d) < 1e-12) { ux = (ax + bx + cx) / 3; uy = (ay + by + cy) / 3; r2 = Infinity; }
    else {
      const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
      ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
      uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
      r2 = (ax - ux) * (ax - ux) + (ay - uy) * (ay - uy);
    }
    A.push(a); B.push(b); C.push(c); CX.push(ux); CY.push(uy); R2.push(r2);
  };
  addTri(n, n + 1, n + 2);
  const edgeCount = new Map();
  const N = n + 3;
  for (let i = 0; i < n; i++) {
    const px = X[i], py = Y[i];
    edgeCount.clear();
    let w = 0;
    const len = A.length;
    for (let t = 0; t < len; t++) {
      const dx = px - CX[t], dy = py - CY[t];
      if (dx * dx + dy * dy <= R2[t] * (1 + 1e-12)) {
        const a = A[t], b = B[t], c = C[t];
        for (const [u, v] of [[a, b], [b, c], [c, a]]) {
          const k = u < v ? u * N + v : v * N + u;
          edgeCount.set(k, (edgeCount.get(k) || 0) + 1);
        }
      } else {
        A[w] = A[t]; B[w] = B[t]; C[w] = C[t]; CX[w] = CX[t]; CY[w] = CY[t]; R2[w] = R2[t]; w++;
      }
    }
    A.length = B.length = C.length = CX.length = CY.length = R2.length = w;
    for (const [k, cnt] of edgeCount) {
      if (cnt !== 1) continue;
      addTri(Math.floor(k / N), k % N, i);
    }
  }
  const out = [];
  for (let t = 0; t < A.length; t++) if (A[t] < n && B[t] < n && C[t] < n) out.push(A[t], B[t], C[t]);
  return Int32Array.from(out);
}

/* ───────────────────────────── Maillage ───────────────────────────── */

function jitter(i, s) { // perturbation déterministe sub-pixel (casse les cocyclicités de la grille)
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return ((h >>> 0) / 4294967296 - 0.5) * s;
}

/**
 * Génère les points intérieurs (grille hexagonale) d'un contour.
 * @returns {Float64Array}
 */
export function interiorSeeds(outline, spacing) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < outline.length; i += 2) {
    minX = Math.min(minX, outline[i]); maxX = Math.max(maxX, outline[i]);
    minY = Math.min(minY, outline[i + 1]); maxY = Math.max(maxY, outline[i + 1]);
  }
  const out = [], rowH = spacing * Math.sqrt(3) / 2;
  let row = 0;
  for (let y = minY + rowH / 2; y < maxY; y += rowH, row++) {
    for (let x = minX + (row & 1 ? spacing / 2 : 0) + spacing / 4; x < maxX; x += spacing) {
      if (pointInPolygon(outline, x, y) && distToPolygon(outline, x, y) > spacing * 0.45) out.push(x, y);
    }
  }
  return Float64Array.from(out);
}

/**
 * Triangule un contour + points intérieurs avec contrainte de bord (Delaunay conforme).
 * @param {Float64Array} boundary polygone fermé densifié
 * @param {Float64Array} interior points intérieurs
 * @param {number} spacing espacement nominal (px)
 */
export function triangulate(boundary, interior, spacing) {
  let bnd = Array.from(boundary);
  let inr = Array.from(interior);
  const poly = Float64Array.from(boundary);
  let tris = null;
  for (let iter = 0; iter < 10; iter++) {
    const nb = bnd.length / 2, ni = inr.length / 2, n = nb + ni;
    const X = new Float64Array(n), Y = new Float64Array(n);
    for (let i = 0; i < nb; i++) { X[i] = bnd[2 * i] + jitter(i * 2, spacing * 1e-4); Y[i] = bnd[2 * i + 1] + jitter(i * 2 + 1, spacing * 1e-4); }
    for (let i = 0; i < ni; i++) { X[nb + i] = inr[2 * i] + jitter(1e6 + i * 2, spacing * 1e-4); Y[nb + i] = inr[2 * i + 1] + jitter(1e6 + i * 2 + 1, spacing * 1e-4); }
    tris = delaunay(X, Y);
    const edges = new Set();
    for (let t = 0; t < tris.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const a = tris[t + e], b = tris[t + (e + 1) % 3];
        edges.add(a < b ? a * n + b : b * n + a);
      }
    }
    const nextB = []; let missing = 0;
    for (let i = 0; i < nb; i++) {
      const j = (i + 1) % nb;
      nextB.push(bnd[2 * i], bnd[2 * i + 1]);
      const k = i < j ? i * n + j : j * n + i;
      if (!edges.has(k)) {
        missing++;
        const mx = (bnd[2 * i] + bnd[2 * j]) / 2, my = (bnd[2 * i + 1] + bnd[2 * j + 1]) / 2;
        nextB.push(mx, my);
      }
    }
    if (!missing) {
      // Rejet des triangles hors silhouette (barycentre) et dégénérés.
      const keep = [];
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t], b = tris[t + 1], c = tris[t + 2];
        const area = (X[b] - X[a]) * (Y[c] - Y[a]) - (X[c] - X[a]) * (Y[b] - Y[a]);
        if (Math.abs(area) < 1e-6) continue;
        const gx = (X[a] + X[b] + X[c]) / 3, gy = (Y[a] + Y[b] + Y[c]) / 3;
        if (!pointInPolygon(poly, gx, gy)) continue;
        if (area < 0) keep.push(a, c, b); else keep.push(a, b, c); // orientation homogène
      }
      const verts = new Float32Array(2 * n);
      for (let i = 0; i < nb; i++) { verts[2 * i] = bnd[2 * i]; verts[2 * i + 1] = bnd[2 * i + 1]; }
      for (let i = 0; i < ni; i++) { verts[2 * (nb + i)] = inr[2 * i]; verts[2 * (nb + i) + 1] = inr[2 * i + 1]; }
      return compactMesh(verts, keep, nb);
    }
    // Retire les points intérieurs trop proches des nouveaux points de Steiner (évite les aiguilles).
    const nbNew = nextB.length / 2;
    const filtered = [];
    for (let i = 0; i < inr.length; i += 2) {
      let ok = true;
      for (let k = 0; k < nbNew && ok; k++) {
        const dx = inr[i] - nextB[2 * k], dy = inr[i + 1] - nextB[2 * k + 1];
        if (dx * dx + dy * dy < (spacing * 0.3) ** 2) ok = false;
      }
      if (ok) filtered.push(inr[i], inr[i + 1]);
    }
    bnd = nextB; inr = filtered;
  }
  throw new Error('Triangulation conforme : non-convergence (contour auto-intersectant ?)');
}

/** Supprime les sommets non référencés et réindexe. */
function compactMesh(verts, tris, boundaryCount) {
  const n = verts.length / 2;
  const used = new Int32Array(n).fill(-1);
  let m = 0, nbOut = 0;
  for (let i = 0; i < tris.length; i++) if (used[tris[i]] < 0) used[tris[i]] = 0;
  const remap = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) if (used[i] === 0) { remap[i] = m++; if (i < boundaryCount) nbOut++; }
  const v = new Float32Array(2 * m);
  for (let i = 0; i < n; i++) if (remap[i] >= 0) { v[2 * remap[i]] = verts[2 * i]; v[2 * remap[i] + 1] = verts[2 * i + 1]; }
  const idx = m < 65536 ? new Uint16Array(tris.length) : new Uint32Array(tris.length);
  for (let i = 0; i < tris.length; i++) idx[i] = remap[tris[i]];
  return { vertices: v, indices: idx, boundaryCount: nbOut };
}

/**
 * Construit le maillage déformable d'un élément à partir de son alpha.
 * @param {Uint8Array} alpha canal alpha de la texture (w×h)
 * @param {'low'|'medium'|'high'} density
 */
export function buildMesh(alpha, w, h, { density = 'medium', interior = null } = {}) {
  const raw = traceOutline(alpha, w, h, { threshold: 8, dilation: 2 });
  if (raw.length < 6) throw new Error('Silhouette vide : rien à mailler');
  const area = Math.abs(polygonArea(raw));
  const spacing = Math.max(4, Math.sqrt(area / ((DENSITY_TARGETS[density] || 180) * 0.866)));
  const simplified = simplifyRDP(raw, Math.max(0.75, spacing * 0.06));
  const boundary = densify(simplified, spacing * 0.6);
  const seeds = interior || interiorSeeds(boundary, spacing);
  const mesh = triangulate(boundary, seeds, spacing);
  return { ...mesh, spacing, outline: Float32Array.from(boundary), seeds: Float32Array.from(seeds), density, texW: w, texH: h };
}

/** Reconstruit un maillage après ajout/suppression manuelle de points intérieurs. */
export function rebuildMesh(prev, seeds) {
  const boundary = Float64Array.from(prev.outline);
  const mesh = triangulate(boundary, Float64Array.from(seeds), prev.spacing);
  return { ...mesh, spacing: prev.spacing, outline: prev.outline, seeds: Float32Array.from(seeds), density: prev.density, texW: prev.texW, texH: prev.texH };
}

/** Quad rigide couvrant toute la texture. */
export function rigidQuad(w, h) {
  return {
    vertices: new Float32Array([0, 0, w, 0, w, h, 0, h]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    boundaryCount: 4, spacing: Math.max(w, h), texW: w, texH: h, rigid: true,
  };
}

/* ───────────────────────────── Squelette ───────────────────────────── */

export function makeBone(id, hx, hy, tx, ty, parent = null) {
  return { id, name: id, parent, hx, hy, angle: Math.atan2(ty - hy, tx - hx), length: Math.max(1, Math.hypot(tx - hx, ty - hy)), ik: false, bend: 1 };
}
export const boneTail = (b) => [b.hx + Math.cos(b.angle) * b.length, b.hy + Math.sin(b.angle) * b.length];
export const bindMatrix = (b) => trs(b.hx, b.hy, b.angle, 1, 1);

/** Tri topologique (parents avant enfants). Rompt les cycles éventuels. */
export function sortBones(bones) {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const out = [], state = new Map();
  const visit = (b) => {
    const s = state.get(b.id);
    if (s === 2) return;
    if (s === 1) { b.parent = null; return; } // cycle → détache
    state.set(b.id, 1);
    if (b.parent && byId.has(b.parent)) visit(byId.get(b.parent)); else b.parent = null;
    state.set(b.id, 2); out.push(b);
  };
  bones.forEach(visit);
  return out;
}

/**
 * Pose monde (espace texture de l'élément) de chaque os.
 * @param {Array} bones triés topologiquement
 * @param {(id:string)=>number} deltaOf rotation delta animée
 * @returns {Map<string, number[]>}
 */
export function poseBones(bones, deltaOf) {
  const world = new Map(), bind = new Map();
  for (const b of bones) bind.set(b.id, bindMatrix(b));
  for (const b of bones) {
    const d = rotate(deltaOf(b.id) || 0);
    if (b.parent && world.has(b.parent)) {
      const rest = mul(invert(bind.get(b.parent)), bind.get(b.id));
      world.set(b.id, mul(mul(world.get(b.parent), rest), d));
    } else world.set(b.id, mul(bind.get(b.id), d));
  }
  return world;
}

/** Palette de skinning (pose·bind⁻¹) dans l'ordre mesh.boneIds → Float32Array(6·k). */
export function skinPalette(boneIds, bones, world) {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const out = new Float32Array(boneIds.length * 6);
  boneIds.forEach((id, k) => {
    const b = byId.get(id);
    const M = b && world.has(id) ? mul(world.get(id), invert(bindMatrix(b))) : identity();
    out.set(M, k * 6);
  });
  return out;
}

/** Applique le skinning sur CPU (overlay, hit-test). */
export function skinVertices(mesh, palette) {
  const V = mesh.vertices, n = V.length / 2, out = new Float32Array(V.length);
  if (!palette || !mesh.joints) { out.set(V); return out; }
  const J = mesh.joints, W = mesh.weights;
  for (let i = 0; i < n; i++) {
    const x = V[2 * i], y = V[2 * i + 1];
    let ox = 0, oy = 0, ws = 0;
    for (let k = 0; k < 4; k++) {
      const w = W[4 * i + k]; if (w <= 0) continue;
      const m = J[4 * i + k] * 6;
      ox += w * (palette[m] * x + palette[m + 2] * y + palette[m + 4]);
      oy += w * (palette[m + 1] * x + palette[m + 3] * y + palette[m + 5]);
      ws += w;
    }
    if (ws > 0) { out[2 * i] = ox / ws; out[2 * i + 1] = oy / ws; } else { out[2 * i] = x; out[2 * i + 1] = y; }
  }
  return out;
}

/* ───────────────────────────── Poids ───────────────────────────── */

function adjacency(mesh) {
  const n = mesh.vertices.length / 2, sets = Array.from({ length: n }, () => new Set());
  const I = mesh.indices;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    sets[a].add(b); sets[a].add(c); sets[b].add(a); sets[b].add(c); sets[c].add(a); sets[c].add(b);
  }
  const off = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + sets[i].size;
  const nbr = new Int32Array(off[n]);
  for (let i = 0; i < n; i++) { let k = off[i]; for (const j of sets[i]) nbr[k++] = j; }
  return { off, nbr };
}

/** Tronque des poids denses (n×nb) à 4 influences normalisées. */
function packTop4(dense, n, nb) {
  const joints = new Uint8Array(4 * n), weights = new Float32Array(4 * n);
  const idx = new Int32Array(nb);
  for (let i = 0; i < n; i++) {
    for (let b = 0; b < nb; b++) idx[b] = b;
    const row = i * nb;
    const order = Array.from(idx).sort((p, q) => dense[row + q] - dense[row + p]).slice(0, MAX_INFLUENCES);
    let s = 0;
    for (const b of order) s += Math.max(0, dense[row + b]);
    order.forEach((b, k) => {
      joints[4 * i + k] = b;
      weights[4 * i + k] = s > 1e-9 ? Math.max(0, dense[row + b]) / s : (k === 0 ? 1 : 0);
    });
  }
  return { joints, weights };
}

function expandDense(mesh, nb) {
  const n = mesh.vertices.length / 2, dense = new Float32Array(n * nb);
  for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) {
    const w = mesh.weights[4 * i + k];
    if (w > 0) dense[i * nb + mesh.joints[4 * i + k]] += w;
  }
  return dense;
}

/**
 * Poids par diffusion thermique : (L + H)·w_b = H·p_b
 * L laplacien uniforme du maillage, H_i = 1/d_i² (d_i distance normalisée à l'os le plus proche),
 * p_b indicatrice « l'os b est le plus proche ». Gauss-Seidel, 4 influences max.
 */
export function computeWeights(mesh, bones) {
  const n = mesh.vertices.length / 2;
  const list = bones.slice(0, MAX_BONES);
  const nb = list.length;
  if (!nb) return { boneIds: [], joints: null, weights: null };
  const V = mesh.vertices, s = mesh.spacing || 16;
  const { off, nbr } = adjacency(mesh);
  const D = new Float32Array(n * nb), H = new Float32Array(n), nearest = new Float32Array(n);
  const segs = list.map((b) => { const [tx, ty] = boneTail(b); return [b.hx, b.hy, tx, ty]; });
  for (let i = 0; i < n; i++) {
    let m = Infinity;
    for (let b = 0; b < nb; b++) {
      const g = segs[b];
      const d = distSeg(V[2 * i], V[2 * i + 1], g[0], g[1], g[2], g[3]) / s;
      D[i * nb + b] = d; if (d < m) m = d;
    }
    nearest[i] = m;
    H[i] = 1 / Math.max(m * m, 0.01);
  }
  const dense = new Float32Array(n * nb);
  const w = new Float32Array(n), p = new Float32Array(n);
  for (let b = 0; b < nb; b++) {
    for (let i = 0; i < n; i++) { p[i] = D[i * nb + b] <= nearest[i] * 1.0001 + 1e-6 ? 1 : 0; w[i] = p[i]; }
    for (let it = 0; it < 400; it++) {
      let maxDelta = 0;
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let k = off[i]; k < off[i + 1]; k++) sum += w[nbr[k]];
        const deg = off[i + 1] - off[i];
        const nv = (sum + H[i] * p[i]) / (deg + H[i]);
        const dv = Math.abs(nv - w[i]); if (dv > maxDelta) maxDelta = dv;
        w[i] = nv;
      }
      if (maxDelta < 1e-5) break;
    }
    for (let i = 0; i < n; i++) dense[i * nb + b] = w[i];
  }
  const { joints, weights } = packTop4(dense, n, nb);
  return { boneIds: list.map((b) => b.id), joints, weights };
}

/**
 * Pinceau de poids : augmente (ou réduit) l'influence de `boneId` dans un disque, renormalise, retronque.
 * @returns {{joints:Uint8Array, weights:Float32Array}|null}
 */
export function paintWeights(mesh, boneId, cx, cy, radius, strength, subtract) {
  const bIndex = mesh.boneIds ? mesh.boneIds.indexOf(boneId) : -1;
  if (bIndex < 0 || !mesh.weights) return null;
  const nb = mesh.boneIds.length, n = mesh.vertices.length / 2, V = mesh.vertices;
  const dense = expandDense(mesh, nb);
  let touched = false;
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(V[2 * i] - cx, V[2 * i + 1] - cy);
    if (d > radius) continue;
    const f = strength * (1 - (d / radius) ** 2);
    const row = i * nb, old = dense[row + bIndex];
    const nw = subtract ? old * (1 - f) : old + f * (1 - old);
    const restOld = 1 - old, restNew = 1 - nw;
    for (let b = 0; b < nb; b++) {
      if (b === bIndex) continue;
      dense[row + b] = restOld > 1e-6 ? dense[row + b] * (restNew / restOld) : (subtract ? restNew / Math.max(1, nb - 1) : 0);
    }
    dense[row + bIndex] = nw; touched = true;
  }
  return touched ? packTop4(dense, n, nb) : null;
}

/* ───────────────────────────── IK 2 os ───────────────────────────── */

/**
 * Résout une chaîne parent→enfant pour que la queue de l'enfant atteigne (tx, ty) (espace texture).
 * @returns {Object<string, number>|null} nouvelles rotations delta {parentId, childId}
 */
export function solveIK2(bones, childId, tx, ty, deltaOf) {
  const byId = new Map(bones.map((b) => [b.id, b]));
  const B = byId.get(childId); if (!B || !B.parent) return null;
  const A = byId.get(B.parent); if (!A) return null;
  const world = poseBones(bones, deltaOf);
  const bindA = bindMatrix(A), bindB = bindMatrix(B);
  const base = A.parent && world.has(A.parent) ? world.get(A.parent) : identity();
  const restA = A.parent && byId.has(A.parent) ? mul(invert(bindMatrix(byId.get(A.parent))), bindA) : bindA;
  const W0 = mul(base, restA);
  const hx = W0[4], hy = W0[5], thA0 = angleOf(W0);
  const restB = mul(invert(bindA), bindB);
  const L1 = Math.hypot(restB[4], restB[5]), phi1 = Math.atan2(restB[5], restB[4]), rhoB = angleOf(restB);
  const L2 = B.length;
  const dxT = tx - hx, dyT = ty - hy, thT = Math.atan2(dyT, dxT);
  const out = {};
  if (L1 < 1e-3) {
    const dA = deltaOf(A.id) || 0;
    out[A.id] = dA; out[B.id] = thT - (thA0 + dA + rhoB);
    return out;
  }
  const d = Math.min(Math.max(Math.hypot(dxT, dyT), Math.abs(L1 - L2) + 1e-3), L1 + L2 - 1e-3);
  const bend = B.bend === -1 ? -1 : 1;
  const alpha = Math.acos(Math.min(1, Math.max(-1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d))));
  const beta = Math.acos(Math.min(1, Math.max(-1, (L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2))));
  const psi = thT - bend * alpha;           // direction tête(A) → tête(B)
  const dA = psi - thA0 - phi1;
  const dirB = psi + bend * (Math.PI - beta); // direction de l'os B
  const dB = dirB - (thA0 + dA) - rhoB;
  out[A.id] = dA; out[B.id] = dB;
  return out;
}

/** Tête et queue monde (espace texture) d'un os posé. */
export function posedSegment(b, world) {
  const M = world.get(b.id);
  const [hx, hy] = apply(M, 0, 0);
  const [tx, ty] = apply(M, b.length, 0);
  return [hx, hy, tx, ty];
}
