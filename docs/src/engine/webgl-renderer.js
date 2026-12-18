// PAPIER·STUDIO — rendu WebGL2.
// Un seul programme pour tout : chaque élément est un maillage (quad rigide ou Delaunay) skinné
// dans le vertex shader par une palette de matrices affines 2D (2 vec4 / os, 64 os max, 4 influences).
// La parallaxe multiplan est résolue sur CPU en une matrice affine par élément (le plan est plat) :
//   clip = Clip · R(-rotCam) · S(zoom·F/(F+z-dolly)) · T(-cam) · Monde(élément)
// Profondeur de champ : biais de LOD sur des textures mipmappées (un calque papier étant plan,
// flouter sa texture équivaut à flouter le calque) — coût nul en passes.
// Paper boil : déplacement UV par bruit de valeur, graine renouvelée à la cadence du boil.
// Super-échantillonnage d'export : rendu dans un FBO ×2/×4 puis réductions successives par blit LINEAR
// (chaque blit ×2 → ×1 est une moyenne exacte de blocs 2×2).
import { mul } from '../core/math2d.js';
import { viewMatrix } from '../core/project.js';
import { MAX_BONES } from './rig-engine.js';

const VS = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec2 aPos;
layout(location=1) in uvec4 aJoint;
layout(location=2) in vec4 aWeight;
uniform vec4 uBones[${MAX_BONES * 2}];
uniform bool uSkin;
uniform mat3 uM;
uniform vec2 uTexSize;
out vec2 vUV;
out vec2 vPx;
void main() {
  vec2 p = aPos;
  if (uSkin) {
    vec2 acc = vec2(0.0);
    float ws = 0.0;
    for (int i = 0; i < 4; i++) {
      float w = aWeight[i];
      if (w <= 0.0) continue;
      int j = int(aJoint[i]) * 2;
      vec4 m0 = uBones[j];
      vec4 m1 = uBones[j + 1];
      acc += w * vec2(m0.x * p.x + m0.z * p.y + m1.x, m0.y * p.x + m0.w * p.y + m1.y);
      ws += w;
    }
    if (ws > 0.0) p = acc / ws;
  }
  vec3 c = uM * vec3(p, 1.0);
  gl_Position = vec4(c.xy, 0.0, 1.0);
  vUV = aPos / uTexSize;
  vPx = aPos;
}`;

const FS = `#version 300 es
precision highp float;
in vec2 vUV;
in vec2 vPx;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uAlpha;
uniform vec4 uTint;
uniform float uBoilAmp;
uniform float uBoilSeed;
uniform float uLod;
out vec4 outColor;
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
void main() {
  vec2 uv = vUV;
  if (uBoilAmp > 0.0) {
    vec2 q = vPx * 0.045 + vec2(uBoilSeed * 1.713, uBoilSeed * 3.17);
    vec2 d = vec2(vnoise(q), vnoise(q + vec2(7.31, 2.17))) - 0.5;
    uv += d * 2.0 * uBoilAmp / uTexSize;
  }
  vec4 c = texture(uTex, uv, uLod);
  c.rgb = mix(c.rgb, uTint.rgb * c.a, uTint.a);
  outColor = c * uAlpha;
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export function hexToRgb(hex) {
  const v = parseInt(hex.replace('#', ''), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

/** Matrice affine 2D → mat3 colonne-major. */
function mat3(A, out) {
  out[0] = A[0]; out[1] = A[1]; out[2] = 0;
  out[3] = A[2]; out[4] = A[3]; out[5] = 0;
  out[6] = A[4]; out[7] = A[5]; out[8] = 1;
  return out;
}

export class Renderer {
  /**
   * @param {HTMLCanvasElement|OffscreenCanvas} canvas
   * @param {{preserve?:boolean, alpha?:boolean, antialias?:boolean}} opts
   *  antialias=false obligatoire pour l'export : un tampon par défaut multiéchantillonné ne peut pas
   *  être la destination d'un blitFramebuffer (le super-échantillonnage remplace alors le MSAA).
   */
  constructor(canvas, { preserve = false, alpha = true, antialias = true } = {}) {
    this.canvas = canvas;
    this.opts = { alpha, premultipliedAlpha: true, antialias, preserveDrawingBuffer: preserve, powerPreference: 'high-performance' };
    this.lost = false;
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
      canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this._init(); });
    }
    this._init();
  }

  _init() {
    const gl = this.canvas.getContext('webgl2', this.opts);
    if (!gl) throw new Error('WebGL2 indisponible sur ce navigateur');
    this.gl = gl;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.u = {};
    for (const n of ['uBones', 'uSkin', 'uM', 'uTexSize', 'uTex', 'uAlpha', 'uTint', 'uBoilAmp', 'uBoilSeed', 'uLod']) this.u[n] = gl.getUniformLocation(p, n);
    this.textures = new Map();
    this.meshes = new Map();
    this.fbos = [];
    this._m3 = new Float32Array(9);
    this._bones = new Float32Array(MAX_BONES * 8);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  }

  /** Taille du tampon en pixels physiques. */
  resize(width, height) {
    const c = this.canvas;
    if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
  }

  clear(r, g, b, a) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._target || null);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(r, g, b, a); gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Remplit un rectangle (pixels physiques, origine haut-gauche) — fond du cadre. */
  fillRect(x, y, w, h, r, g, b, a) {
    const gl = this.gl, H = this._targetH || this.canvas.height;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(Math.round(x), Math.round(H - y - h), Math.max(0, Math.round(w)), Math.max(0, Math.round(h)));
    gl.clearColor(r, g, b, a); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
  }

  /** Téléverse (une fois) la texture d'un asset {id, bitmap}. Prémultipliée, mipmappée. */
  ensureTexture(asset) {
    let t = this.textures.get(asset.id);
    if (t) return t;
    const gl = this.gl, tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); // ignoré pour ImageBitmap (déjà prémultiplié)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, asset.bitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    if (ext) gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    t = { tex, w: asset.bitmap.width, h: asset.bitmap.height };
    this.textures.set(asset.id, t);
    return t;
  }

  dropTexture(id) {
    const t = this.textures.get(id);
    if (t) { this.gl.deleteTexture(t.tex); this.textures.delete(id); }
  }

  /** VAO d'un maillage (clé = id d'asset ou « quad:w×h »). */
  ensureMesh(key, mesh) {
    let m = this.meshes.get(key);
    if (m) return m;
    const gl = this.gl, n = mesh.vertices.length / 2;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const jb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, jb);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.joints || new Uint8Array(4 * n), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 4, gl.UNSIGNED_BYTE, 0, 0);
    const wb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, wb);
    let weights = mesh.weights;
    if (!weights) { weights = new Float32Array(4 * n); for (let i = 0; i < n; i++) weights[4 * i] = 1; }
    gl.bufferData(gl.ARRAY_BUFFER, weights, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    m = { vao, buffers: [vb, jb, wb, ib], count: mesh.indices.length, type: mesh.indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
    this.meshes.set(key, m);
    return m;
  }

  dropMesh(key) {
    const m = this.meshes.get(key); if (!m) return;
    const gl = this.gl;
    m.buffers.forEach((b) => gl.deleteBuffer(b)); gl.deleteVertexArray(m.vao);
    this.meshes.delete(key);
  }

  /** Libère toutes les ressources GPU (changement de projet). */
  reset() {
    for (const id of [...this.textures.keys()]) this.dropTexture(id);
    for (const k of [...this.meshes.keys()]) this.dropMesh(k);
  }

  /**
   * Dessine les éléments évalués d'une scène.
   * @param {{camera:Object, items:Array}} scene résultat de evaluateScene
   * @param {number[]} clip affine « pixels du cadre centrés » → NDC
   * @param {Object} assets AssetStore
   * @param {{tint?:number[], alpha?:number, boilAmp?:number, dof?:{enabled:boolean,strength:number}, only?:string}} o
   */
  drawScene(scene, clip, assets, o = {}) {
    if (this.lost) return;
    const gl = this.gl, u = this.u;
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uTex, 0);
    const tint = o.tint || [0, 0, 0, 0];
    gl.uniform4f(u.uTint, tint[0], tint[1], tint[2], tint[3]);
    const cam = scene.camera;
    for (const it of scene.items) {
      if (o.only && it.el.id !== o.only) continue;
      const tAsset = assets.get(it.el.texture);
      if (!tAsset || !tAsset.bitmap) continue;
      const view = o.viewOverride || viewMatrix(cam, it.z);
      if (!view) continue;
      const M = mul(clip, mul(view, it.model));
      const tex = this.ensureTexture(tAsset);
      const meshKey = it.mesh ? it.el.mesh : `quad:${tex.w}x${tex.h}`;
      const mesh = this.ensureMesh(meshKey, it.mesh || quadMesh(tex.w, tex.h));
      gl.bindTexture(gl.TEXTURE_2D, tex.tex);
      gl.uniformMatrix3fv(u.uM, false, mat3(M, this._m3));
      gl.uniform2f(u.uTexSize, tex.w, tex.h);
      if (it.palette && it.mesh && it.mesh.joints) {
        const k = Math.min(MAX_BONES, it.palette.length / 6), B = this._bones;
        for (let j = 0; j < k; j++) {
          const s = j * 6, d = j * 8;
          B[d] = it.palette[s]; B[d + 1] = it.palette[s + 1]; B[d + 2] = it.palette[s + 2]; B[d + 3] = it.palette[s + 3];
          B[d + 4] = it.palette[s + 4]; B[d + 5] = it.palette[s + 5]; B[d + 6] = 0; B[d + 7] = 0;
        }
        gl.uniform4fv(u.uBones, B, 0, k * 8);
        gl.uniform1i(u.uSkin, 1);
      } else gl.uniform1i(u.uSkin, 0);
      gl.uniform1f(u.uAlpha, Math.max(0, Math.min(1, it.opacity)) * (o.alpha === undefined ? 1 : o.alpha));
      // Amplitude exprimée en pixels du cadre → convertie en texels selon l'échelle monde de l'élément.
      gl.uniform1f(u.uBoilAmp, it.boilSeed ? (o.boilAmp || 0) / Math.max(0.05, Math.hypot(it.model[0], it.model[1])) : 0);
      gl.uniform1f(u.uBoilSeed, it.boilSeed || 0);
      const lod = o.dof && o.dof.enabled ? Math.min(5, Math.abs(it.z - cam.focus) * o.dof.strength * 1.2) : 0;
      gl.uniform1f(u.uLod, lod);
      gl.bindVertexArray(mesh.vao);
      gl.drawElements(gl.TRIANGLES, mesh.count, mesh.type, 0);
    }
    gl.bindVertexArray(null);
  }

  /* ─────────────── Rendu d'export super-échantillonné ─────────────── */

  _fbo(level, w, h) {
    const gl = this.gl;
    let f = this.fbos[level];
    if (f && f.w === w && f.h === h) return f;
    if (f) { gl.deleteFramebuffer(f.fb); gl.deleteRenderbuffer(f.rb); }
    const fb = gl.createFramebuffer(), rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('FBO incomplet');
    f = { fb, rb, w, h };
    this.fbos[level] = f;
    return f;
  }

  /**
   * Rend une image d'export dans le tampon par défaut (taille w×h) avec super-échantillonnage ss ∈ {1,2,4}.
   * @param {(w:number,h:number)=>void} draw dessine dans la cible courante (viewport déjà réglé)
   */
  renderSupersampled(w, h, ss, draw) {
    const gl = this.gl;
    this.resize(w, h);
    const levels = ss >= 4 ? 2 : ss >= 2 ? 1 : 0;
    if (!levels) {
      this._target = null; this._targetH = h;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      draw(w, h);
      return;
    }
    const sizes = [];
    for (let l = levels; l >= 1; l--) sizes.push([w << l, h << l]);
    const chain = sizes.map(([sw, sh], i) => this._fbo(i, sw, sh));
    this._target = chain[0].fb; this._targetH = sizes[0][1];
    gl.bindFramebuffer(gl.FRAMEBUFFER, chain[0].fb);
    gl.viewport(0, 0, sizes[0][0], sizes[0][1]);
    draw(sizes[0][0], sizes[0][1]);
    for (let i = 0; i < chain.length; i++) {
      const src = chain[i], dst = chain[i + 1];
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst ? dst.fb : null);
      const dw = dst ? dst.w : w, dh = dst ? dst.h : h;
      gl.blitFramebuffer(0, 0, src.w, src.h, 0, 0, dw, dh, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    this._target = null; this._targetH = null;
  }

  /** Lit le tampon par défaut en RGBA non prémultiplié, lignes de haut en bas. */
  readPixels(w, h) {
    const gl = this.gl, buf = new Uint8Array(w * h * 4), out = new Uint8ClampedArray(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    const row = w * 4;
    for (let y = 0; y < h; y++) {
      const s = (h - 1 - y) * row, d = y * row;
      for (let x = 0; x < row; x += 4) {
        const a = buf[s + x + 3];
        if (a === 255 || a === 0) { out[d + x] = buf[s + x]; out[d + x + 1] = buf[s + x + 1]; out[d + x + 2] = buf[s + x + 2]; }
        else { const k = 255 / a; out[d + x] = buf[s + x] * k; out[d + x + 1] = buf[s + x + 1] * k; out[d + x + 2] = buf[s + x + 2] * k; }
        out[d + x + 3] = a;
      }
    }
    return out;
  }
}

const quadCache = new Map();
function quadMesh(w, h) {
  const k = `${w}x${h}`;
  if (!quadCache.has(k)) quadCache.set(k, { vertices: new Float32Array([0, 0, w, 0, w, h, 0, h]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]) });
  return quadCache.get(k);
}

/**
 * Matrice « pixels du cadre centrés (y bas) » → NDC pour un tampon vw×vh,
 * avec échelle k (pixels tampon par pixel cadre) et décalage (ox, oy) en pixels tampon.
 */
export function clipMatrix(vw, vh, k, ox = 0, oy = 0) {
  return [2 * k / vw, 0, 0, -2 * k / vh, 2 * ox / vw, -2 * oy / vh];
}
