// Transformations affines 2D.
// Convention : A = [a, b, c, d, e, f] représente la matrice
//   | a c e |
//   | b d f |
//   | 0 0 1 |
// soit x' = a·x + c·y + e ; y' = b·x + d·y + f (repère écran, y vers le bas).

export const identity = () => [1, 0, 0, 1, 0, 0];

/** Composition A∘B (applique B puis A). */
export function mul(A, B) {
  return [
    A[0] * B[0] + A[2] * B[1],
    A[1] * B[0] + A[3] * B[1],
    A[0] * B[2] + A[2] * B[3],
    A[1] * B[2] + A[3] * B[3],
    A[0] * B[4] + A[2] * B[5] + A[4],
    A[1] * B[4] + A[3] * B[5] + A[5],
  ];
}

export function invert(A) {
  const det = A[0] * A[3] - A[1] * A[2];
  if (Math.abs(det) < 1e-12) return identity();
  const k = 1 / det;
  return [
    A[3] * k, -A[1] * k, -A[2] * k, A[0] * k,
    (A[2] * A[5] - A[3] * A[4]) * k,
    (A[1] * A[4] - A[0] * A[5]) * k,
  ];
}

export const apply = (A, x, y) => [A[0] * x + A[2] * y + A[4], A[1] * x + A[3] * y + A[5]];
/** Applique uniquement la partie linéaire (vecteurs). */
export const applyVec = (A, x, y) => [A[0] * x + A[2] * y, A[1] * x + A[3] * y];
export const translate = (x, y) => [1, 0, 0, 1, x, y];
export const scale = (sx, sy = sx) => [sx, 0, 0, sy, 0, 0];
export function rotate(r) { const c = Math.cos(r), s = Math.sin(r); return [c, s, -s, c, 0, 0]; }
/** T(tx,ty)·R(r)·S(sx,sy). */
export function trs(tx, ty, r, sx, sy) {
  const c = Math.cos(r), s = Math.sin(r);
  return [c * sx, s * sx, -s * sy, c * sy, tx, ty];
}
export const angleOf = (A) => Math.atan2(A[1], A[0]);
export const scaleOf = (A) => [Math.hypot(A[0], A[1]), Math.hypot(A[2], A[3]) * Math.sign(A[0] * A[3] - A[1] * A[2] || 1)];
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export function smoothstep(e0, e1, x) { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
/** Normalise un angle dans ]-π, π]. */
export function wrapAngle(a) { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; }

/** Hash entier 32 bits (Wang) → [0,1). Déterministe, utilisé pour le boil et les jitters. */
export function hash01(n) {
  n = (n ^ 61) ^ (n >>> 16); n = Math.imul(n, 9); n ^= n >>> 4; n = Math.imul(n, 0x27d4eb2d); n ^= n >>> 15;
  return (n >>> 0) / 4294967296;
}
/** Hash d'une chaîne (FNV-1a 32 bits). */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
