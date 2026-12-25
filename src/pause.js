// Pause, the controls help, and playing the menus with a gamepad.
// Pausing stops the animation loop's game step (main.js), so nothing in any stage has to know about it: no time passes,
// the last picture stays up, and the audio clock is suspended with everything scheduled on it.
import { input, pollPad, rumble, use, BTN } from './input.js';
import { save, persist } from './meta.js';
import { setPaused } from './sfx.js';

export const pause = { on: false };

const HELP = [
  ['keys', 'Mouse and keyboard', [['Steer', 'Point the mouse, or <kbd>WASD</kbd> / <kbd>arrows</kbd>'], ['Abilities', '<kbd>Space</kbd> and <kbd>E</kbd>, or right-click'], ['Mutations', 'Click, or <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd>'], ['Pause', '<kbd>Esc</kbd> or <kbd>P</kbd>'], ['Sound', '<kbd>M</kbd>']]],
  ['touch', 'Touch', [['Steer', 'Drag anywhere; farther is faster'], ['Abilities', 'The round buttons, bottom right'], ['Mutations', 'Tap a card'], ['Pause', 'The pause button']]],
  ['pad', 'Gamepad', [['Steer', 'Left stick or d-pad'], ['Abilities', '<kbd>A</kbd> and <kbd>X</kbd>, or the triggers'], ['Mutations', 'D-pad, then <kbd>A</kbd>'], ['Pause', '<kbd>Start</kbd>'], ['Back', '<kbd>B</kbd>']]],
];

const shown = (el) => !!el && el.getClientRects().length > 0;
const NAV = ['#pause', '#draft', '#spres', '#wres', '#finbtn.on', '#shop', '#book', '#menu']; // what a pad steers in, topmost first

/**
 * o: { canPause(), escTaken() (another screen uses Esc now), canEnd(), end(), endLabel(), resumed(), redraw(), ability(i),
 *      back() (B outside the pause panel; true if it did something), muted(), toggleMute(), autoPause: bool }
 */
export function installPause(o) {
  const btn = Object.assign(document.createElement('button'), { id: 'pauseBtn', hidden: true, title: 'Pause (Esc)', innerHTML: '<i></i><i></i>' });
  btn.setAttribute('aria-label', 'Pause');
  const panel = Object.assign(document.createElement('div'), { id: 'pause', hidden: true });
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.innerHTML = `<div class="pn"><h2></h2><p class="why"></p>
    <div class="row"><button class="go"></button><button class="alt snd"></button><button class="alt rmb on-pad"></button><button class="ghost end"></button></div>
    <div class="help">${HELP.map(([id, name, rows]) => `<section class="h-${id}"><h3>${name}</h3><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></section>`).join('')}</div></div>`;
  document.body.append(btn, panel);
  const q = (s) => panel.querySelector(s), go = q('.go'), snd = q('.snd'), rmb = q('.rmb'), end = q('.end');
  let armed = false, away = false, was = null;

  function label() {
    snd.textContent = o.muted() ? 'Sound off' : 'Sound on';
    rmb.textContent = save.rumble === false ? 'Rumble off' : 'Rumble on';
    end.textContent = armed ? 'Press again to confirm' : o.endLabel();
  }
  function open(title, why, inRun) {
    armed = false;
    q('h2').textContent = title;
    q('.why').textContent = why;
    q('.why').hidden = !why;
    go.textContent = inRun ? 'Resume' : 'Close';
    end.hidden = !inRun || !o.canEnd();
    panel.setAttribute('aria-label', title);
    was = document.activeElement;
    panel.hidden = false;
    label();
    go.focus({ preventScroll: true });
    q('.pn').scrollTop = 0;
  }
  function close() {
    panel.hidden = true;
    was?.isConnected && shown(was) && was !== btn ? was.focus({ preventScroll: true }) : document.activeElement?.blur();
  }
  function set(on, why = '') {
    if (on === pause.on || (on && !o.canPause())) return;
    pause.on = on;
    if (on) input.release(false); else { input.keys.taps.clear(); away = false; } // (whoever resumes is here, even if no focus event said so)
    setPaused(on);
    if (on) open('Paused', why, true); else { close(); o.resumed(); }
    btn.hidden = on;
  }
  const help = () => { if (panel.hidden) open('Controls', '', false); };
  const dismiss = () => { if (pause.on) set(false); else close(); };
  go.onclick = dismiss;
  snd.onclick = () => { o.toggleMute(); label(); };
  rmb.onclick = () => { save.rumble = save.rumble === false; persist(); label(); if (save.rumble) rumble(0.6, 160); };
  end.onclick = () => { if (!armed) { armed = true; label(); return; } set(false); o.end(); };
  btn.onclick = () => set(true);

  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const esc = e.key === 'Escape', p = e.code ? e.code === 'KeyP' : e.key.toLowerCase() === 'p';
    if (!panel.hidden) { // (the panel has the keyboard: only the sound key goes through, and Tab / Enter / Space do what they do on buttons)
      if ((esc || p) && !e.repeat) { e.preventDefault(); dismiss(); }
      if (e.key.toLowerCase() !== 'm') e.stopImmediatePropagation();
      else setTimeout(label);
      return;
    }
    if (e.repeat || !(p || (esc && !o.escTaken())) || !o.canPause()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    set(true);
  }, true);

  // Leaving the window pauses. If the game could not be paused just then (a loading screen), it pauses as soon as it can.
  const leave = () => { if (!o.autoPause || window.__headless || window.__pause || window.__bot) return; away = true; set(true, 'You left the window, so the void waited.'); };
  addEventListener('blur', leave);
  document.addEventListener('visibilitychange', () => { if (document.hidden) leave(); else away = false; });
  addEventListener('focus', () => { away = false; });
  addEventListener('gamepaddisconnected', () => { if (input.by === 'pad' && o.autoPause) set(true, 'The gamepad disconnected.'); });
  addEventListener('resize', () => { if (pause.on) requestAnimationFrame(o.redraw); });

  // ---------- menus with a gamepad ----------
  let layer = null, layerAt = 0, idx = 0, cur = null, nextMove = 0, dir = '';
  const buttons = (root) => [...root.querySelectorAll('button')].filter((b) => !b.disabled && shown(b));
  function focus(el, list) {
    cur?.classList.remove('padfocus');
    cur = el || null;
    if (!el) return;
    idx = list.indexOf(el);
    el.classList.add('padfocus');
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  /** The nearest button that way: distance along the push, with drifting sideways costing more. */
  function step(list, dx, dy) {
    const c = cur.getBoundingClientRect(), cx = c.left + c.width / 2, cy = c.top + c.height / 2;
    let best = null, score = Infinity;
    for (const b of list) {
      if (b === cur) continue;
      const r = b.getBoundingClientRect(), x = r.left + r.width / 2 - cx, y = r.top + r.height / 2 - cy;
      const along = x * dx + y * dy, side = dx ? Math.max(0, r.top - c.bottom, c.top - r.bottom) : Math.max(0, r.left - c.right, c.left - r.right);
      if (along < 4 || (dx && Math.abs(y) > (r.height + c.height) / 2)) continue;
      const s = along + side * 3 + (dx ? Math.abs(y) : Math.abs(x)) * 0.3;
      if (s < score) { score = s; best = b; }
    }
    if (best) focus(best, list);
    else if (dy) { let el = cur; while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; el?.scrollBy({ top: dy * 140, behavior: 'smooth' }); }
  }
  function nav(p, now) {
    const root = NAV.map((s) => document.querySelector(s)).find(shown) || null;
    if (root !== layer) { focus(null); layer = root; layerAt = now; idx = 0; dir = ''; }
    if (!root) return false;
    const list = buttons(root);
    if (!cur?.isConnected || !shown(cur)) { // (new screen, or the menu redrew itself under us: same place in the list)
      const first = root.querySelector('button.go, #play, button.pri') || list[0];
      if (input.device === 'pad') focus(idx && list.length ? list[Math.min(idx, list.length - 1)] : shown(first) ? first : list[0], list);
    }
    if (!cur) return true;
    const ax = Math.abs(p.dx) > Math.abs(p.dy), d = Math.max(Math.abs(p.dx), Math.abs(p.dy)) < 0.5 ? '' : ax ? (p.dx > 0 ? 'r' : 'l') : p.dy > 0 ? 'd' : 'u';
    if (d && (d !== dir || now > nextMove)) { nextMove = now + (d !== dir ? 380 : 130); step(list, d === 'r' ? 1 : d === 'l' ? -1 : 0, d === 'd' ? 1 : d === 'u' ? -1 : 0); }
    dir = d;
    if (p.hit.has(BTN.A) && now - layerAt > 350) { const el = cur; el.click(); } // (a dash pressed as the cards appear must not pick one)
    return true;
  }

  let shake = 0, stop = 0, rumbleAt = 0;
  return {
    help, set,
    /** Every display frame, paused or not. */
    tick(now, state) {
      if (away && !pause.on && o.canPause()) leave();
      const can = !pause.on && o.canPause();
      if (btn.hidden === can) btn.hidden = !can;
      const p = pollPad();
      if (!p) { if (cur) focus(null); }
      else {
        if (p.hit.has(BTN.START)) {
          if (!panel.hidden) dismiss();
          else if (o.canPause()) set(true);
          else if (state.over && (layer?.id !== 'menu' || now - layerAt < 900)) { /* pressed as the run ended: the results stay up */ }
          else if (shown(document.querySelector('#menu')) && !shown(document.querySelector('#shop')) && !shown(document.querySelector('#book'))) document.querySelector('#play').click();
        } else if (p.hit.has(BTN.BACK) && panel.hidden && !o.canPause()) help();
        else if (p.hit.has(BTN.B) && !panel.hidden) dismiss();
        else if (p.hit.has(BTN.B) && o.back()) { /* closed something */ }
        else if (!nav(p, now) && state.playing) {
          if (p.hit.has(BTN.A) || p.hit.has(BTN.RT)) o.ability(0);
          if (p.hit.has(BTN.X) || p.hit.has(BTN.B) || p.hit.has(BTN.LT)) o.ability(1);
        }
        // hits, big bites and quakes all raise the shake or the hit-stop, in every stage
        const s = state.shake || 0, h = state.hitstop || 0, k = Math.max(s - shake > 0.08 ? s : 0, h - stop > 0.02 ? 0.25 + h * 2.5 : 0);
        if (k && !pause.on && input.device === 'pad' && save.rumble !== false && now - rumbleAt > 120) { rumbleAt = now; rumble(k, 80 + 220 * Math.min(1, k)); }
      }
      shake = state.shake || 0; stop = state.hitstop || 0;
    },
  };
}
