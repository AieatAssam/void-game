// The planet as a drawable: bake driver (workers, with a chunked main-thread fallback), the cube-sphere globe, `planetMaterial`
// (land / ocean / lighting / night lights / clouds / aerial haze / wound / hole caps), the atmosphere shell, stars and the Moon.
// Everything lives in PLANET space with a unit-radius globe (mesh.scale = R metres). The group is what a game places and rotates:
//   globe.group.quaternion.copy(holeQ).invert(); globe.group.position.set(0, -(R + h0), 0);   (invert() mutates: copy first)
// Lighting, haze and glint are computed in planet space from `uSun` (planet space) and `uCam` (the camera in planet units),
// both refreshed by globe.update(camera), so a rotated group is automatically right.
import * as THREE from 'three/webgpu';
import { waterDetail } from './pbr.js';
import {
  Fn, vec2, vec3, vec4, float, int, uniform, texture, texture3D, attribute, positionGeometry, positionLocal, normalize, dot, cross, length, sqrt, exp,
  pow, max, min, abs, atan, acos, cos, mix, smoothstep, clamp, select, step, sin, mx_noise_float, mx_noise_vec3,
  mx_fractal_noise_float, mx_worley_noise_float, mx_cell_noise_vec3, instancedBufferAttribute, uv, cameraPosition,
  floor, fract, If, Loop, Discard, positionWorld, dFdx, dFdy, fwidth, sign, log2, uniformArray,
} from 'three/tsl';
import { makePlanet, bakeRows, faceDir, dirFace, R, SQ_MIN, SQ_STEP, decodeHeight } from './planetgen.js';
import { MAX_HOLES } from './hole.js';
import { bakeGroundTextures, FIELD_TILE, CANOPY_TILE, URBAN_TILE, RELIEF_TILE, RELIEF_GMAX, NOISE_TILE } from './groundtex.js';

export { R, faceST, sampleFace, sstep, srgb, heightOf }; // (planetmap.js reuses the face sampling and palette helpers)
const PI = Math.PI;
const DBG = typeof location !== 'undefined' ? +(new URLSearchParams(location.search).get('dbg') || 0) : 0; // dev: ?dbg=1 albedo, 2 normal, 3 terrain occlusion / shadow, 4 sun term, 5 pxM
const OFF = new Set((typeof location !== 'undefined' && new URLSearchParams(location.search).get('off')?.split(',')) || []); // dev: ?off=ground,atmo,cloud,wound,wave,fine to price each part
const WATER_SKY_REFLECTION = typeof location !== 'undefined' && new URLSearchParams(location.search).has('waterSkyReflection');

// ---------------------------------------------------------------- bake
const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * Bake the `surf` (6 x N x N RGBA8) and `night` (6 x N x N RG8) arrays for a seed. Workers first (faces split across up to 3),
 * the main thread in ~8 ms chunks if Worker is unavailable or errors. Returns { surf, night, N, ms, mode }.
 */
export async function bakePlanet(seed, N = 512, { workers = true } = {}) {
  const t0 = performance.now(), faceLen = N * N;
  const surf = new Uint8Array(6 * faceLen * 4), night = new Uint8Array(6 * faceLen * 2);
  const done = (mode) => { const ms = performance.now() - t0; window.__planetBakeMs = ms; console.info(`planet bake: ${ms.toFixed(0)} ms (${mode})`); return { surf, night, N, ms, mode }; };
  if (workers && typeof Worker !== 'undefined') {
    try {
      const nw = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));
      const ws = [], got = new Set();
      await new Promise((resolve, reject) => {
        for (let w = 0; w < nw; w++) {
          const wk = new Worker(new URL('./planet.worker.js', import.meta.url), { type: 'module' });
          ws.push(wk);
          wk.onerror = (e) => reject(new Error(e.message || 'planet worker failed'));
          wk.onmessage = (ev) => {
            const { face, surf: s, night: n } = ev.data;
            surf.set(new Uint8Array(s), face * faceLen * 4);
            night.set(new Uint8Array(n), face * faceLen * 2);
            got.add(face);
            if (got.size === 6) resolve();
          };
          wk.postMessage({ seed, N, faces: [0, 1, 2, 3, 4, 5].filter((f) => f % nw === w) });
        }
      }).finally(() => ws.forEach((w) => w.terminate()));
      return done(`${nw} workers`);
    } catch (e) { console.warn('planet worker unavailable, baking on the main thread', e); }
  }
  const P = makePlanet(seed);
  for (let f = 0; f < 6; f++) {
    const s = new Uint8Array(faceLen * 4), n = new Uint8Array(faceLen * 2);
    for (let j = 0; j < N;) { // chunks of rows, ~8 ms each
      const t = performance.now();
      while (j < N && performance.now() - t < 8) { bakeRows(P, f, N, j, j + 4, s, n); j += 4; }
      await tick();
    }
    surf.set(s, f * faceLen * 4); night.set(n, f * faceLen * 2);
  }
  return done('main thread');
}

const dataArray = (data, N, depth, format, filter = THREE.LinearFilter) => {
  const t = new THREE.DataArrayTexture(data, N, N, depth);
  t.format = format; t.type = THREE.UnsignedByteType;
  t.minFilter = t.magFilter = filter;
  t.generateMipmaps = false; t.unpackAlignment = 1; t.needsUpdate = true;
  return t;
};

// ---------------------------------------------------------------- geometry
/** 6 x n x n quads, unit radius, tan-warped; `aH` = height (m, ocean 0) for the vertex displacement. */
export function cubeSphere(n, surf, N) {
  const v1 = n + 1, count = 6 * v1 * v1, pos = new Float32Array(count * 3), aH = new Float32Array(count), idx = new Uint32Array(6 * n * n * 6);
  const d = { x: 0, y: 0, z: 0 };
  const hAt = (f, s, t) => { // bilinear height from the bake (texel centres lie on the face edge)
    const x = (s * 0.5 + 0.5) * (N - 1), y = (t * 0.5 + 0.5) * (N - 1), x0 = Math.min(N - 2, Math.floor(x)), y0 = Math.min(N - 2, Math.floor(y)), fx = x - x0, fy = y - y0;
    const g = (i, j) => surf[((f * N + j) * N + i) * 4];
    const b = g(x0, y0) * (1 - fx) * (1 - fy) + g(x0 + 1, y0) * fx * (1 - fy) + g(x0, y0 + 1) * (1 - fx) * fy + g(x0 + 1, y0 + 1) * fx * fy;
    return Math.max(0, decodeHeight(b));
  };
  let k = 0, ii = 0;
  for (let f = 0; f < 6; f++) {
    const base = k;
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++, k++) {
      const s = (i / n) * 2 - 1, t = (j / n) * 2 - 1;
      faceDir(f, s, t, d);
      pos[k * 3] = d.x; pos[k * 3 + 1] = d.y; pos[k * 3 + 2] = d.z;
      aH[k] = surf ? hAt(f, s, t) : 0;
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = base + j * v1 + i, b = a + 1, c = a + v1, e = c + 1; // CCW seen from outside (right x up = fwd on every face)
      idx[ii++] = a; idx[ii++] = b; idx[ii++] = c; idx[ii++] = b; idx[ii++] = e; idx[ii++] = c;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aH', new THREE.BufferAttribute(aH, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.01);
  return g;
}

// ---------------------------------------------------------------- shader pieces
const srgb = (r, g, b) => vec3(r, g, b).pow(2.2); // palette authored in sRGB
// smoothstep that also accepts reversed numeric edges (WGSL leaves smoothstep(a, b, x) with a >= b undefined)
const sstep = (a, b, x) => (typeof a === 'number' && typeof b === 'number' && a > b ? float(1).sub(smoothstep(b, a, x)) : smoothstep(a, b, x));
const heightOf = (s) => { const x = s.mul(255 * SQ_STEP).sub(SQ_MIN); return x.mul(abs(x)); }; // (the decodeHeight of planetgen.js)

/** Direction -> (s, t, face) of the tan-warped cube (the same mapping as planetgen.faceDir/dirFace). */
const faceST = Fn(([d]) => {
  const a = d.abs();
  const isX = a.x.greaterThanEqual(a.y).and(a.x.greaterThanEqual(a.z));
  const isY = isX.not().and(a.y.greaterThanEqual(a.z));
  const m = select(isX, a.x, select(isY, a.y, a.z));
  const sv = select(isX, d.x, select(isY, d.y, d.z));
  const pos = sv.greaterThanEqual(0);
  const sg = select(pos, float(1), float(-1));
  const u = select(isX, sg.negate().mul(d.z), select(isY, d.x, sg.mul(d.x))).div(m);
  const v = select(isX, d.y, select(isY, sg.negate().mul(d.z), d.y)).div(m);
  const face = select(isX, float(0), select(isY, float(2), float(4))).add(select(pos, float(0), float(1)));
  return vec3(atan(u).mul(4 / PI), atan(v).mul(4 / PI), face);
});
const uvOf = (st, N) => st.xy.mul(0.5).add(0.5).mul((N - 1) / N).add(0.5 / N);
const sampleFace = (tex, N, d) => { const f = faceST(d).toVar(); return texture(tex, uvOf(f, N)).depth(int(f.z)); };
const sampleFaceLevel0 = (tex, N, d) => { const f = faceST(d).toVar(); return texture(tex, uvOf(f, N)).level(0).depth(int(f.z)); };
/** One channel (r) of a face texture reconstructed with a cubic B-spline (four bilinear taps): C2-smooth, so a threshold on it is a round contour, not the texel stairs of a bilinear field. */
const sampleFaceCubic = (tex, N, d) => {
  const f = faceST(d).toVar(), t = uvOf(f, N).mul(N).sub(0.5), i = floor(t), fr = t.sub(i), fr2 = fr.mul(fr), fr3 = fr2.mul(fr), fz = int(f.z);
  const w0 = float(1).sub(fr).pow(3).div(6), w1 = fr3.mul(3).sub(fr2.mul(6)).add(4).div(6), w2 = fr3.mul(-3).add(fr2.mul(3)).add(fr.mul(3)).add(1).div(6), w3 = fr3.div(6);
  const g0 = w0.add(w1), g1 = w2.add(w3), h0 = i.sub(1).add(w1.div(g0)).add(0.5).div(N), h1 = i.add(1).add(w3.div(g1)).add(0.5).div(N);
  const s = (u, v) => texture(tex, vec2(u, v)).level(0).depth(fz).r; // (explicit lod: this runs inside a per-pixel branch, where implicit derivatives are undefined)
  return g0.y.mul(g0.x.mul(s(h0.x, h0.y)).add(g1.x.mul(s(h1.x, h0.y)))).add(g1.y.mul(g0.x.mul(s(h0.x, h1.y)).add(g1.x.mul(s(h1.x, h1.y)))));
};

// atmosphere constants (unit = planet radius; the shell is exaggerated: 2.5% of R, scale heights ~40 / 14 km)
const RA = 1.03, HR = 0.0085, HM = 0.0026;
const BETA_R = [15, 32, 72], BETA_M = 9, SUN_I = 4;

/**
 * Single-scatter along a view ray through the shell: `n` samples, Rayleigh + Mie, with an analytic sun path per sample and a
 * horizon cut for the planet's shadow (soft terminator in the haze). Returns vec4(in-scattered rgb, view transmittance).
 */
function atmosphere(ro, rd, tmax, L, n, k = float(1)) {
  const bR = vec3(...BETA_R).mul(k), bM = k.mul(BETA_M), b = dot(ro, rd), c = dot(ro, ro).sub(RA * RA), sq = sqrt(max(b.mul(b).sub(c), 0));
  const t0 = max(b.negate().sub(sq), 0).toVar(), t1 = min(b.negate().add(sq), tmax), len = max(t1.sub(t0), 0), dt = len.div(n);
  let odR = float(0), odM = float(0), sumR = vec3(0), sumM = vec3(0);
  for (let i = 0; i < n; i++) {
    const p = ro.add(rd.mul(t0.add(dt.mul(i + 0.5)))), pl = length(p), h = max(pl.sub(1), 0);
    const dR = exp(h.div(-HR)).mul(dt), dM = exp(h.div(-HM)).mul(dt);
    odR = odR.add(dR); odM = odM.add(dM);
    const mu = dot(p.div(pl), L), horizon = sqrt(max(float(1).sub(float(1).div(pl.mul(pl))), 0)).negate();
    const vis = sstep(horizon.sub(0.07), horizon.add(0.14), mu); // planet shadow, soft
    const pf = float(1).div(max(mu.mul(0.9).add(0.2), 0.07)); // sun path ~ H / (mu + a bit)
    const lightT = exp(bR.mul(exp(h.div(-HR)).mul(HR)).add(exp(h.div(-HM)).mul(HM).mul(bM)).mul(pf).negate());
    const viewT = exp(bR.mul(odR).add(odM.mul(bM)).negate());
    sumR = sumR.add(viewT.mul(lightT).mul(dR).mul(vis));
    sumM = sumM.add(viewT.mul(lightT).mul(dM).mul(vis));
  }
  const cs = dot(rd, L), g = 0.78;
  const phR = cs.mul(cs).add(1).mul(0.0596831), phM = float(1 - g * g).div(pow(float(1 + g * g).sub(cs.mul(2 * g)), 1.5)).mul(0.0795775);
  const inS = sumR.mul(bR).mul(phR).add(sumM.mul(bM).mul(phM)).mul(SUN_I);
  const T = exp(bR.mul(odR).add(odM.mul(bM)).negate());
  return vec4(inS, T.y);
}

// ---------------------------------------------------------------- the material
/** Uniforms shared by the globe, the patch (and later the minimap globe). */
function planetUniforms() {
  const u = {
    uSun: uniform(new THREE.Vector3(0.8, 0.25, 0.55).normalize()), uCam: uniform(new THREE.Vector3(0, 0, 3)),
    uRelief: uniform(3), uDetail: uniform(1), uCloudRot: uniform(new THREE.Vector2(1, 0)), uBorders: uniform(0), uClouds: uniform(1),
    uHoles: Array.from({ length: MAX_HOLES }, () => uniform(new THREE.Vector4(0, 1, 0, 2))), uTime: uniform(0),
    uRivalK: Array.from({ length: 4 }, () => uniform(0)), // rival holes 1..4: 0 = smaller than the player (lilac rim), 1 = bigger (red)
    uHoleD: uniform(new THREE.Vector4(0, 1, 0, 0.001)), // the player's hole: dir.xyz, angular radius (clouds keep clear of it)
    uCut: uniform(0), // hole radius (m) of the flat cut in RENDER space (the hole sits at the origin); 0 = none (cap mode)
    uPatch: uniform(new THREE.Vector4(0, 1, 0, 2)), // the globe is discarded inside this disc (xyz anchor dir, w cos radius; w > 1 = off)
    uWoundG: uniform(3000), // metres a fully eaten bite-map texel sinks
    uWoundP: uniform(800), // metres a full fine-trail texel sinks (patch)
    uBiteWp: uniform(0), // how much of the bite map the patch shows (0 while the hole is far smaller than a texel)
    uAtmoH: uniform(0.35), // 0.35 at T1 .. 1: how much of the shell's outer glow is kept
    uSkyK: uniform(1), // (stars and the Milky Way: the ascension fades them in while the camera leaves the air)
    uAtmo: uniform(1), // scattering density x (the shell is exaggerated; the T1 camera sits in it: thinner there so the ground stays crisp)
    uShock: Array.from({ length: 4 }, () => uniform(new THREE.Vector4(0, 1, 0, 0))), // shock rings: dir.xyz, start angle (rad)
    uShockP: Array.from({ length: 4 }, () => uniform(new THREE.Vector4(-99, 0, 0, 0))), // start time (uTime), speed (rad/s), life (s), strength
    uRim: uniform(0), // the cap's rim band widens with the credit rate
    uBlast: Array.from({ length: 2 }, () => uniform(new THREE.Vector4(0, 1, 0, 0.01))), // the warm light of a blast over the land: dir.xyz, radius (rad)
    uBlastP: Array.from({ length: 2 }, () => uniform(new THREE.Vector4(0, 0, 0, 0))), // intensity (0 = off)
    // hit feedback (src/pain.js): the cap's rim dents toward the hit, ripples away from it, flares white-hot and cracks the ground; a wound lingers (ember glow, heartbeat)
    uPain: uniform(new THREE.Vector4(0, 0, 0, 0)), // unit tangent at the hole toward the cause (planet space), directional 0 / 1
    uPainP: uniform(new THREE.Vector4(9, 0, 0, 0)), // seconds since the hit, wound 0..1, impact 0..1 (decays), heartbeat pulse
    uPainQ: uniform(new THREE.Vector4(0, 0, 0, 0)), // cracks 0..1
    // threats (src/threat.js, docs/PHASE3.md §5): scars (a scorch + a racing ring: nuke / rod / swallow), telegraph zones (a danger ring + the swallow circle, fallout) and the bombers' strafe band
    uScar: Array.from({ length: 12 }, () => uniform(new THREE.Vector4(0, 1, 0, 0))), // dir.xyz, ring reach (rad)
    uScarP: Array.from({ length: 12 }, () => uniform(new THREE.Vector4(0, 0, 0, 0))), // start time (uTime), life (s; 0 = unused), ring speed (rad/s), kind (0 nuke, 1 rod, 2 swallow)
    uZone: Array.from({ length: 20 }, () => uniform(new THREE.Vector4(0, 1, 0, 0))), // dir.xyz, outer radius (rad)
    uZoneP: Array.from({ length: 20 }, () => uniform(new THREE.Vector4(0, 0, 0, 0))), // inner (swallow) radius (rad), alpha (0 = unused), lock progress (0 = tracking, then 0..1), kind (0 danger, 1 fallout, 2 ripe, 3 tsunami front (inner = band width), 4 laser spot (lock = heat), 5 ash)
    uScarN: uniform(0), uZoneN: uniform(0), // slots in use (1 + the highest live index), set every frame by PlanetGlobe.update()
    uStrafe: uniform(new THREE.Vector4(0, 1, 0, 0)), uStrafeA: uniform(new THREE.Vector4(1, 0, 0, 0)), uStrafeP: uniform(new THREE.Vector4(0, 0, 0, 0)), // great-circle band: normal.xyz + half width (rad); start dir.xyz + length (rad); alpha, head (0..1), lock
    uGcellA: uniform(1e4), uGfr: uniform(0), uGroundK: uniform(1), uGroundM: uniform(1), // (K: parcels, hedges, rows, street grids, lakes, rivers = the close ground; M: relief, woods, settlements = the km-scale ground that a landmass keeps)
    // close-ground pattern scale: cells per face unit, octave blend, strength
    uPx: uniform(0.0005), // metres per pixel per metre of view distance
    // the finale (src/finale.js): fault lines glowing on the shards, the sea peeling off from the hole outward, clouds, the sun's disc in the sky
    uFault: uniform(0), uPeel: uniform(new THREE.Vector4(0, 1, 0, -1)), // (peel: unit direction of the hole in planet space, the angle (rad) within which the sea is gone; w < 0 = off)
    uSunK: uniform(1),
  };
  // The shader loops over the threat slots at run time (src/threat.js still writes u.uScar[i] etc.: the arrays share their
  // Vector4s). Unrolled, the 12 scar and 20 zone bodies were most of the planet's fragment shader: with ?off=threat a
  // SwiftShader planet frame went from ~3.4 s to 0.3 s, and a bigger shader means fewer pixels in flight on a phone GPU.
  const arr = (list) => uniformArray(list.map((q) => q.value), 'vec4');
  u.aScar = arr(u.uScar); u.aScarP = arr(u.uScarP); u.aZone = arr(u.uZone); u.aZoneP = arr(u.uZoneP);
  return u;
}

// ---------------------------------------------------------------- the ground (patch): baked patterns, scanned layers, relief
const rot2 = (p, a) => vec2(p.x.mul(Math.cos(a)).sub(p.y.mul(Math.sin(a))), p.x.mul(Math.sin(a)).add(p.y.mul(Math.cos(a))));
const fadeTo = (lam, px) => float(1).sub(smoothstep(lam * 0.1, lam * 0.42, px)); // a feature of period lam (m) goes when the pixel (m) outgrows it
// A small repeating volume for decorative detail only. One hardware-filtered
// read replaces eight hashes and interpolations per octave. Climate, coastlines,
// bite contours and displacement still use the original continuous fields.
function detailVolume() {
  const data = new Uint8Array(32 ** 3);
  let seed = 421;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const tex = new THREE.Data3DTexture(data, 32, 32, 32);
  tex.format = THREE.RedFormat;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Gradient noise baked once: 16 cells a side, 4 samples a cell, repeating. mx_noise_float costs eight integer hashes and
 * gradients per call and the planet asked for 7 to 15 a pixel; this answers the same soft question in one filtered read.
 * Same gradients and range as mx_noise_float. Not for hairlines (rivers, torn edges): those keep the exact noise.
 */
function noiseVolume() {
  const C = 16, K = 4, n = C * K, data = new Uint16Array(n ** 3), perm = new Uint8Array(512);
  for (let i = 0; i < 256; i++) perm[i] = i;
  let seed = 977;
  for (let i = 255; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 4294967296) * (i + 1)), t = perm[i];
    perm[i] = perm[j]; perm[j] = t;
  }
  perm.copyWithin(256, 0, 256);
  const grad = (h, x, y, z) => { const a = h < 8 ? x : y, b = h < 4 ? y : h === 12 || h === 14 ? x : z; return (h & 1 ? -a : a) + (h & 2 ? -b : b); };
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  // the eight corner weights are the same in every cell: work them out once, then a cell is eight hashes and plain sums (a tenth of the time)
  const G = new Float64Array(48), S = K ** 3, W = new Float64Array(S * 32), c = new Float64Array(24);
  for (let h = 0; h < 16; h++) { G[h * 3] = grad(h, 1, 0, 0); G[h * 3 + 1] = grad(h, 0, 1, 0); G[h * 3 + 2] = grad(h, 0, 0, 1); }
  for (let s = 0, o = 0; s < S; s++) {
    const x = (s % K) / K, y = (((s / K) | 0) % K) / K, z = ((s / (K * K)) | 0) / K, u = fade(x), v = fade(y), w = fade(z);
    for (let q = 0; q < 8; q++) {
      const dx = q & 1, dy = (q >> 1) & 1, dz = q >> 2;
      W[o++] = x - dx; W[o++] = y - dy; W[o++] = z - dz; W[o++] = 0.982 * (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w);
    }
  }
  for (let Z = 0; Z < C; Z++) for (let Y = 0; Y < C; Y++) for (let X = 0; X < C; X++) {
    for (let q = 0; q < 8; q++) {
      const h = perm[perm[perm[(X + (q & 1)) % C] + ((Y + ((q >> 1) & 1)) % C)] + ((Z + (q >> 2)) % C)] & 15;
      c[q * 3] = G[h * 3]; c[q * 3 + 1] = G[h * 3 + 1]; c[q * 3 + 2] = G[h * 3 + 2];
    }
    for (let s = 0, o = 0; s < S; s++) {
      let sum = 0;
      for (let q = 0; q < 24; q += 3, o += 4) sum += (c[q] * W[o] + c[q + 1] * W[o + 1] + c[q + 2] * W[o + 2]) * W[o + 3];
      data[((Z * K + ((s / (K * K)) | 0)) * n + Y * K + (((s / K) | 0) % K)) * n + X * K + (s % K)] = THREE.DataUtils.toHalfFloat(sum);
    }
  }
  const tex = new THREE.Data3DTexture(data, n, n, n);
  tex.format = THREE.RedFormat;
  tex.type = THREE.HalfFloatType;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const MID_HI = [60e3, 22e3, 8e3, 2.8e3], MID_LO = [22e3, 8e3]; // wavelengths (m) of the mid-scale terrain octaves (high / low tier: the low tier keeps the two that read)
const luma = (c) => dot(c, vec3(0.3, 0.55, 0.15));

/**
 * planetMaterial({ surf, night, bite, trail, gt, N, B, quality, patch, u }) -> NodeMaterial with .userData.u (uniforms).
 * patch = false: the globe (positionGeometry = unit direction, `aH` = height). patch = true: the local detail patch: positions are
 * relative to the patch anchor (float precision), `aDir` the unit direction, `aH` the real signed height, `aHm` the height used to
 * morph the rim into the globe, `aG` the slope vector, `aS` (terrain occlusion, sun shadow), `aUV` the trail-map coordinates.
 * Uniforms: uSun (planet space), uCam (camera in planet units), uRelief (E), uDetail, uCloudRot, uBorders, uHoles[i] (vec4: dir.xyz,
 * cos(angle); w > 1 = empty), uCut (flat hole cut, metres, render space), uPatch (globe discard disc), uWoundG/uWoundP (wound depth, m).
 * `gt` = groundtex.js.
 */
// quaternion helpers for the shards (vec4 xyzw): rotate v by q, and by q^-1
const qRot = (q, v) => v.add(cross(q.xyz, cross(q.xyz, v).add(v.mul(q.w))).mul(2));
const qInv = (q, v) => qRot(vec4(q.xyz.negate(), q.w), v);
/**
 * One shard's transform of a rest position p (planet units, the globe's mesh scale = R): spin about its rest centroid X.xyz, stretch along the axis V.xyz by S = A.w
 * (the other two axes shrink by 1/sqrt(S): volume kept: the tidal spaghettification), scale V.w, then move to A.xyz. Q = the spin quaternion.
 */
export function xformWith(p, A, Q, V, X) {
  const rel = qRot(Q, p.sub(X.xyz)), along = dot(rel, V.xyz), S = max(A.w, 1);
  const out = rel.add(V.xyz.mul(along.mul(S.sub(1)))).sub(rel.sub(V.xyz.mul(along)).mul(float(1).sub(float(1).div(sqrt(S)))));
  return A.xyz.add(out.mul(V.w));
}
export const shardXform = (p, SU, idx) => xformWith(p, SU.A.element(idx), SU.Q.element(idx), SU.V.element(idx), SU.X.element(idx));
export { qRot, qInv };

export function planetMaterial({ surf, night, bite, trail = null, gt = null, N = 512, B = 1024, quality = 'high', patch = false, u = planetUniforms(), shard = null }) {
  const volume = u.detailVolume ??= detailVolume();
  const detail = (p) => texture3D(volume, p.mul(1 / 32)).level(0).r.sub(0.5).mul(1.65);
  const grain = (p) => detail(p).add(detail(p.yzx.mul(2.13).add(7.7)).mul(0.5)).add(detail(p.zxy.mul(4.43).add(13.2)).mul(0.25));
  const noiseTex = u.noiseVolume ??= noiseVolume();
  // (turned off the lattice axes, so the repeat never lines up with the cube faces or the poles)
  const soft = (p) => OFF.has('softnoise') ? mx_noise_float(p)
    : texture3D(noiseTex, vec3(dot(p, vec3(0.36, 0.48, -0.8)), dot(p, vec3(-0.8, 0.6, 0)), dot(p, vec3(0.48, 0.64, 0.6))).add(0.125).div(16)).level(0).r;
  const softFractal = (p, octaves, lacunarity) => { let sum = soft(p); for (let i = 1; i < octaves; i++) sum = sum.add(soft(p.mul(lacunarity ** i).add(vec3(i * 5.3, i * 2.9, i * 7.1))).mul(0.5 ** i)); return sum; };
  const low = quality === 'low', cheap = quality !== 'high'; // (medium and low: fewer taps. The high tier is the discrete-GPU look)
  const aSh = shard ? attribute('aSh', 'float') : null, shIdx = shard ? int(aSh.add(0.5)) : null; // (the finale's shards: one id per triangle)
  const shQ = shard ? shard.Q.element(shIdx) : null;
  const mat = new THREE.MeshBasicNodeMaterial({ fog: false });
  const aH = attribute('aH', 'float');
  const dirV = patch ? attribute('aDir', 'vec3') : positionGeometry; // (a varying: a vertex-stage value in the colour graph)
  // ---- vertex: relief (E live) and the wound sink
  const remV = sampleFace(bite, B, normalize(dirV)).r;
  const landV = sstep(-4, 25, aH);
  if (patch) {
    const aHm = attribute('aHm', 'float'), aUV = attribute('aUV', 'vec2');
    const trV = texture(trail, aUV).r;
    const holeK = smoothstep(0.85, 1.7, acos(clamp(dot(normalize(dirV), u.uHoleD.xyz), -1, 1)).div(u.uHoleD.w)); // (the ground stays up under the cap: the shader paints the shaft on it, and a sunk, jagged floor under it would tear the cap's outline)
    const sink = max(trV.mul(u.uWoundP), float(1).sub(remV).mul(u.uWoundG).mul(u.uBiteWp)).mul(landV).mul(holeK);
    mat.positionNode = positionGeometry.add(dirV.mul(u.uRelief.sub(1).mul(aHm).sub(sink)));
    mat.polygonOffset = true; mat.polygonOffsetFactor = -2; mat.polygonOffsetUnits = -2;
  } else {
    const holeK = smoothstep(0.85, 1.7, acos(clamp(dot(normalize(dirV), u.uHoleD.xyz), -1, 1)).div(u.uHoleD.w));
    const sink = float(1).sub(remV).mul(u.uWoundG).mul(landV).mul(holeK);
    const rest = positionGeometry.mul(float(1).add(max(aH, 0).mul(u.uRelief).sub(sink).div(R)));
    mat.positionNode = shard ? shardXform(rest, shard, shIdx) : rest;
  }
  mat.userData.u = u;

  mat.colorNode = Fn(() => {
    const dir = normalize(dirV).toVar();
    // the flat cut under the hole (r < 110 km): the hole sits at the render origin
    If(positionWorld.xz.length().lessThan(u.uCut), () => { Discard(); });
    if (!patch) If(dot(dir, u.uPatch.xyz).greaterThan(u.uPatch.w), () => { Discard(); }); // the patch draws this part
    const L = shard ? qInv(shQ, u.uSun).toVar() : u.uSun; // (a shard turns: the sun and the camera are rotated into its own frame, so the lighting follows it)
    const ro = u.uCam;
    const P = patch ? dir.mul(float(1).add(max(aH, 0).mul(u.uRelief).div(R))) : positionLocal;
    const toCam = ro.sub(P), dist = length(toCam).toVar(), V = (shard ? qInv(shQ, toCam.div(dist)) : toCam.div(dist)).toVar();
    // ---- the bake
    const S = sampleFace(surf, N, dir).toVar();
    const st = faceST(dir).toVar();
    const nRaw = sampleFace(night, N, dir).toVar(); // (R lights = habitability x population; G clouds)
    const pxM = dist.mul(R).mul(u.uPx).toVar(); // metres per pixel here
    const wp = st.xy.mul(5.0e6).add(vec2(st.z.mul(113.7e3), st.z.mul(57.1e3))).toVar(); // surface metres on the cube face (continuous within a face, so detail never swims)
    const wpDx = dFdx(wp), wpDy = dFdy(wp); // hoist across land/sea branches; implicit derivatives inside them are undefined
    const GR = patch && !!gt && !OFF.has('ground'), PB = !cheap && !OFF.has('pbr');
    // ---- ground textures. Each group sits in a uniform branch (uGroundK / uGroundM), so a pixel does not fetch a pattern the tier has faded out.
    //      Derivatives stay defined: the branch is the same for every pixel. (?off=fields,canopy,urban,relief,noise,pbr prices one pattern)
    let fA, fB, fC, cA, cB, uB, rA, rB, nz, scA, scB, gwx, gwy, riverN, riverFw;
    if (GR) {
      const z4 = () => vec4(0.5, 0.5, 0.5, 0.5).toVar();
      fA = z4(); fB = z4(); fC = z4(); cA = z4(); cB = z4(); uB = z4(); rA = z4(); rB = z4(); nz = z4();
      if (PB) { scA = z4(); scB = z4(); }
      If(u.uGroundK.greaterThan(0.02), () => { // (parcels, streets, scans, the close river: gone by 14 km, so the whole planet game)
        if (!OFF.has('fields')) {
          fA.assign(texture(gt.fields, vec2(wp.x, wp.y.div(1.35)).div(FIELD_TILE)));
          fB.assign(texture(gt.fields, rot2(wp, 0.62).div(FIELD_TILE * 0.6).add(vec2(0.37, 0.11))));
        }
        if (!OFF.has('urban')) uB.assign(texture(gt.urban, wp.div(URBAN_TILE)));
        if (PB) { // (the scanned detail: rock normal + luminance at 260 m, grass luminance at 71 m)
          scA.assign(texture(gt.scan, wp.div(260)));
          scB.assign(texture(gt.scan, rot2(wp, 0.4).div(71)));
        }
      });
      If(u.uGroundM.greaterThan(0.02), () => { // (2 km parcels, canopy, relief, the noise tile: gone by 150 km)
        if (!OFF.has('fields')) fC.assign(texture(gt.fields, rot2(wp, 0.3).div(FIELD_TILE * 9).add(vec2(0.2, 0.7))));
        if (!OFF.has('canopy')) {
          cA.assign(texture(gt.canopy, wp.div(CANOPY_TILE)));
          if (!cheap) cB.assign(texture(gt.canopy, rot2(wp, 1.1).div(CANOPY_TILE * 2.7).add(vec2(0.31, 0.57))));
        }
        if (!OFF.has('relief')) {
          const rq = vec3(wp.div(7300), 2.1), rw = vec2(soft(rq), soft(rq.yzx.add(4.7))).mul(900), wq = wp.add(rw); // (a slow warp so the tile never reads as a pattern)
          rA.assign(texture(gt.relief, wq.div(RELIEF_TILE)));
          rB.assign(texture(gt.relief, rot2(wq, 0.9).div(RELIEF_TILE * 0.29).add(vec2(0.13, 0.41))));
        }
        if (!OFF.has('noise')) nz.assign(texture(gt.noise, wp.div(NOISE_TILE)));
      });
      // the tangent frame of the surface (screen-space, planet metres): gradients of the metre coordinates, for normal-mapped detail
      const dM = dir.mul(R), dpx = dFdx(dM), dpy = dFdy(dM);
      const r1 = cross(dpy, dir), r2 = cross(dir, dpx), det = dot(dpx, r1), kk = sign(det).div(max(abs(det), 1e-4));
      gwx = r1.mul(dFdx(wp.x)).add(r2.mul(dFdy(wp.x))).mul(kk).toVar();
      gwy = r1.mul(dFdx(wp.y)).add(r2.mul(dFdy(wp.y))).mul(kk).toVar();
      gwx.assign(gwx.mul(min(float(1), float(2).div(max(length(gwx), 1e-4))))); gwy.assign(gwy.mul(min(float(1), float(2).div(max(length(gwy), 1e-4))))); // (a face seam breaks the metre coordinates: no spikes)
      riverN = float(0).toVar(); riverFw = float(1).toVar();
      If(u.uGroundK.greaterThan(0.02), () => {
        const rw1 = mx_noise_float(dir.mul(38));
        riverN.assign(mx_noise_float(dir.mul(13).add(vec3(rw1, rw1.mul(0.7), rw1.mul(-0.8)).mul(0.5)))); // (a river is where this crosses zero: a line of fixed pixel width)
        riverFw.assign(max(fwidth(riverN), 1e-6));
      });
    }
    let e, nrm, slope;
    const dn = patch ? null : softFractal(dir.mul(80), 2, 2.3).mul(u.uDetail).toVar(); // fractal coasts and relief detail
    let aS = vec2(1, 1);
    if (patch) { // the real heights, interpolated; the slope vector from the CPU; terrain occlusion and sun shadow per vertex
      e = aH.toVar();
      const aG = attribute('aG', 'vec3');
      aS = attribute('aS', 'vec2');
      const shK = float(2.0).add(float(3.4).div(u.uRelief)); // (shading relief: the ground reads with gentle light; stronger while E is 1)
      nrm = normalize(dir.sub(aG.mul(u.uRelief).mul(shK))).toVar();
      slope = length(aG).mul(u.uRelief).toVar();
    } else {
      const e0 = heightOf(S.r);
      e = e0.add(dn.mul(mix(10, 110, sstep(-30, 60, e0)))).toVar();
      // relief normal from taps about one texel out (one on medium/low, two on high)
      const ax = select(abs(dir.y).lessThan(0.99), vec3(0, 1, 0), vec3(1, 0, 0));
      const t1 = normalize(cross(dir, ax)), del = 0.0042;
      const hh = (d2) => max(heightOf(sampleFace(surf, N, normalize(d2)).r), 0);
      const hc = max(e0, 0), g1 = hh(dir.add(t1.mul(del))).sub(hc).div(del);
      const k = u.uRelief.div(R).mul(2.0);
      if (cheap) {
        nrm = normalize(dir.sub(t1.mul(g1.mul(k)))).toVar();
        slope = abs(g1).mul(k.mul(0.5)).toVar();
      } else {
        const t2 = cross(dir, t1), g2 = hh(dir.add(t2.mul(del))).sub(hc).div(del);
        nrm = normalize(dir.sub(t1.mul(g1.mul(k))).sub(t2.mul(g2.mul(k)))).toVar();
        slope = length(vec2(g1, g2)).mul(k.mul(0.5)).toVar();
      }
    }
    const T0 = S.g, M = S.b;
    const nlGeo = dot(dir, L).toVar();
    const day = sstep(-0.2, 0.22, nlGeo).toVar(); // (shared by the sea, the land and the water on it: .toVar() so the first use inside a branch doesn't own it)
    // ---- light
    const warm = mix(vec3(1.0, 0.42, 0.16), vec3(1.0, 0.95, 0.88), sstep(0.0, 0.42, nlGeo));
    const sunLit = warm.mul(3.0).toVar(); // (sunlit white must stay under the bloom threshold, or snow veils the hole)
    const skyDay = sstep(-0.35, 0.45, nlGeo).toVar();
    const amb = vec3(0.17, 0.2, 0.26).mul(skyDay).add(vec3(0.011, 0.018, 0.038)).toVar(); // (night side: starlit, so the ground stays readable)
    const landMask = sstep(-0.5, 1.5, e).toVar();
    const nm = softFractal(dir.mul(34).add(vec3(3.1, 1.7, 5.2)), 3, 2).toVar();
    const near = sstep(2.2, 0.35, dist).toVar(); // fine detail only when close
    // ---- wound (bite map + the patch's fine trail): eaten land sinks; strata walls over a glowing mantle
    // one bilinear tap everywhere; the 4-tap cubic only on the partial texels, which is the contour that would otherwise stair-step
    const remLin = sampleFace(bite, B, dir).r.toVar(), rem = remLin.toVar();
    If(remLin.greaterThan(0.02).and(remLin.lessThan(0.98)), () => { rem.assign(sampleFaceCubic(bite, B, dir)); });
    const trF = patch ? texture(trail, attribute('aUV', 'vec2')).r : float(0);
    const wRaw = max(trF, float(1).sub(rem).mul(patch ? u.uBiteWp : float(1))).toVar();
    // torn edges (§12.5): the wound's ~10 km texel stairs are thresholded with a fractal, so they read as torn rock
    If(wRaw.greaterThan(0.004).and(wRaw.lessThan(0.996)), () => {
      // (the field is a cubic B-spline of the bite map, so its contour is already round; two noise scales crumble it: ~6 km lumps and ~1.4 km chips (gone when a pixel outgrows them))
      const tornN = mx_fractal_noise_float(dir.mul(1100), 2, 2.1, 0.5, 1).add(mx_noise_float(dir.mul(4600)).mul(0.5).mul(fadeTo(1400, pxM)));
      wRaw.assign(clamp(wRaw.add(tornN.mul(0.8).mul(wRaw).mul(float(1).sub(wRaw)).mul(4)), 0, 1));
    });
    const wound = wRaw.mul(landMask).toVar();
    // ---- clouds (drifting) and their shadow on the ground: only seen from a few hundred km up
    const cloud = float(0).toVar(), cn = float(0).toVar(), cloudRaw = float(0).toVar(), shadow = float(1).toVar();
    const dr = vec3(dir.x.mul(u.uCloudRot.x).add(dir.z.mul(u.uCloudRot.y)), dir.y, dir.z.mul(u.uCloudRot.x).sub(dir.x.mul(u.uCloudRot.y)));
    const hr = u.uHoleD.w.mul(R); // the hole's radius, m
    if (!OFF.has('cloud')) If(dist.greaterThan(0.0015), () => {
      cn.assign(detail(dr.mul(80)).mul(0.17).add(cheap ? float(0) : detail(dr.mul(230)).mul(0.12)).mul(u.uDetail));
      cloudRaw.assign(sampleFace(night, N, normalize(dr)).g);
      const clear = smoothstep(u.uHoleD.w.mul(3.5), u.uHoleD.w.mul(9), length(dir.sub(u.uHoleD.xyz))); // (no cloud skin up against the lens)
      cloud.assign(sstep(0.3, 0.68, cloudRaw.add(cn)).mul(u.uClouds).mul(sstep(0.0015, 0.02, dist)).mul(clear));
      if (!cheap) { // shadows: thicker cloud only, soft, light, and only on the high tier (where a cloud is a few pixels, not a stain on the sea of fields)
        const ds = normalize(dr.add(L.sub(dr.mul(dot(dr, L))).mul(0.006)));
        const thick = sstep(0.46, 0.92, sampleFace(night, N, ds).g.add(cn.mul(1.6)));
        shadow.assign(float(1).sub(thick.mul(0.3).mul(sstep(0, 0.3, nlGeo)).mul(sstep(0.0015, 0.02, dist)).mul(clear).mul(sstep(2500, 9000, hr))));
      }
    });
    const oceanCol = vec3(0).toVar(), landCol = vec3(0).toVar(), dbgV = vec3(0).toVar();
    const cnU = softFractal(dir.mul(210), cheap ? 1 : 2, 2.1).mul(0.5).add(0.5).toVar(), cityD = nRaw.r.mul(cnU).mul(1.2).toVar(); // (a city is where the population density meets a ~30 km blotch of noise: discrete towns on a dense plain)
    const urbV = patch ? sstep(0.74, 0.9, cityD) : float(0);
    // the water's lighting: sun glint, Fresnel to the sky, a body colour and a little diffuse
    const shadeWater = (oc, on, iceO, nrmL) => {
      const Hh = normalize(L.add(V)), nh = max(dot(on, Hh), 0), nv = max(dot(on, V), 0);
      const fres = float(0.02).add(pow(max(float(1).sub(nv), 0), 5).mul(0.98));
      const glint = pow(nh, 2200).mul(10).add(pow(nh, 260).mul(0.3)).mul(fres).mul(step(0, nlGeo)).mul(sstep(0, 0.05, dot(on, L)));
      const diffO = max(dot(on, L), 0).mul(0.9).add(0.05);
      let skyRef = vec3(0.16, 0.3, 0.6).mul(sstep(-0.3, 0.5, nlGeo).mul(0.9).add(0.04));
      if (WATER_SKY_REFLECTION) {
        const R = on.mul(dot(on, V).mul(2)).sub(V), elev = clamp(dot(R, dir), 0, 1);
        const sunward = pow(max(dot(R, L), 0), 5);
        skyRef = mix(vec3(0.72, 0.78, 0.86), vec3(0.14, 0.36, 0.72), elev).add(vec3(1, 0.58, 0.32).mul(sunward).mul(0.12)).mul(skyDay).mul(float(1).sub(iceO));
      }
      return oc.mul(sunLit.mul(diffO).mul(day).mul(nrmL).add(amb)).add(skyRef.mul(fres).mul(1.1)).add(sunLit.mul(glint).mul(float(1).sub(iceO).mul(0.55)).mul(nrmL));
    };
    // ---- the sea
    If(landMask.lessThan(0.999), () => {
      const depth = max(e.negate(), 0);
      const iceO = sstep(0.16, 0.07, T0.add(nm.mul(0.05)));
      // a seabed seen through the water: sand in the shallows, then the water's own colour by depth
      const seabed = srgb(0.55, 0.5, 0.38).mul(float(0.85).add(nm.mul(0.3)));
      let wcol = mix(srgb(0.1, 0.36, 0.4), srgb(0.04, 0.25, 0.4), sstep(5, 130, depth));
      wcol = mix(wcol, srgb(0.02, 0.17, 0.36), sstep(80, 1200, depth));
      wcol = mix(wcol, srgb(0.008, 0.09, 0.25), sstep(900, 3000, depth));
      wcol = mix(wcol, srgb(0.003, 0.04, 0.15), sstep(2600, 4600, depth));
      wcol = wcol.mul(float(1).add(nm.mul(0.3)).add(detail(vec3(wp.div(1700), 4.1)).mul(0.22).mul(fadeTo(6000, pxM)))); // broad tint variation
      const seen = exp(depth.negate().div(4.5)).mul(0.7); // how much of the seabed shows through
      let oc = mix(wcol, seabed.mul(wcol.mul(1.6).add(0.12)), seen);
      oc = mix(oc, srgb(0.84, 0.92, 0.98).mul(float(0.92).add(nm.mul(0.14))), iceO); // sea ice
      // Tiled, mip-filtered directional wave normals stay coherent in the low tier without procedural noise stacks.
      const waterUV = wp.div(72).add(vec2(u.uTime.mul(0.012), u.uTime.mul(-0.008)));
      const waterN = texture(waterDetail, waterUV).grad(wpDx.div(72), wpDy.div(72));
      const waterAxis = select(abs(dir.y).lessThan(0.98), vec3(0, 1, 0), vec3(1, 0, 0));
      const waterT = normalize(cross(dir, waterAxis)), waterB = cross(dir, waterT);
      const waterNz = max(waterN.b.mul(2).sub(1), 0.4);
      let waterSlopeX = waterN.r.mul(2).sub(1).div(waterNz), waterSlopeY = waterN.g.mul(2).sub(1).div(waterNz);
      if (!low) {
        const waterNFUV = wp.div(24).add(vec2(u.uTime.mul(-0.026), u.uTime.mul(0.019)));
        const waterNF = texture(waterDetail, waterNFUV).grad(wpDx.div(24), wpDy.div(24));
        const waterNzF = max(waterNF.b.mul(2).sub(1), 0.4);
        waterSlopeX = waterSlopeX.add(waterNF.r.mul(2).sub(1).div(waterNzF).mul(0.35));
        waterSlopeY = waterSlopeY.add(waterNF.g.mul(2).sub(1).div(waterNzF).mul(0.35));
      }
      const on = OFF.has('wave') ? dir : normalize(dir.sub(waterT.mul(waterSlopeX)).sub(waterB.mul(waterSlopeY)));
      oc = mix(oc, srgb(0.36, 0.74, 0.66), sstep(26, 0, depth).mul(0.3).mul(float(1).sub(iceO))); // shallows near a coast: lighter
      // Sparse asset-baked crests become foam only in the shallow coastal band.
      const foamMask = waterN.a;
      const foam = sstep(12, 0.8, depth).mul(foamMask).mul(fadeTo(34, pxM).mul(0.7).add(0.3)).mul(float(1).sub(iceO));
      oc = mix(oc, vec3(0.88, 0.95, 0.98), foam.mul(0.8));
      // a torn coast (§12.5): where eaten land borders the sea (the sea texel's land neighbours are gone), a white surf band laps the new cliff, brightest as it is torn
      const nb = float(1).toVar();
      If(depth.lessThan(80), () => {
        const ax = select(abs(dir.y).lessThan(0.99), vec3(0, 1, 0), vec3(1, 0, 0)), t1 = normalize(cross(dir, ax)), t2 = cross(dir, t1), del = 0.0032;
        const rr = (d2) => sampleFaceLevel0(bite, B, normalize(d2)).r;
        const dg = del * 0.7071;
        nb.assign(min(min(min(rr(dir.add(t1.mul(del))), rr(dir.sub(t1.mul(del)))), min(rr(dir.add(t2.mul(del))), rr(dir.sub(t2.mul(del))))),
          min(min(rr(dir.add(t1.add(t2).mul(dg))), rr(dir.sub(t1.add(t2).mul(dg)))), min(rr(dir.add(t1.sub(t2).mul(dg))), rr(dir.sub(t1.sub(t2).mul(dg)))))));
      });
      const torn = sstep(0.92, 0.25, nb).mul(float(1).sub(iceO)), lapT = sin(depth.mul(0.12).sub(u.uTime.mul(2.6)).add(nm.mul(5))).mul(0.5).add(0.5);
      oc = mix(oc, vec3(0.92, 0.97, 1.0), torn.mul(lapT.mul(0.45).add(0.5)).mul(0.85));
      oceanCol.assign(shadeWater(oc, on, iceO, float(1)));
    });
    // ---- the finale: the sea peels off the shards from the hole outward (a ragged front, wet foam on it), leaving dark wet basalt
    if (shard) If(landMask.lessThan(0.999).and(u.uPeel.w.greaterThan(-0.5)), () => { // (only the sea, only while it peels: two noise calls)
      const thP = acos(clamp(dot(dir, u.uPeel.xyz), -1, 1)), wob = mx_noise_float(dir.mul(7).add(vec3(2.3, 1.1, 4.7))).mul(0.2).add(mx_noise_float(dir.mul(31)).mul(0.05)), fr = u.uPeel.w;
      const dry = float(1).sub(smoothstep(fr.sub(0.04), fr.add(0.04), thP.add(wob))).mul(float(1).sub(landMask)), front = exp(pow(thP.add(wob).sub(fr).div(0.055), 2).negate()).mul(float(1).sub(landMask));
      const bed = srgb(0.06, 0.052, 0.05).mul(sunLit.mul(max(dot(dir, L), 0).mul(0.7).add(0.08)).mul(day).add(amb)).add(vec3(0.5, 0.2, 0.08).mul(mx_noise_float(dir.mul(120)).mul(0.5).add(0.5).pow(6)).mul(0.5));
      oceanCol.assign(mix(oceanCol, bed, dry));
      oceanCol.addAssign(vec3(0.55, 0.85, 1.0).mul(front).mul(1.6));
    });
    // ---- the land: climate (T, M) + altitude + slope, then the close ground, then the wound
    If(landMask.greaterThan(0.001), () => {
      // ---- mid-scale terrain (premium pass): hill octaves arrive as the pixel shrinks (60 / 22 / 8 / 2.8 km), driving relief shading and the biome edges
      //      (wetter in the hollows, drier on the crests, a patchwork where the baked climate is flat): the bake's 20 km texel is no longer what the eye reads
      const M = S.b.toVar(), ghill = vec3(0).toVar();
      if (!OFF.has('mid')) If(pxM.lessThan(28000), () => { // (past ~28 km a pixel every octave has faded: skip the noise instead of evaluating zeros)
        const MID_L = cheap ? MID_LO : MID_HI.slice(0, 3); // (the 2.8 km octave aliases and costs a noise call per sample)
        const wL = MID_L.map((Lm) => fadeTo(Lm, pxM).toVar());
        const dq = dir.mul(R / 140e3), dw = vec3(soft(dq), soft(dq.yzx.add(4.7)), soft(dq.zxy.add(9.2))).mul(11e3 / R); // (a slow warp: the octaves bend, nothing runs in a straight lattice)
        const dW = dir.add(dw).toVar();
        const hillA = mix(0.05, 0.24, sstep(60, 1800, e.add(nm.mul(300)))).mul(float(1).sub(sstep(0.0, 4, e.negate())));
        const hh = (d) => { let h = float(0); MID_L.forEach((Lm, i) => { h = h.add(detail(d.mul(R / Lm).add(vec3(i * 3.7, i * 1.3, i * 5.1))).mul(wL[i]).mul(Lm * 0.25)); }); return h; };
        // two samples along the sun, not three on a tangent frame: the ridge still lights, at two thirds of the noise
        const sunT = normalize(L.sub(dir.mul(dot(dir, L))).add(vec3(1e-5, 0, 0))), del = 1800 / R, h0 = hh(dW).toVar(), h1 = hh(dW.add(sunT.mul(del)));
        const g = h1.sub(h0).div(1800);
        ghill.assign(sunT.mul(g).mul(hillA));
        M.addAssign(h0.mul(-0.00002).add(cheap ? float(0) : detail(dW.mul(R / 2800).add(vec3(9.1, 4.4, 2.3))).mul(0.12).mul(wL[MID_L.length - 1])).mul(sstep(0.0, 6, e)).mul(mix(0.35, 1, sstep(0.05, 0.3, S.b))));
        slope.addAssign(abs(g).mul(hillA).mul(1.2));
      });
      const Te = T0.sub(max(e.sub(400), 0).div(9000)).add(nm.mul(0.05)).toVar();
      const hot = sstep(0.52, 0.74, Te), cold = sstep(0.42, 0.2, Te);
      const mildC = mix(mix(srgb(0.58, 0.52, 0.37), srgb(0.44, 0.5, 0.27), sstep(0.06, 0.22, M)), mix(srgb(0.38, 0.5, 0.2), srgb(0.17, 0.33, 0.15), sstep(0.4, 0.68, M)), sstep(0.22, 0.42, M));
      const warmC = mix(mix(srgb(0.78, 0.63, 0.42), srgb(0.66, 0.57, 0.31), sstep(0.18, 0.42, M)), mix(srgb(0.36, 0.48, 0.17), srgb(0.09, 0.28, 0.11), sstep(0.6, 0.85, M)), sstep(0.42, 0.62, M));
      const coolC = mix(srgb(0.5, 0.5, 0.43), srgb(0.15, 0.26, 0.18), sstep(0.35, 0.55, M));
      const land = mix(mix(mildC, warmC, hot), coolC, cold).toVar();
      const fine = grain(dir.mul(300)).mul(near).mul(u.uDetail);
      land.mulAssign(float(1).add(nm.mul(0.4)).add(fine.mul(0.3)));
      const rockC = mix(srgb(0.34, 0.33, 0.33), srgb(0.5, 0.45, 0.39), sstep(-0.3, 0.4, nm)), rockAmt = max(sstep(0.22, 0.6, slope), sstep(1900, 3800, e.add(nm.mul(600)))).toVar();
      const sr = vec2(st.x.mul(0.906).sub(st.y.mul(0.423)), st.x.mul(0.423).add(st.y.mul(0.906))); // (the wound's crack pattern: a turn from the cube's axes)
      const gK = u.uGroundK.mul(near).toVar();
      const nrmD = nrm.toVar(); // the shading normal: the heightfield's, plus the detail relief below
      const rough = float(0.6).toVar(); // how much of the sky the ground sees (valleys and forest floors see less)
      const snowK = float(0).toVar(), urE = float(0).toVar(), woodK = float(0).toVar();
      if (GR) {
        const gOn = u.uGroundK, gM = u.uGroundM;
        // ---- relief: slopes of baked fractals in metres (rolling hills on the lowlands, crags in the mountains), then the scans' normal maps
        const GM = RELIEF_GMAX * 2;
        const ridgeK = max(sstep(0.12, 0.5, slope), sstep(700, 2200, e)).toVar();
        const gA = mix(rA.xy.sub(0.5), rA.zw.sub(0.5), ridgeK).mul(GM);
        const gB = rot2(mix(rB.xy.sub(0.5), rB.zw.sub(0.5), ridgeK).mul(GM), -0.9);
        const relAmt = mix(0.3, 0.95, sstep(60, 700, e)).mul(float(0.7).add(u.uRelief.mul(0.3))).mul(gM).mul(float(1).sub(sstep(300, 6000, pxM).mul(0.8)));
        const ds = gA.mul(fadeTo(9000, pxM).mul(0.55).add(0.1)).add(gB.mul(0.45).mul(fadeTo(500, pxM))).mul(relAmt).toVar();
        const bump = gwx.mul(ds.x).add(gwy.mul(ds.y)).toVar();
        if (PB) {
          const rs = scA.rg.sub(0.5).mul(2.2);
          bump.addAssign(gwx.mul(rs.x).add(gwy.mul(rs.y)).mul(rockAmt.mul(0.55).add(0.08)).mul(fadeTo(260, pxM)));
        }
        nrmD.assign(normalize(nrm.sub(bump)));
        // ---- farmland: where people live and the land is gentle: parcels (hedges are a soft line, rows a ripple), regional crop palettes
        const hab = sstep(1000, 300, e).mul(sstep(0.26, 0.4, Te)).mul(sstep(0.12, 0.24, M)).mul(float(1).sub(sstep(0.18, 0.34, slope))).mul(float(1).sub(sstep(0.8, 0.95, Te))).mul(float(1).sub(rockAmt));
        const pop = sstep(0.03, 0.3, nRaw.r).mul(0.5).add(0.5);
        const cult = hab.mul(pop).toVar();
        const dryK = float(1).sub(sstep(0.22, 0.5, M));
        const fsel = sstep(-0.06, 0.06, nz.b.sub(0.5).mul(1.4)); // two regional field orientations
        const F = mix(fA, fB, fsel);
        const r0 = F.r, hedStr = sstep(0.25, 0.75, F.a);
        let crop = srgb(0.4, 0.49, 0.25); // pasture
        crop = mix(crop, srgb(0.34, 0.45, 0.2), step(0.2, r0)); // green crop
        crop = mix(crop, srgb(0.44, 0.54, 0.25), step(0.38, r0)); // young rows
        crop = mix(crop, srgb(0.68, 0.6, 0.35), step(float(0.56).sub(dryK.mul(0.22)), r0)); // ripe grain
        crop = mix(crop, srgb(0.45, 0.35, 0.27), step(0.72, r0)); // ploughed
        crop = mix(crop, srgb(0.6, 0.55, 0.4), step(0.84, r0)); // stubble
        crop = mix(crop, srgb(0.78, 0.7, 0.22), step(0.975, r0).mul(sstep(0.3, 0.6, M))); // rapeseed, rarely
        crop = mix(crop, crop.mul(vec3(1.15, 1.0, 0.8)), dryK.mul(0.8)); // drier country: everything a little more straw
        const rows = F.b.sub(0.5);
        const rowK = fadeTo(30, pxM);
        const bigR = fC.r; // 2 km parcels, what is left of the pattern once a pixel is 100 m
        const parcel = cult.mul(fadeTo(260, pxM)).mul(gOn);
        const bigK = cult.mul(sstep(40, 160, pxM)).mul(float(1).sub(sstep(1500, 5000, pxM))).mul(gM);
        const fcol = mix(land, crop.mul(float(0.9).add(fine.mul(0.25))), 0.66).mul(float(1).add(rows.mul(0.12).mul(rowK)));
        const hedgeCol = land.mul(vec3(0.34, 0.46, 0.28));
        const hed = float(1).sub(sstep(0.04, 0.5, F.g)).mul(float(0.3).add(hedStr.mul(0.7))).mul(0.55);
        land.assign(mix(land, mix(fcol, hedgeCol, hed.mul(fadeTo(120, pxM).mul(0.6).add(0.4))), parcel));
        let bigCol = srgb(0.36, 0.5, 0.2);
        bigCol = mix(bigCol, srgb(0.24, 0.42, 0.16), step(0.22, bigR));
        bigCol = mix(bigCol, srgb(0.44, 0.54, 0.22), step(0.42, bigR));
        bigCol = mix(bigCol, srgb(0.72, 0.62, 0.3), step(float(0.62).sub(dryK.mul(0.25)), bigR));
        bigCol = mix(bigCol, srgb(0.42, 0.31, 0.2), step(0.8, bigR));
        bigCol = mix(bigCol, srgb(0.3, 0.46, 0.2), step(0.9, bigR));
        const bigEdge = float(1).sub(sstep(0.0, 0.3, fC.g)).mul(0.28);
        land.assign(mix(land, mix(bigCol, land.mul(0.5), bigEdge), bigK.mul(0.5)));
        const mot = grain(dir.mul(650)).mul(1.6).add(0.5).toVar();
        urE.assign(sstep(0.35, 0.85, urbV.mul(mot.mul(1.1).add(0.35)).add(mot.sub(0.5).mul(0.5))).mul(0.55).mul(gM)); // (a city is a mottled tan patch in the green: from 477 km a metro belt is blotches, not a sheet) // (settlement: a ragged edge, the suburbs fray into the fields)
        // ---- woods: stands (a few km), canopy clumps, glades; a conifer / broadleaf / jungle mix by climate
        const sn = mix(nz.r.sub(0.5).mul(0.72).add(nz.g.sub(0.5).mul(0.48)), grain(dir.mul(380)).mul(1.4), sstep(150, 600, pxM));
        const cover = sstep(0.5, 0.9, M.add(cold.mul(0.15))).mul(1.2).add(sn.mul(0.8)).add(nm.mul(0.3)).sub(0.25).sub(cult.mul(0.4)).sub(urE.mul(0.5)); // wet land is wooded in patches; fields clear it
        const wood = sstep(0.0, 0.14, cover).mul(sstep(0.7, 0.4, Te).max(0.35)).mul(float(1).sub(rockAmt)).toVar();
        const cvv = mix(cA, cB, 0.4);
        const cons = float(1).sub(sstep(0.3, 0.66, Te)).add(cvv.g.sub(0.5).mul(0.9)).clamp(0, 1);
        const jung = sstep(0.68, 0.8, Te).mul(sstep(0.62, 0.8, M));
        let can = mix(srgb(0.22, 0.35, 0.11), srgb(0.12, 0.24, 0.12), cons);
        can = mix(can, srgb(0.06, 0.22, 0.1), jung);
        const canL0 = float(0.55).add(cvv.r.mul(1.15)).mul(float(1).sub(cvv.b.mul(0.45))), canL = mix(float(1.18), canL0, fadeTo(450, pxM).mul(0.85).add(0.15)); // (the canopy tile is 1.5 km: it must be gone before a pixel is 60 m) // dark gaps, bright crown tops, glades
        const canopy = can.mul(canL);
        woodK.assign(wood.mul(gM));
        land.assign(mix(land, canopy, woodK.mul(fadeTo(900, pxM).mul(0.8).add(0.2))));
        rough.assign(mix(rough, 0.35, woodK));
        // ---- the dry lands: sand and scree grain
        if (PB) {
          const grainL = mix(vec3(1), vec3(scB.a.mul(2)), 0.3).mul(fadeTo(71, pxM).mul(0.8).add(0.2));
          land.mulAssign(mix(vec3(1), grainL, float(1).sub(woodK).mul(float(1).sub(rockAmt)).mul(gOn)));
        }
        // ---- settlements: dense urban fabric under the skyline kit, fraying into suburbs (gardens) at the edge
        const ur = urbV, uK = fadeTo(110, pxM); // (the street grid only from ~50 m a pixel: from a landmass it aliases into a plaid)
        const lotC = mix(srgb(0.36, 0.32, 0.28), srgb(0.52, 0.46, 0.38), mix(float(0.5), uB.g, uK).mul(0.6).add(mot.mul(0.5)));
        const garden = mix(land.mul(vec3(0.85, 1.1, 0.8)), srgb(0.2, 0.34, 0.14), 0.4);
        const dense = sstep(0.55, 0.95, ur);
        let fab = mix(garden, lotC.mul(float(1).sub(mix(float(0.5), uB.b, uK).mul(0.22))), dense.mul(0.8).add(0.2).mul(sstep(0.0, 0.5, ur)).mul(mot.mul(0.8).add(0.35)).clamp(0, 1));
        fab = mix(fab, garden, mix(float(0.15), uB.a, uK).mul(0.8));
        fab = mix(fab, srgb(0.2, 0.2, 0.21), uB.r.mul(uK).mul(0.85).mul(dense.mul(0.8).add(0.2)));
        land.assign(mix(land, fab, urE));
        rough.assign(mix(rough, 0.5, urE));
      }
      nrmD.assign(normalize(nrmD.sub(ghill.mul(min(float(4.5), float(0.55).div(max(length(ghill), 1e-4)).mul(4.5)))))); // (capped: a ridge shades, it does not blot)
      // ---- scree and rock
      const rockCol = GR && PB ? rockC.mul(mix(float(1), scA.b.mul(2), 0.7)) : rockC;
      land.assign(mix(land, rockCol, rockAmt.mul(0.9)));
      // ---- beaches: warm shores are sand, a darker wet band at the waterline; cold shores gravel
      const beach = sstep(1.8, 0.2, e).mul(float(1).sub(cold.mul(0.5))).mul(float(1).sub(urE.mul(0.7)));
      const sandC = mix(srgb(0.7, 0.62, 0.46), srgb(0.55, 0.5, 0.42), cold);
      land.assign(mix(land, sandC.mul(float(0.9).add(nm.mul(0.18))), beach.mul(0.88)));
      land.mulAssign(float(1).sub(sstep(1.5, 0.0, e).mul(0.28)));
      // ---- rivers and lakes (lowlands only, painted where it rains): thin water lines of fixed pixel width, still bodies
      const wet = float(0).toVar(), wetD = float(0).toVar(), wcolV = vec3(0).toVar(), midRv = float(0).toVar();
      if (GR) {
        const flow = nz.b;
        const wide = mix(14, 70, flow).mul(sstep(520, 90, e));
        const riverPx = abs(riverN).div(riverFw), hw = max(wide.mul(0.5).div(pxM), 0.55);
        const riv = float(1).sub(sstep(hw.mul(0.8), hw.mul(1.4), riverPx)).mul(clamp(wide.div(pxM.mul(1.3)), 0.3, 1)).mul(sstep(0.25, 0.42, M)).mul(float(1).sub(urE)).mul(sstep(0.1, 0.25, Te)).mul(sstep(8, 30, e));
        const lk = soft(dir.mul(27).add(vec3(7.1, 3.3, 1.9))).add(nz.a.sub(0.5).mul(0.25));
        const lake = sstep(0.5, 0.56, lk).mul(sstep(320, 60, e)).mul(sstep(14, 40, e)).mul(sstep(0.3, 0.45, M)).mul(float(1).sub(urE)).mul(u.uGroundK);
        wet.assign(max(riv, lake).mul(u.uGroundK)); // (rivers are fixed-pixel lines: black scratches from 40 km up, where a river is a few px)
        wetD.assign(sstep(0.5, 0.75, lk).mul(lake.greaterThan(0.01).select(1, 0)));
      }
      if (!OFF.has('mid') && !OFF.has('rv')) { // (the drainage: two noise ridges, a main river and its tributaries, ~1.3 px wide, from a few hundred km a pixel up to ~2 km a pixel; the baked rivers (K) take over close in)
        If(pxM.lessThan(2600).and(e.greaterThan(6)).and(e.lessThan(900)), () => {
          const rq = dir.mul(R / 320e3), rwm = vec3(soft(rq), soft(rq.yzx.add(4.7)), soft(rq.zxy.add(9.2))).mul(26e3 / R), rdW = dir.add(rwm).toVar();
          const rn1 = mx_noise_float(rdW.mul(R / 210e3).add(vec3(1.7, 8.1, 3.3))).toVar();
          const rf1 = pxM.mul(1.3 / 210e3).max(1e-6), rf2 = pxM.mul(1.3 / 70e3).max(1e-6); // (the noise's gradient is ~1.3 per cell: a pixel's worth of it, without derivatives)
          const lineF = (n, f, w) => float(1).sub(sstep(w * 0.55, w * 1.5, abs(n).div(f))).mul(sstep(0.07, 0.025, abs(n))); // (the absolute cut: where the noise is flat the pixel-width rule would blow a line into a blob)
          const mainR = lineF(rn1, rf1, 1.15), trib = float(0).toVar();
          if (!cheap) If(abs(rn1).lessThan(0.3), () => { // (tributaries only show near the main river: no noise elsewhere)
            const rn2 = mx_noise_float(rdW.mul(R / 70e3).add(vec3(5.2, 2.2, 9.4)));
            trib.assign(lineF(rn2, rf2, 1.0).mul(sstep(0.3, 0.08, abs(rn1))).mul(0.8));
          });
          midRv.assign(max(mainR, trib).mul(sstep(0.22, 0.4, M)).mul(sstep(0.1, 0.22, Te)).mul(float(1).sub(urE)).mul(float(1).sub(sstep(900, 2600, pxM))));
        });
      }
      If(wet.greaterThan(0.01), () => {
        const wbody = mix(srgb(0.16, 0.34, 0.3), srgb(0.05, 0.17, 0.22), wetD.max(0.2));
        const tq = u.uTime;
        const wv2 = mx_noise_vec3(vec3(wp.div(48), tq.mul(0.2))).mul(0.04).mul(fadeTo(48, pxM)).mul(vec3(1, 0.3, 1));
        const wnrm = normalize(dir.add(wv2));
        wcolV.assign(shadeWater(wbody, wnrm, float(0), float(1)));
      });
      // ---- snow and ice
      const snowLine = mix(1800, 6400, sstep(0.0, 0.75, T0.add(nm.mul(0.06)))), snow = sstep(snowLine.sub(500), snowLine.add(900), e.add(nm.mul(700))).mul(float(1).sub(sstep(0.35, 1.0, slope).mul(0.75)));
      const ice = sstep(0.16, 0.05, Te.add(nm.mul(0.05)));
      const white = mix(srgb(0.66, 0.79, 0.94), srgb(0.95, 0.965, 0.99), clamp(nm.mul(1.4).add(0.55).add(fine.mul(0.9)), 0, 1)); // snow and ice: blue in the hollows, bright on the ridges
      snowK.assign(max(snow, ice));
      land.assign(mix(land, white.mul(0.62), snowK));
      land.assign(mix(land, vec3(0.9, 0.82, 0.62), S.a.mul(u.uBorders).mul(0.7)));
      const diffL = clamp(dot(nrmD, L).add(0.12).div(1.12), 0, 1);
      // the wound's albedo: a char line, a few strata on the cliff, dark basalt over the mantle; a molten band hugs the rim (that is the glowing lip: emissive, it blooms), sparse embers cool in the floor
      const wl = wound, glow = vec3(0).toVar();
      If(wl.greaterThan(0.002), () => {
        const stN = soft(vec3(st.xy.mul(u.uGcellA.mul(0.7)), 3.1)).mul(0.5).add(0.5);
        const bands = sin(wl.mul(15).add(stN.mul(4))).mul(0.5).add(0.5);
        let strata = mix(srgb(0.15, 0.095, 0.07), srgb(0.36, 0.25, 0.16), bands.mul(0.75));
        strata = mix(strata, srgb(0.24, 0.15, 0.1), sstep(0.5, 0.2, stN));
        land.assign(mix(land, srgb(0.07, 0.04, 0.033), sstep(0.0, 0.035, wl).mul(0.92))); // char
        land.assign(mix(land, strata.mul(float(1).sub(wl.mul(0.55))), sstep(0.03, 0.1, wl)));
        land.assign(mix(land, srgb(0.045, 0.03, 0.065), sstep(0.3, 0.75, wl))); // basalt floor
        const crk = pow(float(1).sub(abs(mx_noise_float(vec3(sr.mul(u.uGcellA.mul(4)), u.uTime.mul(0.05))))), 28);
        const fl = soft(vec3(st.xy.mul(u.uGcellA.mul(9)), u.uTime.mul(0.9))).mul(0.5).add(0.5);
        const rim = exp(pow(wl.sub(0.045).div(0.04), 2).negate()), floorK = sstep(0.7, 0.96, wl);
        glow.assign(vec3(1.0, 0.3, 0.05).mul(rim.mul(float(0.7).add(fl.mul(0.55))).mul(1.7)).add(vec3(1.0, 0.8, 0.4).mul(pow(rim, 5)).mul(0.6)) // (the molten band)
          .add(vec3(1.0, 0.3, 0.06).mul(floorK.mul(crk).mul(sstep(0.5, 0.85, stN)).mul(1.1)).add(vec3(0.42, 0.2, 0.95).mul(floorK).mul(0.05)))); // (embers in the floor)
      });
      // lit: the sun through the detail normal, the terrain's own shadow and occlusion (per vertex), a sky fill that sees less in the hollows
      const shV = mix(float(1), aS.y, 0.9), aoV = aS.x;
      const sky = dot(nrmD, dir).mul(0.5).add(0.5);
      const fill = amb.mul(mix(0.55, 1.2, sky)).mul(aoV).mul(mix(1.0, rough.mul(0.5).add(0.6), 0.6));
      const lit = land.mul(sunLit.mul(diffL).mul(day).mul(shadow).mul(shV).add(fill)).add(glow);
      landCol.assign(mix(lit, wcolV, wet));
      landCol.assign(mix(landCol, srgb(0.1, 0.3, 0.38).mul(day.mul(0.85).add(0.12)).add(vec3(0.03, 0.07, 0.1).mul(day)), midRv.mul(0.85))); // (a mid-scale river: the land's own light, cooled)
      if (DBG === 1) dbgV.assign(land); else if (DBG === 2) dbgV.assign(nrmD.mul(0.5).add(0.5)); else if (DBG === 3) dbgV.assign(vec3(aoV, aS.y, 0)); else if (DBG === 4) dbgV.assign(vec3(diffL, day, shadow)); else if (DBG === 5) dbgV.assign(vec3(pxM.div(100), nlGeo, 0)); else if (DBG === 12) dbgV.assign(vec3(woodK, urE, rockAmt)); else if (DBG === 6) dbgV.assign(vec3(day)); else if (DBG === 7) dbgV.assign(sunLit.div(3)); else if (DBG === 8) dbgV.assign(fill.mul(4)); else if (DBG === 9) dbgV.assign(lit.mul(0.3)); else if (DBG === 13) dbgV.assign(vec3(midRv, wetD, 0));
    });
    // ---- shock rings (§12.5): a lilac band racing over the planet, pushing the clouds out of its way; four slots, written by PlanetWorld.shock()
    const shockGlow = vec3(0).toVar(), shockClr = float(0).toVar();
    if (!OFF.has('shock')) for (let i = 0; i < 4; i++) {
      const sh = u.uShock[i], sp = u.uShockP[i], age = u.uTime.sub(sp.x);
      If(age.greaterThan(0).and(age.lessThan(sp.z)), () => {
        const th = acos(clamp(dot(dir, sh.xyz), -1, 1)), Rr = sh.w.add(sp.y.mul(age)), wd = max(Rr.mul(0.2), 0.0008);
        const band = exp(pow(th.sub(Rr).div(wd), 2).negate()), f = float(1).sub(smoothstep(sp.z.mul(0.35), sp.z, age)).mul(smoothstep(0, 0.08, age)).mul(sp.w);
        shockGlow.addAssign(vec3(0.5, 0.34, 1.0).mul(band).mul(f).mul(2.0).add(vec3(0.9, 0.8, 1.0).mul(pow(band, 9)).mul(f).mul(0.55)));
        shockClr.assign(max(shockClr, float(1).sub(smoothstep(Rr.sub(wd.mul(3)), Rr.add(wd), th)).mul(f).mul(0.9)));
      });
    }
    // ---- surface = ocean/land, then lights and clouds on top
    const col = mix(oceanCol, landCol, landMask).toVar();
    // ---- cities (docs 12.12): the baked population density, thresholded with noise, is an urban footprint: tan-grey fabric with an arterial web in daylight, a lit grid at night, glints by day;
    //      the footprint dies with the land (no `wound` = no city), and its lights flare and strobe along the sinking front: the wink-out wave
    const foot = float(0).toVar(), cityGlow = float(0).toVar();
    if (!OFF.has('city')) If(nRaw.r.greaterThan(0.4).and(landMask.greaterThan(0.4)), () => {
      const cn2 = soft(dir.mul(2600)).mul(0.5).add(0.5);
      const core = sstep(0.74, 0.9, cityD), rem = float(1).sub(wound.mul(4).min(1));
      foot.assign(core.mul(rem));
      const roadK = fadeTo(2600, pxM), g1 = abs(fract(wp.x.div(1900)).sub(0.5)), g2 = abs(fract(wp.y.div(1900)).sub(0.5)), web = float(1).sub(sstep(0.012, 0.03, min(g1, g2))).mul(roadK);
      const fabric = mix(vec3(0.36, 0.22, 0.13), vec3(0.62, 0.4, 0.23), cn2.mul(0.7).add(core.mul(0.3))).mul(float(1).sub(web.mul(0.34)));
      col.assign(mix(col, fabric, foot.mul(0.82).mul(float(1).sub(near.mul(u.uGroundK).mul(0.8)))));
      const speck = cheap ? float(0) : sstep(0.72, 0.9, soft(dir.mul(9000)).mul(0.5).add(0.5)).mul(sstep(0.3, 0.7, cn2)), edge = wound.mul(float(1).sub(wound)).mul(4).min(1).mul(core);
      cityGlow.assign(foot.mul(speck.mul(0.5).add(web.mul(0.5)).add(0.12)));
      col.addAssign(vec3(1.0, 0.78, 0.45).mul(cityGlow.mul(0.9).add(sstep(0.46, 0.6, cityD).mul(float(1).sub(core)).mul(rem).mul(0.1)))); // (windows catching the sun: sparkles that bloom, and a faint warm halo round the edge of a city)
      col.addAssign(vec3(1.0, 0.45, 0.12).mul(edge).mul(sin(u.uTime.mul(34).add(cn2.mul(60))).mul(0.5).add(0.9)).mul(1.2)); // (the lights flare and strobe as the land under them sinks)
    });
    const dark = sstep(-0.02, -0.2, nlGeo).mul(float(1).sub(cloud.mul(0.8))).mul(float(1).sub(wound.mul(4).min(1))).toVar();
    If(dark.greaterThan(0.002), () => { // night lights: clustered, speckled, off in cloud and in eaten land
      const nlight = nRaw.r.toVar();
      const cl1 = soft(dir.mul(640)).mul(0.5).add(0.5), cl2 = soft(dir.mul(2100)).mul(0.5).add(0.5);
      const lights = nlight.mul(sstep(0.35, 0.9, cl1.mul(0.6).add(nlight.mul(0.7))).mul(mix(float(0.45), sstep(0.56, 0.78, cl2), fadeTo(3000, pxM))).mul(2.2).add(nlight.mul(nlight).mul(sstep(0.5, 0.75, cl1)).mul(0.5))).mul(landMask);
      col.addAssign(vec3(1.0, 0.62, 0.24).mul(cityGlow.mul(2.6).add(foot.mul(0.5))).mul(dark).mul(float(1).sub(near.mul(u.uGroundK))));
      col.addAssign(vec3(1.0, 0.56, 0.2).mul(lights).mul(dark).mul(1.7).mul(float(1).sub(near.mul(u.uGroundK))));  // (close up the food's own windows take over: the bake's blobs would be 5 km soft clouds)
      if (patch) col.addAssign(vec3(1.0, 0.5, 0.18).mul(urbV).mul(dark).mul(0.09).mul(u.uGroundK).mul(near)); // street glow under the skyline
    });
    If(cloud.greaterThan(0.001), () => { // clouds: white, lit with wrap, thin edges lose density
      const cloudLit = mix(vec3(0.66, 0.72, 0.85), vec3(0.98, 0.985, 1.0), sstep(0.38, 0.95, cloudRaw.add(cn.mul(1.6)))).mul((sunLit.mul(clamp(dot(dir, L).add(0.1).div(1.1), 0, 1)).mul(0.92).add(amb.mul(1.5))));
      col.assign(mix(col, cloudLit.mul(float(0.9).add(cn.mul(0.5))), cloud.mul(0.9).mul(float(1).sub(wound.mul(2).min(1))).mul(float(1).sub(shockClr))));
    });
    col.addAssign(shockGlow);
    if (!OFF.has('blast')) for (let i = 0; i < 2; i++) { // a blast lights the world: warm, falling off with distance (docs 12.12)
      const B = u.uBlast[i], I = u.uBlastP[i].x;
      If(I.greaterThan(0.004), () => {
        const x = acos(clamp(dot(dir, B.xyz), -1, 1)).div(B.w), k = float(1).div(float(1).add(x.mul(x))).mul(I);
        col.assign(col.mul(mix(vec3(1.0), vec3(1.7, 1.2, 0.72), clamp(k.mul(0.7), 0, 1)).mul(k.mul(0.22).add(1))).add(vec3(1.0, 0.42, 0.12).mul(k.mul(0.05))));
      });
    }
    // ---- threats (§5): scorch + racing ring per scar, telegraph rings per zone, the strafe band
    if (!OFF.has('threat')) {
      Loop({ start: int(0), end: int(u.uScarN), type: 'int', condition: '<' }, ({ i }) => {
        const s = u.aScar.element(i), p = u.aScarP.element(i), age = u.uTime.sub(p.x);
        If(p.y.greaterThan(0).and(age.greaterThan(0)).and(age.lessThan(p.y)), () => {
          const th = acos(clamp(dot(dir, s.xyz), -1, 1)), A = s.w, kind = p.w, burn = select(kind.lessThan(1.5).or(kind.greaterThan(2.5)), float(1), float(0));
          const life = float(1).sub(smoothstep(p.y.mul(0.4), p.y, age));
          const sr = A.mul(0.55), disc = float(1).sub(smoothstep(sr.mul(0.6), sr, th)).mul(smoothstep(0, 0.15, age)).mul(burn);
          const nz = mx_noise_float(dir.mul(float(2.5).div(max(sr, 1e-4)))).mul(0.5).add(0.5), ragged = disc.mul(smoothstep(0.15, 0.55, nz.add(disc.mul(0.55))));
          col.assign(mix(col, col.mul(0.14).add(vec3(0.035, 0.03, 0.026)), ragged.mul(life).mul(0.9).mul(landMask)));
          const vein = pow(float(1).sub(abs(mx_noise_float(dir.mul(float(7).div(max(sr, 1e-4)))))), 6), hot = exp(age.mul(-0.09)).mul(0.8).add(0.2);
          col.addAssign(vec3(1.0, 0.4, 0.07).mul(vein.mul(1.7).add(0.3)).mul(ragged).mul(hot).mul(life).mul(landMask).mul(1.5));
          const Rr = p.z.mul(age), wd = max(Rr.mul(0.09), A.mul(0.025)), band = exp(pow(th.sub(Rr).div(wd), 2).negate());
          const rf = float(1).sub(smoothstep(0.5, 1.0, Rr.div(A))).mul(smoothstep(0, 0.06, age)), tail = exp(Rr.sub(th).max(0).div(max(Rr.mul(0.3), 1e-5)).negate()).mul(float(1).sub(smoothstep(Rr.sub(wd), Rr.add(wd), th)));
          const rc = select(kind.lessThan(0.5), vec3(1.0, 0.72, 0.36), select(kind.lessThan(1.5), vec3(1.0, 0.95, 0.88), vec3(0.62, 0.42, 1.0)));
          col.addAssign(rc.mul(band.mul(3.2).add(tail.mul(0.1))).mul(rf).mul(select(kind.greaterThan(2.5), float(0), float(1))));
        });
      });
      Loop({ start: int(0), end: int(u.uZoneN), type: 'int', condition: '<' }, ({ i }) => {
        const z = u.aZone.element(i), q = u.aZoneP.element(i);
        If(q.y.greaterThan(0.001), () => { // (uniform: an empty slot is one branch for the whole screen)
        If(dot(dir, z.xyz).greaterThan(cos(min(z.w.mul(1.1).add(1e-4), 3.1))), () => { // (no noise, no trig past the zone's own disc)
          const th = acos(clamp(dot(dir, z.xyz), -1, 1)).toVar(), A = z.w, lock = q.z, fall = q.w, wd = max(A.mul(0.03), 1e-5); // (.toVar(): a shared node first used inside an If branch is emitted there, and read as 0 by the others)
          const pul = sin(u.uTime.mul(select(lock.greaterThan(0.001), float(15), float(5)))).mul(0.3).add(0.7).toVar();
          const edge = exp(pow(th.sub(A).div(wd), 2).negate()).toVar(), inside = float(1).sub(smoothstep(A.mul(0.985), A, th)).toVar();
          const ring = (rad, w) => exp(pow(th.sub(rad).div(w), 2).negate());
          const gz = vec3(0, 0, 0).toVar();
          If(q.w.greaterThan(1.5).and(q.w.lessThan(2.5)), () => { // kind 2: a ripe unit (A5): a lilac dashed ring at its equivalent radius, a faint fill
            const t1 = normalize(cross(z.xyz, vec3(0.0, 1.0, 0.0)).add(vec3(1e-3, 0, 0))), az = atan(dot(dir, cross(z.xyz, t1)), dot(dir, t1)), dash = smoothstep(-0.25, 0.35, sin(az.mul(20).add(u.uTime.mul(0.7))));
            gz.assign(vec3(0.8, 0.66, 1.0).mul(ring(A, wd.mul(1.3)).mul(dash).mul(1.5).add(inside.mul(0.5))));
          });
          If(q.w.lessThan(1.5), () => {
          const danger = mix(vec3(1.0, 0.6, 0.12), vec3(1.0, 0.1, 0.06), min(lock.mul(40), 1)), hatch = sin(th.div(A).mul(44).sub(u.uTime.mul(select(lock.greaterThan(0.001), float(3.5), float(1.2))))).mul(0.5).add(0.5);
          const g = danger.mul(edge.mul(2.6).mul(pul).add(inside.mul(hatch.mul(0.16).add(0.05)))).toVar();
          g.addAssign(vec3(1.0, 0.92, 0.8).mul(ring(A.mul(float(1).sub(lock)), wd.mul(0.9))).mul(step(0.001, lock)).mul(2.4)); // the closing countdown ring
          g.addAssign(vec3(0.66, 0.46, 1.0).mul(ring(q.x, max(q.x.mul(0.07), 1e-5)).mul(1.7).add(float(1).sub(smoothstep(q.x.mul(0.96), q.x, th)).mul(0.2))).mul(step(1e-6, q.x))); // the swallow circle
          If(fall.greaterThan(0.5), () => { gz.assign(vec3(0.7, 0.85, 0.14).mul(edge.mul(0.7).add(inside.mul(mx_noise_float(dir.mul(float(9).div(A))).mul(0.5).add(0.5).mul(0.2))))); /* fallout: a sick, mottled glow */ }).Else(() => { gz.assign(g); });
          col.assign(mix(col, col.mul(vec3(0.82, 0.92, 0.6)), inside.mul(fall).mul(q.y).mul(0.45)));
          });
          // kinds 3-5 (tsunami front, laser spot, ash): arithmetic masks inside one If (the noise is only evaluated for those zones; ripe / danger / fallout zones skip it)
          If(q.w.greaterThan(2.5), () => {
          const kW = q.w, mAsh = step(4.5, kW), mLas = step(3.5, kW).mul(step(kW, 4.5)), mWav = step(2.5, kW).mul(step(kW, 3.5));
          const nzA = mx_noise_float(dir.mul(float(7).div(A)).add(vec3(0, 0, u.uTime.mul(0.15)))).mul(0.5).add(0.5);
          const ash = vec3(0.5, 0.33, 0.18).mul(edge.mul(0.8).add(inside.mul(nzA.mul(0.3).add(0.05))));
          const dL = th.div(A), flL = mx_noise_float(dir.mul(float(30).div(A)).add(vec3(u.uTime.mul(2.5), 0, 0))).mul(0.5).add(0.5);
          const coreK = float(1).sub(smoothstep(0.0, 0.42, dL)), bloom = exp(pow(dL.mul(1.25), 2).negate());
          const warmL = vec3(1.0, 0.18, 0.08).mul(edge.mul(2.2).mul(pul).add(inside.mul(0.1)));
          const hotL = vec3(1.0, 0.95, 0.85).mul(coreK.mul(2.6)).add(vec3(1.0, 0.42, 0.08).mul(bloom.mul(1.5).mul(flL.mul(0.5).add(0.7)))).add(vec3(1.0, 0.2, 0.06).mul(edge.mul(2.2).mul(pul)));
          const las = mix(warmL, hotL, smoothstep(0.0, 0.25, lock));
          const wb = max(q.x, 1e-5), band = exp(pow(th.sub(A).div(wb), 2).negate()), streak = mx_noise_float(dir.mul(float(1.6).div(wb)).add(vec3(u.uTime.mul(0.4), 0, 0))).mul(0.5).add(0.5);
          const wet = smoothstep(A.sub(wb.mul(7)), A.sub(wb.mul(0.5)), th).mul(float(1).sub(smoothstep(A.sub(wb.mul(0.2)), A.add(wb), th)));
          const crest = exp(pow(th.sub(A).div(wb.mul(0.22)), 2).negate());
          const wav = vec3(0.7, 0.93, 1.0).mul(band.mul(streak.mul(0.8).add(0.35))).mul(0.95).add(vec3(1.0, 1.0, 1.0).mul(crest).mul(1.1)).add(vec3(0.1, 0.38, 0.5).mul(wet).mul(0.4));
          gz.addAssign(ash.mul(mAsh).add(las.mul(mLas)).add(wav.mul(mWav)));
          col.assign(mix(col, col.mul(vec3(0.5, 0.46, 0.42)), inside.mul(q.y).mul(nzA.mul(0.4).add(0.35)).mul(mAsh)));
          col.assign(mix(col, col.mul(vec3(0.7, 0.85, 0.95)), wet.mul(q.y).mul(0.35).mul(mWav)));
          });
          col.addAssign(gz.mul(q.y));
        });
        });
      });
      const sa = u.uStrafeP.x;
      If(sa.greaterThan(0.001), () => {
        const n = u.uStrafe.xyz, e1 = u.uStrafeA.xyz, e2 = cross(n, e1), across = abs(dot(dir, n)), hw = u.uStrafe.w, len = u.uStrafeA.w;
        const along = atan(dot(dir, e2), dot(dir, e1)), inB = float(1).sub(smoothstep(hw.mul(0.94), hw, across)).mul(smoothstep(0, len.mul(0.01), along)).mul(float(1).sub(smoothstep(len.mul(0.99), len, along)));
        const lock = u.uStrafeP.z, hd = u.uStrafeP.y.mul(len), edgeB = exp(pow(across.sub(hw).div(hw.mul(0.05)), 2).negate()).mul(smoothstep(0, len.mul(0.01), along)).mul(float(1).sub(smoothstep(len.mul(0.99), len, along)));
        const chev = sin(along.sub(across.mul(0.8)).div(len).mul(60).sub(u.uTime.mul(6))).mul(0.5).add(0.5), sweep = exp(pow(along.sub(hd).div(len.mul(0.03)), 2).negate()).mul(step(0.001, u.uStrafeP.y));
        const base = mix(vec3(1.0, 0.6, 0.12), vec3(1.0, 0.1, 0.06), step(0.001, lock));
        col.addAssign(base.mul(edgeB.mul(2.4).add(inB.mul(chev.mul(0.1).add(0.11))).add(sweep.mul(inB).mul(1.6))).mul(sa));
      });
    }
    // ---- hole caps (spherical): void inside, a lilac glowing lip
    const capMask = float(0).toVar(); // (the atmosphere does not veil the void: it would turn the shaft into grey glass)
    for (const [hi, hu] of u.uHoles.entries()) {
      If(hu.w.lessThan(1.0), () => {
        const c = dot(dir, hu.xyz), th = acos(clamp(c, -1, 1)), th0 = acos(clamp(hu.w, -1, 1)).max(1e-5);
        const dd = th.div(th0);
        const hax = select(abs(hu.y).lessThan(0.99), vec3(0, 1, 0), vec3(1, 0, 0));
        const h1 = normalize(cross(hu.xyz, hax)), h2 = cross(hu.xyz, h1);
        // hit feedback (the player's cap only): the rim dents toward the cause and rebounds, ripples run away from it round the lip, and the hole's own coordinates are warped with it (so the shaft follows the outline)
        const kW = float(1).toVar(), hotP = float(0).toVar(), crkP = float(0).toVar(), embP = float(0).toVar();
        if (hi === 0 && !OFF.has('pain')) {
          const PD = u.uPain, PP = u.uPainP, PQ = u.uPainQ;
          If(dd.lessThan(2.4).and(PP.y.add(PP.z).add(PQ.x).greaterThan(0.002)), () => {
            const tp = dir.sub(hu.xyz.mul(c)), az = atan(dot(tp, h2), dot(tp, h1)), ca = cos(az), sa = sin(az), ha = atan(dot(PD.xyz, h2), dot(PD.xyz, h1)), cd = cos(az.sub(ha));
            const age = PP.x, wound = PP.y, imp = PP.z, heart = PP.w, ang = acos(clamp(cd, -1, 1)).mul(PD.w);
            const lobe = pow(mix(float(0.5), cd.mul(0.5).add(0.5), PD.w), 2.5), dent = exp(age.mul(-2.5)).mul(cos(age.mul(14)));
            const wave = sin(ang.mul(5).sub(age.mul(22))).mul(exp(ang.mul(-0.45))).mul(exp(age.mul(-2.4)));
            const nz = mx_noise_float(vec3(ca.mul(4.5), sa.mul(4.5), age.mul(2.5).add(1.7)));
            const warp = clamp(imp.mul(0.62).mul(lobe.mul(dent).mul(0.85).add(0.2)).add(imp.mul(0.14).mul(wave)).add(nz.mul(0.045).mul(wound.add(imp))).add(heart.mul(wound).mul(0.012)), -0.2, 0.6);
            kW.assign(float(1).add(warp));
            hotP.assign(imp.mul(exp(age.mul(-3.2))).mul(1.4).min(1));
            embP.assign(wound.mul(heart.mul(0.7).add(0.3)));
            // the fractures: radial cracks through the lip's band, hot at first (white -> orange -> red), then dull red
            const dW = dd.mul(kW), band = sstep(0.82, 1.0, dW).mul(sstep(1.95, 1.1, dW));
            const n1 = mx_noise_float(vec3(ca.mul(4.2), sa.mul(4.2), dW.mul(1.1))), n2 = mx_noise_float(vec3(ca.mul(9), sa.mul(9), dW.mul(3.2).add(3.3)));
            const ridge = max(sstep(0.93, 0.985, float(1).sub(abs(n1))), sstep(0.945, 0.99, float(1).sub(abs(n2))).mul(0.85));
            crkP.assign(ridge.mul(band).mul(landMask).mul(PQ.x).mul(float(0.55).add(mix(float(0.35), lobe, PD.w).mul(0.8))).min(1.4));
          });
        }
        const ddW = dd.mul(kW);
        const inside = sstep(1.0, 0.985, ddW);
        // depth: a real tube. The ray from this pixel goes down along -V; it meets the shaft's wall (a lit, banded crescent on the far side) or the floor (the swirling void)
        const hq = vec2(dot(dir, h1), dot(dir, h2)).div(max(sin(th0), 1e-5)).mul(kW), vz = max(dot(V, hu.xyz), 0.25);
        const dv = vec2(dot(V, h1), dot(V, h2)).div(vz).negate(), Dd = float(2.0);
        const qa = max(dot(dv, dv), 1e-5), qb = dot(hq, dv), qc = dot(hq, hq).sub(1);
        const tw = qb.negate().add(sqrt(max(qb.mul(qb).sub(qa.mul(qc)), 0))).div(qa), hitWall = tw.lessThan(Dd), tN = clamp(tw.div(Dd), 0, 1);
        const pf = hq.add(dv.mul(Dd)), ddP = min(length(pf), 1), ang = atan(pf.y, pf.x);
        const arms = sin(ang.mul(3).add(ddP.mul(-16)).add(u.uTime.mul(1.2))).mul(0.5).add(0.5);
        const floorCol = mix(vec3(0.1, 0.045, 0.26), vec3(0.008, 0.004, 0.035), sstep(0.95, 0.25, ddP)).add(vec3(0.3, 0.16, 0.7).mul(arms).mul(sstep(0.9, 0.2, ddP)).mul(0.36));
        const wallCol = mix(vec3(0.17, 0.085, 0.065), vec3(0.04, 0.015, 0.1), sstep(0.0, 0.35, tN)).mul(float(1).sub(sstep(0.2, 1.0, tN).mul(0.9))).add(vec3(0.9, 0.38, 0.12).mul(exp(tN.mul(-30))).mul(0.3)).add(vec3(0.3, 0.15, 0.7).mul(exp(tN.sub(0.45).mul(6).pow(2).negate())).mul(0.12));
        const voidCol = select(hitWall, wallCol, floorCol);
        const rim = exp(pow(ddW.sub(1).mul(26).div(float(1).add(u.uRim.mul(0.7)).add(hotP.mul(0.7))), 2).negate());
        capMask.assign(max(capMask, sstep(1.05, 0.98, ddW)));
        const lil = vec3(0.62, 0.42, 1.0);
        const rimC = hi === 0 ? mix(mix(lil, vec3(1.0, 0.3, 0.1), u.uPainP.y.mul(1.8).min(0.9)), vec3(1.0, 0.95, 0.86), hotP.mul(1.2).min(1)) : mix(lil, vec3(1.0, 0.2, 0.14), u.uRivalK[Math.min(hi, 4) - 1]);
        col.assign(mix(col, voidCol, inside));
        col.addAssign(rimC.mul(rim).mul(hi === 0 ? float(1.9).add(hotP.mul(3.4)).add(embP.mul(1.1)) : float(2.6)));
        if (hi === 0 && !OFF.has('pain')) { // the cracks glow (hot, then ember) and char the ground beside them
          const crkC = mix(vec3(1.0, 0.16, 0.04), vec3(1.0, 0.6, 0.26), hotP);
          col.assign(col.mul(float(1).sub(crkP.mul(0.6).min(0.7))));
          col.addAssign(vec3(1.0, 0.2, 0.05).mul(exp(pow(ddW.sub(1.05).mul(2.4), 2).negate())).mul(embP.mul(0.9).add(hotP.mul(0.8))).mul(float(1).sub(inside)).mul(landMask.mul(0.7).add(0.3)));
          const pAge = u.uPainP.x, pImp = u.uPainP.z, rr = float(1.05).add(pAge.mul(2.6)); // the shock ring the hit sends over the ground
          col.addAssign(vec3(1.0, 0.82, 0.62).mul(exp(pow(ddW.sub(rr).div(float(0.07).add(pAge.mul(0.12))), 2).negate())).mul(pImp.mul(exp(pAge.mul(-2.2))).mul(2.2)).mul(float(1).sub(inside)));
          col.addAssign(crkC.mul(crkP).mul(float(1.3).add(hotP.mul(1.8)).add(embP.mul(1.2))).mul(float(1).sub(inside)));
        }
      });
    }
    // ---- the finale: fault lines glow (the crust is about to part), and a shard heats as the tide takes it
    if (shard) {
      const eg = attribute('aEdge', 'float'), heat = shard.X.element(shIdx).w, fl = float(1).sub(smoothstep(0.0, 0.17, eg)).toVar(), thH = acos(clamp(dot(dir, u.uPeel.xyz), -1, 1)), fk = float(1).sub(smoothstep(u.uFault.mul(3.7).sub(0.7), u.uFault.mul(3.7), thH)).toVar(); // (the glow spreads out from the hole)
      If(fl.mul(fk.max(heat)).greaterThan(0.004), () => { // (the fault band only)
        const fl2 = pow(fl, 3), flick = mx_noise_float(dir.mul(260).add(vec3(0, 0, u.uTime.mul(1.3)))).mul(0.35).add(0.9);
        col.addAssign(mix(vec3(1.0, 0.26, 0.04), vec3(1.0, 0.8, 0.45), fl2).mul(fl.mul(0.45).add(fl2.mul(2.0))).mul(fk).mul(flick));
        col.addAssign(vec3(1.0, 0.45, 0.12).mul(heat).mul(fl.mul(1.4).add(0.05)));
      });
      col.assign(mix(col, col.mul(vec3(1.5, 0.8, 0.55)).add(vec3(0.5, 0.17, 0.04)), heat.mul(0.5).min(0.8)));
    }
    // ---- haze between camera and surface: a cheap exponential up close (the camera is 10-1000 km away), the real single scatter from ~50 km
    if (!OFF.has('atmo')) {
      const dm = dist.mul(R);
      const hk = sstep(0.0035, 0.008, dist); // 0 near .. 1 far: the blend from the cheap haze to the scatter
      const sunSide = pow(max(dot(V.negate(), L), 0), 5);
      const hazeC = mix(vec3(0.58, 0.69, 0.84), vec3(1.0, 0.82, 0.62), sunSide.mul(0.55)).mul(skyDay.mul(0.95).add(0.04)).mul(1.15);
      const hz = float(1).sub(exp(dm.div(-200000))).mul(0.75).mul(float(1).sub(hk));
      const hzK = float(1).sub(capMask.mul(0.92));
      col.assign(mix(col, hazeC, hz.mul(hzK)));
      If(dist.greaterThan(0.0035), () => {
        const A = (shard ? atmosphere(ro, toCam.div(dist).negate(), dist, u.uSun, cheap ? 2 : 3, u.uAtmo) : atmosphere(ro, V.negate(), dist, L, cheap ? 2 : 3, u.uAtmo)).toVar();
        col.assign(mix(col, col.mul(A.w).add(A.rgb), hk.mul(hzK)));
      });
    }
    if (DBG === 14) { // Estimated gradient LOD: log2(max screen derivative length in texture texels), using 256px dimensions and repeat = 1.
      const rho = max(length(wpDx.mul(256 / 72)), length(wpDy.mul(256 / 72))), lod = log2(max(rho, 1e-6)), k = clamp(lod.div(8), 0, 1);
      const lodColor = mix(mix(vec3(0.04, 0.12, 0.55), vec3(0.0, 0.85, 0.8), smoothstep(0, 0.33, k)), mix(vec3(1.0, 0.82, 0.05), vec3(0.95, 0.04, 0.02), smoothstep(0.66, 1, k)), smoothstep(0.33, 0.66, k));
      return vec4(select(landMask.greaterThan(0.5), vec3(1.0, 0.0, 1.0), lodColor), 1);
    }
    if (DBG) return vec4(dbgV, 1);
    return vec4(col, 1);
  })();
  return mat;
}

/** The additive shell: the same scattering for rays that miss (or graze) the planet, i.e. the limb glow. */
function atmosphereMaterial(globeU, low) {
  const m = new THREE.MeshBasicNodeMaterial({ fog: false, side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  m.colorNode = Fn(() => {
    const ro = globeU.uCam, rd = normalize(positionLocal.sub(ro));
    // distance to the planet along the ray (if it hits)
    const b = dot(ro, rd), c = dot(ro, ro).sub(1), disc = b.mul(b).sub(c);
    const tp = select(disc.greaterThan(0).and(b.lessThan(0)), b.negate().sub(sqrt(max(disc, 0))), float(1e9));
    const A = atmosphere(ro, rd, tp, globeU.uSun, low ? 3 : 4, globeU.uAtmo);
    // T1 (the camera sits at the top of the shell): the outer glow is cut short so the limb is a thin bright arc over black space, not a murky band
    const th = max(select(b.lessThan(0), sqrt(max(dot(ro, ro).sub(b.mul(b)), 0)), length(ro)).sub(1), 0), thin = float(1).sub(globeU.uAtmoH).div(0.65);
    return vec4(A.rgb.mul(mix(float(1), exp(th.div(-0.0085 * 3.2 * 0.4)), thin)), 1);
  })();
  return m;
}

// ---------------------------------------------------------------- the Moon
const _mw = new THREE.Vector3(), _mq = new THREE.Quaternion();
function moonMaterial(globeU) {
  const m = new THREE.MeshBasicNodeMaterial({ fog: false }), uHeat = uniform(0); // (uHeat: the Moon's cracks glow as the tide takes it: src/threat/moon.js)
  m.userData.uHeat = uHeat;
  m.colorNode = Fn(() => {
    const d = normalize(positionGeometry);
    const maria = sstep(-0.04, 0.22, mx_fractal_noise_float(d.mul(2.1).add(vec3(1.3, 4.1, 2.2)), 4, 2, 0.55, 1));
    const rimFloor = (w) => exp(pow(w.sub(0.36).mul(8), 2).negate()).mul(0.5).sub(sstep(0.36, 0.1, w).mul(0.45)); // bright rim ring, dark floor
    const grain = mx_fractal_noise_float(d.mul(160), 3, 2, 0.5, 1);
    const cr = rimFloor(mx_worley_noise_float(d.mul(9))).mul(0.9).add(rimFloor(mx_worley_noise_float(d.mul(24))).mul(0.7)).add(rimFloor(mx_worley_noise_float(d.mul(64))).mul(0.5)).add(rimFloor(mx_worley_noise_float(d.mul(150))).mul(0.3));
    const alb = mix(vec3(0.3, 0.29, 0.28), vec3(0.62, 0.6, 0.57), maria).mul(float(1).add(cr.mul(mix(0.5, 1.0, maria)))).mul(float(1).add(grain.mul(0.3)));
    const nrm = d;
    const nd = dot(nrm, globeU.uSun), diff = sstep(0.0, 0.1, nd).mul(nd.mul(0.8).add(0.2).max(0));
    const crack = pow(float(1).sub(abs(mx_noise_float(d.mul(5.5).add(vec3(1.7, 0.3, 2.9))))), 12).add(pow(float(1).sub(abs(mx_noise_float(d.mul(13).add(vec3(0.4, 2.2, 1.1))))), 18).mul(0.7));
    return vec4(alb.mul(diff.mul(2.7).add(0.045)).add(vec3(1.0, 0.36, 0.08).mul(crack).mul(uHeat).mul(1.7)).add(vec3(0.5, 0.12, 0.02).mul(uHeat).mul(0.12)), 1);
  })();
  return m;
}

// ---------------------------------------------------------------- the sky: Milky Way band, a sun glow and 4k stars
function skyDome(globeU) {
  const m = new THREE.MeshBasicNodeMaterial({ fog: false, side: THREE.BackSide, transparent: true, depthWrite: false }); // (depth-tested after the planet: only the sky pixels pay for the noise)
  m.colorNode = Fn(() => {
    const d = normalize(positionGeometry);
    const axis = normalize(vec3(0.34, 0.86, 0.38));
    const lat = dot(d, axis);
    const band = exp(pow(lat.div(0.2), 2).negate());
    const f = mx_fractal_noise_float(d.mul(3.2), 4, 2.1, 0.55, 1), f2 = mx_fractal_noise_float(d.mul(9).add(vec3(5, 1, 2)), 3, 2, 0.5, 1);
    const core = exp(pow(dot(d, normalize(vec3(0.7, 0.1, -0.5))).sub(0.9).mul(4), 2).negate());
    const dust = sstep(0.1, 0.5, f2).mul(0.55);
    const mw = band.mul(sstep(-0.3, 0.55, f).mul(0.8).add(0.2)).mul(float(1).sub(dust.mul(band))).mul(core.mul(0.7).add(0.3));
    const col = mix(vec3(0.45, 0.55, 1.0), vec3(0.95, 0.85, 0.75), core.mul(0.6)).mul(mw).mul(0.05).mul(globeU.uSkyK);
    const sd = max(dot(d, globeU.uSun), 0);
    return vec4(col.add(vec3(1.0, 0.9, 0.75).mul(pow(sd, 3500).mul(9).add(pow(sd, 90).mul(0.05)).mul(globeU.uSunK))).add(vec3(0.0015, 0.002, 0.004)), 1);
  })();
  return m;
}

function starPoints(n, seed = 5) {
  let a = seed;
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), size = new Float32Array(n);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const z = rnd() * 2 - 1, ph = rnd() * PI * 2, r = Math.sqrt(1 - z * z);
    pos.set([Math.cos(ph) * r, z, Math.sin(ph) * r], i * 3);
    const mag = Math.pow(rnd(), 4.5); // few bright, many faint
    c.setHSL(rnd() < 0.5 ? 0.6 : rnd() < 0.5 ? 0.1 : 0.0, 0.5 * rnd(), 0.5 + 0.5 * mag);
    col.set([c.r * (0.3 + 1.6 * mag), c.g * (0.3 + 1.6 * mag), c.b * (0.3 + 1.6 * mag)], i * 3);
    size[i] = 1.6 + mag * 2.2;
  }
  return { pos, col, size };
}

// ---------------------------------------------------------------- the local patch (T1-T3): geometry layout
export const TRAIL = 512; // the fine trail map resolution (texels across the patch)
/** Vertex counts and the shared index buffer of an n x n patch grid plus its skirt (4 sides, n verts each). */
function patchLayout(n) {
  const grid = n * n, count = grid + 4 * n;
  const idx = [];
  for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
    const a = j * n + i, b = a + 1, c = a + n, e = c + 1;
    idx.push(a, c, b, b, c, e);
  }
  // skirt: side 0 = j 0, 1 = j n-1, 2 = i 0, 3 = i n-1; skirt vertex k mirrors border vertex k, lowered by the builder
  const border = (s, k) => (s === 0 ? k : s === 1 ? (n - 1) * n + k : s === 2 ? k * n : k * n + n - 1);
  for (let s = 0; s < 4; s++) for (let k = 0; k < n - 1; k++) {
    const a = border(s, k), b = border(s, k + 1), a2 = grid + s * n + k, b2 = grid + s * n + k + 1;
    idx.push(a, a2, b, b, a2, b2);
  }
  return { grid, count, index: new Uint32Array(idx), border };
}

// ---------------------------------------------------------------- the class
/**
 * new PlanetGlobe(bake, { quality, relief, segments })
 *   .group     planet-space group (globe, patch, atmosphere shell, Moon): place/rotate this. Globe mesh scale = R (metres).
 *   .sky       add to the scene root (not the group); follows the camera in update()
 *   .update(camera, dt)  refresh uCam (camera in planet units), cloud drift, sky follow
 *   .setSun(v3)          sun direction in PLANET space
 *   .setRelief(E)        vertical exaggeration (1..6)
 *   .biteTex             DataArrayTexture 6 x B x B R8 (255 = untouched land): write .image.data then biteTex.needsUpdate = true
 *   .setHole(i, dir, angle)  spherical cap i (0..MAX_HOLES-1), dir in planet space, half-angle in radians (0 clears)
 *   .patch               the local detail patch mesh (planet.js fills it: see commitPatch); .trailTex its fine trail map (R8, TRAIL^2)
 *   .facet(dir, out)     the globe's own (flat-faceted) surface under a direction: out.sag (m, <= 0) and out.h (interpolated vertex height, m)
 *   .u                   all uniforms
 */
export class PlanetGlobe {
  constructor(bake, { quality = 'high', relief = 3, segments = null, B = 1024, moonDist = 12, gt = null } = {}) {
    const low = quality === 'low', cheap = quality !== 'high';
    this.N = bake.N; this.B = B;
    this.surfTex = dataArray(bake.surf, bake.N, 6, THREE.RGBAFormat);
    this.nightTex = dataArray(bake.night, bake.N, 6, THREE.RGFormat);
    this.biteTex = dataArray(new Uint8Array(6 * B * B).fill(255), B, 6, THREE.RedFormat);
    // footprints in patch space like the trail: RGBA = settlement density, woods, road distance field, (spare)
    this.gt = gt ?? bakeGroundTextures(quality); // (the ascension passes textures baked in slices during Phase 2) // the baked ground patterns (fields, canopy, streets, relief)
    this.trailData = new Uint8Array(TRAIL * TRAIL);
    this.trailTex = new THREE.DataTexture(this.trailData, TRAIL, TRAIL, THREE.RedFormat, THREE.UnsignedByteType);
    this.trailTex.minFilter = this.trailTex.magFilter = THREE.LinearFilter;
    this.trailTex.generateMipmaps = false; this.trailTex.unpackAlignment = 1; this.trailTex.needsUpdate = true;
    this.u = planetUniforms();
    const mo = { surf: this.surfTex, night: this.nightTex, bite: this.biteTex, trail: this.trailTex, gt: this.gt, N: bake.N, B, quality, u: this.u };
    this.material = planetMaterial({ ...mo, map: null, gt: null }); // (the globe: macro colour only)
    this.u.uRelief.value = relief;
    const n = segments ?? (quality === 'low' ? 64 : quality === 'medium' ? 80 : 128);
    this.n = n;
    this.globe = new THREE.Mesh(cubeSphere(n, bake.surf, bake.N), this.material);
    this.globe.scale.setScalar(R);
    this.globe.frustumCulled = false;
    // the local patch: one mesh whose attributes are rewritten in place (no new pipelines at a rebuild)
    this.PN = cheap ? 97 : 129;
    const lay = this.layout = patchLayout(this.PN);
    const g = new THREE.BufferGeometry();
    const mk = (k) => new THREE.BufferAttribute(new Float32Array(lay.count * k), k).setUsage(THREE.DynamicDrawUsage);
    for (const [name, k] of [['position', 3], ['aDir', 3], ['aH', 1], ['aHm', 1], ['aG', 3], ['aS', 2], ['aUV', 2]]) g.setAttribute(name, mk(k));
    g.setIndex(new THREE.BufferAttribute(lay.index, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.patchMat = planetMaterial({ ...mo, patch: true });
    this.patchMat.side = THREE.DoubleSide;
    this.patch = new THREE.Mesh(g, this.patchMat);
    this.patch.frustumCulled = false; this.patch.visible = false;
    this.atmo = new THREE.Mesh(new THREE.SphereGeometry(RA, cheap ? 48 : 64, cheap ? 24 : 32), atmosphereMaterial(this.u, cheap));
    this.atmo.scale.setScalar(R); this.atmo.frustumCulled = false; this.atmo.renderOrder = 5;
    this.moon = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), moonMaterial(this.u));
    this.moon.scale.setScalar(1737400);
    this.moonAt = [-0.8, 0.8]; // (where the Moon impostor hangs in the frame, as fractions of the half-width / half-height: the ascension's reveal moves it into the open)
    this.moonDir = new THREE.Vector3(-0.55, 0.28, -0.78).normalize();
    this.moon.position.copy(this.moonDir).multiplyScalar(R * moonDist);
    this.moon.frustumCulled = false;
    this.group = new THREE.Group();
    this.group.add(this.globe, this.patch, this.atmo, this.moon);
    // sky
    this.sky = new THREE.Group();
    const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), skyDome(this.u));
    dome.renderOrder = 4; dome.frustumCulled = false;
    const sp = starPoints(cheap ? 2500 : 3500);
    const mat = new THREE.PointsNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: false });
    this.uStarR = uniform(1e8);
    mat.positionNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(sp.pos, 3)).mul(this.uStarR).add(cameraPosition);
    mat.sizeNode = instancedBufferAttribute(new THREE.InstancedBufferAttribute(sp.size, 1));
    const dd = uv().sub(0.5).length();
    mat.colorNode = vec4(instancedBufferAttribute(new THREE.InstancedBufferAttribute(sp.col, 3)).mul(pow(float(1).sub(smoothstep(0.0, 0.5, dd)), 1.6)).mul(1.5).mul(this.u.uSkyK), 1);
    this.stars = new THREE.Sprite(mat);
    this.stars.count = sp.size.length;
    this.stars.frustumCulled = false;
    this.stars.renderOrder = 6; // (after the dome: at 0 the opaque-alpha dome (4) was painted over them and no star was ever visible)
    this.sky.add(dome, this.stars);
    this.dome = dome;
    this._v = new THREE.Vector3();
    this._t = 0;
  }

  setSun(v) { this.u.uSun.value.copy(v).normalize(); }
  setRelief(e) { this.u.uRelief.value = e; }
  setHole(i, dir, angle) { this.u.uHoles[i].value.set(dir.x, dir.y, dir.z, angle > 0 ? Math.cos(angle) : 2); }

  /** The globe's flat facet under `d` (unit, planet space): sag (m, <= 0: the facet dips under the sphere) and h (vertex heights interpolated, m). */
  facet(d, out = {}) {
    const n = this.n, v1 = n + 1, g = this.globe.geometry, pos = g.attributes.position.array, aH = g.attributes.aH.array;
    const { f, s, t } = dirFace(d);
    const x = (s * 0.5 + 0.5) * n, y = (t * 0.5 + 0.5) * n, i = Math.min(n - 1, Math.floor(x)), j = Math.min(n - 1, Math.floor(y)), fx = x - i, fy = y - j;
    const a = f * v1 * v1 + j * v1 + i, b = a + 1, c = a + v1, e = c + 1;
    const [p, q, r2] = fx + fy < 1 ? [a, b, c] : [b, e, c];
    const px = pos[p * 3], py = pos[p * 3 + 1], pz = pos[p * 3 + 2];
    const e1x = pos[q * 3] - px, e1y = pos[q * 3 + 1] - py, e1z = pos[q * 3 + 2] - pz, e2x = pos[r2 * 3] - px, e2y = pos[r2 * 3 + 1] - py, e2z = pos[r2 * 3 + 2] - pz;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const tt = (nx * px + ny * py + nz * pz) / (nx * d.x + ny * d.y + nz * d.z); // the ray t * d meets the plane at t
    const qx = d.x * tt - px, qy = d.y * tt - py, qz = d.z * tt - pz; // (barycentrics of that point in the triangle)
    const d11 = e1x * e1x + e1y * e1y + e1z * e1z, d12 = e1x * e2x + e1y * e2y + e1z * e2z, d22 = e2x * e2x + e2y * e2y + e2z * e2z;
    const d1 = qx * e1x + qy * e1y + qz * e1z, d2 = qx * e2x + qy * e2y + qz * e2z, den = d11 * d22 - d12 * d12;
    const w1 = (d22 * d1 - d12 * d2) / den, w2 = (d11 * d2 - d12 * d1) / den;
    out.sag = (tt - 1) * R;
    out.h = aH[p] * (1 - w1 - w2) + aH[q] * w1 + aH[r2] * w2;
    return out;
  }

  /** Show the patch (arrays already written into this.patch.geometry attributes): anchor dir/half extent for the globe discard + mesh placement. */
  commitPatch(anchor, half) {
    const g = this.patch.geometry;
    for (const k of Object.keys(g.attributes)) g.attributes[k].needsUpdate = true;
    this.patch.position.set(anchor.x * R, anchor.y * R, anchor.z * R);
    this.patch.visible = true;
    this.u.uPatch.value.set(anchor.x, anchor.y, anchor.z, Math.cos((half * 0.9) / R));
  }
  hidePatch() { this.patch.visible = false; this.u.uPatch.value.w = 2; }

  update(camera, dt = 0, viewH = 1080) {
    this._t += dt;
    this.group.updateWorldMatrix(true, false);
    this.globe.updateWorldMatrix(true, false);
    this._v.copy(camera.position);
    this.globe.worldToLocal(this._v);
    this.u.uCam.value.copy(this._v);
    this.u.uTime.value = this._t;
    { // threat slots in use: the shader loops up to the highest live one (a scar is live while its age is inside its life)
      const u = this.u; let n = 0;
      for (let i = 0; i < u.uScarP.length; i++) { const p = u.uScarP[i].value, age = this._t - p.x; if (p.y > 0 && age > 0 && age < p.y) n = i + 1; }
      u.uScarN.value = n; n = 0;
      for (let i = 0; i < u.uZoneP.length; i++) if (u.uZoneP[i].value.y > 0.001) n = i + 1;
      u.uZoneN.value = n;
    }
    this.u.uPx.value = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / viewH;
    const a = this._t * 0.004;
    this.u.uCloudRot.value.set(Math.cos(a), Math.sin(a));
    // up close the ground fills the view: the sky, the shell and the Moon would only cost fill rate
    const alt = camera.position.y - this.group.position.y - R, hi = alt > 120000;
    this.sky.visible = this.atmo.visible = this.moon.visible = hi;
    const far = camera.far * 0.9;
    // the game's Moon (§12.3 "always something larger"): the real one (r 1737 km at 12 R) is far past the far plane from T1 to T4, so with `moonSky` it is an impostor anchored to the camera:
    // top left of the frame, on the sky band, at 0.85 far with the true angular size (1.3 deg radius). The camera never turns, so a fixed spot reads as a moon hanging over the limb.
    if (this.moonSky) {
      const hh = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)), hw = hh * camera.aspect, dm = 0.85 * far;
      _mw.set(this.moonAt[0] * hw, this.moonAt[1] * hh, -1).applyQuaternion(camera.quaternion).normalize().multiplyScalar(dm).add(camera.position).sub(this.group.position).applyQuaternion(_mq.copy(this.group.quaternion).invert());
      this.moon.position.copy(_mw); this.moon.scale.setScalar(dm * 1737400 / (R * 12));
    }
    this.dome.position.copy(camera.position);
    this.dome.scale.setScalar(far);
    this.uStarR.value = far * 0.98;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.u.detailVolume?.dispose(); this.u.noiseVolume?.dispose();
    for (const t of [this.surfTex, this.nightTex, this.biteTex, this.trailTex, ...Object.values(this.gt)]) t.dispose();
    for (const g of [this.globe.geometry, this.patch.geometry, this.atmo.geometry, this.moon.geometry, this.dome.geometry]) g.dispose();
    for (const m of [this.material, this.patchMat, this.atmo.material, this.moon.material, this.dome.material, this.stars.material]) m.dispose();
    // and whatever else was hung on the globe or the sky (shards, markers): the planet is never shown again
    for (const root of [this.group, this.sky]) root?.traverse((o) => { if (!o.isSprite) o.geometry?.dispose(); // (sprites share one geometry)
      for (const m of [o.material].flat()) m?.dispose?.(); });
  }
}
