// Steering devices: mouse, keyboard, touch drag, gamepad. This module only collects what the player asks for; main.js's
// steer() turns it into a course (mouse aim, assists). The pure parts (stick curves, dead zones) run in Node too:
// tools and tests import them without a browser.
//
// One device steers at a time (`input.by`). It changes only when another device is really used, so letting go of the keys
// or centring a stick stops the hole instead of sending it to wherever the mouse cursor was left.

export const TOUCH = { dead: 10, full: 74 }; // px from where the thumb landed: nothing below `dead`, top speed at `full`
export const PAD = { dead: 0.18, outer: 0.94, curve: 1.35, claim: 0.42 }; // (claim: a worn stick that drifts must not take over from the mouse)

/** Touch joystick: the drag offset (px) as a vector of length 0..1. */
export function touchStick(dx, dy) {
  const len = Math.hypot(dx, dy);
  if (len <= TOUCH.dead) return [0, 0];
  const m = Math.min(1, (len - TOUCH.dead) / (TOUCH.full - TOUCH.dead)) / len;
  return [dx * m, dy * m];
}

/** Past full deflection the stick's centre follows the thumb, so turning back answers at once instead of after the whole way back. */
export function followThumb(drag, px, py) {
  let dx = px - drag.x, dy = py - drag.y;
  const len = Math.hypot(dx, dy);
  if (len > TOUCH.full) {
    const over = 1 - TOUCH.full / len;
    drag.x += dx * over; drag.y += dy * over;
    dx -= dx * over; dy -= dy * over;
  }
  drag.dx = dx; drag.dy = dy;
}

/** Gamepad stick: a radial dead zone (no snapping to the axes), full speed just short of the edge, finer control near the centre. */
export function padStick(x, y) {
  const len = Math.hypot(x, y);
  if (len <= PAD.dead) return [0, 0];
  const m = Math.min(1, (len - PAD.dead) / (PAD.outer - PAD.dead)) ** PAD.curve / len;
  return [x * m, y * m];
}

const BEND = Math.cos(0.45), BEND_S = Math.sin(0.45); // 26 degrees
/** The aids together may bend a course this far and no more: (x, z) is what they made of the requested (rx, rz), same length. */
export function limitBend(x, z, rx, rz) {
  const len = Math.hypot(x, z), r = Math.hypot(rx, rz);
  if (!len || !r || (x * rx + z * rz) / (len * r) >= BEND) return [x, z];
  const ux = rx / r, uz = rz / r, side = ux * z - uz * x < 0 ? -BEND_S : BEND_S;
  return [(ux * BEND - uz * side) * len, (uz * BEND + ux * side) * len];
}

const DIRS = { KeyA: 'l', ArrowLeft: 'l', KeyD: 'r', ArrowRight: 'r', KeyW: 'u', ArrowUp: 'u', KeyS: 'd', ArrowDown: 'd' };
const BY_KEY = { a: 'l', arrowleft: 'l', d: 'r', arrowright: 'r', w: 'u', arrowup: 'u', s: 'd', arrowdown: 'd' };
/** Direction of a key event. By position (`code`) first: WASD sits in the same place on every layout, Cyrillic or AZERTY included. */
export const dirOf = (e) => (e.code ? DIRS[e.code] : BY_KEY[(e.key || '').toLowerCase()]);

/** Held directions, oldest first; the newest of two opposite keys wins, and a tap shorter than a frame still counts for one step. */
export class Keys {
  constructor() { this.held = new Map(); this.taps = new Map(); }
  down(id, dir) { if (!this.held.has(id)) { this.held.set(id, dir); this.taps.set(dir, performance.now()); } }
  up(id) { this.held.delete(id); }
  clear() { this.held.clear(); this.taps.clear(); }
  /** The requested direction. Reading it uses up the taps. */
  read() {
    let x = 0, z = 0;
    const add = (d) => { if (d === 'l') x = -1; else if (d === 'r') x = 1; else if (d === 'u') z = -1; else z = 1; };
    for (const [d, at] of this.taps) if (performance.now() - at < 400) add(d); // (not one left over from a card or a menu)
    for (const d of this.held.values()) add(d);
    this.taps.clear();
    return [x, z];
  }
}

export const input = {
  keys: new Keys(),
  drag: null, // the touch stick: { id, x, y (its centre), dx, dy }
  mouse: null, // px from the middle of the window
  pad: { x: 0, y: 0, lookX: 0, lookY: 0, name: '' },
  by: 'mouse', // what steers now
  device: 'mouse', // what the hints on screen talk about
  /** Forget everything held: focus lost, a pause (which keeps the cursor's place). */
  release(mouse = true) { this.keys.clear(); this.drag = null; if (mouse) this.mouse = null; this.pad.x = this.pad.y = this.pad.lookX = this.pad.lookY = 0; drawStick(); },
};

/** The steering request as { x, z, by }: x / z are 0 for the mouse, whose target main.js finds on the ground. */
export function readSteer() {
  const [kx, kz] = input.keys.read();
  if (kx || kz) { use('keys'); return { x: kx, z: kz, by: 'keys' }; }
  if (input.drag) { const [x, z] = touchStick(input.drag.dx, input.drag.dy); return { x, z, by: 'touch' }; }
  const { x, y } = input.pad;
  if (input.by === 'pad') return { x, z: y, by: 'pad' };
  return { x: 0, z: 0, by: input.by };
}

let moved = 0, movedAt = 0; // mouse travel in one go while another device steers (px)
/** Switch device. `steers` false: only the hints change (a button press on a pad, say). */
export function use(device, steers = true) {
  if (steers && input.by !== device) { input.by = device; moved = 0; }
  if (input.device === device) return;
  input.device = device;
  document.body.dataset.input = device; // (style.css shows the matching key hints: .on-keys, .on-pad, .on-touch)
}

// ---------- the stick under the thumb (every stage) ----------
let stickEl = null, stickOn = false, playing = () => true;
const KNOB = 52; // px the knob travels inside its ring
function drawStick() {
  const d = input.drag, on = !!d && playing();
  if (on) {
    if (!stickEl) { stickEl = Object.assign(document.createElement('div'), { id: 'stick', innerHTML: '<i></i>' }); document.body.append(stickEl); }
    stickEl.style.transform = `translate(${d.x}px,${d.y}px)`;
    stickEl.firstChild.style.transform = `translate(${(d.dx * KNOB) / TOUCH.full}px,${(d.dy * KNOB) / TOUCH.full}px)`;
  }
  if (stickEl && on !== stickOn) stickEl.classList.toggle('on', stickOn = on);
}

/** Listen on the page. canvas: where touches steer; o.playing(): is a run on. */
export function installInput(canvas, o = {}) {
  playing = o.playing || playing;
  const first = matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse';
  input.by = input.device = first;
  document.body.dataset.input = first;
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey) return; // (a browser shortcut; with Cmd held macOS never sends the keyup)
    const dir = dirOf(e);
    if (!dir) return;
    input.keys.down(e.code || e.key.toLowerCase(), dir);
    if (e.key.startsWith('Arrow') && playing()) e.preventDefault(); // (no scrolling)
  }, true);
  addEventListener('keyup', (e) => {
    if (e.key === 'Meta') input.keys.clear();
    else input.keys.up(e.code || e.key.toLowerCase());
  }, true);
  addEventListener('blur', () => input.release());

  // The mouse is followed over the whole page: crossing an on-screen button must not stop the hole.
  addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    input.mouse = { x: e.clientX - innerWidth / 2, y: e.clientY - innerHeight / 2 };
    if (input.by !== 'mouse' || input.device !== 'mouse') {
      if (e.timeStamp - movedAt > 300) moved = 0;
      movedAt = e.timeStamp;
      moved += Math.hypot(e.movementX, e.movementY);
      if (moved > 8) use('mouse'); // (a nudged desk is not a change of mind)
    }
  });
  document.documentElement.addEventListener('pointerleave', () => { input.mouse = null; });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || input.drag) return;
    input.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
    canvas.setPointerCapture(e.pointerId);
    use('touch');
    drawStick();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (input.drag?.id !== e.pointerId) return;
    followThumb(input.drag, e.clientX, e.clientY);
    drawStick();
  });
  const release = (e) => { if (input.drag?.id === e.pointerId) { input.drag = null; drawStick(); } };
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(t, release);
  addEventListener('pointerdown', (e) => use(e.pointerType === 'mouse' ? 'mouse' : 'touch', false), true);
}

// ---------- gamepad (standard mapping; others get the left stick and the first buttons) ----------
export const BTN = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };
let padIndex = -1, before = [], seen = false, idle = 0;
if (typeof window !== 'undefined') addEventListener('gamepadconnected', () => { seen = true; });

const pressed = (b) => !!b && (b.pressed || b.value > 0.5);
/**
 * Read the pads once a frame. Returns null without a pad, else { hit: Set of buttons pressed since the last call, dx, dy:
 * the raw direction for menus }. The pad last touched is the one that plays.
 */
export function pollPad() {
  if (!seen) { // (browsers announce a pad on its first button press; that may have been while the page was still loading, so look now and then too)
    if (++idle % 60 || !navigator.getGamepads?.().some?.((p) => p)) return null;
    seen = true;
  }
  const pads = [...navigator.getGamepads()].filter((p) => p?.connected);
  if (!pads.length) { padIndex = -1; before = []; input.pad.x = input.pad.y = input.pad.lookX = input.pad.lookY = 0; return null; }
  let p = pads.find((q) => q.index === padIndex);
  const busy = (q) => q.buttons.some(pressed) || Math.hypot(q.axes[0] || 0, q.axes[1] || 0) > PAD.claim;
  if (!p || (!busy(p) && pads.length > 1)) {
    const q = pads.find(busy) || p || pads[0];
    if (q !== p) { padIndex = q.index; before = []; p = q; }
  }
  const down = p.buttons.map(pressed), std = p.mapping === 'standard';
  const hit = new Set();
  down.forEach((d, i) => { if (d && !before[i]) hit.add(i); });
  before = down;
  let rx = p.axes[0] || 0, ry = p.axes[1] || 0;
  const px = std ? (down[BTN.RIGHT] ? 1 : 0) - (down[BTN.LEFT] ? 1 : 0) : 0, py = std ? (down[BTN.DOWN] ? 1 : 0) - (down[BTN.UP] ? 1 : 0) : 0;
  if (px || py) { const l = Math.hypot(px, py); rx = px / l; ry = py / l; }
  [input.pad.x, input.pad.y] = padStick(rx, ry);
  [input.pad.lookX, input.pad.lookY] = std ? padStick(p.axes[2] || 0, p.axes[3] || 0) : [0, 0];
  if (Math.hypot(rx, ry) > PAD.claim) use('pad');
  else if (hit.size) use('pad', false);
  return { hit, dx: rx, dy: ry, pad: p };
}

/** Shake the pad: k 0..1. Silently does nothing where the browser or the pad cannot. */
export function rumble(k, ms) {
  const p = navigator.getGamepads?.()[padIndex];
  try { p?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: Math.min(1, k), weakMagnitude: Math.min(1, k * 0.7) })?.catch(() => {}); } catch { /* no such effect */ }
}
