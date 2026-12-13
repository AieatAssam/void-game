import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advanceTumble, advanceFall, slideAlongContour } from '../src/motion.js';
import { Collider } from '../src/collide.js';
import { makeEntity } from '../src/entity.js';

const body = (x, z, mover = null) => makeEntity({ x, z, mover, meta: { tier: 0.5, height: 1, kind: 'prop' } });
const grid = (...entities) => new Collider({ entities, place() {} }, e => e.foot ?? { hx: 0.5, hz: 0.5, cx: 0, cz: 0, round: true });
const close = (x, y) => assert.ok(Math.abs(x - y) < 1e-6, x + ' vs ' + y);

test('a solid obstacle still blocks a glancing impact above a smaller hole', () => {
  const wall = body(0, 0), a = body(-1.2, 0, { type: 'tumble', vx: 5, vz: 2 });
  wall.foot = { hx: 1, hz: 2, cx: 0, cz: 0, round: false };
  grid(wall, a).step(1 / 60, [{ x: 0, z: 0, r: 0.3 }]);
  close(a.x, -1.5);
  close(a.mover.vx, -1.2);
  close(a.mover.vz, 2);
});

test('rotating a resting obstacle refreshes its shape', () => {
  const wall = body(0, 0), a = body(2.2, 0, { type: "walk" });
  wall.foot = { hx: 0.4, hz: 2, cx: 0, cz: 0, round: false };
  const c = grid(wall, a);
  c.step(1 / 60, []);
  close(a.x, 2.2);
  wall.rot = Math.PI / 2;
  c.step(1 / 60, []);
  close(a.x, 2.5);
});

test('path offsets decay even when the push is entirely along z', () => {
  const a = body(0, 0, { type: 'walk' });
  a.ox = 0; a.oz = 1;
  grid(a).step(0.05, []);
  close(a.oz, Math.exp(-0.08));
});

test('bounce and drag are independent of frame rate', () => {
  function simulate(hz) {
    const m = { vx: 5, vz: -1, vy: 4, y0: 0, spin: 6, t: 0 }, a = body(0, 0, m);
    for (let i = 0; i < hz; i++) {
      m.t += 1 / hz;
      advanceTumble(a, m, 1 / hz);
      assert.ok(a.y >= 0);
    }
    return a;
  }
  const a = simulate(20), b = simulate(120);
  for (const key of ['x', 'y', 'z', 'rot']) close(a[key], b[key]);
  assert.ok(a.y > 0);
});

test('fall continues under a moving rim at normal and reduced gravity', () => {
  for (const low of [false, true]) {
    const a = body(0, 0), hole = { x: 0, z: 0, r: 1 };
    for (let i = 0; i < 30; i++) {
      const y = a.y;
      advanceFall(a, hole, 1 / 30, low);
      assert.ok(a.y < y);
      assert.ok(Math.abs(hole.x - a.x) <= 0.551);
      hole.x += 0.5;
    }
    close(a.y, low ? -2.4 : -15);
  }
});

test('airborne props clear short objects and hit tall ones', () => {
  const obstacle = body(0, 0), a = body(-0.8, 0, { type: 'tumble', vx: 3, vz: 0 });
  a.y = 1.5;
  const c = grid(obstacle, a);
  c.step(1 / 60, []);
  close(a.x, -0.8);
  obstacle.meta.height = 3;
  c.step(1 / 60, []);
  close(a.x, -1);
  assert.ok(a.mover.vx < 0);
});

test('diagonal ridges deflect parallel to the terrain without an axis preference', () => {
  const slope = (x, z) => x + z;
  for (const [dx, dz] of [[2, 0], [0, 2]]) {
    const [x, z] = slideAlongContour(dx, dz, slope, 0);
    close(x + z, 0);
    close(x - z, dx - dz);
  }
});

test('head-on motion stops at a cliff and never increases travel', () => {
  const [x, z] = slideAlongContour(4, 0, x => x, 2);
  close(x, 2);
  close(z, 0);
});
