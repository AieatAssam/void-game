// PBR detail library (ART.md "Surface detail"): 16 scanned CC0 material layers (Poly Haven) packed into three
// texture arrays - albedo, normal, and RHA (roughness, height, ambient occlusion). Models have no real UVs
// (faces point at palette swatches), so layers are projected triplanar in object space (props) or world space
// (ground). Normals use Mikkelsen's surface-gradient framework: no tangents needed and exact under instancing.
import * as THREE from 'three/webgpu';
import { Q } from './quality.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import {
  texture, vec2, vec3, vec4, float, abs, pow, dot, cross, dFdx, dFdy, sign, max, positionView, normalViewGeometry, uniformArray,
  mx_noise_float, time, cos, sin, select,
} from 'three/tsl';

export const LAYERS = ['plaster', 'asphalt', 'concrete', 'grass', 'paving', 'sand', 'dirt', 'brick', 'wood', 'foliage', 'metal',
  'roof', 'rock', 'bark', 'forest', 'shore'];
export const L = Object.fromEntries(LAYERS.map((n, i) => [n, i]));
const SIZE = 512;
const base = import.meta.env.BASE_URL;

/**
 * GPU-compressed layers (docs/PERFORMANCE.md): the scans ship as KTX2 (Basis Universal, tools/ktx2.mjs) and are
 * transcoded to whatever block format the GPU samples natively (ASTC on Apple, BC7/BC1 on desktop, ETC2 on mobile):
 * a quarter of the memory and bandwidth of RGBA8 at every sample, and the triplanar shaders take a lot of samples.
 * Materials capture these texture objects when they're built (before the renderer exists), so the choice between
 * compressed and plain arrays is made up front, by probing the backend the renderer will pick. No block format at
 * all (rare), or ?jpgtex: the JPEG scans, decoded into plain RGBA arrays as before.
 */
async function probeCompression() {
  if (typeof location === 'undefined' || /[?&]jpgtex\b/.test(location.search)) return null;
  const f = { astcSupported: false, astcHDRSupported: false, etc1Supported: false, etc2Supported: false, dxtSupported: false, bptcSupported: false, pvrtcSupported: false };
  try {
    if (!location.search.includes('webgl') && navigator.gpu) {
      const ad = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (ad) { // three requests every feature the adapter has (and maps s3tc -> bc, etc1 -> etc2)
        f.astcSupported = ad.features.has('texture-compression-astc');
        f.etc1Supported = f.etc2Supported = ad.features.has('texture-compression-etc2');
        f.dxtSupported = f.bptcSupported = ad.features.has('texture-compression-bc');
        return f.astcSupported || f.etc2Supported || f.bptcSupported ? f : null;
      }
    }
    const gl = document.createElement('canvas').getContext('webgl2'); // the WebGL2 fallback backend
    if (!gl) return null;
    const has = (e) => !!gl.getExtension(e);
    f.astcSupported = has('WEBGL_compressed_texture_astc');
    f.etc1Supported = has('WEBGL_compressed_texture_etc1');
    f.etc2Supported = has('WEBGL_compressed_texture_etc');
    f.dxtSupported = has('WEBGL_compressed_texture_s3tc');
    f.bptcSupported = has('EXT_texture_compression_bptc');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return f.astcSupported || f.etc2Supported || f.dxtSupported || f.bptcSupported ? f : null;
  } catch {
    return null;
  }
}
const COMPRESSION = await probeCompression();

function arrayTexture(srgb) {
  const t = COMPRESSION
    ? new THREE.CompressedArrayTexture([], SIZE, SIZE, LAYERS.length) // mip chain + format filled in by loadPBR
    : new THREE.DataArrayTexture(new Uint8Array(SIZE * SIZE * 4 * LAYERS.length).fill(128), SIZE, SIZE, LAYERS.length);
  if (!COMPRESSION) t.format = THREE.RGBAFormat;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = !COMPRESSION; // KTX2 carries its own mips
  t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
export const pbrCol = arrayTexture(true);
export const pbrNrm = arrayTexture(false);
export const pbrRha = arrayTexture(false);
// Shared tiled normal/crest field for the lake and globe water shaders.
export const waterDetail = new THREE.Texture();
export const WATER_UV_SCALE = 0.005; // one baked tile spans 200 m: the coarse sea pattern must not repeat every street
waterDetail.wrapS = waterDetail.wrapT = THREE.RepeatWrapping;
waterDetail.minFilter = THREE.LinearMipmapLinearFilter;
waterDetail.magFilter = THREE.LinearFilter;
waterDetail.generateMipmaps = true;
waterDetail.colorSpace = THREE.NoColorSpace;
waterDetail.anisotropy = 8;
export const CAUSTICS_ENABLED = !Q.software && typeof location !== 'undefined' && new URLSearchParams(location.search).has('caustics');
export const causticDetail = new THREE.Texture();
causticDetail.wrapS = causticDetail.wrapT = THREE.RepeatWrapping;
causticDetail.minFilter = THREE.LinearMipmapLinearFilter;
causticDetail.magFilter = THREE.LinearFilter;
causticDetail.generateMipmaps = true;
causticDetail.colorSpace = THREE.NoColorSpace;
// Mean albedo per layer (linear): the detail is divided by it so a swatch keeps its palette colour on average.
export const layerMean = uniformArray(LAYERS.map(() => new THREE.Vector3(0.5, 0.5, 0.5)), 'vec3');

async function readImage(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, SIZE, SIZE);
  return g.getImageData(0, 0, SIZE, SIZE).data;
}

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** KTX2 path: transcode each layer, then stack the layers' mip chains into the three array textures. */
async function loadKTX2(onProgress) {
  const loader = new KTX2Loader().setTranscoderPath(`${base}basis/`);
  loader.workerConfig = COMPRESSION; // what detectSupport(renderer) would set, probed before the renderer existed
  const means = fetch(`${base}tex/ktx2/means.json`).then((r) => r.json());
  let done = 0;
  try {
    await Promise.all([['col', pbrCol], ['nrm', pbrNrm], ['rha', pbrRha]].map(async ([k, tex]) => {
      const layers = await Promise.all(LAYERS.map(async (name) => {
        const t = await loader.loadAsync(`${base}tex/ktx2/${name}_${k}.ktx2`);
        if (++done % 3 === 0) onProgress?.(done / (3 * LAYERS.length));
        return t;
      }));
      const first = layers[0];
      if (!first.isCompressedTexture || first.format === THREE.RGBAFormat || layers.some((t) => t.format !== first.format || t.mipmaps.length !== first.mipmaps.length)) {
        throw new Error(`KTX2 ${k}: transcoded to an unexpected format`);
      }
      tex.format = first.format;
      tex.type = first.type;
      tex.mipmaps = first.mipmaps.map((m, level) => {
        const n = m.data.length, data = new m.data.constructor(n * LAYERS.length);
        layers.forEach((t, i) => data.set(t.mipmaps[level].data, i * n));
        return { data, width: m.width, height: m.height };
      });
      tex.needsUpdate = true;
      for (const t of layers) t.dispose();
    }));
  } finally {
    loader.dispose();
  }
  (await means).forEach(([r, g, b], i) => layerMean.array[i].set(r, g, b));
}

/** Fetch every layer and fill the arrays. Materials can be built before this resolves; nothing renders before it. */
export async function loadPBR(onProgress) {
  const loadWaterDetail = new THREE.TextureLoader().loadAsync(`${base}textures/water/water-detail.png`).then((loaded) => {
    waterDetail.image = loaded.image;
    waterDetail.needsUpdate = true;
    loaded.dispose();
  });
  const loadCaustics = CAUSTICS_ENABLED ? new THREE.TextureLoader().loadAsync(`${base}textures/terrain/caustics.png`).then((loaded) => {
    causticDetail.image = loaded.image;
    causticDetail.needsUpdate = true;
    loaded.dispose();
  }) : Promise.resolve();
  if (COMPRESSION) { await Promise.all([loadKTX2(onProgress), loadWaterDetail, loadCaustics]); return; }
  let done = 0;
  await Promise.all(LAYERS.map(async (name, i) => {
    const [col, nrm, rha] = await Promise.all(['col', 'nrm', 'rha'].map((k) => readImage(`${base}tex/${name}_${k}.jpg`)));
    const off = i * SIZE * SIZE * 4;
    pbrCol.image.data.set(col, off);
    pbrNrm.image.data.set(nrm, off);
    pbrRha.image.data.set(rha, off);
    let r = 0, g = 0, b = 0;
    for (let k = 0; k < col.length; k += 64) { r += srgbToLinear(col[k] / 255); g += srgbToLinear(col[k + 1] / 255); b += srgbToLinear(col[k + 2] / 255); }
    const n = col.length / 64;
    layerMean.array[i].set(r / n, g / n, b / n);
    onProgress?.(++done / LAYERS.length);
  }));
  for (const t of [pbrCol, pbrNrm, pbrRha]) t.needsUpdate = true;
  await Promise.all([loadWaterDetail, loadCaustics]);
}

// ---------- surface gradient helpers (view space) ----------
// Gradient on the surface of a scalar field whose screen derivatives are (fx, fy).
const surfaceBasis = () => {
  const dpx = dFdx(positionView), dpy = dFdy(positionView), n = normalViewGeometry;
  const r1 = cross(dpy, n), r2 = cross(n, dpx);
  const det = dot(dpx, r1);
  const k = sign(det).div(max(abs(det), 1e-12));
  return { r1: r1.mul(k), r2: r2.mul(k) };
};

/**
 * Triplanar PBR sample. p: coordinates in metres (object or world), n: unit normal in the same space,
 * layer: int node, scale: repeats per metre. Returns { col, rough, height, ao, grad } where grad is the
 * view-space surface gradient of the layer's relief (subtract it from the normal, scaled by strength).
 */
export const triplanar = (p, n, layer, scale, topOnly = false, oneAxis = false) =>
  (Q.surface === 'lite' || oneAxis ? dominantPlanar(p, n, layer, scale) : topOnly ? topPlanar(p, layer, scale) : fullTriplanar(p, n, layer, scale));

/**
 * Top-down projection only, for surfaces known to face straight up (ground triangles whose normals are all within ~10 degrees
 * of +y: the other two projections weigh |n|^4 < 1e-3 there). Same outputs as fullTriplanar for them with 3 fetches, not 9.
 */
const topPlanar = (p, layer, scale) => {
  const uvv = p.mul(scale).xz;
  const c = texture(pbrCol, uvv).depth(layer).xyz;
  const nm = texture(pbrNrm, uvv).depth(layer).xyz.mul(2).sub(1);
  const r = texture(pbrRha, uvv).depth(layer).xyz;
  const { r1, r2 } = surfaceBasis();
  const dx = dFdx(p), dy = dFdy(p);
  const gX = r1.mul(dx.x).add(r2.mul(dy.x)), gZ = r1.mul(dx.z).add(r2.mul(dy.z));
  const sl = nm.xy.div(max(nm.z, 0.25)).negate();
  return { col: c, rough: r.x, height: r.y, ao: r.z, grad: gX.mul(sl.x).add(gZ.mul(sl.y)) };
};

/** Mobile path: one projection on the dominant axis (3 texture reads instead of 9). Same outputs as triplanar. */
const dominantPlanar = (p, n, layer, scale) => {
  const a = abs(n);
  const useY = a.y.greaterThanEqual(a.x).and(a.y.greaterThanEqual(a.z));
  const useX = a.x.greaterThan(a.z);
  const q = p.mul(scale);
  const uvv = select(useY, q.xz, select(useX, q.zy, q.xy));
  const c = texture(pbrCol, uvv).depth(layer).xyz;
  const nm = texture(pbrNrm, uvv).depth(layer).xyz.mul(2).sub(1);
  const r = texture(pbrRha, uvv).depth(layer).xyz;
  const { r1, r2 } = surfaceBasis();
  const dx = dFdx(p), dy = dFdy(p);
  const gX = r1.mul(dx.x).add(r2.mul(dy.x)), gY = r1.mul(dx.y).add(r2.mul(dy.y)), gZ = r1.mul(dx.z).add(r2.mul(dy.z));
  const gU = select(useY, gX, select(useX, gZ, gX)), gV = select(useY, gZ, gY);
  const sl = nm.xy.div(max(nm.z, 0.25)).negate();
  return { col: c, rough: r.x, height: r.y, ao: r.z, grad: gU.mul(sl.x).add(gV.mul(sl.y)) };
};

const fullTriplanar = (p, n, layer, scale) => {
  const w0 = pow(abs(n), vec3(4));
  const w = w0.div(w0.x.add(w0.y).add(w0.z).add(1e-5));
  const q = p.mul(scale);
  const uvX = q.zy, uvY = q.xz, uvZ = q.xy;
  const sampleAll = (uvv) => ({
    c: texture(pbrCol, uvv).depth(layer),
    nm: texture(pbrNrm, uvv).depth(layer).xyz.mul(2).sub(1),
    r: texture(pbrRha, uvv).depth(layer).xyz,
  });
  const X = sampleAll(uvX), Y = sampleAll(uvY), Z = sampleAll(uvZ);
  const col = X.c.xyz.mul(w.x).add(Y.c.xyz.mul(w.y)).add(Z.c.xyz.mul(w.z));
  const rha = X.r.mul(w.x).add(Y.r.mul(w.y)).add(Z.r.mul(w.z));
  // view-space gradients of the three coordinates
  const { r1, r2 } = surfaceBasis();
  const dx = dFdx(p), dy = dFdy(p);
  const gX = r1.mul(dx.x).add(r2.mul(dy.x)), gY = r1.mul(dx.y).add(r2.mul(dy.y)), gZ = r1.mul(dx.z).add(r2.mul(dy.z));
  // slope = -t.xy / t.z per projection; plane X maps (u, v) = (z, y), plane Y (x, z), plane Z (x, y)
  const slope = (t) => t.xy.div(max(t.z, 0.25)).negate();
  const sX = slope(X.nm), sY = slope(Y.nm), sZ = slope(Z.nm);
  const grad = gZ.mul(sX.x).add(gY.mul(sX.y)).mul(w.x)
    .add(gX.mul(sY.x).add(gZ.mul(sY.y)).mul(w.y))
    .add(gX.mul(sZ.x).add(gY.mul(sZ.y)).mul(w.z));
  return { col, rough: rha.x, height: rha.y, ao: rha.z, grad };
};

/** Broad directional swells plus one mip-filtered tangent normal. Returns world xz slopes. */
export const waterSlope = (pw, base = null, fineOffset = null) => {
  const t = time;
  const n = base ?? texture(waterDetail, pw.xz.mul(WATER_UV_SCALE).add(vec2(t.mul(0.009), t.mul(-0.006))));
  const normalZ = max(n.b.mul(2).sub(1), 0.4);
  const swellA = cos(pw.x.mul(0.05).add(pw.z.mul(0.02)).add(t.mul(0.75)));
  const swellB = cos(pw.x.mul(-0.013).add(pw.z.mul(0.045)).sub(t.mul(0.52)));
  let sx = n.r.mul(2).sub(1).div(normalZ)
    .add(swellA.mul(0.16)).add(swellB.mul(-0.08));
  let sz = n.g.mul(2).sub(1).div(normalZ)
    .add(swellA.mul(0.1)).add(swellB.mul(0.14));
  if (Q.surface !== 'lite') {
    const fine = texture(waterDetail, pw.xz.mul(WATER_UV_SCALE * 2.4).add(fineOffset ?? vec2(t.mul(-0.02), t.mul(0.015))));
    const fineZ = max(fine.b.mul(2).sub(1), 0.4);
    sx = sx.add(fine.r.mul(2).sub(1).div(fineZ).mul(0.2));
    sz = sz.add(fine.g.mul(2).sub(1).div(fineZ).mul(0.2));
  }
  return vec2(sx, sz);
};

/** Returns the water slope as a view-space surface gradient for arbitrary surfaces. */
export const waterGrad = (pw, base = null) => {
  const { r1, r2 } = surfaceBasis();
  const slopes = waterSlope(pw, base);
  const dx = dFdx(pw), dy = dFdy(pw);
  const gX = r1.mul(dx.x).add(r2.mul(dy.x)), gZ = r1.mul(dx.z).add(r2.mul(dy.z));
  return gX.mul(slopes.x).add(gZ.mul(slopes.y));
};

// Terrain uses this field repeatedly per pixel. Bake a seamless gradient
// field once, with wrapped lattice indices so the mip chain also tiles cleanly.
function meadowNoise() {
  const cells = 64, size = 256, pixels = new Uint8Array(size * size);
  const gx = new Float32Array(cells ** 2), gy = new Float32Array(cells ** 2);
  let seed = 257;
  for (let i = 0; i < gx.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const angle = seed * (2 * Math.PI / 4294967296);
    gx[i] = Math.cos(angle);
    gy[i] = Math.sin(angle);
  }
  const slope = (x, y, u, v) => {
    const i = (y % cells) * cells + x % cells;
    return gx[i] * u + gy[i] * v;
  };
  for (let i = 0; i < pixels.length; i++) {
    const px = (i % size + 0.5) * cells / size, py = (Math.floor(i / size) + 0.5) * cells / size;
    const x = Math.floor(px), y = Math.floor(py), u = px - x, v = py - y;
    const a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
    const top = slope(x, y, u, v) * (1 - a) + slope(x + 1, y, u - 1, v) * a;
    const bottom = slope(x, y + 1, u, v - 1) * (1 - a) + slope(x + 1, y + 1, u - 1, v - 1) * a;
    pixels[i] = Math.round(127.5 + 155 * (top * (1 - b) + bottom * b));
  }
  const map = new THREE.DataTexture(pixels, size, size, THREE.RedFormat);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return map;
}
const meadow = meadowNoise();
export const macro = (pw, freq = 0.035) => texture(meadow, pw.xz.mul(freq / 64)).r;


export const TURF_TILE = 6; // metres
/**
 * Meadow turf close up, baked once: tufts of tapered blades drawn from above into one small tile. RG = slope of their
 * relief (the bump map), B = brightness (dark roots, sunlit tips; 0.5 = leave the ground as it is), A = straw.
 * One mip-mapped fetch stands in for tens of thousands of real blades.
 */
export const turfMap = (() => {
  const n = 512, px = n / TURF_TILE, H = new Float32Array(n * n), lum = new Float32Array(n * n).fill(1), straw = new Float32Array(n * n);
  let seed = 90210;
  const r = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  const blade = (x0, y0, ang, len, wid, bright, dry) => {
    const dx = Math.cos(ang), dy = Math.sin(ang), steps = Math.ceil(len * 2), bow = (r() - 0.5) * 0.5;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps, w = wid * (1 - t * 0.85), cx = x0 + (dx - dy * bow * t) * len * t, cy = y0 + (dy + dx * bow * t) * len * t;
      for (let j = Math.floor(cy - w); j <= cy + w; j++) for (let i = Math.floor(cx - w); i <= cx + w; i++) {
        const d = Math.hypot(i - cx, j - cy) / w;
        if (d > 1) continue;
        const k = ((j % n) + n) % n * n + ((i % n) + n) % n, h = (0.25 + 0.75 * Math.sin(t * 2.2)) * (1 - d * d * 0.7);
        if (h <= H[k]) continue; // (the higher blade is the one seen)
        H[k] = h; lum[k] = 0.55 + bright * t; straw[k] = dry * t;
      }
    }
  };
  for (let c = 0; c < 760; c++) {
    const x = r() * n, y = r() * n, lush = r(), count = 3 + Math.floor(r() * 4);
    for (let b = 0; b < count; b++) blade(x + (r() - 0.5) * 5, y + (r() - 0.5) * 5, r() * 6.2832, (0.07 + 0.11 * r()) * px, 1.1 + r() * 0.6, 0.45 + 0.4 * lush, r() < 0.35 ? 1 : 0);
  }
  const data = new Uint8Array(n * n * 4), at = (x, y) => H[((y + n) % n) * n + ((x + n) % n)], q = (v) => Math.max(0, Math.min(255, Math.round(127.5 + v * 127.5)));
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const k = y * n + x;
    data[k * 4] = q((at(x + 1, y) - at(x - 1, y)) * 0.4); data[k * 4 + 1] = q((at(x, y + 1) - at(x, y - 1)) * 0.4);
    data[k * 4 + 2] = Math.min(255, lum[k] * 127.5); data[k * 4 + 3] = straw[k] * 255;
  }
  const t = new THREE.DataTexture(data, n, n);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
})();

/** View-space surface gradient for a tangent-space normal sample on real UVs (no tangents needed). */
export const uvGrad = (nm, uvNode, strength = 1) => {
  const { r1, r2 } = surfaceBasis();
  const du = dFdx(uvNode), dv = dFdy(uvNode);
  const gU = r1.mul(du.x).add(r2.mul(dv.x)), gV = r1.mul(du.y).add(r2.mul(dv.y));
  const s = nm.xy.div(max(nm.z, 0.25)).negate().mul(strength);
  return gU.mul(s.x).add(gV.mul(s.y));
};

/** View-space surface gradients of the three coordinates of p (any space), for procedural relief. */
export const coordGrads = (p) => {
  const { r1, r2 } = surfaceBasis();
  const dx = dFdx(p), dy = dFdy(p);
  return { gX: r1.mul(dx.x).add(r2.mul(dy.x)), gY: r1.mul(dx.y).add(r2.mul(dy.y)), gZ: r1.mul(dx.z).add(r2.mul(dy.z)) };
};

/**
 * Brushed metal (ART.md metals): fine horizontal streaks as a height field h(y) in object space, returned as a
 * view-space surface gradient. Two octaves, wobbled so the lines never read as a perfect grating.
 */
export const brushedGrad = (p, amp = 0.0009) => {
  const { gY } = coordGrads(p);
  const wob = sin(p.x.mul(2.7).add(p.z.mul(3.3))).mul(3);
  const d1 = cos(p.y.mul(310).add(wob)).mul(310), d2 = cos(p.y.mul(123).sub(wob.mul(0.7))).mul(123 * 0.6);
  const grain = mx_noise_float(vec3(p.x.mul(3), p.y.mul(420), p.z.mul(3))).mul(0.6).add(0.7);
  return gY.mul(d1.add(d2).mul(grain).mul(amp));
};

if (typeof window !== 'undefined') window.__pbr = () => ({ pbrCol, pbrNrm, pbrRha, layerMean, compression: COMPRESSION }); // tools/tests
