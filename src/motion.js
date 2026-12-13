// Horizontal drag is integrated over the step. Split vertical travel at the
// actual floor hit so bounce height stays consistent on slow frames.
export function advanceTumble(e, m, dt) {
  const drag = Math.exp(-2.5 * dt), travel = (1 - drag) / 2.5;
  e.x += m.vx * travel;
  e.z += m.vz * travel;
  m.vx *= drag;
  m.vz *= drag;
  const g = 9.8, height = Math.max(0, e.y - m.y0);
  const end = height + (m.vy - 0.5 * g * dt) * dt;
  if (end <= 0) {
    const speed = Math.sqrt(m.vy * m.vy + 2 * g * height);
    const rest = Math.max(0, dt - (m.vy + speed) / g);
    const rebound = speed > 2 ? speed * 0.32 : 0;
    e.y = m.y0 + Math.max(0, (rebound - 0.5 * g * rest) * rest);
    m.vy = rebound ? rebound - g * rest : 0;
  } else {
    e.y = m.y0 + end;
    m.vy -= g * dt;
  }
  const spinDrag = Math.exp(-2 * dt);
  e.rot += m.spin * (1 - spinDrag) / 2;
  m.spin *= spinDrag;
  e.tilt = Math.min(0.5, Math.abs(m.spin) * 0.03, Math.max(0, e.y - m.y0) / Math.max(0.1, e.meta.tier));
  if (m.t > 0.3 && !m.vy && m.vx * m.vx + m.vz * m.vz < 0.09 && Math.abs(m.spin) < 0.4) {
    e.mover = m.prev ?? null;
    e.looseT = 3;
  }
}

export function advanceFall(e, hole, dt, low) {
  const dx = hole.x - e.x, dz = hole.z - e.z, d = Math.hypot(dx, dz);
  const radius = e.meta.tier * 0.9, clearance = Math.max(0, hole.r - radius);
  const step = low ? dt / 2.5 : dt;
  e.fallT = (e.fallT || 0) + dt;
  // Once below the lip, carry the object with the moving opening. Never
  // pause gravity mid-fall when the player accelerates away.
  const falling = e.vy > 0 || d <= clearance || e.fallT > (low ? 3 : 1.2);
  const remaining = Math.min(falling ? clearance : Infinity, d * Math.exp(-(falling ? 3 : 8) * step));
  const k = d > 0 ? 1 - remaining / d : 0;
  e.x += dx * k;
  e.z += dz * k;
  if (falling) {
    const gravity = low ? 4.8 : 30;
    e.y -= (e.vy + 0.5 * gravity * dt) * dt;
    e.vy += gravity * dt;
  } else if (low) e.y = Math.min(e.y + dt * 0.8, 0.9);
  const height = Math.max(0.3, e.meta.height);
  const angle = Math.atan2(clearance + remaining, height);
  e.tilt = Math.min(e.tilt + step * 3, 1.2, angle);
}

// Called only for blocked moves. Estimate the local terrain normal, remove
// uphill motion, then check the projected endpoint against the actual ridge.
export function slideAlongContour(dx, dz, height, limit) {
  const d = Math.hypot(dx, dz);
  if (!d) return [0, 0];
  const h = d * 0.5;
  const gx = height(h, 0) - height(-h, 0);
  const gz = height(0, h) - height(0, -h);
  const dot = dx * gx + dz * gz, norm = gx * gx + gz * gz;
  if (dot > 0 && norm > 1e-16) {
    const x = dx - gx * dot / norm, z = dz - gz * dot / norm;
    if (x * x + z * z > d * d * 0.0001) {
      if (height(x, z) <= limit) return [x, z];
      // A convex bend can put the tangent just inside the wall.
      const back = d * 0.08 / Math.sqrt(norm);
      const bx = x * 0.95 - gx * back, bz = z * 0.95 - gz * back;
      if (bx * dx + bz * dz > 0 && height(bx, bz) <= limit) return [bx, bz];
    }
  }
  // Advance to the last clear point on head-on impacts.
  let lo = 0, hi = 1;
  for (let i = 0; i < 4; i++) {
    const mid = (lo + hi) * 0.5;
    if (height(dx * mid, dz * mid) <= limit) lo = mid;
    else hi = mid;
  }
  return [dx * lo, dz * lo];
}
