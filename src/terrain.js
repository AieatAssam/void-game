// Countryside terrain around the town: a heightfield that starts flat at the city limits and rolls out into
// hills, ridges and distant mountains, with carved lakes, a meandering river, a patchwork of farm fields
// behind hedgerows, forests and rocky outcrops. Materials height-blend scanned layers (grass, forest floor,
// dirt, rock, shore) by slope, altitude and painted splat masks. Scenery (trees, rocks, hedges, barns,
// windmills, cows) is placed on the surface by the city from `scatter()`.
import * as THREE from 'three/webgpu';
import {
  Fn, vec2, vec3, vec4, float, int, attribute, positionWorld, normalWorldGeometry, normalViewGeometry, mix, smoothstep, min, max, pow, dot,
  normalize, clamp, texture, sin, cos, abs, length, uv, positionView, cameraViewMatrix, time, select, viewportDepthTexture, cameraNear, cameraFar,
  perspectiveDepthToViewZ, screenUV, If, Discard, uniform, uniformArray,
} from 'three/tsl';
import { pbrCol, pbrNrm, pbrRha, waterDetail, WATER_UV_SCALE, causticDetail, CAUSTICS_ENABLED, L, triplanar, waterSlope, macro, turfMap, TURF_TILE } from './pbr.js';
import { positionGeometry, normalGeometry } from 'three/tsl';
import { surfaceOn, viewScale, rimCracks, crackCol } from './surface.js';
import { sunDir, causticDaylight, Fixed } from './look.js';
import { Q } from './quality.js';
import { MAX_HOLES } from './hole.js';
import { SHADOW_LAYER } from './look.js';

import { makeNoise, smooth } from './noise.js';
const _wv = new THREE.Vector3();
const WATER_DEPTH_RANGE = 8;
const RIVER_FLOW_ENABLED = typeof location !== 'undefined' && new URLSearchParams(location.search).has('riverFlow');

export class Terrain {
  /**
   * region (Phase 2, docs/PHASE2.md): { bound, pads: [{ x, z, r }], roads: [[[x, z], ...], ...] } - a wider play area
   * with gentle hills (mountains only past the bound), flattened settlement pads and road corridors.
   */
  constructor(seed, half, { beach = false, farm = false, region = null, holes = null, noMesh = false, defer = false } = {}) {
    this.half = half;
    this.region = region;
    this.holes = holes;
    this.beach = beach;
    this.farm = farm; // County Fair: a denser patchwork of fields hugging the town
    this.waterSdfEnabled = !!region && typeof location !== 'undefined' && new URLSearchParams(location.search).has('waterSdf');
    this.nz = makeNoise(seed ^ 0x7e55a1);
    this.water = beach ? -0.02 : -0.9;
    const r = this.nz.rnd;
    // river: meanders past one side of town (not on the coast side)
    this.river = beach ? null : { side: Math.floor(r() * 4), off: half + 70 + r() * 50, amp: 30 + r() * 30, freq: 1 / (110 + r() * 80), ph: r() * 6.28 };
    this.rng = r;
    if (!defer) this.fields = this.layoutFields(r); // (defer: buildGen lays the fields out in slices first)
    if (region) this.prepRegion();
    this.group = new THREE.Group();
    this.still = new Fixed(); // the land's sectors never move
    this.group.add(this.still);
    if (!noMesh && !defer) this.build(); // (noMesh: a height probe for planning; defer: the caller runs buildGen in slices)
  }

  /**
   * Region: the country is an island. The coast (an irregular ring, coastR) is the edge of the map; past it the land
   * shelves into the sea. Along one stretch of coast a snowy mountain range rises inland.
   */
  coastR(x, z) {
    const a = Math.atan2(z, x), B = this.region.bound;
    return B * 0.92 + this.nz.fbm(Math.cos(a) * 1.7 + 40, Math.sin(a) * 1.7 - 12, 3) * B * 0.17;
  }

  /** 0..1: the mountain range (main.js stops the hole at the foothills: the rim can't sit on a slope this steep). */
  mountain(x, z) {
    const dc = this.coastR(x, z) - Math.hypot(x, z);
    this.ridgeA ??= Math.atan2(this.nz.noise(3.3, 7.7), this.nz.noise(-5.1, 2.9));
    let da = Math.atan2(z, x) - this.ridgeA;
    da = Math.abs(Math.atan2(Math.sin(da), Math.cos(da)));
    return (1 - smooth(0.3, 0.75, da)) * smooth(30, 200, dc) * (1 - smooth(380, 640, dc));
  }

  island(x, z, h) {
    const dc = this.coastR(x, z) - Math.hypot(x, z); // + inland, - offshore
    const mt = this.mountain(x, z);
    if (mt > 0) h += mt * mt * (3 - 2 * mt) * (this.nz.ridged(x / 230 + 9, z / 230 - 4, 4) * 62 + 20);
    const land = smooth(-60, 45, dc);
    return h * land + (1 - land) * (-3 - 28 * smooth(0, 380, -dc));
  }

  /** Signed distance outside the town square (negative inside). */
  outside(x, z) { return Math.max(Math.abs(x), Math.abs(z)) - this.half; }

  /**
   * Hide the water plane when no water can be on screen. The plane is huge (always "in view") and its depth fade copies the
   * whole depth buffer, so a town with no sea in sight still paid ~5% of the frame for it. A grid of view rays is cast at the
   * water level; the plane stays if any lands on a sector that dips below the water line, beyond the land's edge (open sea),
   * or misses the plane (above the horizon). Called every frame.
   */
  showWater(camera) {
    const { S, wetKeys, E } = this.wetInfo, cp = camera.position, dry = this.half - 0.3;
    camera.updateMatrixWorld();
    let wet = false;
    for (let i = 0; i <= 16 && !wet; i++) {
      for (let j = 0; j <= 12; j++) {
        _wv.set(i / 8 - 1, j / 6 - 1, 1).unproject(camera).sub(cp);
        if (_wv.y > -1e-3) { wet = true; break; }
        const t = (this.water - cp.y) / _wv.y, x = cp.x + _wv.x * t, z = cp.z + _wv.z * t;
        if (Math.abs(x) < dry && Math.abs(z) < dry) continue; // (masked out: the town is dry land)
        if (Math.abs(x) > E || Math.abs(z) > E) { wet = true; break; }
        const kx = Math.floor(x / S), kz = Math.floor(z / S);
        if (wetKeys.has(kx * 4096 + kz) || wetKeys.has((kx + 1) * 4096 + kz) || wetKeys.has((kx - 1) * 4096 + kz) || wetKeys.has(kx * 4096 + kz + 1) || wetKeys.has(kx * 4096 + kz - 1)) { wet = true; break; }
      }
    }
    this.waterMesh.visible = wet;
    this.updateWaterSdf(camera.position);
  }

  updateWaterSdf(camera) {
    if (!this.waterSdfEnabled || !camera || !this.waterSdfSegments) return;
    const stats = this.waterSdfStats;
    const player = this.holes?.value?.[0], x = player?.z > 0 ? player.x : camera.x, z = player?.z > 0 ? player.y : camera.z;
    const cx = Math.round(x / 64) * 64, cz = Math.round(z / 64) * 64;
    if (!this.waterSdfBuild && (!this.waterSdfActive.value || Math.abs(cx - this.waterSdfCenter.x) >= 64 || Math.abs(cz - this.waterSdfCenter.z) >= 64)) {
      this.waterSdfBuild = { x: cx - 256, z: cz - 256, row: 0, collect: 0, candidates: [], index: 0, pixels: new Uint8Array(256 * 256 * 2), signs: new Uint8Array(256 * 256), phase: 'sign' };
      stats.rebuilds++;
    }
    const b = this.waterSdfBuild;
    if (!b) return;
    const t0 = performance.now(), limit = t0 + 0.8, cs = this.cs, H = this.H, n = cs.length;
    const cell = (v) => { let lo = 0, hi = n - 2; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cs[m] <= v) lo = m; else hi = m - 1; } return lo; };
    const height = (x, z) => {
      const i = cell(x), j = cell(z), u = Math.max(0, Math.min(1, (x - cs[i]) / (cs[i + 1] - cs[i]))), v = Math.max(0, Math.min(1, (z - cs[j]) / (cs[j + 1] - cs[j])));
      const a = j * n + i, q = a + 1, c = (j + 1) * n + i, d = c + 1;
      return u + v <= 1 ? H[a] * (1 - u - v) + H[q] * u + H[c] * v : H[q] * (1 - v) + H[c] * (1 - u) + H[d] * (u + v - 1);
    };
    while (performance.now() < limit) {
      if (b.phase === 'sign') {
        if (b.row === 256) { b.phase = 'collect'; continue; }
        const j = b.row++, z = b.z + (j + 0.5) * 2;
        for (let i = 0; i < 256; i++) {
          const x = b.x + (i + 0.5) * 2, k = j * 256 + i, wet = this.water > height(x, z);
          b.signs[k] = wet ? 1 : 0; b.pixels[k * 2] = wet ? 255 : 0;
          const gx = Math.floor(x / 10), gz = Math.floor(z / 10), h = (Math.imul(gx, 374761393) + Math.imul(gz, 668265263)) | 0;
          b.pixels[k * 2 + 1] = (h ^ (h >>> 13)) & 255;
        }
      } else if (b.phase === 'collect') {
        if (b.collect === this.waterSdfSegments.length) { b.phase = 'raster'; continue; }
        const k = b.collect; b.collect += 4; const s = this.waterSdfSegments;
        if (Math.max(s[k], s[k + 2]) >= b.x - 16 && Math.min(s[k], s[k + 2]) <= b.x + 528 && Math.max(s[k + 1], s[k + 3]) >= b.z - 16 && Math.min(s[k + 1], s[k + 3]) <= b.z + 528) b.candidates.push(k);
      } else if (b.phase === 'raster') {
        if (b.index === b.candidates.length) { b.phase = 'upload'; continue; }
        const k = b.candidates[b.index++], s = this.waterSdfSegments, ax = s[k], az = s[k + 1], dx = s[k + 2] - ax, dz = s[k + 3] - az, len2 = dx * dx + dz * dz;
        const i0 = Math.max(0, Math.floor((Math.min(ax, ax + dx) - 16 - b.x) / 2)), i1 = Math.min(255, Math.ceil((Math.max(ax, ax + dx) + 16 - b.x) / 2));
        const j0 = Math.max(0, Math.floor((Math.min(az, az + dz) - 16 - b.z) / 2)), j1 = Math.min(255, Math.ceil((Math.max(az, az + dz) + 16 - b.z) / 2));
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const x = b.x + (i + 0.5) * 2, z = b.z + (j + 0.5) * 2, u = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2)) : 0;
          const dist = Math.hypot(x - ax - u * dx, z - az - u * dz);
          if (dist > 16) continue;
          const p = j * 256 + i, old = Math.abs(b.pixels[p * 2] / 255 * 32 - 16);
          if (dist < old) b.pixels[p * 2] = Math.round(((b.signs[p] ? dist : -dist) + 16) / 32 * 255);
        }
      } else {
        this.waterSdfTexture.image.data.set(b.pixels);
        this.waterSdfTexture.needsUpdate = true;
        this.waterSdfOrigin.value.set(b.x, b.z);
        this.waterSdfActive.value = 1;
        this.waterSdfCenter = { x: b.x + 256, z: b.z + 256 };
        stats.uploadBytes = b.pixels.byteLength; stats.uploads = (stats.uploads || 0) + 1;
        this.waterSdfBuild = null;
        break;
      }
    }
    const ms = performance.now() - t0;
    stats.slices++; stats.lastSliceMs = ms; stats.maxSliceMs = Math.max(stats.maxSliceMs, ms);
  }

  /** Region: pad heights (the land they sit on, above water) and road segments for the corridor test. */
  prepRegion() {
    const g = this.region;
    for (const p of g.pads) p.h = Math.max(this.water + 1.2, this.rawHeight(p.x, p.z));
    this.segs = [];
    for (const road of g.roads) for (let i = 1; i < road.length; i++) this.segs.push([...road[i - 1], ...road[i]]);
    // coarse bucket grid so the corridor test only visits nearby segments
    this.segGrid = new Map();
    const C = 120;
    for (const sg of this.segs) {
      const [x0, z0, x1, z1] = sg;
      for (let gx = Math.floor((Math.min(x0, x1) - 40) / C); gx <= Math.floor((Math.max(x0, x1) + 40) / C); gx++) {
        for (let gz = Math.floor((Math.min(z0, z1) - 40) / C); gz <= Math.floor((Math.max(z0, z1) + 40) / C); gz++) {
          const k = gx * 4096 + gz;
          if (!this.segGrid.has(k)) this.segGrid.set(k, []);
          this.segGrid.get(k).push(sg);
        }
      }
    }
    this.segC = C;
  }

  /** Region: distance to the nearest road centre line (Infinity when none is near). */
  roadDist(x, z) {
    if (!this.segGrid) return Infinity;
    const list = this.segGrid.get(Math.floor(x / this.segC) * 4096 + Math.floor(z / this.segC));
    if (!list) return Infinity;
    let best = Infinity;
    for (const [x0, z0, x1, z1] of list) {
      const dx = x1 - x0, dz = z1 - z0, t = Math.max(0, Math.min(1, ((x - x0) * dx + (z - z0) * dz) / (dx * dx + dz * dz || 1)));
      best = Math.min(best, Math.hypot(x - x0 - dx * t, z - z0 - dz * t));
    }
    return best;
  }

  riverDist(x, z) {
    const rv = this.river;
    if (!rv) return Infinity;
    // rotate world so the river runs along +x at z = off
    const [u, v] = [[x, z], [z, -x], [-x, -z], [-z, x]][rv.side];
    const c = rv.off + Math.sin(u * rv.freq + rv.ph) * rv.amp + Math.sin(u * rv.freq * 2.7 + 1.3) * rv.amp * 0.25;
    return Math.abs(v - c);
  }

  /** Farm patchwork: rotated rectangles in a band around town. */
  layoutFields(r) {
    const it = this.fieldsGen(r);
    let step;
    while (!(step = it.next()).done);
    return step.value;
  }

  *fieldsGen(r) {
    const out = [], self = this;
    const pass = function* (tries, want, spread, avoidPads) {
      for (let k = 0; k < tries && out.length < want; k++) {
        if (k % 60 === 59) yield;
        const a = r() * Math.PI * 2, d = self.half + 55 + r() * spread;
        const x = Math.cos(a) * d, z = Math.sin(a) * d;
        if (self.beach && z > self.half - 20) continue;
        const f = { x, z, w: 30 + r() * 45, h: 25 + r() * 40, rot: Math.round(a / (Math.PI / 2)) * Math.PI / 2 + (r() - 0.5) * 0.35, crop: Math.floor(r() * 4) };
        if (out.some((o) => Math.hypot(o.x - x, o.z - z) < (o.w + f.w) * 0.55)) continue;
        if (self.riverDist(x, z) < Math.max(f.w, f.h) * 0.6 + 12) continue;
        if (avoidPads && self.region.pads.some((p) => Math.hypot(p.x - x, p.z - z) < p.r + Math.max(f.w, f.h) * 0.6 + 10)) continue;
        if (avoidPads && Math.max(Math.abs(x), Math.abs(z)) - Math.max(f.w, f.h) * 0.6 < self.half + 440) continue; // (the town's land stays as it was)
        if ([[0, 0], [f.w / 2, f.h / 2], [-f.w / 2, f.h / 2], [f.w / 2, -f.h / 2], [-f.w / 2, -f.h / 2]]
          .some(([u, v]) => self.nz.fbm((x + u) / 210 - 9.4, (z + v) / 210 + 2.2, 3) > 0.06)) continue; // no fields in lakes
        out.push(f);
      }
    };
    // the town's own fields first, with the same draws, so the region grows the very land the town sat in
    yield* pass(...(this.farm ? [140, 44, 200] : [60, 26, 260]), false);
    this.baseFields = out.length;
    if (this.region) yield* pass(1500, 280 + out.length, this.region.bound - this.half - 120, true);
    return out;
  }

  /** Which field (if any) covers (x, z), with the local coordinates inside it. */
  fieldAt(x, z) {
    if (!this.fields) return null; // (a deferred terrain before its fields are laid out; a planning probe)
    // 64 m bucket grid over the fields (rebuilt if the list changes): heights, splats and scatter all ask this
    if (this.fieldGridN !== this.fields.length) {
      this.fieldGridN = this.fields.length;
      this.fieldGrid = new Map();
      for (const f of this.fields) {
        const R = Math.hypot(f.w, f.h) / 2 + 1;
        for (let i = Math.floor((f.x - R) / 64); i <= Math.floor((f.x + R) / 64); i++) for (let j = Math.floor((f.z - R) / 64); j <= Math.floor((f.z + R) / 64); j++) {
          const k = i * 4096 + j;
          if (!this.fieldGrid.has(k)) this.fieldGrid.set(k, []);
          this.fieldGrid.get(k).push(f);
        }
      }
    }
    const list = this.fieldGrid.get(Math.floor(x / 64) * 4096 + Math.floor(z / 64));
    if (!list) return null;
    for (const f of list) {
      const c = Math.cos(f.rot), s = Math.sin(f.rot), dx = x - f.x, dz = z - f.z;
      const u = dx * c + dz * s, v = -dx * s + dz * c;
      if (Math.abs(u) < f.w / 2 && Math.abs(v) < f.h / 2) return { f, u, v, edge: Math.min(f.w / 2 - Math.abs(u), f.h / 2 - Math.abs(v)) };
    }
    return null;
  }

  /** Forest density 0..1 (clumps of woodland away from town, fields and water). */
  forest(x, z) {
    const d = this.outside(x, z);
    if (d < 45) return 0;
    const n = this.nz.fbm(x / 170 + 11.3, z / 170 - 4.1, 4);
    let f = smooth(-0.04, 0.1, n) * smooth(40, 80, d);
    if (this.region && d > 380) { // Phase 2: great woodland tracts on a broader scale (away from the town's own land)
      const big = smooth(0.0, 0.16, this.nz.fbm(x / 430 + 3.1, z / 430 - 7.4, 3)) * smooth(380, 520, d);
      f = Math.max(f, big * smooth(20, 80, this.coastR(x, z) - Math.hypot(x, z))); // (not on the beaches)
    }
    return f;
  }

  heightAt(x, z) {
    if (this.H && this.region) return this.sampleH(x, z); // (built: the slope-limited grid is the ground)
    const h = this.rawHeight(x, z);
    const g = this.region;
    if (!g) return h;
    // settlement pads: level ground with a soft shoulder
    let out = h;
    for (const p of g.pads) {
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < p.r + 70) out = p.h + (out - p.h) * smooth(p.r, p.r + 70, d);
    }
    // roads: a levelled corridor; over water it becomes a causeway
    const rd = this.roadDist(x, z);
    if (rd < 30) {
      const bed = Math.max(out, this.water + 0.9);
      const k = 1 - smooth(9, 30, rd);
      out = out + (bed - out) * k;
    }
    return out;
  }

  rawHeight(x, z) {
    const { nz } = this;
    const d = this.outside(x, z);
    const w = smooth(3, 45, d); // flat apron at the city limits
    // hills swell into mountains toward the horizon; in the region the play area stays rolling and the
    // mountains rise only past its bound (the map edge)
    // (the region keeps the town's hills near it - the breakout swap must not move a lake - and eases into its own
    // gentler play area, with the mountains past the bound)
    const townGrow = 0.85 + smooth(60, 900, d) * 2.4;
    const grow = this.region ? townGrow + (1.25 - townGrow) * smooth(260, 560, d) : townGrow; // (rolling hills in the region)
    let h = nz.fbm(x / 240, z / 240, 5) * 30 * grow
      + nz.ridged(x / 170 + 3.7, z / 170 - 1.2, 4) * 14 * (grow - 0.55)
      + nz.fbm(x / 55 + 7.1, z / 55, 3) * 1.1
      + nz.noise(x / 9, z / 9) * 0.18;
    h = Math.max(h, -3) + 1.5;
    // lakes: low basins filled by the water plane
    const lake = nz.fbm(x / 210 - 9.4, z / 210 + 2.2, 3);
    h -= smooth(0.12, 0.3, lake) * (h + 3.8);
    // river channel with soft banks
    const rd = this.riverDist(x, z);
    if (rd < 30) h = h * smooth(4, 26, rd) + (-2.2 + rd * 0.12) * (1 - smooth(4, 26, rd));
    // fields are levelled
    const fa = this.fieldAt(x, z);
    if (fa) h = h * 0.35 + Math.max(0.3, h * 0.2) * 0.65 * smooth(0, 6, fa.edge) + h * 0.65 * (1 - smooth(0, 6, fa.edge));
    // coast: the land slides under the sea beyond the beach
    if (this.beach) h = h * (1 - smooth(this.half - 30, this.half + 5, z)) - smooth(this.half, this.half + 90, z) * 9;
    if (this.region) h = this.island(x, z, h);
    return h * w - 0.08;
  }

  /**
   * Region: no hillside steeper than `max` (rise per metre). Any node standing more than max x distance above a
   * neighbour is lowered, repeatedly, until nothing moves (it only ever lowers, so basins and coasts keep their shape).
   * The rolling land is untouched (median slope 0.14, 90th percentile 0.33); what goes are the 3% of cliffs up to 1.9 that
   * a 20-60 m hole's rim hung in the air over. Exempt: the town and its surrounds (the breakout must not move a thing),
   * the mountains (a wall on purpose) and the settlement pads (level by design).
   */
  *limitSlopes(H, cs, max) {
    // per-node limit: exempt nodes never move; round the town the limit eases in over 140 m (a hard edge left steps)
    const n = cs.length, g = this.region, lim = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      if (i === 0 && j % 24 === 0) yield;
      const x = cs[i], z = cs[j], d = Math.max(Math.abs(x), Math.abs(z)) - this.half;
      lim[j * n + i] = d < 420 || this.mountain(x, z) > 0.15 || g.pads.some((p) => Math.hypot(x - p.x, z - p.z) < p.r + 12)
        ? Infinity : max + 3 * (1 - smooth(420, 560, d));
    }
    for (let pass = 0; pass < 40; pass++) {
      let moved = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const k = j * n + i, m = lim[k];
        if (m === Infinity) continue;
        let h = H[k];
        if (i > 0) h = Math.min(h, H[k - 1] + m * (cs[i] - cs[i - 1]));
        if (i < n - 1) h = Math.min(h, H[k + 1] + m * (cs[i + 1] - cs[i]));
        if (j > 0) h = Math.min(h, H[k - n] + m * (cs[j] - cs[j - 1]));
        if (j < n - 1) h = Math.min(h, H[k + n] + m * (cs[j + 1] - cs[j]));
        if (h < H[k] - 1e-4) { H[k] = h; moved++; }
      }
      yield;
      if (!moved) break;
    }
  }

  /** Height from the built mesh grid (bilinear): cheap enough for every mover every frame, and matches what's drawn. */
  sampleH(x, z) {
    const cs = this.cs, n = cs.length;
    const idx = (v) => { // last index with cs[i] <= v
      let lo = 0, hi = n - 2;
      if (v <= cs[0]) return 0;
      if (v >= cs[n - 1]) return n - 2;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cs[m] <= v) lo = m; else hi = m - 1; }
      return lo;
    };
    const i = idx(x), j = idx(z);
    const u = Math.min(1, Math.max(0, (x - cs[i]) / (cs[i + 1] - cs[i]))), v = Math.min(1, Math.max(0, (z - cs[j]) / (cs[j + 1] - cs[j])));
    const H = this.H, a = H[j * n + i], b = H[j * n + i + 1], c = H[(j + 1) * n + i], d = H[(j + 1) * n + i + 1];
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  }

  normalAt(x, z, out = new THREE.Vector3()) {
    const e = 0.8;
    return out.set(this.heightAt(x - e, z) - this.heightAt(x + e, z), 2 * e, this.heightAt(x, z - e) - this.heightAt(x, z + e)).normalize();
  }

  // ---------- mesh ----------
  axisCoords() {
    const g = this.region;
    // region: a uniform grid over the whole play area (coarser: the camera is hundreds of metres up), then the falloff
    const st = g ? Q.terrainStep * 3 : Q.terrainStep, inner = g ? g.bound : this.half + 130, R = g ? g.bound + 1600 : 1700, cs = [];
    for (let c = -inner; c <= inner + 1e-6; c += st) cs.push(c);
    let step = st, c = inner;
    const outer = [];
    while (c < R) { step = Math.min(g ? 90 : 70, step * 1.09); c += step; outer.push(c); }
    return [...outer.map((v) => -v).reverse(), ...cs, ...outer];
  }

  build() { for (const _ of this.buildGen()); } // eslint-disable-line no-unused-vars

  /** The mesh build as a generator: it yields every few rows so Phase 2 can build the region between frames. */
  *buildGen() {
    if (!this.fields) this.fields = yield* this.fieldsGen(this.rng); // (deferred construction)
    const cs = this.axisCoords(), n = cs.length;
    const pos = new Float32Array(n * n * 3), nrm = new Float32Array(n * n * 3), splat = new Float32Array(n * n * 4), extra = new Float32Array(n * n * 2);
    // pass 1: heights (vertices buried under the town skip the noise entirely)
    const H = new Float32Array(n * n), under = this.half - 4;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = cs[i], z = cs[j];
        H[j * n + i] = Math.abs(x) < under && Math.abs(z) < under ? -0.08 : this.heightAt(x, z);
      }
      if (j % 2 === 1) yield;
    }
    if (this.region) yield* this.limitSlopes(H, cs, 0.4);
    this.cs = cs;
    this.H = H;
    if (this.waterSdfEnabled) {
      const seg = [], pt = new Float64Array(6), ids = new Int32Array(3), xs = new Float64Array(3), zs = new Float64Array(3), n = cs.length;
      const addTriangle = (ia, ja, ib, jb, ic, jc) => {
        ids[0] = ja * n + ia; ids[1] = jb * n + ib; ids[2] = jc * n + ic;
        xs[0] = cs[ia]; xs[1] = cs[ib]; xs[2] = cs[ic]; zs[0] = cs[ja]; zs[1] = cs[jb]; zs[2] = cs[jc];
        let count = 0;
        for (let e = 0; e < 3; e++) {
          const q = (e + 1) % 3, h0 = H[ids[e]] - this.water, h1 = H[ids[q]] - this.water;
          let x, z;
          if (h0 === 0) { x = xs[e]; z = zs[e]; }
          else if (h0 * h1 < 0) { const t = h0 / (h0 - h1); x = xs[e] + (xs[q] - xs[e]) * t; z = zs[e] + (zs[q] - zs[e]) * t; }
          else continue;
          if (count && x === pt[0] && z === pt[1]) continue;
          if (count < 2) { pt[count * 2] = x; pt[count * 2 + 1] = z; count++; }
        }
        if (count === 2 && (pt[0] !== pt[2] || pt[1] !== pt[3])) seg.push(pt[0], pt[1], pt[2], pt[3]);
      };
      for (let j = 0; j < n - 1; j++) {
        for (let i = 0; i < n - 1; i++) {
          addTriangle(i, j, i, j + 1, i + 1, j); // [a,c,b], matching the rendered split
          addTriangle(i + 1, j, i, j + 1, i + 1, j + 1); // [b,c,d]
        }
        if (j % 2 === 1) yield;
      }
      this.waterSdfSegments = new Float32Array(seg);
      this.waterSdfStats = { enabled: true, segments: seg.length / 4, rebuilds: 0, slices: 0, lastSliceMs: 0, maxSliceMs: 0, uploadBytes: 0 };
      this.waterSdfOrigin = uniform(new THREE.Vector2());
      this.waterSdfActive = uniform(0);
      this.waterSdfTexture = new THREE.DataTexture(new Uint8Array(256 * 256 * 2), 256, 256, THREE.RGFormat, THREE.UnsignedByteType);
      this.waterSdfTexture.minFilter = this.waterSdfTexture.magFilter = THREE.LinearFilter;
      this.waterSdfTexture.wrapS = this.waterSdfTexture.wrapT = THREE.ClampToEdgeWrapping;
      this.waterSdfTexture.generateMipmaps = false;
      this.waterSdfTexture.colorSpace = THREE.NoColorSpace;
      this.waterSdfTexture.needsUpdate = true;
    }
    // Low-resolution baked seabed depth lets lite/mobile shade shorelines without a screen-depth copy.
    const waterHalf = this.region ? 5400 : 1800, depthSize = 256;
    const coordBrackets = (extent) => {
      const loAt = new Uint32Array(depthSize), hiAt = new Uint32Array(depthSize), tAt = new Float32Array(depthSize);
      for (let p = 0; p < depthSize; p++) {
        // The shader maps world edges to UV 0..1; bake each value at the matching texture texel centre.
        const x = ((p + 0.5) / depthSize * 2 - 1) * extent;
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cs[mid] <= x) lo = mid; else hi = mid; }
        loAt[p] = lo; hiAt[p] = hi;
        tAt[p] = Math.max(0, Math.min(1, (x - cs[lo]) / (cs[hi] - cs[lo] || 1)));
      }
      return [loAt, hiAt, tAt];
    };
    const [xLo, xHi, xT] = coordBrackets(waterHalf), [zLo, zHi, zT] = coordBrackets(waterHalf);
    const depthPixels = new Uint8Array(depthSize * depthSize * 4);
    for (let j = 0; j < depthSize; j++) {
      for (let i = 0; i < depthSize; i++) {
        const x0 = xLo[i], x1 = xHi[i], z0 = zLo[j], z1 = zHi[j], tx = xT[i], tz = zT[j];
        const a = H[z0 * n + x0] * (1 - tx) + H[z0 * n + x1] * tx;
        const b = H[z1 * n + x0] * (1 - tx) + H[z1 * n + x1] * tx;
        const ground = this.region
          ? tx + tz <= 1
            ? H[z0 * n + x0] * (1 - tx - tz) + H[z0 * n + x1] * tx + H[z1 * n + x0] * tz
            : H[z0 * n + x1] * (1 - tz) + H[z1 * n + x0] * (1 - tx) + H[z1 * n + x1] * (tx + tz - 1)
          : a * (1 - tz) + b * tz;
        const depth = Math.max(0, Math.min(WATER_DEPTH_RANGE, this.water - ground));
        const k = (j * depthSize + i) * 4;
        depthPixels[k] = Math.round(depth / WATER_DEPTH_RANGE * 255);
        depthPixels[k + 3] = 255;
      }
      if (j % 16 === 15) yield;
    }
    this.waterDepthTexture = new THREE.DataTexture(depthPixels, depthSize, depthSize, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.waterDepthTexture.minFilter = this.waterDepthTexture.magFilter = THREE.LinearFilter;
    this.waterDepthTexture.wrapS = this.waterDepthTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.waterDepthTexture.colorSpace = THREE.NoColorSpace;
    this.waterDepthTexture.needsUpdate = true;
    this.waterHalf = waterHalf;
    // pass 2: normals and moisture straight from the grid (no extra noise evaluations)
    const at = (i, j) => H[Math.min(n - 1, Math.max(0, j)) * n + Math.min(n - 1, Math.max(0, i))];
    const cx = (i) => cs[Math.min(n - 1, Math.max(0, i))];
    const v = new THREE.Vector3();
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const x = cs[i], z = cs[j], k = j * n + i, y = H[k];
        pos.set([x, y, z], k * 3);
        const dxs = cx(i + 1) - cx(i - 1) || 1, dzs = cx(j + 1) - cx(j - 1) || 1;
        v.set(-(at(i + 1, j) - at(i - 1, j)) / dxs, 1, -(at(i, j + 1) - at(i, j - 1)) / dzs).normalize();
        nrm.set([v.x, v.y, v.z], k * 3);
        if (Math.abs(x) < under && Math.abs(z) < under) continue; // under the town: nothing to paint
        const fa = this.fieldAt(x, z);
        // splat: x forest floor, y field (crop id + 1) / 4, z dirt tracks/erosion, w wet shore
        let dirt = Math.max(0, this.nz.fbm(x / 60 - 3, z / 60 + 5, 3) - 0.28) * 3 + (fa && fa.edge < 2.5 ? 0.6 : 0);
        // Phase 2: trodden earth - farmyards, the castle bailey, village lanes (region.js marks them)
        if (this.region?.dirt) for (const d of this.region.dirt) {
          const dd = Math.hypot(x - d.x, z - d.z);
          dirt += d.ring ? Math.max(0, 1 - Math.abs(dd - d.r) / d.w) * 1.2 : Math.max(0, 1 - dd / d.r) * 1.6;
        }
        // topographic moisture: hollows collect water (lush, dark), crests dry out; wildflower drifts in meadows
        const o = Math.max(1, Math.round(9 / Math.max(1, cx(i + 1) - x)));
        const avg = (at(i + o, j) + at(i - o, j) + at(i, j + o) + at(i, j - o)) / 4;
        extra.set([Math.max(-1, Math.min(1, (avg - y) * 0.6)), Math.max(0, this.nz.fbm(x / 25 + 40, z / 25 - 17, 3) - 0.12) * 4], k * 2);
        splat.set([this.forest(x, z), fa ? (fa.f.crop + 1) / 4 : 0, Math.min(1, dirt), 1 - smooth(0.1, 0.75, y - this.water)], k * 4);
      }
      if (j % 3 === 2) yield;
    }
    const idx = [];
    const h = this.half - 0.5;
    for (let j = 0; j < n - 1; j++) {
      for (let i = 0; i < n - 1; i++) {
        const x0 = cs[i], x1 = cs[i + 1], z0 = cs[j], z1 = cs[j + 1];
        if (Math.max(Math.abs(x0), Math.abs(x1)) < h && Math.max(Math.abs(z0), Math.abs(z1)) < h) continue; // under the town
        const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
      if (j % 16 === 15) yield;
    }
    yield;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('aSplat', new THREE.BufferAttribute(splat, 4));
    g.setAttribute('aExtra', new THREE.BufferAttribute(extra, 2));
    g.setIndex(new THREE.BufferAttribute(n * n > 65535 ? new Uint32Array(idx) : new Uint16Array(idx), 1));
    g.computeBoundingSphere();
    yield;
    // One material per kind of land (landKind): the full blend reads 24 scan texels a pixel, but where no rock, forest, dirt
    // or shore can show their weights are exactly zero, so those triangles draw a shader without them. Same pixels, less work.
    // region: the hole goes everywhere, so the land needs the cut too (switched per sector like the town's ground)
    this.solidMats = []; this.cutMats = [];
    for (let kind = 0; kind < 3; kind++) {
      this.solidMats.push(terrainMaterial(this.water, null, kind, !this.region));
      yield;
      if (this.holes) this.cutMats.push(terrainMaterial(this.water, this.holes, kind, !this.region));
      yield;
    }
    // the shadow pass draws one depth-only stand-in per sector: with the land's own material it evaluated the whole
    // colour graph for every shadow texel, only to read an alpha that is always 1
    this.shadowMat = new THREE.MeshBasicNodeMaterial();
    this.shadowCutMat = this.holes ? new THREE.MeshBasicNodeMaterial() : null;
    if (this.shadowCutMat) this.shadowCutMat.maskNode = inHoles(uniformArray(this.holes.value, 'vec3')).not();
    this.vertices = g;
    // what the game draws: the same vertices cut into sectors, each with its own index and bounds, so the camera and
    // the shadow map (which only ever see a small part of the land) frustum-cull the rest. Detail is untouched.
    this.sectors = [];
    this.shadowSectors = [];
    this.blocks = []; // 8 x 8 sectors each: cull() and cutHoles() rule out whole blocks before looking at a sector
    const blockAt = new Map();
    const S = this.region ? 192 : 96, buckets = new Map();
    yield;
    for (let t = 0; t < idx.length; t += 6) {
      if (t % 120000 === 119994) yield;
      const a0 = idx[t], d0 = idx[t + 5];
      const mx = (pos[a0 * 3] + pos[d0 * 3]) / 2, mz = (pos[a0 * 3 + 2] + pos[d0 * 3 + 2]) / 2;
      const k = `${Math.floor(mx / S)},${Math.floor(mz / S)}`;
      let bk = buckets.get(k);
      if (!bk) buckets.set(k, (bk = { idx: [[], [], []], min: new THREE.Vector3(Infinity, Infinity, Infinity), max: new THREE.Vector3(-Infinity, -Infinity, -Infinity) }));
      const into = bk.idx[landKind(idx, t, pos, nrm, splat, this.water)];
      for (let q = 0; q < 6; q++) {
        const vi = idx[t + q];
        into.push(vi);
        bk.min.min(v.set(pos[vi * 3], pos[vi * 3 + 1], pos[vi * 3 + 2]));
        bk.max.max(v);
      }
    }
    for (const bk of buckets.values()) {
      const box = new THREE.Box3(bk.min.clone(), bk.max.clone()), sphere = box.getBoundingSphere(new THREE.Sphere());
      const part = (list, attrs) => {
        const sg = new THREE.BufferGeometry();
        for (const name of attrs) sg.setAttribute(name, g.getAttribute(name)); // shared buffers
        sg.setIndex(new THREE.BufferAttribute(n * n > 65535 ? new Uint32Array(list) : new Uint16Array(list), 1));
        sg.boundingBox = box;
        sg.boundingSphere = sphere;
        return sg;
      };
      const kb = `${Math.floor((bk.min.x + bk.max.x) / 2 / (S * 8))},${Math.floor((bk.min.z + bk.max.z) / 2 / (S * 8))}`;
      let block = blockAt.get(kb);
      if (!block) { blockAt.set(kb, (block = { node: new Fixed(), box: new THREE.Box3(), sphere: new THREE.Sphere(), sectors: [], cut: true })); this.blocks.push(block); this.still.add(block.node); }
      const sector = { node: new Fixed(), sphere, lands: [], shadow: null }; // (every mesh of a sector has the same bounds)
      block.box.union(box); block.sectors.push(sector); block.node.add(sector.node);
      const all = bk.idx.flat();
      // a sliver is not worth its own draw call: the next kind up draws the same picture
      for (let kind = 0; kind < 2; kind++) if (bk.idx[kind].length < all.length * 0.15) { bk.idx[kind + 1] = bk.idx[kind + 1].concat(bk.idx[kind]); bk.idx[kind] = []; }
      bk.idx.forEach((list, kind) => {
        if (!list.length) return;
        const m = new THREE.Mesh(part(list, ['position', 'normal', 'aSplat', 'aExtra']), this.solidMats[kind]);
        m.receiveShadow = true;
        m.userData.land = kind;
        this.sectors.push(m);
        sector.lands.push(m); sector.node.add(m);
      });
      if (!Q.software) {
        const m = new THREE.Mesh(part(all, ['position', 'normal']), this.shadowMat);
        m.layers.set(SHADOW_LAYER);
        m.castShadow = true;
        this.shadowSectors.push(m);
        sector.shadow = m; sector.node.add(m);
      }
    }
    for (const b of this.blocks) for (const q of b.sectors) { // (a sector's box sphere reaches past its box)
      const c = q.sphere.center, R = q.sphere.radius;
      b.box.expandByPoint(v.set(c.x - R, c.y - R, c.z - R)); b.box.expandByPoint(v.set(c.x + R, c.y + R, c.z + R));
    }
    for (const b of this.blocks) b.box.getBoundingSphere(b.sphere);
    // water: one plane at the global level; the terrain decides where it shows
    const wg = new THREE.PlaneGeometry(3600, 3600, 1, 1).rotateX(-Math.PI / 2);
    if (this.region) wg.scale(3, 1, 3);
    this.waterMesh = new THREE.Mesh(wg, waterMaterial({ clipHalf: this.half, holes: this.holes && uniformArray(this.holes.value, 'vec3'), depthField: this.waterDepthTexture, shoreHalf: this.waterHalf, sdfField: this.waterSdfTexture, sdfOrigin: this.waterSdfOrigin, sdfActive: this.waterSdfActive, riverFlow: RIVER_FLOW_ENABLED && this.region ? this.river : null }));
    this.waterMesh.position.y = this.water;
    this.waterMesh.renderOrder = 2;
    this.group.add(this.waterMesh);
    // where water can show (see showWater): the sectors dipping below the water line (not those under the town square, where
    // the water is masked out) and the land's extent
    const dry = this.half - 0.3, land = new THREE.Box3(), wetKeys = new Set();
    for (const m of this.sectors) {
      const b = m.geometry.boundingBox;
      land.union(b);
      if (b.min.y < this.water + 0.1 && !(b.min.x > -dry && b.max.x < dry && b.min.z > -dry && b.max.z < dry)) wetKeys.add(Math.floor((b.min.x + b.max.x) / 2 / S) * 4096 + Math.floor((b.min.z + b.max.z) / 2 / S));
    }
    this.wetInfo = { S, wetKeys, E: Math.max(-land.min.x, land.max.x, -land.min.z, land.max.z) };
  }

  /** The land under an open hole is cut (discard); everywhere else it draws without one, so tile GPUs keep hidden-surface removal. */
  cutHoles() {
    const open = this.holes.value.filter((h) => h.z > 0); // (most of the slots are empty)
    const over = (sp) => {
      for (const h of open) if ((h.x - sp.center.x) ** 2 + (h.y - sp.center.z) ** 2 < (sp.radius + h.z + 2) ** 2) return true;
      return false;
    };
    for (const b of this.blocks) {
      const cut = over(b.sphere);
      if (!cut && !b.cut) continue; // (clear of every hole, now and at the last call)
      b.cut = cut;
      for (const q of b.sectors) {
        const c = cut && over(q.sphere);
        for (const m of q.lands) m.material = (c ? this.cutMats : this.solidMats)[m.userData.land];
        if (q.shadow) q.shadow.material = c ? this.shadowCutMat : this.shadowMat;
      }
    }
  }

  /** Hide the land that neither frustum can see (City.cullView; null = not drawn this frame; no view = show everything). */
  cull(view, shadow) {
    const sees = (sp) => !view || view.intersectsSphere(sp) || (shadow !== null && shadow.intersectsSphere(sp));
    for (const b of this.blocks || []) {
      if (!(b.node.visible = sees(b.sphere))) continue;
      for (const q of b.sectors) q.node.visible = sees(q.sphere);
    }
  }

  /** Scenery placements for the city to instance: [{ name, x, y, z, rot, s }]. */
  scatter(assets) {
    const it = this.scatterGen(assets);
    let step;
    while (!(step = it.next()).done);
    return step.value;
  }

  /** scatter() as a generator (yields every few hundred placements); returns the list. */
  *scatterGen(assets) {
    const out = [], r = this.nz.rnd;
    // placed footprints in an 8 m hash grid: the overlap test only looks at neighbouring cells (was a scan of all)
    const C = 8, grid = new Map(), key = (i, j) => i * 65536 + j;
    let maxR = 0;
    const free = (x, z, rad) => {
      const reach = Math.ceil((rad + maxR) / C), ci = Math.floor(x / C), cj = Math.floor(z / C);
      for (let i = ci - reach; i <= ci + reach; i++) for (let j = cj - reach; j <= cj + reach; j++) {
        const list = grid.get(key(i, j));
        if (list) for (const t of list) if ((t.x - x) ** 2 + (t.z - z) ** 2 < (t.r + rad) ** 2) return false;
      }
      return true;
    };
    const taken = { push(t) { const k = key(Math.floor(t.x / C), Math.floor(t.z / C)); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(t); maxR = Math.max(maxR, t.r); } };
    const put = (name, x, z, s = 1, rot = r() * 6.28, sink = 0.15) => {
      const rad = (assets[name]?.meta.tier || 1) * 0.6 * s;
      if (!free(x, z, rad) || (g && !clear(x, z))) return false;
      const y = this.heightAt(x, z);
      if (y < this.water + 0.15 && !name.startsWith('rock')) return false;
      taken.push({ x, z, r: rad });
      out.push({ name, x, y: y - sink * s, z, rot, s });
      return true;
    };
    const g = this.region;
    const R = g ? g.bound : this.half + 420;
    const onPad = (x, z) => g && g.pads.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 < (p.r + 6) ** 2);
    const clear = (x, z) => !onPad(x, z) && !(g && this.roadDist(x, z) < 11);
    // The town's land is scattered exactly as in the town (same draws, same rules), then a region scatters the rest of
    // the map: the breakout swap must not move a tree near the town.
    const TR = this.half + 420;
    const fieldsPass = function* (fields, hedge) {
      // barns, windmills and cows on the farms; hedgerows around every field
      for (const f of fields) {
        yield;
        const c = Math.cos(f.rot), s = Math.sin(f.rot);
        const at = (u, v) => [f.x + u * c - v * s, f.z + u * s + v * c];
        if (r() < 0.45) { const [x, z] = at(f.w / 2 + 12, 0); put('barn', x, z, 1, -f.rot + Math.PI / 2, 0.3); }
        else if (r() < 0.35) { const [x, z] = at(-f.w / 2 - 14, f.h / 2); put('windmill', x, z, 1, r() * 6.28, 0.3); }
        for (const [u0, v0, u1, v1] of [[-1, -1, 1, -1], [1, -1, 1, 1], [1, 1, -1, 1], [-1, 1, -1, -1]]) {
          const len = Math.hypot((u1 - u0) * f.w / 2, (v1 - v0) * f.h / 2), steps = Math.floor(len / 1.6);
          const gap = r() * steps;
          for (let k = 0; k < steps; k++) {
            if (Math.abs(k - gap) < 3) continue; // a gate
            const t = k / steps;
            const [x, z] = at((u0 + (u1 - u0) * t) * (f.w / 2 + 1), (v0 + (v1 - v0) * t) * (f.h / 2 + 1));
            if (r() < hedge) put('bush', x + (r() - 0.5) * 0.6, z + (r() - 0.5) * 0.6, 0.9 + r() * 0.9);
            if (r() < 0.06) put(r() < 0.5 ? 'tree_big' : 'tree_small', x, z, 0.9 + r() * 0.4);
          }
        }
        if (f.crop === 0) for (let k = 0; k < 4; k++) { const [x, z] = at((r() - 0.5) * f.w * 0.8, (r() - 0.5) * f.h * 0.8); put('cow', x, z, 1, r() * 6.28, 0); }
      }
    };
    const self = this;
    // forests, meadow trees, bushes and rocks. town: the town's rules; otherwise the region's (outside the town's square)
    const woodsPass = function* (R, tries, town) {
      for (let k = 0; k < tries; k++) {
        if (k % 120 === 119) yield;
        const x = (r() * 2 - 1) * R, z = (r() * 2 - 1) * R;
        const d = self.outside(x, z);
        if (d < 8 || (!town && (Math.max(Math.abs(x), Math.abs(z)) < TR || !clear(x, z)))) continue;
        if (self.fieldAt(x, z)) continue;
        const fo = self.forest(x, z);
        const slope = 1 - self.normalAt(x, z).y;
        const far = town ? smooth(250, 420, d) : 0;
        const near = !town || d < 220; // (the region's meadows are dressed everywhere, not only round the town)
        // Phase 2: boulder fields on noise patches - a few of them big enough to be a meal on their own
        const rocky = town ? -1 : self.nz.fbm(x / 130 + 21.7, z / 130 - 8.3, 3);
        if (r() < fo * 1.6 * (1 - far * 0.5)) {
          const pine = self.nz.noise(x / 90, z / 90) > -0.05 || (!town && self.heightAt(x, z) > 22); // pines up the hills
          put(pine ? 'tree_pine' : r() < 0.6 ? 'tree_big' : 'tree_small', x, z, 0.8 + r() * 0.55);
          if (r() < (town ? 0.3 : 0.5)) put('bush', x + (r() - 0.5) * 4, z + (r() - 0.5) * 4, 0.9 + r() * 0.8); // undergrowth
        } else if (slope > 0.22 && r() < 0.35 && (town || self.heightAt(x, z) > self.water + 0.4)) put('rock', x, z, 0.6 + r() * 2.4, r() * 6.28, 0.35);
        else if (rocky > 0.28 && r() < 0.5 && self.heightAt(x, z) > self.water + 0.4) put('rock', x, z, r() < 0.08 ? 5 + r() * 5 : 1 + r() * 3, r() * 6.28, 0.4);
        else if (near && r() < 0.035) put(r() < 0.5 ? 'tree_big' : 'tree_small', x, z, 0.85 + r() * 0.5);
        else if (near && r() < 0.05) put('bush', x, z, 0.8 + r() * 1.2);
        else if (near && r() < 0.012) put('rock', x, z, 0.4 + r() * 1.0, r() * 6.28, 0.3);
      }
    };
    // river banks: reeds of bushes and stones
    const reedsPass = function* (R, n, town) {
      if (!self.river) return;
      for (let k = 0; k < n; k++) {
        const x = (r() * 2 - 1) * R, z = (r() * 2 - 1) * R, rd = self.riverDist(x, z);
        if (!town && Math.max(Math.abs(x), Math.abs(z)) < TR) continue;
        if (rd > 7 && rd < 13 && self.outside(x, z) > 20) put(r() < 0.6 ? 'bush' : 'rock', x, z, 0.5 + r() * 0.8, r() * 6.28, 0.25);
      }
    };
    const base = this.baseFields ?? this.fields.length;
    yield* fieldsPass(this.fields.slice(0, base), 0.9);
    yield* woodsPass(TR, 16000 * Q.trees, true);
    yield* reedsPass(TR, 700, true);
    if (g) {
      yield* fieldsPass(this.fields.slice(base), 0.7);
      yield* woodsPass(R, 16000 * Q.trees * ((2 * R) / (2 * TR)) ** 2 * 0.62, false);
      yield* reedsPass(R, 3000, false);
    }
    return out;
  }

  dispose() {
    for (const m of [...this.sectors, ...this.shadowSectors]) m.geometry.dispose(); // (shared attributes: three skips ones already freed)
    this.vertices.dispose();
    for (const m of [...this.solidMats, ...this.cutMats, this.shadowMat, this.shadowCutMat]) m?.dispose();
    this.waterMesh.geometry.dispose();
    this.waterMesh.material.dispose();
    this.waterDepthTexture.dispose();
    this.waterSdfTexture?.dispose();
  }
}

// ---------- materials ----------
const planar = (pw, layer, scale) => {
  const q = pw.xz.mul(scale);
  const l = int(layer);
  return {
    c: texture(pbrCol, q).depth(l).rgb,
    n: texture(pbrNrm, q).depth(l).xyz.mul(2).sub(1),
    r: texture(pbrRha, q).depth(l).xyz,
  };
};

/** Is this fragment over an open hole? (holes: uniformArray of vec3(x, z, r); r 0 = closed) */
const inHoles = (holes) => {
  let hit = null;
  for (let i = 0; i < MAX_HOLES; i++) {
    const h = holes.element(i), d = positionWorld.xz.sub(h.xy), q = h.z.greaterThan(0).and(dot(d, d).lessThan(h.z.mul(h.z)));
    hit = hit ? hit.or(q) : q;
  }
  return hit;
};

/**
 * What a quad of land (6 indices from t) can show, from the same numbers terrainMaterial blends by, at their extremes:
 * 0 open meadow (grass and flowers only), 1 no bare rock or snow, 2 anything. Each kind's shader draws the kinds below it
 * identically, so the seams between them can't show.
 */
function landKind(idx, t, pos, nrm, splat, water) {
  let meadow = true;
  for (let q = 0; q < 6; q++) {
    const v = idx[t + q], y = pos[v * 3 + 1], h = y - water;
    // rock starts at slope 0.35 less up to 0.2 of noise, or 40 m up; snow at 60 m less up to 16 of noise
    if ((1 - nrm[v * 3 + 1]) * 3.2 > 0.15 || h > 40 || y > 44) return 2;
    if (splat[v * 4] > 0 || splat[v * 4 + 1] > 0 || splat[v * 4 + 2] > 0 || splat[v * 4 + 3] > 0 || h < 0.6) meadow = false;
  }
  return meadow ? 0 : 1;
}

/** kind: see landKind (2 = the full blend). turf: the close-up grass (the town's camera; the region's never comes that near). */
function terrainMaterial(waterLevel, holeField = null, kind = 2, turf = false) {
  const meadowOnly = kind === 0, rocky = kind === 2;
  const m = new THREE.MeshStandardNodeMaterial();
  const holes = holeField ? uniformArray(holeField.value, 'vec3') : null;
  const pw = positionWorld;
  const sp = attribute('aSplat', 'vec4');
  const nW = normalWorldGeometry;
  const slope = clamp(float(1).sub(nW.y).mul(3.2), 0, 1);
  const dist = length(positionView);
  const fade = float(1).sub(smoothstep(viewScale.mul(40), viewScale.mul(260), dist)).mul(surfaceOn);
  const lite = Q.surface === 'lite';
  const G = planar(pw, L.grass, 0.28), Gf = lite ? G : planar(pw, L.grass, 0.045); // near + far scale kills tiling
  // mobile: one scan, tinted per layer (the same texture reads serve every layer)
  const tintOf = (P, t) => ({ c: P.c.mul(t), n: P.n, r: P.r });
  // (the kinds that can't show a layer never sample it)
  const F = lite || meadowOnly ? tintOf(G, vec3(0.9, 0.75, 0.6)) : planar(pw, L.forest, 0.22);
  const D = lite || meadowOnly ? tintOf(G, vec3(0.41, 0.47, 0.51)) : planar(pw, L.dirt, 0.3);
  const S = lite || meadowOnly ? tintOf(G, vec3(1.5, 1.3, 1.0)) : planar(pw, L.shore, 0.25);
  const R = rocky ? triplanar(pw, nW, int(L.rock), float(0.09)) : null;
  const cropId = sp.y.mul(4).sub(1).round();
  const field = sp.y.greaterThan(0.1);
  const h = pw.y.sub(waterLevel);
  // splat weights, then height-blend using each scan's relief so edges look natural (stones poke through grass)
  const wRock = !rocky ? float(0) : smoothstep(0.35, 0.75, slope.add(macro(pw, 0.02).sub(0.5).mul(0.4))).add(smoothstep(40, 90, h).mul(0.6));
  const wShore = sp.w.mul(float(1).sub(wRock));
  const wForest = sp.x.mul(float(1).sub(wRock));
  const wDirt = sp.z.mul(0.8).add(field.and(cropId.equal(1)).select(1, 0)).mul(float(1).sub(wRock)); // ploughed field
  const wGrass = max(float(1).sub(wRock).sub(wShore).sub(wForest).sub(wDirt), 0.02);
  const hb = (wgt, ht) => pow(wgt.mul(ht.add(0.6)), 4);
  const bG = hb(wGrass, G.r.y), bF = hb(wForest, F.r.y), bD = hb(wDirt, D.r.y), bS = hb(wShore, S.r.y), bR = rocky ? hb(wRock, R.height.add(0.2)) : float(0);
  const sum = bG.add(bF).add(bD).add(bS).add(bR).add(1e-5);
  const blend = (a, b, c, d, e) => {
    if (meadowOnly) return a;
    const land = a.mul(bG).add(b.mul(bF)).add(c.mul(bD)).add(d.mul(bS));
    return (rocky ? land.add(e().mul(bR)) : land).div(sum);
  };
  // tufts of grass (pbr.js turfMap): their brightness, straw and bump, gone by 75 m, where a tuft is smaller than a pixel
  const T = turf ? texture(turfMap, pw.xz.div(TURF_TILE)) : null, turfK = turf ? float(1).sub(smoothstep(35, 75, dist)).mul(surfaceOn) : null;

  m.colorNode = Fn(() => {
    if (holes) {
      for (let i = 0; i < MAX_HOLES; i++) {
        const hh = holes.element(i);
        const d = positionWorld.xz.sub(hh.xy);
        If(hh.z.greaterThan(0).and(dot(d, d).lessThan(hh.z.mul(hh.z))), () => { Discard(); });
      }
    }
    // grass: scanned lawn pushed toward a lush meadow green, far sample mixed in with distance
    // meadow: the scan's luminance detail on a living green that drifts between lush and sun-dried patches
    const gscan = mix(G.c, Gf.c, smoothstep(viewScale.mul(30), viewScale.mul(140), dist).mul(0.6));
    const gl = gscan.dot(vec3(0.3, 0.59, 0.11)).div(0.14);
    const dry = smoothstep(0.5, 0.85, macro(pw, 0.011)), hue = macro(pw, 0.05);
    const meadow = mix(mix(vec3(0.05, 0.12, 0.022), vec3(0.075, 0.14, 0.03), hue), vec3(0.15, 0.15, 0.055), dry.mul(0.7));
    const ex = attribute('aExtra', 'vec2');
    const wet = ex.x; // + hollow, - crest
    const meadow2 = mix(meadow, vec3(0.035, 0.1, 0.02), smoothstep(0.0, 0.8, wet).mul(0.7)).mul(mix(1, 1.25, float(1).sub(smoothstep(-0.8, 0, wet))));
    const gcol = mix(meadow2.mul(gl), gscan.mul(0.8), 0.2).toVar();
    if (turf) gcol.assign(mix(gcol.mul(mix(1, T.b.mul(2), turfK)), vec3(0.32, 0.3, 0.15), T.a.mul(turfK).mul(0.6)));
    // wildflower drifts: specks of white, yellow and violet in the meadow texture
    const fl = smoothstep(0.2, 1.0, ex.y).mul(smoothstep(0.62, 0.8, G.r.y));
    const flc = select(macro(pw, 1.7).greaterThan(0.55), vec3(0.8, 0.72, 0.2), select(macro(pw, 2.3).greaterThan(0.5), vec3(0.75, 0.75, 0.8), vec3(0.45, 0.3, 0.6)));
    gcol.assign(mix(gcol, flc, fl.mul(0.8)));
    let col = blend(gcol, F.c.mul(vec3(0.45, 0.5, 0.36)), D.c, S.c, () => R.col).toVar();
    // crops: wheat stripes (gold), young green rows, fallow; rows follow the field
    const rows = sin(pw.x.add(pw.z.mul(0.37)).mul(5.5)).mul(0.5).add(0.5);
    const wheat = mix(vec3(0.38, 0.28, 0.1), vec3(0.62, 0.48, 0.2), rows.mul(0.6).add(macro(pw, 0.2).mul(0.4)));
    const young = mix(vec3(0.07, 0.12, 0.03), vec3(0.16, 0.26, 0.06), rows);
    const fallow = mix(vec3(0.3, 0.3, 0.12), vec3(0.22, 0.26, 0.1), rows);
    const crop = select(cropId.equal(0), col, select(cropId.equal(1), col.mul(rows.mul(0.35).add(0.75)), select(cropId.equal(2), wheat, select(cropId.equal(3), young, fallow))));
    if (!meadowOnly) {
      col.assign(select(field, mix(col, crop, 0.85), col));
      col.mulAssign(mix(1, 0.55, float(1).sub(smoothstep(0.0, 0.6, h)))); // wet dark band at the waterline
    }
    // macro brightness breakup
    col.mulAssign(mix(0.85, 1.12, macro(pw, 0.03)));
    // snow on the high peaks past the region's edge (drifts, thinner on steep faces)
    if (rocky) {
      const snow = smoothstep(60, 80, pw.y.add(macro(pw, 0.02).mul(16))).mul(float(1).sub(smoothstep(0.5, 0.85, slope)));
      col.assign(mix(col, vec3(0.82, 0.85, 0.9).mul(mix(0.92, 1.05, macro(pw, 0.3))), snow));
    }
    col.assign(mix(col, crackCol, rimCracks(pw).mul(0.85)));
    if (CAUSTICS_ENABLED) {
      const submerged = float(waterLevel).sub(pw.y);
      const depthGate = smoothstep(0.02, 0.35, submerged).mul(float(1).sub(smoothstep(2.4, 3.0, submerged)));
      const facing = smoothstep(0.25, 0.85, nW.y);
      const drift = sunDir.xz.mul(time.mul(0.012));
      const light = float(0).toVar();
      If(depthGate.mul(facing).greaterThan(0.001), () => { light.assign(texture(causticDetail, pw.xz.mul(1 / 16).add(drift)).r); }); // stretch the baked 8 m tile to soften repeats
      col.mulAssign(float(1).add(light.mul(depthGate).mul(facing).mul(causticDaylight).mul(0.6)));
    }
    return vec4(col, 1);
  })();
  // vegetation and soil are near-perfectly rough; only wet banks and bare rock get any sheen
  const rough = blend(G.r.x.mul(0.1).add(0.9), F.r.x.mul(0.1).add(0.88), D.r.x.mul(0.2).add(0.8), S.r.x.mul(0.4).add(0.55), () => R.rough.mul(0.35).add(0.6));
  m.roughnessNode = meadowOnly ? rough : clamp(mix(rough, 0.3, float(1).sub(smoothstep(0.0, 0.5, h))), 0.25, 1);
  m.metalnessNode = float(0);
  const ao = blend(G.r.z, F.r.z, D.r.z, S.r.z, () => R.ao);
  m.aoNode = mix(float(1), ao, fade);
  // relief: planar layers share the XZ basis; rock brings its own triplanar gradient
  m.normalNode = Fn(() => {
    const dpx = positionView.dFdx(), dpy = positionView.dFdy(), n = normalViewGeometry;
    const r1 = dpy.cross(n), r2 = n.cross(dpx), det = dpx.dot(r1);
    const kk = det.sign().div(max(det.abs(), 1e-12));
    const dx = pw.dFdx(), dy = pw.dFdy();
    const gX = r1.mul(dx.x).add(r2.mul(dy.x)).mul(kk), gZ = r1.mul(dx.z).add(r2.mul(dy.z)).mul(kk);
    const sl = (t) => t.xy.div(max(t.z, 0.25)).negate();
    const grass = turf ? sl(G.n).add(T.rg.mul(2).sub(1).mul(turfK)) : sl(G.n);
    const flat = meadowOnly ? grass : grass.mul(bG).add(sl(F.n).mul(bF)).add(sl(D.n).mul(bD)).add(sl(S.n).mul(bS)).div(sum);
    const land = gX.mul(flat.x).add(gZ.mul(flat.y));
    const grad = rocky ? land.add(R.grad.mul(bR.div(sum))) : land;
    return normalize(n.sub(grad.mul(fade)));
  })();
  return m;
}

/** Lakes, river and sea: wave normals, sky reflections, depth-tinted and soft where it meets the shore. */
/**
 * Lakes, river, sea and the beach tide: wave normals, sky reflections, depth tint, soft where it meets the shore.
 * clipHalf: hide under the town square; holes: uniformArray of open holes to cut; fade: opacity uniform (tide).
 */
export function waterMaterial({ clipHalf = null, holes = null, fade = null, front = false, depthField = null, shoreHalf = 1800, sdfField = null, sdfOrigin = null, sdfActive = null, riverFlow = null } = {}) {
  const lite = Q.surface === 'lite';
  const m = lite
    ? new THREE.MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.58, metalness: 0 })
    : new THREE.MeshPhysicalNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.32, metalness: 0 });
  const pw = positionWorld;
  let keep = clipHalf === null ? null : max(abs(pw.x), abs(pw.z)).greaterThan(clipHalf - 0.3); // the town is dry land
  if (holes) {
    for (let i = 0; i < MAX_HOLES; i++) {
      const h = holes.element(i);
      const d = pw.xz.sub(h.xy);
      const out = h.z.lessThanEqual(0).or(dot(d, d).greaterThan(h.z.mul(h.z)));
      keep = keep ? keep.and(out) : out;
    }
  }
  if (keep) m.maskNode = keep;
  // how much water is between the surface and the ground behind it
  const depthSample = lite && depthField ? texture(depthField, pw.xz.div(shoreHalf * 2).add(0.5)) : null;
  const depthM = depthSample ? depthSample.r.mul(WATER_DEPTH_RANGE)
    : lite ? float(3) // mobile without a terrain height field: skip the depth copy
    : positionView.z.sub(perspectiveDepthToViewZ(viewportDepthTexture(screenUV).r, cameraNear, cameraFar)).max(0);
  const shallow = smoothstep(0.0, 5.5, depthM);
  const deep = vec3(0.006, 0.035, 0.075), mid = vec3(0.045, 0.22, 0.24);
  const f = fade ?? float(1);
  // Reuse the normal lookup; sparse asset crests show only inside this narrow depth-tested shore band.
  let waterBase, flowFineOffset = null;
  if (riverFlow) {
    const side = int(riverFlow.side);
    const u = select(side.equal(0), pw.x, select(side.equal(1), pw.z, select(side.equal(2), pw.x.negate(), pw.z.negate())));
    const v = select(side.equal(0), pw.z, select(side.equal(1), pw.x.negate(), select(side.equal(2), pw.z.negate(), pw.x)));
    const phase = u.mul(riverFlow.freq).add(riverFlow.ph);
    const phase2 = u.mul(riverFlow.freq * 2.7).add(1.3);
    const centre = float(riverFlow.off).add(sin(phase).mul(riverFlow.amp)).add(sin(phase2).mul(riverFlow.amp * 0.25));
    const lateral = v.sub(centre);
    const curve = cos(phase).mul(riverFlow.amp * riverFlow.freq).add(cos(phase2).mul(riverFlow.amp * riverFlow.freq * 0.675));
    const uAxis = vec2(select(side.equal(0), 1, select(side.equal(1), 0, select(side.equal(2), -1, 0))), select(side.equal(0), 0, select(side.equal(1), 1, select(side.equal(2), 0, -1))));
    const vAxis = vec2(select(side.equal(0), 0, select(side.equal(1), -1, select(side.equal(2), 0, 1))), select(side.equal(0), 1, select(side.equal(1), 0, select(side.equal(2), -1, 0))));
    const tangent = normalize(uAxis.add(vAxis.mul(curve)));
    const active = float(1).sub(smoothstep(14, 28, abs(lateral)));
    const worldOffset = vec2(time.mul(0.009), time.mul(-0.006));
    const flowOffset = tangent.mul(time.mul(0.015));
    waterBase = texture(waterDetail, pw.xz.mul(WATER_UV_SCALE).add(mix(worldOffset, flowOffset, active)));
    flowFineOffset = mix(vec2(time.mul(-0.02), time.mul(0.015)), tangent.mul(time.mul(0.036)), active);
  } else {
    waterBase = texture(waterDetail, pw.xz.mul(WATER_UV_SCALE).add(vec2(time.mul(0.009), time.mul(-0.006))));
  }
  const crest = smoothstep(0.08, 0.45, waterBase.a).mul(0.55);
  let shore = lite && !depthField ? float(0) : float(1).sub(smoothstep(0.15, lite ? 1.8 : 2.8, depthM));
  if (sdfField && sdfOrigin && sdfActive) {
    const sdfUv = pw.xz.sub(sdfOrigin).div(512);
    const sdf = texture(sdfField, sdfUv).rg;
    const signed = sdf.r.mul(32).sub(16);
    const patches = smoothstep(0.4, 0.75, sdf.g);
    const sdfShore = float(1).sub(smoothstep(0.2, 4.0, signed)).mul(patches).mul(0.55);
    const edge = min(min(sdfUv.x, float(1).sub(sdfUv.x)), min(sdfUv.y, float(1).sub(sdfUv.y))).mul(512);
    const fieldWeight = sdfActive.mul(smoothstep(0, 16, edge));
    shore = mix(shore, sdfShore, fieldWeight);
  }
  let foam = crest.mul(shore);
  let alpha = lite
    ? (depthField ? mix(0.48, 1.0, smoothstep(0.1, 3.0, depthM)) : float(1))
    : mix(0.34, 0.9, smoothstep(0.0, 2.8, depthM));
  const depthBody = mix(mid, deep, shallow);
  let body = depthBody;
  let waterSlopeXZ = waterSlope(pw, waterBase, flowFineOffset).mul(lite ? 0.42 : 0.62);
  const waterNrm = normalize(cameraViewMatrix.mul(vec4(vec3(waterSlopeXZ.x.negate(), 1, waterSlopeXZ.y.negate()), 0)).xyz);
  const fresnel = float(0.02).add(pow(float(1).sub(max(dot(waterNrm, normalize(positionView.negate())), 0)), 5).mul(0.42));
  body = mix(body, vec3(0.19, 0.42, 0.55), fresnel);
  if (front) {
    // the tide: a clear turquoise sheet whose inland edge (plane uv.y -> 1) laps in and out behind a foam line
    const wob = macro(pw, 0.35).sub(0.5).mul(0.12).add(sin(time.mul(1.3).add(pw.x.mul(0.45))).mul(0.03));
    const e = uv().y.add(wob);
    const edge = float(1).sub(smoothstep(0.86, 0.93, e));
    const broken = smoothstep(0.3, 0.62, macro(pw.add(vec3(0, 0, time.mul(0.3))), 1.9)).mul(0.6).add(0.4);
    foam = foam.mul(0.6).add(smoothstep(0.845, 0.875, e).mul(float(1).sub(smoothstep(0.885, 0.915, e))).mul(broken));
    alpha = mix(0.6, 0.88, float(1).sub(smoothstep(0.2, 0.85, e))).mul(edge);
    body = mix(vec3(0.03, 0.26, 0.27), vec3(0.015, 0.1, 0.12), float(1).sub(smoothstep(0.0, 0.75, e)));
  }
  m.colorNode = vec4(mix(body, vec3(0.82, 0.91, 0.9), foam.min(1).mul(0.55)), alpha.add(foam.mul(0.12)).min(1).mul(f));
  // Keep the lite surface broad and calm; high tier gets the stronger rippled normal field.
  m.normalNode = waterNrm;
  m.emissiveNode = vec3(0.1, 0.11, 0.1).mul(foam).mul(f);
  if (!lite) m.specularIntensityNode = f;
  return m;
}

// ---------- rocks: displaced, flattened icosahedra with scanned rock, moss on their upper faces ----------
function rockGeometry(seed, detail) {
  const nz = makeNoise(seed);
  const g = new THREE.IcosahedronGeometry(1, [3, 2, 1][detail]);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = 1 + nz.fbm(x * 1.3 + 5, y * 1.3 + z * 0.7, 4) * 0.55 + nz.ridged(x * 2.5, z * 2.5 + y, 2) * 0.12;
    p.setXYZ(i, x * k * 1.15, Math.max(-0.35, y * k * 0.62) + 0.25, z * k * 0.95);
  }
  g.computeVertexNormals();
  return g;
}

function rockMaterial() {
  const m = new THREE.MeshStandardNodeMaterial();
  const tri = triplanar(positionGeometry.mul(1.0), normalGeometry, int(L.rock), float(0.45));
  const up = smoothstep(0.45, 0.85, normalWorldGeometry.y);
  const moss = macro(positionWorld, 0.6);
  m.colorNode = vec4(mix(tri.col.mul(0.9), vec3(0.09, 0.14, 0.05).mul(moss.add(0.6)), up.mul(smoothstep(0.35, 0.65, moss))), 1);
  m.roughnessNode = clamp(tri.rough.mul(0.5).add(0.5), 0.5, 1);
  m.aoNode = tri.ao;
  m.normalNode = normalize(normalViewGeometry.sub(tri.grad.mul(1.4)));
  return m;
}

/** Scenery-only procedural assets the terrain scatters (rocks). */
export function installTerrainAssets(assets) {
  const mat = rockMaterial();
  const variants = [0, 1, 2].map((v) => [0, 1, 2].map((d) => rockGeometry(911 + v * 37, d)));
  const scene = new THREE.Group().add(new THREE.Mesh(variants[0][0], mat));
  assets.rock = { name: 'rock', clips: [], meta: { tier: 1.1, mass: 20, kind: 'scenery', height: 1.2, tris: 1280 }, material: mat,
    flags: new THREE.Vector4(), flatVariants: variants, scene, lod: scene, lod2: scene };
}
