// Phase 4 touch HUD (docs/PHASE4.md): tightens the HUD for small screens and tells a first-time touch player what to do. The joystick itself, and its picture, are src/input.js.
const CSS = `
@media (pointer:coarse),(max-width:560px){
  #hud.p3{padding-top:max(8px,env(safe-area-inset-top));padding-left:max(8px,env(safe-area-inset-left));padding-right:max(8px,env(safe-area-inset-right));gap:5px}
  #hud.p3 .pill{font-size:12px;padding:3px 9px}
  #hud.p3 .meter{max-width:34vw}
  #sppow{font-size:11px !important}
  #levelup{width:92vw;text-align:center;top:25% !important}#levelup b{white-space:normal !important;font-size:clamp(17px,6vw,30px) !important;line-height:1.1 !important}
  #hint{bottom:calc(76px + env(safe-area-inset-bottom))}
  #spres{padding:10px 10px calc(10px + env(safe-area-inset-bottom))}
  #spres .go button{flex:1 1 140px}
}`;

export function installTouch(g, ctx) {
  const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
  const c = ctx.renderer.domElement;
  let shown = false;
  try { shown = localStorage.getItem('void-space-touch') === '1'; } catch { /* storage blocked */ }
  const first = (e) => { if (e.pointerType === 'mouse' || shown) return; shown = true; try { localStorage.setItem('void-space-touch', '1'); } catch { /* storage blocked */ } g.touchHintT = performance.now(); ctx.hint('Drag anywhere to steer · the farther you drag, the faster'); };
  c.addEventListener('pointerdown', first, { once: false });
  return () => { c.removeEventListener('pointerdown', first); st.remove(); };
}
