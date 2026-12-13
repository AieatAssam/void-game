import * as THREE from 'three/webgpu';
import { createRenderer, createScene, followSun, applyTime, setFogRange, TIMES } from './look.js';
import { loadAll, loadPack, loadPacks, packReady, pedTime, glow, releaseAssets } from './assets.js';
import { City, rng, BUILDINGS, PEOPLE, moodFor, forcedMood, SHADOW_LAYER } from './city.js';
import { packsFor, PACK_LABEL, MOOD_PACKS } from './packs.js';
import { Hole, holeField } from './hole.js';
import { Rivals } from './rivals.js';
import { SKINS } from './skins.js';
import { CARDS, VEHICLES, offer, dailyCard } from './cards.js';
import { record, renderBook, title, bookEntries, thumb, warmThumbs } from './book.js';
import { Director } from './director.js';
import { Events } from './events.js';
import { Chains } from './chains.js';
import { Powerups, POWERS } from './powerups.js';
import { Abilities, ABILITIES, owned, slots, buyAbility, equip } from './abilities.js';
import { thisWeek, recordWeek, MUTATORS } from './mutators.js';
import { newStats, scoreRun, renderPicker, unlocked, totalStars, LANDMARK, devRun } from './progress.js';
import { installBot, installHumanRun } from './bot.js';
import { UPGRADES, ECON, save, persist, level, buy, todaySeed } from './meta.js';
import * as sfx from './sfx.js';
import { Post } from './post.js';
import { Pain } from './pain.js';
import { Sparks, Debris, SMOKE, Wisps, Birds, Rubble } from './fx.js';
import { surfaceTime, surfaceOn, world, lightsTime, lightsPulse, viewScale } from './surface.js';
import { Grass } from './grass.js';
import { Q, FPS_CAP, frameGate } from './quality.js';
import { PERKS, DRAFT_AT, offerPerks, modsFor } from './perks.js';
import { HEAT, heatMods, heatPay, heatMax, heatBest, recordHeat } from './heat.js';
import { today as todaysContracts, streak, scoreContracts } from './contracts.js';
import { Region, slicer } from './region.js';
import { Army } from './army.js';
import { Minimap } from './minimap.js';
import { Ascension } from './ascend.js';
import { P2, steerAxis, steerAssist, News, residents, quietDirector, quietEvents, quietChains, quietRivals } from './phase2.js';
import { slideAlongContour } from './motion.js';

// ?bisect: always the same scene, so runs compare (the menu's town and camera are otherwise whatever the player last
// picked, with more or less lawn): Suburbia, seed 4242, morning, a fixed camera over lawns, road and houses
if (/[?&]bisect\b/.test(location.search) && !/[?&]view=/.test(location.search)) {
  const fixed = new URLSearchParams('fps&bisect&mood=suburbia&seed=4242&time=morning&view=-95,0,45,0.3');
  const requested = new URLSearchParams(location.search);
  for (const key of ['q', 'webgl', 'nowatch']) if (requested.has(key)) fixed.set(key, requested.get(key));
  location.replace(`${location.pathname}?${fixed}`);
  await new Promise(() => {}); // (stop here: the page is being replaced)
}

const $ = (id) => document.getElementById(id);
const renderer = await createRenderer($('c'));
// ?planet=view: the Phase 3 planet viewer (a lit globe on an orbit camera), without starting the game
if (/[?&]planet=view\b/.test(location.search)) {
  await (await import('./planetview.js')).run(renderer, $('c'));
  await new Promise(() => {});
}
const look = createScene();
const { scene, sun } = look;
// the shadow map is re-rendered every Nth frame (post.opts.shadowEvery; Safari starts at 3): Safari paid half its frame
// for the shadow pass (30 fps, 57 without it). Its camera moves only on those frames, so shadows never swim.
sun.shadow.autoUpdate = false;
let shadowTick = 0;
sun.shadow.camera.layers.enable(SHADOW_LAYER); // shadow-only stand-ins (city.js shadowProxies)
// Longer lens: less perspective distortion on tall props and a truer miniature/tilt-shift read.
const FOV = 26, LENS = Math.tan(THREE.MathUtils.degToRad(19)) / Math.tan(THREE.MathUtils.degToRad(FOV / 2));
const camera = new THREE.PerspectiveCamera(FOV, innerWidth / innerHeight, 0.5, 1600);
const PITCH = THREE.MathUtils.degToRad(55);
const post = new Post(renderer, scene, camera);
const pain = new Pain(sfx).bind(post); // (hit feedback for every phase: src/pain.js)
const sparks = new Sparks();
scene.add(sparks.points);
const debris = new Debris();
scene.add(debris.group);
const wisps = new Wisps(); // Phase 2: low cloud between the camera and the land
scene.add(wisps.sprite);
const birds = new Birds(); // Phase 2: flocks over the countryside
const rubble = new Rubble(); // Phase 2: what spills over the rim
const minimap = new Minimap(); // Phase 2
scene.add(birds.sprite, rubble.mesh);
const LOW_FX = /[?&]low\b/.test(location.search); // ?low: skip extra particles and smoke
// debug framing for screenshots: ?view=x,z,dist[,yaw,pitch]
const VIEW = (() => { const v = new URLSearchParams(location.search).get('view')?.split(',').map(Number); return v?.every(Number.isFinite) ? v : null; })(); // (?view=pole is Phase 3's, not a camera)
const smokeCol = new THREE.Color();
const dustCol = new THREE.Color(0xb3a28c);

// ---------- starvation tuning (PLAN.md: keep moving or the ground seals) ----------
const BELLY_DRAIN = 1 / 8; // a full belly lasts 8s (at the start: the void gets hungrier as the run goes on)
const HUNGER_RAMP = 600; // seconds for the belly to drain twice as fast (capped at 1.6x: falling behind must stay recoverable)
const MEAL = 0.15; // eating this fraction of the hole's own area fills the belly
const DECAY_FED = 0.016; // area fraction lost per second while the belly has food
const DECAY_STARVING = 0.09; // ... while it is empty
const DEAD_R = 0.26;
const MAX_HIT = 0.25; // rule 3: no single hit takes more than 25%

// Loading: files are ~80% of the bar, then building the first city and compiling its shaders (each stage paints first).
// compile every pipeline up front, in the post pipeline's real context (post.precompile), hidden meshes included
const precompile = () => post.precompile();
const nextPaint = () => new Promise((r) => (document.hidden ? setTimeout(r, 0) : requestAnimationFrame(() => setTimeout(r, 0)))); // (no rAF in a background tab)
let lastLabel = '';
const TIPS = ['Swallow what fits. Everything bigger waits until you grow.', 'Clear the town and the hole breaks out across the island.',
  'Villages, castles, cities: the whole island is on the menu.', 'Woods and herds keep you fed on the long roads between towns.',
  'Red rings mean something is about to land on you. Move!', 'Shrink too far and the army drops a lid on the hole for good.'];
let tipI = Math.floor(Math.random() * TIPS.length);
const tipEl = $('tip'), showTip = () => { tipEl.textContent = TIPS[tipI++ % TIPS.length]; tipEl.classList.remove('in'); void tipEl.offsetWidth; tipEl.classList.add('in'); };
showTip();
const tipTimer = setInterval(showTip, 3600);
function setLoad(label, p) {
  const [l, n] = $('load').querySelectorAll('p:first-of-type span, p:first-of-type b');
  l.textContent = label;
  n.textContent = `${Math.round(p * 100)}%`;
  $('load').style.setProperty('--p', p);
  if (label !== lastLabel) console.info(`[load] ${(performance.now() / 1000).toFixed(1)}s ${lastLabel = label}`);
}
setLoad('Unpacking the toybox…', 0);
const assets = await loadAll((p) => setLoad(p < 1 ? 'Unpacking the toybox…' : 'Growing trees…', p * 0.8));
setLoad('Growing the countryside…', 0.82);
await nextPaint();

// Size-up moments: each milestone is reached when every example in it fits the hole (sizes come from the manifest).
const MILESTONES = [['people', ['ped_business', 'ped_granny', 'ped_kid']], ['benches & bikes', ['bench', 'bicycle', 'vending']],
  ['cars', ['car', 'taxi', 'car_c']], ['vans & buses', ['icecream_van', 'police_car', 'bus']], ['houses', ['house', 'shop', 'cafe']],
  ['apartments', ['apartment', 'office', 'hotel']], ['skyscrapers', ['skyscraper', 'clock_tower', 'crane']]]
  .map(([label, names]) => { names = names.filter((n) => assets[n]); return { label, names, need: Math.max(...names.map((n) => assets[n].meta.tier)) / 0.95 }; })
  .sort((a, b) => a.need - b.need);
// Collection thumbnails render lazily, one at a time, milestone icons first, and never while a run is being played.
if (!location.search.includes('nothumbs')) {
  setTimeout(() => warmThumbs(assets, MILESTONES.flatMap((m) => m.names), () => state?.playing), 3000);
}
const levelEl = Object.assign(document.createElement('div'), { id: 'levelup' });
document.body.append(levelEl);
let bannerUntil = 0; // while the size-up banner owns the top of the screen, friendly toasts and combos wait their turn
function sizeUp(m) {
  bannerUntil = performance.now() + 1800;
  hole.shockwave();
  sfx.levelUp();
  levelEl.innerHTML = `<small>Size up · ${hole.r.toFixed(1)} m</small><b>Now eating ${m.label}!</b><span>${m.names.map((n) => thumb(assets[n])).filter(Boolean).map((u) => `<img alt="" src="${u}">`).join('')}</span>`;
  levelEl.classList.remove('show');
  void levelEl.offsetWidth;
  levelEl.classList.add('show');
}

// Panicked shouts over fleeing people (a small pool of DOM bubbles that follow their owner).
const bubbles = Array.from({ length: 6 }, () => {
  const b = Object.assign(document.createElement('div'), { className: 'shout', hidden: true });
  document.body.append(b);
  return { b, e: null, t: 0 };
});
const SHOUTS = ['!', 'Aah!', 'Eek!', 'Run!', 'Help!', '!!', 'Nooo!'];
function shout(e) {
  const s = bubbles.find((q) => q.t <= 0);
  if (!s) return;
  Object.assign(s, { e, t: 1.1 });
  s.b.textContent = SHOUTS[Math.floor(Math.random() * SHOUTS.length)];
  s.b.hidden = false;
  s.b.classList.remove('pop');
  void s.b.offsetWidth;
  s.b.classList.add('pop');
}

/** Small JPEG of the frame just drawn (for the "biggest bite" polaroid). */
function snapshot() {
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = Math.round(320 * canvas.height / canvas.width);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.8);
}

const field = holeField();
const DAY_TIMES = Object.keys(TIMES).filter((k) => !TIMES[k].night);
let city, hole, state, director, rivals, grass, events, chains, powerups, abilities;
const randomSeed = () => (Math.random() * 2 ** 31) | 0;
// Normal runs play the city picked in the menu; daily/weekly (and the playtest bot) roll the seed's own mood.
const BOT = location.search.includes('bot');
// Phase 2 (docs/PHASE2.md): clearing the town breaks the hole out into the countryside. Bot balance runs keep the old
// ending unless they ask (?region starts straight in Phase 2; ?nophase2 turns it off).
// ?phase=1..4: jump straight to a phase (2 = ?region, 3 = ?planet, 4 = ?space; 1 is the town, from the menu as usual)
const JUMP = +new URLSearchParams(location.search).get('phase') || 0;
const START_REGION = /[?&]region\b/.test(location.search) || JUMP === 2;
const PHASE2 = !/[?&]nophase2\b/.test(location.search) && (!BOT || START_REGION);
// Phase 3 (docs/PHASE3.md): the planet. ?planet starts straight in at 1.4 km (?r=metres, ?view=pole); the module set is src/planet*.js
const START_PLANET = (/[?&]planet(&|$)/.test(location.search) || JUMP === 3) && !/[?&]nophase3\b/.test(location.search);
// Phase 4 (docs/PHASE4.md): the cosmos. ?space[&tier=n] starts straight in (the finale's "Devour the sky" button too); src/space.js owns the world
const START_SPACE = /[?&]space(&|$|=)/.test(location.search) || JUMP === 4;
let spaceGame = null;
// The Ascension (src/ascend.js): when the capital falls, Phase 2 ends in the cinematic and the planet; bot balance runs keep the old ending unless they ask (?planet)
const PHASE3 = !/[?&]nophase3\b/.test(location.search) && (!BOT || START_PLANET);
let planetGame = null, planetReady = false;
let pickedCity = forcedMood()?.name || (save.city && unlocked(save.city) ? save.city : 'Old Town');
const runMood = (seed, daily) => (daily || BOT || forcedMood() ? moodFor(seed).name : pickedCity);

/** Download (once) every pack a mood needs, with the staged loading line. Resolves true if anything was fetched. */
async function ensurePacks(moodName, show = setLoad) {
  const need = packsFor(moodName).filter((p) => !packReady(assets, p));
  if (!need.length) return false;
  const label = PACK_LABEL[need.find((p) => Object.values(MOOD_PACKS).flat().includes(p)) || need[0]];
  await loadPacks(assets, need, (p) => show(label, p));
  if (!location.search.includes('nothumbs')) warmThumbs(assets, [], () => state?.playing); // book pages for the new models
  return true;
}

const BLITZ = 120; // Blitz: grow as big as you can in two minutes
// ?heat=N / ?mode=blitz: start that way (bot balance runs, testing)
const URL_HEAT = Math.min(HEAT.length, +new URLSearchParams(location.search).get('heat') || 0);
let pickedHeat = URL_HEAT;
const pickedMode = new URLSearchParams(location.search).get('mode') === 'blitz' ? 'blitz' : 'city';
function newRun(seed = randomSeed(), daily = false, card = 'none', mood = null, mutator = null, heat = 0, mode = 'city') {
  minimap.stop();
  rubble.clear();
  if (state?.phase === 3) { planetGame?.leave(planetCtx()); planetGame = null; }
  if (state?.warmSlice) state.warmSlice.cancelled = true;
  if (state?.planetSlice) { // a planet was being prebuilt behind Phase 2: drop it
    planetReady = false;
    state.planetSlice.cancelled = true;
    state.planetJob?.then((g) => g?.discard());
  }
  const hm = heatMods(heat);
  if (state?.slice) { // a region was being prebuilt for the last run: drop it
    state.slice.cancelled = true;
    state.regionJob?.then((r) => { if (r && !r.finished) r.terrain.dispose(); });
  }
  if (city) { powerups.dispose(); scene.remove(city.group, hole.group, grass.group); city.dispose(); hole.dispose(); director.dispose(); rivals.dispose(); grass.dispose(); events.dispose(); chains.dispose(); }
  const debugR = START_PLANET ? 0 : +new URLSearchParams(location.search).get('r') || 0; // screenshot/debug: start bigger (?planet reads r itself)
  hole = new Hole(assets, field, 0, { r: debugR || 0.45 + level('headstart') * 0.04, skin: save.skin || 'void' });
  hole.pull = 1 + level('gravity') * 0.06;
  city = new City(assets, seed, field, { mood, mutator });
  director = new Director(city, scene, { hurt, toll, spotted, ram, drain, siren: sfx.siren, warn: (t) => flash(t, false), tide }, Math.max(card === 'hot' ? 2 : 0, hm.minStars));
  director.sizeK = hm.heatSize;
  director.cool.snack = hm.snackDelay;
  director.notorietyMult = 1 - level('quiet') * 0.1;
  chains = new Chains(city, scene, debris, sparks, {
    shake: (k) => { state.shake = Math.max(state.shake, k); }, boom: sfx.boom, crackle: sfx.crackle,
    notice: (n) => director.notice(n), flash: (t) => flash(t, false), chain: () => { state.stats.chains++; },
  });
  powerups = new Powerups(assets, city, field, seed, save.skin || 'void', {
    flash: (t) => flash(t, false), star: () => { sfx.star(); sfx.whoosh(); }, slotTaken: (i) => i <= rivals.list.length,
    took: () => { state.stats.capsules++; },
  });
  // ?abil=quake,dash: the playtest bot equips these (and fires them greedily) regardless of the save
  const botAbil = new URLSearchParams(location.search).get('abil')?.split(',').filter((a) => ABILITIES[a]);
  abilities = new Abilities(botAbil || slots(totalStars()), {
    shake: (k) => { state.shake = Math.max(state.shake, k); state.punch = 1; }, boom: sfx.boom, whoosh: sfx.whoosh,
    ripple: () => hole.shockwave(),
  });
  renderAbilityButtons();
  events = new Events(city, scene, { warn: (t) => { flash(t, false); sfx.drums(); }, boom: sfx.boom });
  rivals = new Rivals(assets, field, city, scene, card === 'crowded' ? 3 : card === 'lonely' ? 0 : Math.min(3, 2 + hm.rivals), save.skin || 'void');
  rivals.sizeK = hm.rivalSize;
  // Randomised start: time of day, and a calm open tile (never a downtown lot) at a random spot on it.
  const r = rng(seed ^ 0x5eed);
  const time = new URLSearchParams(location.search).get('time') || (city.mood.night || mutator === 'night' ? 'night' : r.pick(DAY_TIMES));
  const preset = applyTime(look, renderer, time);
  look.grade = preset.grade;
  post.setPreset(preset);
  glow.value = preset.glow;
  world.night.value = TIMES[time]?.night ? 1 : 0;
  world.edCol.value.set(SKINS[save.skin || 'void'].rim);
  const want = new URLSearchParams(location.search).get('start'); // screenshot/debug: start on a given tile type
  let open = city.tiles.filter((t) => ['plaza', 'park', 'residential', 'canal', 'parking', 'beach', 'neon', 'fair', 'rail'].includes(t.type));
  if (want && open.some((t) => t.type === want)) open = open.filter((t) => t.type === want);
  const t = r.pick(open);
  const a = r() * Math.PI * 2;
  hole.x = t.cx + Math.cos(a) * 13.5;
  hole.z = t.cz + Math.sin(a) * 13.5;
  // breadcrumbs: a few wandering snacks right around the start so the first seconds always have food
  for (let k = 0; k < (hm.snackDelay ? 0 : 10); k++) { // (Heat "Lean Start": none)
    const b = r() * Math.PI * 2, d = 2.5 + r() * 6;
    city.revive(r.pick([...PEOPLE, 'pigeon']), hole.x + Math.cos(b) * d, hole.z + Math.sin(b) * d, hole.x, hole.z);
  }
  $('where').textContent = `${city.mood.name} · ${city.N}×${city.N} blocks · ${time}${mutator ? ` · ${MUTATORS[mutator].icon} ${MUTATORS[mutator].name}` : ''}${heat ? ` · 🔥 Heat ${heat}` : ''}${mode === 'blitz' ? ' · ⏱ Blitz' : ''}`;
  grass = new Grass(renderer, city.groundMeshes, city.half + 80, field, { density: +(new URLSearchParams(location.search).get('grass') ?? Q.grass), far: Q.grassFar,
    flat: true, lawns: city.tiles.filter((t) => t.type === 'park').map((t) => [t.cx, t.cz]) });
  scene.add(city.group, hole.group, grass.group);
  state = { playing: false, seed, daily, card, time: 0, belly: 1, eaten: 0, score: 0, best: hole.r, stars: 0,
    reverse: 0, jam: 0, slow: 0, invuln: 0, shake: 0, sealing: 0, hits: [], left: city.buildingsLeft(), combo: 0, comboT: 0, bonus: 0,
    rares: 0, rivalsEaten: 0, hitstop: 0, punch: 0, finale: 0, mi: MILESTONES.filter((m) => hole.r >= m.need * city.scaleK).length, mutator,
    crave: null, craveCool: 18, cravings: 0, wet: 0, mood: city.mood.name, stats: newStats(),
    heat, hm, mode, perks: [], mods: modsFor([]), drafts: 0, draftsDue: 0, draft: null, happy: 0, phase: 1, pop: 0, slowmo: 1,
    // Happy Hour: about every other run, once, somewhere in the middle - a surprise 20 s feast (variable reward)
    happyAt: r() < 0.55 ? 60 + r() * 150 : Infinity };
  Object.assign(state.stats, { buildings: 0, chains: 0, capsules: 0, eventMeals: 0 });
  applyMods();
  for (const e of city.entities) if (e.alive && (e.name === 'scarecrow' || e.name === 'lifeguard_tower')) state.stats.initial[e.name] = (state.stats.initial[e.name] || 0) + 1;
}
/** Push the run's perk + Heat numbers into the systems that read them. */
function applyMods() {
  const m = state.mods, hm = state.hm;
  hole.pull = (1 + level('gravity') * 0.06) * m.pull;
  director.notorietyMult = (1 - level('quiet') * 0.1) * m.noto * hm.noto;
  chains.reach = m.chain;
  chains.fireNoto = m.fireworksNoto;
  powerups.gapK = m.capsules * hm.capsules;
  rivals.hungerK = m.rivalHunger;
  perkChips();
}

// ---------- perk drafts (docs/REPLAYABILITY.md #1): at some size-ups the world slows and you pick 1 of 3 ----------
const draftEl = Object.assign(document.createElement('div'), { id: 'draft', hidden: true });
const perksEl = Object.assign(document.createElement('div'), { id: 'perks' });
document.body.append(draftEl, perksEl);
function openDraft() {
  if (!state.playing || state.draft?.length || !state.draftsDue) return;
  state.draft = null;
  state.draftsDue--;
  const opts = offerPerks(state.seed, state.drafts++, state.perks, state.phase === 3);
  if (!opts.length) return;
  if (BOT) { takePerk(opts[0]); return; } // the playtest bot takes the first offer, instantly
  state.draft = opts;
  draftEl.innerHTML = `<p>The void mutates · pick one <small>(1-${opts.length})</small></p>`;
  draftEl.append(...opts.map((id, i) => {
    const pk = PERKS[id], b = document.createElement('button');
    b.className = 'chal perk';
    b.innerHTML = `<b>${pk.icon} ${pk.name}</b><small>${pk.desc}</small><em>${i + 1}</em>`;
    b.onclick = () => takePerk(id);
    return b;
  }));
  draftEl.hidden = false;
  sfx.star();
}
function takePerk(id) {
  const pauseForNextDraft = !!state.draft?.length && !BOT && !window.__headless;
  state.perks.push(id);
  state.mods = modsFor(state.perks);
  applyMods();
  state.draft = null;
  draftEl.hidden = true;
  hole.shockwave();
  sfx.levelUp();
  flash(`${PERKS[id].icon} ${PERKS[id].name}`, false);
  if (state.draftsDue) {
    // Keep the world paused while queued player choices hand off to the next card.
    if (pauseForNextDraft) state.draft = [];
    setTimeout(openDraft, 600);
  }
}
addEventListener('keydown', (e) => {
  const i = +e.key - 1;
  if (state?.draft && i >= 0 && i < state.draft.length) { e.preventDefault(); e.stopImmediatePropagation(); takePerk(state.draft[i]); }
}, true);
function perkChips() {
  perksEl.replaceChildren(...state.perks.filter((id) => !!PERKS[id].p3 === (state.phase === 3)).map((id) => Object.assign(document.createElement('span'), { textContent: PERKS[id].icon, title: `${PERKS[id].name}: ${PERKS[id].desc}` })));
  perksEl.hidden = !perksEl.childNodes.length;
}

const URL_SEED = new URLSearchParams(location.search).get('seed');
const firstSeed = URL_SEED ? +URL_SEED : randomSeed();
await ensurePacks(runMood(firstSeed, false), (label, p) => setLoad(label, 0.82 + p * 0.06));
// ?mutator=<id> builds the menu city with this week's twist (testing / screenshots)
newRun(firstSeed, false, 'none', runMood(firstSeed, false), MUTATORS[new URLSearchParams(location.search).get('mutator')] ? new URLSearchParams(location.search).get('mutator') : null);
// compile every pipeline now, behind the loading screen, instead of stuttering through the first seconds of play
setLoad('Warming up shaders…', 0.9);
await nextPaint();
await precompile();
setLoad('Opening the ground…', 0.98);
await nextPaint();
$('load').hidden = true;
$('menu').hidden = false;
$('screen').classList.remove('loading');
clearInterval(tipTimer);
window.__game = () => ({ hole, city, state, renderer, director, rivals, events, chains, powerups, camera, scene, grass, post, THREE });
window.__abil = () => abilities;
window.__P2 = P2;
window.__setNextSeed = (sd) => { nextSeed = sd; }; // (bot suites replay the same islands, so runs compare)
window.__nextSettlement = () => (state.phase === 2 ? nextSettlement() : null); // (what the arrow shows: the human-like bot follows it) // (runtime balance tuning between suite runs: no file edits, no hot reloads)
window.__BUILDINGS = BUILDINGS;
window.__assist = (x, z) => rimMagnet(x, z); // (the human-like bot steers through the same aids a player gets)
// ?perfhook: a snapshot for tools/perf-phases.mjs (phase, quality notch, renderer.info)
if (/[?&]perfhook\b/.test(location.search)) window.__perfHook = () => {
  const i = renderer.info, g = post.gov;
  return { phase: state.phase, tier: Q.tier, notch: g ? g.notch : 0, notchLabel: g ? g.label : '0', pr: renderer.getPixelRatio(), cap: FPS_CAP,
    draws: i.render.drawCalls, tris: i.render.triangles, geometries: i.memory.geometries, textures: i.memory.textures, govLog: g?.log.slice(-10) };
};
window.__info = () => { const r = renderer.info.render; return { calls: r.drawCalls, tris: r.triangles, frameCalls: r.frameCalls }; };
if (location.search.includes('bot')) { installBot(); installHumanRun(); }

// ---------- input: steer toward pointer / drag / keys ----------
const input = { keys: new Set(), drag: null, mouse: null };
addEventListener('keydown', (e) => {
  input.keys.add(e.key.toLowerCase());
  if (e.key.toLowerCase() === 'm') muteToggle();
});
addEventListener('keyup', (e) => input.keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => { input.keys.clear(); input.drag = null; input.mouse = null; });
const canvas = renderer.domElement;
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' || input.drag) return;
  input.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') input.mouse = { x: e.clientX - innerWidth / 2, y: e.clientY - innerHeight / 2 };
  else if (input.drag?.id === e.pointerId) { input.drag.dx = e.clientX - input.drag.x; input.drag.dy = e.clientY - input.drag.y; }
});
const releaseDrag = (e) => { if (input.drag?.id === e.pointerId) input.drag = null; };
canvas.addEventListener('pointerup', releaseDrag);
canvas.addEventListener('pointercancel', releaseDrag);
canvas.addEventListener('lostpointercapture', releaseDrag);
canvas.addEventListener('pointerleave', () => { input.mouse = null; });

/**
 * Steering. Mouse = "go here": the hole arrives at the ground point under the cursor and settles there (speed eases
 * off inside a few metres, stops inside its own rim), and if something it can swallow is near that point the aim
 * snaps onto it. Distances are in world metres, so it feels the same at every zoom. Keys and touch-drag are a
 * joystick with a gentle bend toward edible things just ahead.
 */
const _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2(), _ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), _hit = new THREE.Vector3();
function steer() {
  let x = 0, z = 0;
  const k = input.keys;
  if (k.has('a') || k.has('arrowleft')) x -= 1;
  if (k.has('d') || k.has('arrowright')) x += 1;
  if (k.has('w') || k.has('arrowup')) z -= 1;
  if (k.has('s') || k.has('arrowdown')) z += 1;
  aim.visible = false;
  if (!x && !z && input.mouse && !input.drag) {
    // where on the ground the cursor points
    _ndc.set(input.mouse.x / (innerWidth / 2), -input.mouse.y / (innerHeight / 2));
    _ray.setFromCamera(_ndc, camera);
    if (_ray.ray.intersectPlane(_ground, _hit)) {
      let tx = _hit.x, tz = _hit.z;
      const snap = stickyLock(tx, tz, Math.max(1.2, hole.r * 0.9));
      if (snap) { tx = snap.x; tz = snap.z; }
      const dx = tx - hole.x, dz = tz - hole.z, d = Math.hypot(dx, dz);
      // a locked target (often running away) is chased at full speed right onto it; bare ground eases in and parks
      const dead = snap ? 0 : hole.r * 0.35, ease = snap ? 0.4 : Math.max(2.5, hole.r * 0.35);
      const f = THREE.MathUtils.clamp((d - dead) / ease, 0, 1);
      if (d > 1e-3) { x = (dx / d) * f; z = (dz / d) * f; }
      showAim(tx, tz, snap);
    }
  } else {
    lock = null;
    const v = input.drag ? { x: input.drag.dx, y: input.drag.dy } : null;
    if (!x && !z && v) {
      const full = 64, len = Math.hypot(v.x, v.y);
      if (len > 10) { const m = Math.min(1, (len - 10) / full) / len; x = v.x * m; z = v.y * m; }
    }
    // joystick assist: bend a little toward the best edible thing just ahead
    const len0 = Math.hypot(x, z);
    if (len0 > 0.2) {
      const best = aimAhead(x / len0, z / len0);
      if (best) {
        const bx = best.x - hole.x, bz = best.z - hole.z;
        [x, z] = steerAssist(x, z, bx, bz, 0.35);
      }
    }
  }
  [x, z] = rimMagnet(x, z);
  const len = Math.hypot(x, z);
  if (len > 1) { x /= len; z /= len; }
  return state.reverse > 0 ? [-x, -z] : [x, z];
}

const NOMAGNET = /[?&]nomagnet\b/.test(location.search); // A/B testing the assist
/** Aim lock with a little stickiness: keep the locked target until the cursor wanders well away from it (no flicker). */
let lock = null;
function stickyLock(px, pz, R) {
  if (lock && edibleNow(lock) && (lock.x - px) ** 2 + (lock.z - pz) ** 2 < (R * 1.6 + lock.meta.tier * 0.8) ** 2) return lock;
  return (lock = aimTarget(px, pz, R));
}

/**
 * Rim magnet: something edible just outside the rim, ahead or beside the way you're going, gently bends the course
 * onto it (up to ~20°, stronger the closer it is). Speed is kept, and nothing happens while you stand still.
 */
function rimMagnet(x, z) {
  const len = Math.hypot(x, z);
  if (len < 0.15 || NOMAGNET) return [x, z];
  const ux = x / len, uz = z / len, band = Math.max(0.8, hole.r * 0.5), reach = hole.r + band + 1;
  let best = null, bw = 0;
  for (const e of city.entities) {
    const dx = e.x - hole.x, dz = e.z - hole.z;
    if (dx > reach || dx < -reach || dz > reach || dz < -reach) continue;
    if (!edibleNow(e)) continue;
    const d = Math.hypot(dx, dz), gap = d - hole.r * (hole.pull || 1) + e.meta.tier * 0.25; // distance still to close
    if (gap <= 0 || gap > band || (dx * ux + dz * uz) / (d || 1) < -0.1) continue;
    const w = Math.sqrt(1 - gap / band) * (0.6 + Math.min(0.4, e.meta.tier / hole.r)); // closer and meatier pulls harder
    if (w > bw) { bw = w; best = e; }
  }
  if (!best) return [x, z];
  const bx = best.x - hole.x, bz = best.z - hole.z;
  return steerAssist(x, z, bx, bz, 0.35 * bw);
}

/** Can the player's hole swallow this right now (fits, not poison, not airborne, not a capsule)? */
const edibleNow = (e) => e.alive && !e.falling && !e.flying && !e.noSwallow && e.meta.kind !== 'poison' && e.meta.kind !== 'tile'
  && e.meta.tier < hole.r * 0.95 && e.meta.tier > hole.r * 0.04;

/** The biggest edible thing within `R` of a ground point (bigger meals win ties of distance). */
function aimTarget(px, pz, R) {
  let best = null, score = 0;
  for (const e of city.entities) {
    const dx = e.x - px, dz = e.z - pz;
    if (dx > R + 3 || dx < -R - 3 || dz > R + 3 || dz < -R - 3) continue;
    if (!edibleNow(e)) continue;
    const reach = R + e.meta.tier * 0.8, d2 = dx * dx + dz * dz;
    if (d2 > reach * reach) continue;
    const s = (e.meta.tier + 0.2) / (Math.sqrt(d2) + 0.5);
    if (s > score) { score = s; best = e; }
  }
  return best;
}

/** Joystick assist: the best edible thing inside a 35 degree cone ahead, within a few radii. */
function aimAhead(ux, uz) {
  let best = null, score = 0;
  const R = hole.r * 3 + 3;
  for (const e of city.entities) {
    const dx = e.x - hole.x, dz = e.z - hole.z;
    if (dx > R || dx < -R || dz > R || dz < -R) continue;
    if (!edibleNow(e)) continue;
    const d = Math.hypot(dx, dz);
    if (d > R || d < 0.1 || (dx * ux + dz * uz) / d < 0.82) continue;
    const s = (e.meta.tier + 0.2) / (d + 1);
    if (s > score) { score = s; best = e; }
  }
  return best;
}

// a soft ring on the ground where the mouse is steering (brighter when it has locked onto something edible)
const aim = new THREE.Mesh(new THREE.RingGeometry(0.8, 1, 48).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xb58cff, transparent: true, opacity: 0.5, depthWrite: false, depthTest: false }));
aim.renderOrder = 9;
aim.visible = false;
scene.add(aim);
function showAim(x, z, snap) {
  if (!state.playing) return;
  aim.visible = true;
  aim.position.set(x, 0.3, z);
  aim.scale.setScalar(snap ? Math.max(0.5, snap.meta.tier * 1.1) : Math.max(0.35, hole.r * 0.3));
  aim.material.opacity = snap ? 0.75 : 0.3;
  aim.material.color.set(snap ? 0xffd166 : 0xb58cff);
}

// ---------- HUD ----------
// The HUD runs every frame. Each DOM write, even of the same text, dirties style and layout, so write only on change
// (numbers rounded to what is visible), and read the HUD's height at most twice a second: reading it after the writes
// forced a full layout on every frame.
const setText = (el, v) => { if (el._t !== v) { el._t = v; el.textContent = v; } };
const setHTML = (el, v) => { if (el._h !== v) { el._h = v; el.innerHTML = v; } };
const setHidden = (el, v) => { if (el.hidden !== v) el.hidden = v; };
const setStyle = (el, k, v) => { const c = (el._s ??= {}); if (c[k] !== v) { c[k] = v; if (k[0] === '-') el.style.setProperty(k, v); else el.style[k] = v; } };
let hudB = 0, hudBAt = -1e9;
const hudBottom = () => { const now = performance.now(); if (now - hudBAt > 500) { hudBAt = now; hudB = $('hud').getBoundingClientRect().bottom; } return hudB; };
function hud() {
  setText($('size').querySelector('b'), hole.r.toFixed(2));
  setText($('eaten').querySelector('b'), String(state.eaten));
  setStyle($('hunger'), 'width', `${(state.belly * 100).toFixed(1)}%`);
  $('hunger').parentElement.classList.toggle('low', state.belly < 0.3);
  setText($('stars').firstChild, '★'.repeat(director.stars) + '☆'.repeat(Math.max(0, (director.max ?? 4) - director.stars)));
  setStyle($('noto'), 'width', `${(+director.noto || 0).toFixed(1)}%`); // notoriety: how hard the city is looking for you
  const cr = state.crave;
  setHidden($('crave'), !cr);
  if (cr) {
    setHTML($('crave'), `Craving <b>${cr.got}/${cr.need}</b> ${cr.label}<i style="width:${((cr.t / cr.T) * 100).toFixed(1)}%"></i>`);
    $('crave').classList.toggle('low', cr.t < 5);
  }
  setText($('left').querySelector('b'), String(state.left));
  // endgame compass: point at the nearest standing building when only a few remain
  const arrow = $('arrow');
  setHidden(arrow, !(state.left > 0 && state.left <= 5));
  if (!arrow.hidden) {
    let best = null, bd = Infinity;
    for (const e of city.entities) {
      if (!e.alive || !BUILDINGS.has(e.name)) continue;
      const d = Math.hypot(e.x - hole.x, e.z - hole.z);
      if (d < bd) { bd = d; best = e; }
    }
    if (best) {
      const a = Math.atan2(best.z - hole.z, best.x - hole.x), rad = Math.min(innerWidth, innerHeight) * 0.36;
      setStyle(arrow, 'transform', `translate(${(Math.cos(a) * rad).toFixed(1)}px, ${(Math.sin(a) * rad).toFixed(1)}px) rotate(${a.toFixed(3)}rad)`);
    }
  }
  const pu = powerups.items[0];
  edgeArrow('pu', pu && [pu.e.x, pu.e.z], POWERS[pu?.kind]?.icon, POWERS[pu?.kind]?.color);
  powerChips();
  abilityHud();
  if (state.phase === 2) {
    const q = nextSettlement();
    const ok = q && q.list.some((e) => e.alive && e.meta.tier < hole.r * 0.95); // something there fits now
    const inside = q && Math.hypot(q.x - hole.x, q.z - hole.z) <= q.r + 100; // (at its edge too: the last capital pieces were off screen, 200 m out)
    window.__lastBuilding = null;
    if (inside && ok) { // in town: point at its nearest building that fits (players parked in the middle, lost, with food at the edges)
      let b = null, bd = Infinity;
      for (const e of q.list) {
        if (!e.alive || e.falling || e.meta.tier >= hole.r * 0.95) continue;
        const d = Math.hypot(e.x - hole.x, e.z - hole.z);
        if (d < bd) { bd = d; b = e; }
      }
      window.__lastBuilding = b;
      edgeArrow('town', b && bd > hole.r * 3 + 12 && [b.x, b.z], `${q.name} · ${q.list.filter((e) => e.alive && e.meta.tier < hole.r * 0.95).length} fit`, '#9ed9bf');
    } else edgeArrow('town', q && !inside && [q.x, q.z], q ? `${q.name}${ok ? '' : ` · ${(q.big / 0.95).toFixed(0)} m`}` : '', ok ? '#9ed9bf' : '#ff8a3d');
  } else if (state.left > 0 && state.left <= Math.max(8, Math.round((state.leftStart || 0) * 0.25))) {
    // the last few buildings end up scattered: point at the nearest (a human only sees what's on screen; the human-like
    // bot stalled with 1-17 small buildings left and a hole big enough for all of them)
    if (!(state.lastT > state.time) || !state.lastB?.alive) {
      state.lastT = state.time + 0.5;
      let bd = Infinity;
      state.lastB = null;
      for (const e of city.entities) {
        if (!e.alive || !BUILDINGS.has(e.name)) continue;
        const d = Math.hypot(e.x - hole.x, e.z - hole.z);
        if (d < bd) { bd = d; state.lastB = e; }
      }
    }
    const b = state.lastB, ok = !b || b.meta.tier < hole.r * 0.95;
    window.__lastBuilding = b;
    edgeArrow('town', b && Math.hypot(b.x - hole.x, b.z - hole.z) > hole.r * 3 + 12 && [b.x, b.z], `${state.left} left${ok ? '' : ` · ${(b.meta.tier / 0.95).toFixed(1)} m`}`, ok ? '#9ed9bf' : '#ff8a3d');
  } else { edgeArrow('town', null); window.__lastBuilding = null; }
  const ef = events.focus;
  edgeArrow('event', ef, { parade: '🎺', marathon: '🏃', carshow: '🏎️', ufo: '🛸' }[events.kind], '#ffd166');
  const st = [state.reverse > 0 && 'Controls reversed', state.jam > 0 && (director.seal?.state === 'drop' ? 'The lid is coming down' : 'Jammed'), state.wet > 0 && 'Wet concrete · losing size', state.flooded && 'High tide · belly drains faster',
    director.bonusT > 0 && 'Spotted'].filter(Boolean);
  const c = CARDS[state.card];
  setHidden($('card'), state.card === 'none');
  setText($('card'), state.card === 'rush' ? `${c.name} · ${clock(Math.max(0, 300 - state.time))}` : `${c.name} ×${c.mult}`);
  const limit = state.mode === 'blitz' ? BLITZ : state.hm.limit;
  if (limit) st.unshift(`⏱ ${clock(Math.max(0, limit - state.time))}`);
  if (state.happy > 0) st.unshift(`🍹 Happy Hour ${Math.ceil(state.happy)}s`);
  if (state.phase === 2 && city.surface) st.push(city.surface);
  const seal = director.seal;
  if (seal && (seal.state === 'in' || seal.state === 'hover')) st.unshift(`⚠ Sealing in ${Math.ceil(seal.left)}s: grow past ${P2.recover} m`);
  setText($('status'), st.join(' · '));
  $('status').classList.toggle('good', state.happy > 0 || (!!limit && st.length === 1));
}

/** Edge-of-screen compass arrows (the event, a power-up capsule): point from the screen centre at a world spot. */
const edgeArrows = {};
function edgeArrow(id, target, glyph, color) {
  let el = edgeArrows[id];
  if (!el) {
    el = edgeArrows[id] = Object.assign(document.createElement('div'), { className: 'edge-arrow', hidden: true });
    el.innerHTML = `<b>➜</b><i></i>`;
    document.body.append(el);
  }
  setHidden(el, !target || !state.playing);
  if (el.hidden) return;
  const a = Math.atan2(target[1] - hole.z, target[0] - hole.x), rad = Math.min(innerWidth, innerHeight) * 0.4;
  let ay = Math.sin(a) * rad;
  const hb = $('hud').classList.contains('p3') ? hudBottom() + 44 - innerHeight / 2 : -1e9; // (Phase 3: keep the arrow and its label below the HUD pills)
  if (ay < hb) ay = hb;
  setStyle(el, 'transform', `translate(${(Math.cos(a) * rad).toFixed(1)}px, ${ay.toFixed(1)}px)`);
  setStyle(el.firstChild, 'transform', `rotate(${a.toFixed(3)}rad)`);
  setText(el.lastChild, glyph);
  setStyle(el, '--c', color);
}

/** Active power-ups: an icon with a draining radial timer each. */
const chipsEl = Object.assign(document.createElement('div'), { id: 'powers' });
document.body.append(chipsEl);
function powerChips() {
  const list = powerups.chips();
  const key = list.map((c) => c.kind).join();
  if (chipsEl.dataset.key !== key) {
    chipsEl.dataset.key = key;
    chipsEl.replaceChildren(...list.map((c) => Object.assign(document.createElement('span'), { className: 'chip', innerHTML: `<i></i><b>${c.icon}</b>`, title: c.name })));
  }
  list.forEach((c, i) => { const el = chipsEl.children[i]; setStyle(el, '--p', (c.left / c.T).toFixed(3)); setStyle(el, '--c', c.color); });
  setHidden(chipsEl, !list.length || !state.playing);
}

// ---------- abilities: Space / right-click / E, or the on-screen buttons (touch) ----------
// (created on first use: newRun builds the buttons before this part of the module has run)
function abilBox() { return $('abil') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'abil' })); }
function useAbility(i) {
  if (state?.phase === 3) return; // City/island abilities do not have planet-stage effects.
  if (abilities?.use(i, { hole, city, director, state })) sfx.whoosh();
}
function renderAbilityButtons() {
  abilBox().replaceChildren(...abilities.list.map((a, i) => {
    const b = document.createElement('button');
    b.className = 'abil';
    b.innerHTML = `<i></i><b>${a.icon}</b><small>${i ? 'E' : 'Space'}</small>`;
    b.title = `${a.name} — ${a.desc}`;
    b.onpointerdown = (e) => { e.stopPropagation(); e.preventDefault(); useAbility(i); };
    return b;
  }));
}
function abilityHud() {
  const box = abilBox();
  setHidden(box, !state.playing || state.phase === 3 || !abilities.list.length);
  abilities.list.forEach((a, i) => {
    const el = box.children[i];
    if (!el) return;
    setStyle(el, '--p', (1 - a.left / a.cd).toFixed(3));
    el.classList.toggle('ready', a.left <= 0);
  });
}
addEventListener('keydown', (e) => {
  if (!state?.playing || e.repeat) return;
  if (e.key === ' ') { e.preventDefault(); useAbility(0); }
  if (e.key.toLowerCase() === 'e') useAbility(1);
});
addEventListener('contextmenu', (e) => { if (state?.playing) { e.preventDefault(); useAbility(abilities.list.length > 1 ? 1 : 0); } });

/** Dash afterimages: rim-coloured ghosts of the hole left along the path. */
function dashFx() {
  if ((state.dashFxT = (state.dashFxT || 0) - 1 / 60) > 0) return;
  state.dashFxT = 0.03;
  debris.puff(hole.x, 0.35, hole.z, 0, 0.2, 0, hole.r * 1.6, -hole.r * 1.2, 0.35, smokeCol.set(SKINS[save.skin || 'void'].rim), 0.45);
}

/** Surge: a comet trail behind the hole, and the crowd ahead scatters the way you're heading. */
function surgeFx(dt) {
  if ((state.trailT = (state.trailT || 0) - dt) > 0) return;
  state.trailT = 0.04;
  const v = Math.hypot(hole.vx, hole.vz) || 1;
  sparks.burst(hole.x - (hole.vx / v) * hole.r, hole.z - (hole.vz / v) * hole.r, hole.r * 0.4, 0.2);
  for (const e of city.walkers ??= city.entities.filter((q) => q.mover?.type === 'walk' || q.mover?.type === 'loop')) {
    const dx = e.x - hole.x, dz = e.z - hole.z;
    if (e.alive && dx * hole.vx + dz * hole.vz > 0 && dx * dx + dz * dz < 625) e.panic = 1.5;
  }
}

// ---------- first-run hints (once per browser) ----------
const HINTS = [
  [1, 'Steer onto things smaller than you'],
  [9, 'Keep eating — the purple bar is your belly'],
  [18, 'Big bites grow you — crumbs barely count'],
  [45, 'Eating police and buildings makes the city hunt you — lay low to cool off'],
];
function hints() {
  if (save.hinted && save.hintsV !== 2) { save.hinted = false; save.hintsV = 2; persist(); } // previous builds persisted completion before the 45 s hint
  if (save.hintsV === 2) for (const h of HINTS.slice(0, -1)) h.done = true;
  if (save.hinted) return;
  for (const h of HINTS) if (!h.done && state.time > h[0]) { h.done = true; hint(h[1]); }
  if (HINTS.every((h) => h.done)) { save.hinted = true; save.hintsV = 2; persist(); }
}
function hint(text) {
  const el = $('hint');
  el.textContent = text;
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
}

// ---------- damage (PLAN.md rule 3: capped, never chained) ----------
/** Where the hole's area came from and went (balance ledger, m2): __regionSuite and __humanSuite print it. */
function ledger(key, dA) {
  const L = (state.ledger ??= { build: 0, crumb: 0, fed: 0, starve: 0, hit: {}, travel: 0, town: 0 });
  if (key in L && typeof L[key] === 'number') L[key] += dA; else L.hit[key] = (L.hit[key] || 0) + dA;
}
function hurt(frac, why) {
  if (!state.playing || state.invuln > 0) return;
  const glass = state.card === 'glass' ? 2 : 1, a0 = hole.area;
  hole.area *= 1 - Math.min(frac * glass * (1 - level('hardhat') * 0.1) * state.mods.hurt * state.hm.hurt, MAX_HIT * glass);
  ledger(why.replace(/[!—].*$/, '').trim() || why, hole.area - a0);
  state.hits.push(why);
  if (why.startsWith('Concrete')) state.stats.concrete++;
  state.invuln = 1.2;
  state.shake = 0.5;
  const lost = 1 - hole.area / a0; state.hitstop = Math.max(state.hitstop, Math.min(0.18, 0.05 + 0.6 * lost)); // (real pain: src/pain.js; the town has no cap to dent, but the picture, the camera, the chip and the sound recoil)
  pain.hit(lost, { why });
  flash(why);
}
function toll() {
  if (hole.r < DEAD_R * 1.6) return; // a toll alone can never end the run
  hole.area *= 0.96;
  state.slow = 0.8;
  state.hits.push('toll');
  sfx.hurt();
  flash('Barricade!');
}
/** Standing in wet concrete: slow, and it sets around you (steady shrink; never blocks movement, rule 1). */
function drain(dt) {
  if (!state.playing) return;
  ledger('wet concrete', -hole.area * 0.05 * dt);
  hole.area *= 1 - 0.05 * dt;
  state.slow = Math.max(state.slow, 0.15);
  state.wet = 0.2;
}
function flash(text, red = true) {
  const wait = bannerUntil - performance.now();
  if (!red && wait > 0) { setTimeout(() => flash(text, red), wait); return; } // queue behind the banner; hits stay instant
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
  if (!red) return;
  document.body.classList.remove('hurt');
  void document.body.offsetWidth;
  document.body.classList.add('hurt');
}
function combo(n) {
  if (performance.now() < bannerUntil) return; // the next bite re-shows it
  const el = $('combo');
  el.textContent = `×${n} combo`;
  el.style.fontSize = `${Math.min(44, 18 + n * 1.5)}px`;
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
}
/** A police car rammed us: knock the hole back and dent it a little. */
function ram(dx, dz) {
  if (!state.playing) return;
  state.kick = { x: dx * 14, z: dz * 14 };
  sfx.thump();
  state.stats.rams++;
  hurt(0.04, 'Rammed by police!');
}
function spotted() {
  state.stats.spotted++;
  flash('Spotted! ★+1', false);
  sfx.star();
}
/** Seaside tides: did the hole come out of the flood smaller than it went in? (star challenge) */
function tide(phase) {
  if (!state.playing) return;
  const st = state.stats;
  if (phase === 'in') st.tideR0 = hole.r;
  else if (st.tideR0) { st.tides++; if (hole.r < st.tideR0 - 0.02) st.tideLoss++; }
}
function poison(effect) {
  state.stats.poison++;
  if (state.card === 'clean') { endRun(false, 'Poisoned — Clean Diet broken'); return; }
  if (effect === 'shrink') hurt(0.12, 'Gas can! Shrunk');
  if (effect === 'reverse') { state.reverse = 3; flash('Toxic! Controls reversed'); }
  if (effect === 'jam') { state.jam = 2; flash('Spiky art! Jammed'); }
  if (effect === 'zap') { state.jam = 1; state.shake = 0.4; sparks.burst(hole.x, hole.z, hole.r, 6); flash('Zapped! Power lines'); sfx.hurt(); }
}

// ---------- growth, notoriety, cravings ----------
/** Share of a bite that becomes growth: crumbs much smaller than the hole barely count, so you have to chase real meals. */
function growthShare(tier, r) {
  const k = THREE.MathUtils.smoothstep(tier / r, 0.1, 0.5);
  return 0.06 + 0.94 * k;
}

/** How much the city notices a meal (heat builds from aggression, not just size). */
function notoriety(e) {
  return notorietyBase(e) * (e.meta.event === 'parade' ? 1.5 : 1); // spoiling the parade gets noticed
}
function notorietyBase(e) {
  const n = e.name, k = e.meta.kind;
  if (k === 'unit' || n === 'police_car') return 12;
  if (BUILDINGS.has(n)) return 5 + e.meta.tier;
  if (VEHICLES.has(n)) return 2.2;
  if (PEOPLE.includes(n)) return 0.8;
  return 0.35;
}

// Cravings: every so often the void wants something specific, soon. Satisfy it for a full belly, a combo kick and dust.
const PETS = new Set(['pigeon', 'rainbow_pigeon', 'dog', 'crab']);
const CAR_NAMES = new Set(['car', 'car_b', 'car_c', 'taxi', 'mayor_limo', 'police_car', 'icecream_van', 'bus']);
const STREET = new Set(['bench', 'hydrant', 'trashcan', 'mailbox', 'newsbox', 'vending', 'phone_booth', 'lamp', 'planter', 'flower_pot', 'cone', 'bicycle', 'scooter']);
const CRAVES = [
  { label: 'people', need: 4, test: (n) => PEOPLE.includes(n) },
  { label: 'cars', need: 3, test: (n) => CAR_NAMES.has(n) },
  { label: 'street furniture', need: 4, test: (n) => STREET.has(n) },
  { label: 'trees & bushes', need: 3, test: (n) => n.startsWith('tree') || n === 'bush' },
  { label: 'pigeons & pets', need: 3, test: (n) => ['pigeon', 'dog', 'crab', 'rainbow_pigeon'].includes(n) },
  { label: 'buildings', need: 2, test: (n) => BUILDINGS.has(n) },
];
function cravings(dt) {
  if (state.phase === 2) { state.crave = null; return; } // (town cravings: the region is fed by whole settlements)
  const c = state.crave;
  if (c) {
    c.t -= dt;
    if (c.t <= 0) { // missed: the void sulks
      state.crave = null;
      state.craveCool = 26 + Math.random() * 14;
      state.belly = Math.max(0, state.belly - 0.25);
      flash(`Craving missed — ${c.label}`, false);
    }
    return;
  }
  if ((state.craveCool -= dt) > 0) return;
  // only crave what fits now and is actually around
  const options = CRAVES.filter((cr) => {
    let n = 0;
    for (const e of city.entities) {
      if (!e.alive || e.falling || e.meta.tier >= hole.r * 0.95 || e.meta.tier < hole.r * 0.08 || !cr.test(e.name)) continue;
      if ((e.x - hole.x) ** 2 + (e.z - hole.z) ** 2 < 70 ** 2 && ++n >= cr.need * 2) return true;
    }
    return false;
  });
  if (!options.length) { state.craveCool = 5; return; }
  const cr = options[Math.floor(Math.random() * options.length)];
  const need = Math.max(1, cr.need + state.mods.craveNeed);
  state.crave = { ...cr, need, got: 0, t: 18 + cr.need * 2, T: 18 + cr.need * 2 };
  sfx.star();
  flash(`Craving: ${need} ${cr.label}!`, false);
}
function craveEat(e) {
  const c = state.crave;
  if (!c || !c.test(e.name) || ++c.got < c.need) return;
  state.crave = null;
  state.craveCool = 28 + Math.random() * 14;
  state.cravings++;
  state.belly = 1;
  state.combo += 5;
  state.comboT = 1.5;
  hole.shockwave();
  sfx.levelUp();
  flash(`Craving satisfied! +${ECON.craving} dust`, false);
}

/** Dust for a finished run, itemised. Scarce on purpose (meta.js ECON). */
function runDust(won) {
  const e = ECON;
  if (state.phase === 2) { // the region pays on top of the town (banked at the breakout): meals at half rate, whole settlements
    const k = won ? 1 : e.lossShare;
    const parts = {
      meals: e.perScore * Math.sqrt(Math.max(0, state.score - state.townScore)) * 0.5 * k,
      combos: e.comboDust * Math.sqrt(Math.max(0, state.bonus - state.townBonus)) * 0.5 * k,
      country: city.settlements.filter((q) => q.left === 0).length * e.settlement + (city.capital?.left === 0 ? e.capital : 0),
    };
    const mult = +(CARDS[state.card].mult * heatPay(state.heat)).toFixed(2);
    return { parts, mult, total: Math.floor(Object.values(parts).reduce((a, b) => a + b, 0) * mult) };
  }
  const parts = {
    meals: e.perScore * Math.sqrt(state.score) * (won ? 1 : e.lossShare),
    combos: e.comboDust * Math.sqrt(state.bonus) * (won ? 1 : e.lossShare),
    cravings: state.cravings * e.craving,
    rares: state.rares * e.rare,
    rivals: state.rivalsEaten * e.rival,
    win: won ? e.winBonus : 0,
    speed: won ? e.speedBonus * THREE.MathUtils.clamp((720 - (state.cityTime ?? state.time)) / 420, 0, 1) : 0,
    daily: won && state.daily && !save.daily[state.seed]?.clear ? e.dailyFirstClear : 0,
  };
  const mult = +(CARDS[state.card].mult * heatPay(state.heat)).toFixed(2);
  const total = Math.floor(Object.values(parts).reduce((a, b) => a + b, 0) * mult);
  return { parts, mult, total };
}
window.__econ = () => ({ ...runDust(state.left === 0), score: state.score, bonus: state.bonus, time: state.time });

// ---------- menus ----------
let pickedCard = 'none';
let starting = false, nextSeed = null;
async function start(seed, daily, mutator = null, mode = 'city') {
  if (starting) return;
  const heat = daily || mutator ? 0 : pickedHeat; // Heat is for the picked city; daily + weekly stay the same for everyone
  sfx.unlock();
  const card = daily ? dailyCard(rng(seed)) : mutator ? 'none' : pickedCard;
  // Play the city shown behind the menu; reroll for daily/replays or when the card changes the city.
  const fresh = state.over || state.time > 0 || false;
  if (seed !== undefined || fresh || card !== 'none' || mutator || heat !== state.heat || mode !== state.mode) {
    const s = seed ?? (fresh ? nextSeed ?? randomSeed() : state.seed);
    const mood = runMood(s, daily || !!mutator); // daily + weekly: every mood, rolled by the seed
    // stays synchronous when the packs are already here (the bot and quick replays never wait a frame)
    if (packsFor(mood).some((p) => !packReady(assets, p))) {
      starting = true;
      $('menu').hidden = true;
      $('load').hidden = false;
      try {
        await ensurePacks(mood);
        newRun(s, daily, card, mood, mutator, heat, mode);
        setLoad('Warming up shaders…', 1);
        await nextPaint();
        await precompile();
      } finally {
        starting = false;
        $('load').hidden = true;
        $('menu').hidden = false;
      }
    } else newRun(s, daily, card, mood, mutator, heat, mode);
  }
  if (START_SPACE && state.phase === 1) return enterSpace();
  if (START_PLANET && state.phase === 1) return enterPlanet();
  $('screen').hidden = true;
  $('hud').hidden = false;
  state.playing = true;
  if (START_REGION && state.phase === 1) { // ?region: straight into Phase 2 at 10 m (or ?r=)
    hole.area = Math.PI * (+new URLSearchParams(location.search).get('r') || 10) ** 2;
    state.mi = MILESTONES.length; // (no size-up banners or drafts for the jump)
    breakout(true);
  }
}
$('play').onclick = () => start(undefined, false, null, pickedMode);
$('blitz').onclick = () => start(undefined, false, null, 'blitz');
$('daily').onclick = () => start(todaySeed(), true);
$('cosmosdaily').onclick = () => { const u = new URL(location.href); u.search = `?space&seed=${todaySeed()}&daily=1`; location.href = u.href; };
$('cosmosgo').onclick = () => { const u = new URL(location.href); u.search = `?space&seed=${Math.floor(Math.random() * 9e5) + 1000}`; location.href = u.href; }; // (Phase 4: a new universe)
$('planetgo').onclick = () => { const u = new URL(location.href); u.search = `?planet&ng=1&seed=${Math.floor(Math.random() * 9e5) + 1000}`; location.href = u.href; }; // (a world was eaten: start on a fresh planet)
$('weekly').onclick = () => { const w = thisWeek(); start(w.seed, false, w.id); };
function panel(id) {
  for (const p of ['shop', 'book']) $(p).hidden = p !== id || !$(p).hidden;
  if (!$('shop').hidden) renderShop();
  if (!$('book').hidden) renderBook($('book'), assets);
  if (!$('book').hidden) $('book').prepend(closeBtn('book'));
}
function closeBtn(p) {
  const b = document.createElement('button');
  b.className = 'sheet-close';
  b.textContent = '✕';
  b.onclick = () => { $(p).hidden = true; };
  return b;
}
addEventListener('keydown', (e) => { if (e.key === 'Escape') for (const p of ['shop', 'book']) $(p).hidden = true; });
$('shopBtn').onclick = () => panel('shop');
$('bookBtn').onclick = () => panel('book');

let offered = offer(rng((Math.random() * 2 ** 31) | 0));
function renderCards() {
  $('cards').replaceChildren(...['none', ...offered].map((id) => {
    const c = CARDS[id], b = document.createElement('button');
    b.className = 'chal' + (id === pickedCard ? ' on' : '');
    b.innerHTML = `<b>${c.name}</b><small>${c.desc}</small><em>${c.mult > 1 ? `×${c.mult} dust` : ''}</em>`;
    b.onclick = () => { pickedCard = id; renderCards(); };
    return b;
  }));
}
renderCards();
function muteToggle() { $('mute').textContent = sfx.toggleMute() ? '♪̸' : '♪'; }
$('mute').onclick = muteToggle;

const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

function renderShop() {
  $('dust').textContent = save.dust;
  $('planetgo').hidden = !((save.worlds || 0) >= 1);
  $('cosmosgo').hidden = $('cosmosdaily').hidden = !((save.worlds || 0) >= 1 || save.cosmos?.runs);
  $('bookBtn').querySelector('b').textContent = `${bookEntries(assets).filter((a) => save.book?.[a.name]).length}/${bookEntries(assets).length}`;
  const dailyBest = save.daily[todaySeed()];
  const wk = thisWeek(), wb = save.weekly?.[wk.key];
  $('weekly').textContent = `Weekly ${wk.icon}${wb ? ` · ${wb.clear ? clock(wb.clear) : `${wb.r.toFixed(1)} m`}` : ''}`;
  $('weekly').title = `${wk.name}: ${wk.desc}`;
  $('daily').textContent = dailyBest ? `Daily city · best ${dailyBest.clear ? `cleared ${clock(dailyBest.clear)}` : `${dailyBest.r.toFixed(1)} m`}` : 'Daily city';
  $('shop').replaceChildren(closeBtn('shop'), ...Object.entries(UPGRADES).map(([id, u]) => {
    const lv = level(id), cost = u.costs[lv];
    const b = document.createElement('button');
    b.className = 'card';
    b.disabled = cost === undefined || save.dust < cost;
    b.innerHTML = `<b>${u.name}</b><small>${u.desc}</small><span>${'●'.repeat(lv)}${'○'.repeat(u.costs.length - lv)}</span><em>${cost === undefined ? 'max' : cost + ' dust'}</em>`;
    b.onclick = () => { if (buy(id)) renderShop(); };
    return b;
  }), ...abilityCards(), ...skinCards());
}

function abilityCards() {
  const stars = totalStars(), eq = slots(stars);
  const head = document.createElement('p');
  head.className = 'shop-head';
  head.textContent = `Abilities · ${eq.length}/${stars >= 10 ? 2 : 1} equipped${stars >= 10 ? '' : ' · 2nd slot at ★10'}`;
  return [head, ...Object.entries(ABILITIES).map(([id, a]) => {
    const has = owned(id), on = eq.includes(id);
    const b = document.createElement('button');
    b.className = 'card' + (on ? ' on-abil' : '');
    b.disabled = !has && save.dust < a.cost;
    b.innerHTML = `<b>${a.icon} ${a.name}</b><small>${a.desc} Cooldown ${a.cd} s.</small><em>${on ? 'equipped' : has ? 'equip' : a.cost + ' dust'}</em>`;
    b.onclick = () => {
      if (!has && !buyAbility(id)) return;
      equip(id, stars);
      renderShop();
      if (!state.playing) { abilities = new Abilities(slots(stars), abilities.hooks); renderAbilityButtons(); }
    };
    return b;
  })];
}

function skinCards() {
  const head = document.createElement('p');
  head.className = 'shop-head';
  head.textContent = 'Hole skins';
  const stars = totalStars();
  return [head, ...Object.entries(SKINS).map(([id, sk]) => {
    const owned = id === 'void' || save.skins?.includes(id) || (sk.stars && stars >= sk.stars) || (sk.world && (save.worlds || 0) >= sk.world), on = (save.skin || 'void') === id;
    const b = document.createElement('button');
    b.className = 'card skin' + (on ? ' on' : '');
    b.style.setProperty('--rim', '#' + new THREE.Color(sk.rim).getHexString());
    b.style.setProperty('--deep', '#' + new THREE.Color(sk.top || sk.deep).getHexString());
    b.disabled = !owned && (sk.stars || (sk.world && !sk.cost) || save.dust < sk.cost);
    b.innerHTML = `<i class="swatch"></i><b>${sk.name}</b><em>${on ? 'equipped' : owned ? 'equip' : sk.stars ? `★ ${stars}/${sk.stars}` : sk.world && !sk.cost ? 'eat a world' : sk.cost + ' dust'}</em>`;
    b.onclick = () => {
      if (!owned) { if (sk.stars || (sk.world && !sk.cost) || save.dust < sk.cost) return; save.dust -= sk.cost; (save.skins ??= []).push(id); }
      save.skin = id;
      persist();
      renderShop();
      if (!state.playing) newRun(state.seed, state.daily, state.card, state.mood, null, state.heat, state.mode); // preview the new skin behind the menu
    };
    return b;
  })];
}
renderShop();

// ---------- city picker (progression): pick an unlocked city; the menu rebuilds it behind the buttons ----------
function renderCities() {
  renderPicker($('cities'), pickedCity, pickCity, (n) => (assets[n] ? thumb(assets[n]) : ''));
  $('play').textContent = state?.over ? 'Dig again' : `Open the ground · ${pickedCity}`;
  renderHeat();
  renderContracts();
}

// ---------- Heat (docs/REPLAYABILITY.md #2): replay a cleared city with stacking modifiers for more dust ----------
function renderHeat() {
  const max = heatMax(pickedCity), el = $('heat');
  pickedHeat = Math.min(pickedHeat, Math.max(max, URL_HEAT));
  el.hidden = !max;
  if (!max) return;
  const best = heatBest(pickedCity), h = pickedHeat;
  const step = (d) => { const b = document.createElement('button'); b.className = 'ghost'; b.textContent = d < 0 ? '−' : '+'; b.disabled = h + d < 0 || h + d > max; b.onclick = () => setHeat(h + d); return b; };
  const mid = document.createElement('div');
  mid.innerHTML = h ? `<span><b>🔥 Heat ${h}</b> · ×${heatPay(h).toFixed(2)} dust</span><small>${HEAT.slice(0, h).map((q) => q.name).join(' · ')}<br>new: ${HEAT[h - 1].desc}</small>`
    : `<b>Heat 0</b><small>Cleared it? Turn up the Heat for more dust${best > 0 ? ` · best 🔥${best}` : ''}</small>`;
  el.replaceChildren(step(-1), mid, step(1));
}
function setHeat(h) {
  if (starting || state.playing) return;
  pickedHeat = h;
  newRun(nextSeed ?? state.seed, false, pickedCard, pickedCity, null, h);
  renderHeat();
}

// ---------- daily contracts + streak (docs/REPLAYABILITY.md #4) ----------
function renderContracts() {
  const list = todaysContracts(), sk = streak();
  $('contracts').innerHTML = `<small>Today's contracts${sk.len ? ` · 🔥 ${sk.len}-day streak${sk.today ? '' : ' — finish one to keep it'}` : ''}${sk.freeze ? '' : ' · freeze used'}</small>`
    + list.map((c) => `<i class="${c.paid ? 'done' : ''}">${c.paid ? '✔' : '○'} ${c.text}${c.goal > 1 && !c.paid ? ` <b>${c.got}/${c.goal}</b>` : ''} <em>+${c.pay}</em></i>`).join('');
}
async function pickCity(mood) {
  if (starting || mood === pickedCity && !state.over) return;
  pickedCity = save.city = mood;
  persist();
  renderCities();
  starting = true;
  try {
    await ensurePacks(mood, (label, p) => { $('where').textContent = `${label} ${Math.round(p * 100)}%`; });
    const s = randomSeed();
    pickedHeat = Math.min(pickedHeat, heatMax(mood));
    newRun(s, false, pickedCard, mood, null, pickedHeat);
    nextSeed = null;
    renderCities();
  } finally { starting = false; }
}
renderCities();
// landmark thumbnails for the picker render first, then the book
if (!location.search.includes('nothumbs')) {
  setTimeout(() => warmThumbs(assets, Object.values(LANDMARK).map(([n]) => n), () => state?.playing).then(renderCities), 1500);
}

// ---------- Phase 3: the planet (docs/PHASE3.md; src/planet*.js own the world, the bite map and their own per-frame function) ----------
const planetStub = () => ({ // what the shared code touches on `city` once the town is gone
  entities: [], settlements: [], tiles: [], events: [], mixers: [], smokers: [], group: new THREE.Group(), capital: null, scaleK: 1, half: Infinity, bound: Infinity, mood: { name: 'Planet' }, N: 0,
  target: () => null, targetScore: () => 0, buildingsLeft: () => 0, groundY: () => 0, groundSpan: () => [0, 0], groundTilt: () => null, surfaceSpeed: () => 1,
  budget() {}, update: () => [], syncBatches() {}, cullTraffic() {}, evacuate() {}, dispose() {},
});
let planetCtxObj = null;
const planetCtx = () => planetCtxObj ??= ({
  THREE, Q, renderer, post, camera, scene, look, sun, LENS, baseFov: FOV, sparks, debris, wisps, birds, news, sfx, fpsEl, perf,
  nextPaint,
  get hole() { return hole; }, get state() { return state; }, get city() { return city; }, pain,
  steer, flash, hint, assets, edgeArrow, chips: () => perkChips(),
  /**
   * Phase 3's pay (docs/PHASE3.md 4.4): the world 150, nations 20 each (the home nation and the five), the Moon 60 (6 a piece if it was not all of it), 2 a minute under 30,
   * 5 per ICBM swallowed, 8 per rival eaten. Records: fastest world, best per seed, the list of eaten worlds. Returns { total, parts }.
   */
  bankPlanet(st, o = {}) {
    const g = st.goalDone || [], th = o.stats || {}, parts = {
      world: 150, nations: 20 * ((g[2] ? 1 : 0) + (g[3] ? 5 : 0)), moon: th.moonAll ? 60 : 6 * (th.moonGulps || 0), time: Math.round(2 * Math.max(0, 30 - st.time / 60)), nukes: 5 * (st.nukesSwallowed || 0), rivals: 8 * (th.rivalEaten || 0),
    };
    if (devRun()) return { total: 0, parts: {}, practice: true }; // (P1-2: a bot or debug world banks nothing)
    const total = Math.round(Object.values(parts).reduce((a, b) => a + b, 0));
    save.dust += total; save.best = Math.max(save.best || 0, st.best || 0);
    save.worldFastest = Math.min(save.worldFastest || Infinity, st.time);
    (save.worldBest ??= {})[o.seed] = Math.min(save.worldBest[o.seed] || Infinity, st.time);
    (save.eaten ??= []).push({ seed: o.seed, time: Math.round(st.time), date: Date.now() }); if (save.eaten.length > 24) save.eaten.shift();
    persist();
    return { total, parts };
  },
  /** The way back from the world: the planet goes (listeners, DOM, meshes, lens) and the page restarts at the start menu. */
  toMenu() { planetGame?.leave(planetCtx()); planetGame = null; spaceGame?.leave(planetCtx()); spaceGame = null; location.href = location.pathname; },
  /** Phase 4: the planet (and its finale) goes, the cosmos begins (slice 1: the solar system). */
  async enterSpace() { await enterSpace(); },
  takePerk: (id) => takePerk(id), // (the legacy perk of a New World: taken for the player at the start)
  save,
  draft() { state.draftsDue++; if (BOT || window.__headless) { openDraft(); if (state.draft) takePerk(state.draft[0]); } else setTimeout(openDraft, 1100); }, // (bots take the first offer at once, as the town's drafts do)
  card(small, big) { levelEl.innerHTML = `<small>${small}</small><b>${big}</b>`; levelEl.classList.remove('show'); void levelEl.offsetWidth; levelEl.classList.add('show'); bannerUntil = performance.now() + 1800; },
  stage: (t, p = 0.5) => setLoad(t, p),
  /** The town / region goes; quiet stand-ins keep the shared code (hud, endRun, bots) from touching a dead city. */
  dropTown() {
    minimap.stop(); rubble.clear(); // (the island's minimap and the hometown's rubble would sit on the planet's origin)
    scene.remove(city.group, grass.group);
    for (const o of [director, events, chains, powerups, rivals]) o.dispose();
    city.dispose(); grass.dispose();
    city = planetStub(); events = quietEvents(); chains = quietChains(); director = quietDirector(); rivals = quietRivals();
    powerups = { dispose() {}, items: [], active: {}, chips: () => [], update: () => [], nearest: () => null, twin: null, gapK: 1 };
    grass = { group: new THREE.Group(), layers: [], dispose() {}, update() {} };
    scene.add(grass.group);
    releaseAssets(assets, ['planet']); // (the town and island models: Phase 3 only draws the planet pack)
  },
  /** Phase 4: no pack model is drawn again. */
  releaseAssets: (keep = []) => releaseAssets(assets, keep),
});
async function enterSpace() {
  starting = true;
  $('menu').hidden = true; $('load').hidden = false;
  setLoad('Opening the sky…', 0.4);
  try {
    if (planetGame) { planetGame.leave(planetCtx()); planetGame = null; }
    spaceGame = new (await import('./space.js')).SpaceGame();
    await spaceGame.begin(planetCtx());
  } finally {
    starting = false;
    $('load').hidden = true;
    $('screen').hidden = true;
    $('hud').hidden = false;
  }
}
async function enterPlanet() {
  starting = true;
  $('menu').hidden = true; $('load').hidden = false;
  setLoad('Forming the world…', 0.4);
  try {
    planetGame = new (await import('./planetgame.js')).PlanetGame();
    await planetGame.begin(planetCtx());
  } finally {
    starting = false;
    $('load').hidden = true;
    $('screen').hidden = true;
    $('hud').hidden = false;
  }
}

// ---------- Phase 2: breakout (docs/PHASE2.md §2) ----------
const news = new News();
/**
 * The last building fell: the ground gives way, the hole surges and the camera climbs while the region is built behind
 * the slowed-down cinematic; then the world swaps and the countryside is the map. quick: ?region (no cinematic).
 */
async function breakout(quick = false) {
  if (state.breaking || state.phase === 2) return;
  state.breaking = true;
  state.cityTime = state.time;
  state.townScore = state.score;
  state.townBonus = state.bonus;
  if (!quick) { // the town is cleared: bank it now (records, stars, contracts, dust), so leaving mid-region loses nothing
    state.bank = bankTown(true);
    flash(`${state.mood} cleared in ${clock(state.time)} · +${state.bank.pay.total} dust`, false);
  } else state.bank = { pay: { total: 0, parts: {}, mult: 1 }, stars: { list: [], opened: [] }, deals: { completed: [] }, heatUp: false, heatOpen: false, skinsBefore: 0 }; // (?region: no town)
  const hold = quick ? 0 : 1300; // the swap waits for the dust to cover the town
  if (!quick) {
    state.slowmo = P2.slowmo;
    state.finale = 7;
    state.shake = 0.8;
    hole.shockwave();
    sfx.boom?.();
    sfx.levelUp();
    flash('The ground gives way!', false);
    // the town's ground breaks up: rings of dust roll out from the hole to the city limits and beyond
    const dust = new THREE.Color(0xb8a58a), dark = new THREE.Color(0x8c7a64), hx = hole.x, hz = hole.z, H = city.half;
    // (sizes and counts kept in check: huge overlapping sprites make the breakout fill-rate bound)
    const rings = [[0, hole.r, 25, 32, 10, 3.5, dust], [350, hole.r * 2, 45, 32, 16, 4, dark], [800, H * 0.5, 70, 32, 24, 5, dust], [1150, H * 0.9, 90, 32, 30, 6, dark]];
    for (const [ms, r0, v, n, size, life, col] of rings) setTimeout(() => {
      if (!state.breaking) return;
      debris.dustRing(hx, 1, hz, r0, v, LOW_FX ? n / 2 : n, size, life, col);
      hole.shockwave();
      state.shake = Math.max(state.shake, 0.6);
      sfx.boom?.();
    }, ms);
  }
  news.say(`Void hole escapes ${city.mood.name} — army mobilised`);
  const t0 = performance.now();
  await loadPacks(assets, ['region']);
  const old = city;
  // normally prebuilt in the background during the town (prebuildRegion); if not, finish it now in bigger slices
  if (!state.regionJob) prebuildRegion();
  state.slice.budget = quick ? 1000 : 40; // (?region: nothing to show meanwhile, just build it)
  // while the cinematic plays: build the region's meshes and compile every pipeline they need in the background, so the
  // swap and the reveal don't compile on first draw (WebGL: 4 s at the swap, then 200-400 ms per few meshes)
  const ready = state.regionJob.then(async (g) => {
    if (!g) return null;
    await nextPaint();
    g.finish();
    await nextPaint();
    await post.precompile(g.group, quick ? 20000 : 12000);
    return g;
  });
  const [reg] = await Promise.all([ready, new Promise((r) => setTimeout(r, hold))]);
  if (!reg) { state.breaking = false; state.slowmo = 1; endRun(true); return; }
  const screen = $('screen'), load = $('load'), menu = $('menu');
  const wasPlaying = state.playing, wasScreenHidden = screen.hidden, wasLoading = screen.classList.contains('loading');
  const wasLoadHidden = load.hidden, wasMenuHidden = menu.hidden;
  state.playing = false;
  input.keys.clear(); input.drag = null; input.mouse = null;
  screen.hidden = false; screen.classList.add('loading'); menu.hidden = true; load.hidden = false;
  setLoad('Opening countryside…', 0.96);
  try {
    await nextPaint(); // (show the existing loading line before the costly swap)
    // the grass mask renders now (off-screen); the region's meshes reveal a few per frame after the swap (Region.budget):
    // compiling them all up front, or drawing them all at once, both froze the game for a second or more
    const grass2 = new Grass(renderer, reg.groundMeshes, Math.min(reg.bound, 700), field, { density: +(new URLSearchParams(location.search).get('grass') ?? Q.grass) * 0.6, far: Q.grassFar, lawns: [] });
    await post.precompile(grass2.group, quick ? 8000 : 4000); // (its blades and the grass mask: the swap frame compiled them)
    reg.reveal = 0;
    // swap under a fresh wave of dust: the new world goes in, the old systems go out
    if (!quick) {
      debris.dustRing(hole.x, 1, hole.z, hole.r * 1.5, 60, LOW_FX ? 14 : 24, 30, 5, new THREE.Color(0xb8a58a), 0.8);
      hole.shockwave();
      sfx.boom?.();
    }
    scene.remove(old.group, grass.group);
    for (const o of [director, events, chains, powerups, rivals]) o.dispose();
    old.dispose();
    grass.dispose();
    city = reg;
    city.capital = city.settlements.find((q) => q.kind === 'capital');
    // the hometown's emptied blocks keep what didn't fit down the hole
    for (const t of old.tiles) if (!/beach|runway|rail|canal|plaza/.test(t.type)) rubble.scatter(t.cx, t.cz, 13, 6, (x, z) => city.groundY(x, z));
    events = quietEvents(); chains = quietChains();
    powerups = new Powerups(assets, city, field, state.seed, save.skin || 'void', {
      flash: (t) => flash(t, false), star: () => { sfx.star(); sfx.whoosh(); }, slotTaken: (i) => i <= rivals.list.length,
      took: () => { state.stats.capsules++; },
    });
    rivals = /[?&]norivals\b/.test(location.search) || state.card === 'lonely' ? quietRivals() : new Rivals(assets, field, city, scene, 2, save.skin || 'void', (t) => news.say(t));
    for (const rv of rivals.list) rv.respawn = 40 + rivals.list.indexOf(rv) * 50; // let the country settle before company arrives
    director = /[?&]noarmy\b/.test(location.search) ? quietDirector() : new Army(city, scene, {
      hurt, toll, drain, warn: (t) => flash(t, false), news: (t) => news.say(t), boom: sfx.boom, siren: sfx.airRaid,
      jam: (s) => { state.jam = Math.max(state.jam, s); }, kick: (dx, dz) => { state.kick = { x: dx * 60, z: dz * 60 }; }, shake: (k) => { state.shake = Math.max(state.shake, k); },
      lock: () => { state.jam = 99; }, // the lid is coming down: nothing more to eat
      sealed: () => endRun(false, 'Sealed — the army capped the hole'),
    }, debris, sparks);
    grass = grass2;
    scene.add(city.group, grass.group);
    console.info(`[phase2] region ready in ${((performance.now() - t0) / 1000).toFixed(1)}s: ${city.settlements.length} settlements, ${city.entities.length} entities, ${city.crumbs.length} crumbs`, city.times);
    if (!quick) state.surgeTo = hole.area * P2.surge ** 2; // grows over the next second or so (frame)
    state.phase = 2;
    state.belly = 1;
    state.left = city.buildingsLeft();
    state.breaking = false;
    if (quick) state.slowmo = 1;
    else { state.slowmo = 0.3; state.breakoutSlowmo = 0; } // the climb eases back to full pace once the countryside is live
    $('where').textContent = `${city.mood.name} countryside · ${city.settlements.length} settlements`;
    minimap.start(city);
    if (phase2Run()) prebuildPlanet(); // (Phase 3: the planet is baked and built behind the countryside, 3 ms a slice)
    news.say(`${city.capital?.name || 'The capital'} on alert as the hole heads for the countryside`);
    if (!quick) {
      levelEl.innerHTML = `<small>Breakout · ${hole.r.toFixed(1)} m</small><b>The whole country is on the menu</b>`;
      levelEl.classList.remove('show');
      void levelEl.offsetWidth;
      levelEl.classList.add('show');
      bannerUntil = performance.now() + 2600;
    }
    // Warm the actual camera's first visible region view. The usual reveal hides most meshes and postpones their first
    // draw; expose them only for this zero-time, paused render so camera frustum/LOD/culling select the real cohort.
    const reveal = reg.reveal, update = city.update, priorEvents = city.events;
    reg.reveal = reg.meshes.length;
    city.update = () => { city.events = []; return []; }; // no collisions, eating, or resource changes during the warm frame
    try { frame(0, 0); await nextPaint(); }
    catch (e) { console.warn('region first-view warm skipped', e); }
    finally { city.update = update; reg.reveal = reveal; if (priorEvents === undefined) delete city.events; else city.events = priorEvents; }
    setLoad('Opening countryside…', 1);
  } finally {
    input.keys.clear(); input.drag = null; input.mouse = null;
    state.playing = wasPlaying;
    screen.classList.toggle('loading', wasLoading);
    screen.hidden = wasScreenHidden; load.hidden = wasLoadHidden; menu.hidden = wasMenuHidden;
  }
}
window.__breakout = (quick = true) => breakout(quick); // (dev: __breakout(false) plays the real cinematic)

/** Build the planet between frames while the country is being eaten (3 ms a slice; throttled below 55 fps): Ascension swaps it in. */
function prebuildPlanet() {
  if (!PHASE3 || state.planetJob) return;
  const slice = state.planetSlice = slicer(3, () => post.fps > 0 && post.fps < 55);
  state.planetJob = (async () => {
    const game = new (await import('./planetgame.js')).PlanetGame();
    await game.prepare(planetCtx(), slice, 8000); // (8 km: the hole's radius at the swap; the Ascension grows it to 40 km on the planet)
    planetReady = true;
    warmRegion();
    console.info(`[phase3] planet ready (behind Phase 2): bake + globe + ${game.world.bite.lf.lv[1].n} districts`);
    return game;
  })().catch((e) => { if (!slice.cancelled) console.warn('planet prebuild failed', e); return null; });
}

/** Create the region's render objects (every mesh, every LOD) in background slices: the Ascension's high camera meets them all at once otherwise (1.3 s). */
async function warmRegion(budget = 3) {
  const slice = state.warmSlice = slicer(budget, () => post.fps > 0 && post.fps < 55), reg = city, list = [];
  reg.group.traverse((o) => { if (o.isMesh || o.isPoints) list.push(o); });
  const t0 = performance.now();
  let pending = 0;
  try {
    for (const o of list) {
      await slice();
      while (pending > 10) await slice(); // (each compile is async: a few at a time)
      if (city !== reg || state.phase !== 2) return;
      pending++;
      post.warm(o, o.userData?.ground && reg.groundSets ? [reg.groundSets.cut, reg.groundSets.solid] : null).then(() => pending--);
    }
    while (pending > 0) await slice();
  } catch (e) { return; } // (cancelled: a new run)
  state.warmDepth = post.passDepth;
  window.__warmed = true;
  console.info(`[phase3] region warmed: ${list.length} meshes in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

/** The region's pay, banked as the capital falls (the town banked at the breakout): dust, best, daily. The Phase 3 run starts from here. */
function bankRegion() {
  const pay = runDust(true);
  save.dust += pay.total;
  save.best = Math.max(save.best, state.best);
  if (state.daily) save.daily[state.seed] = { ...save.daily[state.seed], r: Math.max(save.daily[state.seed]?.r || 0, state.best) };
  persist();
  return (state.regionPay = pay);
}

/**
 * The capital fell: Phase 2 ends in the Ascension (src/ascend.js, docs/PHASE3.md §7): bank the region, then the cinematic, then the planet. fast: 2.5x speed (tests).
 * If the planet is not built yet (a ?region test run), wait for it behind the loading line; if it failed, the old ending.
 */
async function ascend(fast = false) {
  if (state.asc || state.ascending || state.phase !== 2) return;
  state.ascending = true;
  state.playing = false;
  const tA = performance.now();
  prebuildPlanet(); // (a no-op if it is already running)
  // The loading/cinematic handoff is a safe time to finish work that was throttled during play.
  if (state.planetSlice) state.planetSlice.budget = 20;
  if (state.warmSlice) state.warmSlice.budget = 20;
  if (!state.planetJob) { state.ascending = false; state.playing = true; return; }
  if (!planetReady) { $('load').hidden = false; setLoad('Forming the world…', 0.5); }
  const game = await state.planetJob;
  $('load').hidden = true;
  if (!game) { state.ascending = false; state.playing = true; state.phase === 2 && endRun(true, 'capital'); return; } // (endRun pays the region itself)
  if (state.warmSlice) state.warmSlice.budget = 20;
  const pay = bankRegion(); // (paid once, only when the cinematic is certain)
  if (state.warmDepth !== post.passDepth) await warmRegion(20); // (a watchdog rebuild changed the scene pass's call depth since the region was warmed: do it again now)
  post.paused = true; // (the frame-rate watchdog must not rebuild the pipeline mid-cinematic: that is a ~1 s freeze and a new call depth)
  planetGame = game;
  rivals.hideLabels();
  director.dispose(); rivals.dispose(); rivals = quietRivals(); // (the army's red rings and any rival go: nothing but the hole in this shot)
  minimap.stop();
  for (const el of Object.values(edgeArrows)) el.hidden = true;
  state.draft = null; draftEl.hidden = true; perksEl.hidden = true;
  const ctx = planetCtx(), tB = performance.now();
  const asc = new Ascension({
    camera, hole, state, ctx, game, city: () => city, debris, sfx, fast,
    cam0: { dist: camDist, yaw: camYaw, pitch: PITCH - (state.lowK || 0) * 0.22, fov: camera.fov },
    hideHud: () => { $('hud').hidden = true; }, showHud: () => { $('hud').hidden = false; },
    // (the camera climbs to kilometres: nothing a shadow map or a blade of grass could add, and the draw calls were 100 ms a frame)
    lite: (() => { let was = 1; return (on) => { grass.hidden = on; city.tinyK = on ? 0.14 : undefined; /* (the 40k trees and hedges: 15 M triangles a frame from 2 km up) */ if (on) { was = post.opts.shadowEvery; post.opts.shadowEvery = 1e9; } else post.opts.shadowEvery = was; }; })(),
    card: (small, big) => ctx.card(small, big),
    done: () => { state.ascending = false; post.paused = false; console.info('[ascend] done'); },
  });
  asc.after = `${city.capital?.name || 'The capital'} has fallen, the country is gone · +${pay.total} void dust banked`;
  await post.precompile({ traverse: (f) => f(asc.cracks.mesh) }, 6000); // (the crack shader compiles before the clock starts, not on the frame the cracks appear)
  await post.precompile({ traverse: (f) => { f(asc.wound.sprite); f(asc.decks.sprite); } }, 6000, game.around); // (the planet's two sprite shaders, in the planet's scene state: on WebGL each was 600 ms at the swap)
  state.asc = asc;
  console.info(`[ascend] start: bank ${(tB - tA).toFixed(0)} ms, cinematic set-up ${(performance.now() - tB).toFixed(0)} ms`);
}
window.__ascend = (fast = false) => { // (dev: from a ?region run: the capital "falls" and the real cinematic plays; fast = 2.5x)
  if (state.phase === 1) { hole.area = Math.PI * 10 ** 2; state.mi = MILESTONES.length; return breakout(true).then(() => ascend(fast)); }
  return ascend(fast);
};
const phase2Run = () => PHASE2 && state.mode === 'city' && !state.mutator;

/** Start building the region between frames while the town is still being eaten (3 ms a slice). */
function prebuildRegion() {
  state.slice = slicer(3, () => post.fps > 0 && post.fps < 55); // (throttles while the game is below 55 fps)
  state.regionJob = loadPack(assets, 'region', null, { gentle: true }).then(() => Region.create(assets, city, field, state.slice, false))
    .catch((e) => { if (!state.slice?.cancelled) console.warn('region prebuild failed', e); return null; });
}

/** The settlement to head for: the best meal per metre of travel; if nothing is edible yet, the nearest one left. */
function nextSettlement() {
  if (state.target?.left && state.time < (state.targetAt ?? -Infinity)) return state.target;
  state.targetAt = state.time + 1 / 3; // re-score every ~1/3 simulation second, independent of render rate
  let best = city.target(hole);
  // stick with the settlement you're heading for while it still has something that fits, unless another is clearly better:
  // re-scored from the moving hole, the pick flip-flopped between two and players (and the human-like bot) went nowhere
  const cur = state.target, cs = cur && city.targetScore(cur, hole);
  if (cs && best !== cur && city.targetScore(best, hole) < cs * 1.5) best = cur;
  if (!best) {
    let bd = Infinity;
    for (const q of city.settlements) { const d = Math.hypot(q.x - hole.x, q.z - hole.z); if ((q.left ?? q.total) && d < bd) { bd = d; best = q; } }
  }
  return (state.target = best);
}

/**
 * The town's results: clear time, daily/weekly records, stars, contracts, Heat and its dust. Called by endRun, or at the
 * breakout (Phase 2 banks the town at once, so leaving mid-region never loses a clear).
 */
function bankTown(cleared) {
  const clearT = state.cityTime ?? state.time;
  if (state.phase === 1 && !state.cityTime) { state.townScore = state.score; state.townBonus = state.bonus; }
  const pay = runDust(cleared);
  save.dust += pay.total;
  save.best = Math.max(save.best, state.best);
  if (cleared) save.fastest = Math.min(save.fastest || Infinity, clearT);
  if (state.mutator) recordWeek(thisWeek().key, state.best, cleared && clearT);
  if (state.daily) {
    const d = { r: 0, ...save.daily[state.seed] };
    d.r = Math.max(d.r, state.best);
    if (cleared) d.clear = Math.min(d.clear || Infinity, clearT);
    save.daily[state.seed] = d;
  }
  const skinsBefore = Object.values(SKINS).filter((k) => k.stars && totalStars() >= k.stars).length;
  state.stats.eventLive = events.live ? events.kind : null;
  const clearedBefore = !!save.cleared?.[state.mood];
  const stars = scoreRun(state.mood, state.stats, cleared, clearT);
  Object.assign(state.stats, { cravings: state.cravings, rivals: state.rivalsEaten, rares: state.rares, best: state.best });
  const deals = BOT ? { completed: [], dust: 0 } : scoreContracts(state.stats, { won: cleared, time: clearT, heat: state.heat, mode: state.mode });
  const heatUp = cleared && state.heat > 0 && recordHeat(state.mood, state.heat);
  const heatOpen = cleared && !clearedBefore; // first clear: Heat unlocks for this city
  persist();
  return { pay, stars, deals, heatUp, heatOpen, skinsBefore };
}

/** Ends a run. won = every building swallowed; why = how a lost run ended. */
function endRun(won, why) {
  if (!state.playing) return;
  state.playing = false;
  state.why = why || (won ? 'cleared' : 'starved');
  rivals.hideLabels();
  minimap.stop();
  for (const el of Object.values(edgeArrows)) el.hidden = true;
  state.draft = null;
  draftEl.hidden = true;
  perksEl.hidden = true;
  offered = offer(rng((Math.random() * 2 ** 31) | 0));
  pickedCard = 'none';
  renderCards();
  state.over = true;
  // the next city rolls now so its district pack can download while the results screen is up
  nextSeed = randomSeed();
  ensurePacks(runMood(nextSeed, false), () => {}).catch((e) => console.warn('pack preload failed', e));
  if (won) { sfx.star(); state.finale = 3.4; }
  else { state.sealing = 1.2; sfx.seal(); }
  // Phase 2: the town was banked at the breakout (bankTown); this run adds the region's pay on top
  const region = state.phase === 2, clearT = state.cityTime ?? state.time;
  const bank = state.bank ?? bankTown(won);
  const pay = region ? runDust(won) : bank.pay, dust = pay.total + (region ? bank.pay.total : 0), mult = pay.mult;
  if (region) save.dust += pay.total;
  save.best = Math.max(save.best, state.best);
  if (state.daily) save.daily[state.seed] = { ...save.daily[state.seed], r: Math.max(save.daily[state.seed]?.r || 0, state.best) };
  const { stars, deals, heatUp, heatOpen, skinsBefore } = bank;
  const towns = region ? city.settlements.filter((q) => q.left === 0).length : 0;
  let blitzBest = false;
  if (state.mode === 'blitz') {
    save.blitz ??= {};
    blitzBest = state.best > (save.blitz[state.mood] || 0);
    if (blitzBest) save.blitz[state.mood] = state.best;
  }
  const newSkins = Object.values(SKINS).filter((k) => k.stars && totalStars() >= k.stars).slice(skinsBefore).map((k) => k.name);
  persist();
  setTimeout(() => {
    $('hud').hidden = true;
    $('screen').hidden = false;
    $('title').innerHTML = state.mode === 'blitz' && !won ? `Blitz over<br><span>${state.best.toFixed(1)} m</span>` : won ? `You swallowed<br><span>the ${region ? 'country' : 'city'}</span>` : why ? `${why.split(' — ')[0]}<br><span>${why.split(' — ')[1] || 'game over'}</span>` : 'The ground<br><span>sealed</span>';
    $('result').hidden = false;
    $('result').innerHTML = (state.mode === 'blitz' && !won
      ? `Two minutes, <b>${state.eaten}</b> things swallowed, grew to <b>${state.best.toFixed(1)} m</b>. ${blitzBest ? '<b>New Blitz best!</b>' : `Blitz best <b>${(save.blitz[state.mood] || 0).toFixed(1)} m</b>`}`
      : region
      ? `${state.mood} gone in <b>${clock(clearT)}</b>, then <b>${towns}</b> of ${city.settlements?.length ?? 0} settlements${won ? `, ${city.capital?.name || 'the capital'} last` : ''}. Grew to <b>${state.best.toFixed(1)} m</b>, <b>${Math.round(state.pop).toLocaleString()}</b> people swallowed.${won ? '' : '<br>Too weak to swallow a Void Lid, it was capped for good. Every run starts over from a fresh town.'}`
      : won
      ? `Every building gone in <b>${clock(state.time)}</b>${state.daily ? ' — today\'s city' : ''}. Fastest ever <b>${clock(save.fastest)}</b>.`
      : `You swallowed <b>${state.eaten}</b> things and grew to <b>${state.best.toFixed(1)} m</b>${state.daily ? ' in today\'s city' : ''}. <b>${state.left}</b> buildings still stand.`)
      + (state.bite ? `<span class="bite"><img alt="" src="${state.bite}"><small>Biggest bite · ${title(state.biteName)}</small></span>` : '<br>')
      + `+<b>${dust}</b> void dust${mult > 1 ? ` (×${mult}${state.card !== 'none' ? ` ${CARDS[state.card].name}` : ''}${state.heat ? ` 🔥${state.heat}` : ''})` : ''} · best ever <b>${save.best.toFixed(1)} m</b>`
      + (region ? `<small class="pay">town ${bank.pay.total} · country ${pay.total}</small>` : '')
      + `<small class="pay">${Object.entries(pay.parts).filter(([, v]) => v >= 0.5).map(([k, v]) => `${k} ${Math.round(v)}`).join(' · ')}</small>`
      + `<span class="goals"><small>${state.mood} stars</small>${stars.list.map((c, i) => `<i class="${c.done ? 'done' : ''}${c.fresh ? ' fresh' : ''}" style="--d:${i * 0.25}s">${c.done ? '★' : '☆'} ${c.text}</i>`).join('')}</span>`
      + stars.opened.map((m) => `<span class="unlock">🔓 New city: <b>${m}</b></span>`).join('')
      + newSkins.map((n) => `<span class="unlock">✨ New skin: <b>${n}</b></span>`).join('')
      + (state.perks.length ? `<small class="pay">Build: ${state.perks.map((id) => `${PERKS[id].icon} ${PERKS[id].name}`).join(' · ')}</small>` : '')
      + (heatUp ? `<span class="unlock">🔥 Heat ${state.heat} cleared — Heat ${Math.min(HEAT.length, state.heat + 1)} open</span>` : '')
      + (heatOpen ? `<span class="unlock">🔥 Heat unlocked for <b>${state.mood}</b></span>` : '')
      + deals.completed.map((c) => `<span class="unlock">📜 Contract: ${c}</span>`).join('');
    renderShop();
    renderCities();
  }, won ? 3600 : 1300);
}

// ---------- loop ----------
const timer = new THREE.Timer();
const camTarget = new THREE.Vector3(hole.x, 0, hole.z);
const _v = new THREE.Vector3();
let camDist = 14 * LENS, camYaw = 0;

// ?fps: live performance overlay. Every frame is recorded (interval, JS game time, render submit time); the overlay shows
// now / 10 s average / 1% low / worst, a 10 s frame-time graph and hitch counts, and every hitch (>50 ms) is logged with
// what the game was doing (phase, breakout, region reveal). __perf() returns the numbers, __perf(true) resets them.
const fpsEl = new URLSearchParams(location.search).has('fps') ? Object.assign(document.createElement('div'), { id: 'fps' }) : null;
const fpsTxt = fpsEl && fpsEl.appendChild(document.createElement('pre'));
const fpsGraph = fpsEl && fpsEl.appendChild(Object.assign(document.createElement('canvas'), { width: 300, height: 60 }));
if (fpsEl) document.body.append(fpsEl);
const HIST = 2400; // frames kept (10 s at up to 240 Hz)
const perf = {
  last: performance.now(), shown: 0, cpu: 0, sub: 0, gpu: null, gpuBusy: false,
  at: new Float64Array(HIST), dt: new Float32Array(HIST), js: new Float32Array(HIST), sb: new Float32Array(HIST), i: 0, n: 0,
  hitches: [], since: performance.now(), worstEver: 0,
};
function perfTag() {
  return [`p${state?.phase ?? 1}`, state?.breaking && 'breakout', city?.reveal != null && city.meshes && city.reveal < city.meshes.length && `reveal ${city.reveal}/${city.meshes.length}`,
    state?.draft && 'draft', state?.asc && `asc ${state.asc.t.toFixed(1)}`, planetGame?.world?.job && 'patch build', !state?.playing && !state?.asc && 'menu'].filter(Boolean).join(' ');
}
function perfStats(win = 10000) {
  const now = performance.now(), d = [];
  let js = 0, sb = 0;
  for (let k = 0; k < Math.min(perf.n, HIST); k++) {
    const j = (perf.i - 1 - k + HIST) % HIST;
    if (now - perf.at[j] > win) break;
    d.push(perf.dt[j]); js += perf.js[j]; sb += perf.sb[j];
  }
  if (!d.length) return null;
  const sum = d.reduce((a, b) => a + b, 0), sorted = [...d].sort((a, b) => b - a);
  const p99 = sorted[Math.floor(sorted.length * 0.01)], worst = sorted[0], best = sorted[sorted.length - 1];
  return { frames: d.length, avgFps: (1000 * d.length) / sum, lowFps1: 1000 / p99, minFps: 1000 / worst, maxFps: 1000 / best, worstMs: worst,
    avgJs: js / d.length, avgSubmit: sb / d.length, over33: d.filter((v) => v > 33.4).length, over50: d.filter((v) => v > 50).length, over100: d.filter((v) => v > 100).length };
}
/**
 * ?fps&bisect: what the GPU is paying for, measured on the player's own browser. After a settle, each step switches one
 * feature off (the rest back on), lets it settle, then measures 3 s; the table lands in the overlay and the console.
 */
async function gpuBisect() {
  const o = post.opts, wait = (ms) => new Promise((r) => setTimeout(r, ms)), dpr = renderer.getPixelRatio();
  Object.assign(o, { ao: Q.ao, aoRes: Q.aoRes, aoSamples: Q.aoSamples, bloom: Q.bloom, aoDenoise: true, shadowEvery: Q.shadowEvery }); // (start from the tier, even if the watchdog trimmed it)
  post.build();
  const sun = look.sun, rebuild = () => post.enabled && post.build();
  const steps = [
    ['baseline', () => {}, () => {}],
    ['AO off', () => { o.ao = false; rebuild(); }, () => { o.ao = true; rebuild(); }],
    ['AO 0.5x · 6 samples', () => { o.ao = true; o.aoSamples = 6; rebuild(); }, () => { o.aoSamples = Q.aoSamples; rebuild(); }],
    ['AO 0.35x · 6 samples', () => { o.ao = true; o.aoRes = 0.35; o.aoSamples = 6; rebuild(); }, () => { o.aoRes = Q.aoRes; o.aoSamples = Q.aoSamples; rebuild(); }],
    ['AO, no denoise', () => { o.aoDenoise = false; rebuild(); }, () => { o.aoDenoise = true; rebuild(); }],
    ['bloom off', () => { o.bloom = false; rebuild(); }, () => { o.bloom = true; rebuild(); }],
    ['grass off', () => { grass.hidden = true; }, () => { grass.hidden = false; }],
    ['grass, no shadows', () => { for (const l of grass.layers) { l.receiveShadow = false; l.material.needsUpdate = true; } }, () => { for (const l of grass.layers) { l.receiveShadow = true; l.material.needsUpdate = true; } }],
    ['grass half', () => { post.lowSpec = true; }, () => { post.lowSpec = false; }],
    // (not castShadow: toggling it at runtime crashes three's ShadowNode and every frame after it renders nothing)
    ['shadow render off', () => { o.shadowEvery = 1e9; }, () => {}],
    ['shadows every frame', () => { o.shadowEvery = 1; }, () => {}],
    ['1.0x res', () => renderer.setPixelRatio(1), () => renderer.setPixelRatio(dpr)],
    ['0.75x res', () => renderer.setPixelRatio(0.75), () => renderer.setPixelRatio(dpr)],
    ['no post at all', () => { post.enabled = false; }, () => { post.enabled = true; }],
  ];
  const rows = [];
  fpsEl.dataset.bisect = 'running… (about 90 s: keep this tab in front)';
  post.paused = true;
  await wait(4000);
  for (const [name, on] of steps) {
    // each row restores exactly what it changed (not a hard-coded 'on': a tier may start with a feature off)
    const saved = { ...o, pr: renderer.getPixelRatio(), low: post.lowSpec, hidden: grass.hidden, enabled: post.enabled, recv: grass.layers.map((l) => l.receiveShadow) };
    const off = () => {
      const { pr, low, hidden, enabled, recv, ...opts } = saved, rebuildNeeded = opts.ao !== o.ao || opts.bloom !== o.bloom || opts.aoRes !== o.aoRes || opts.aoSamples !== o.aoSamples || opts.aoDenoise !== o.aoDenoise;
      Object.assign(o, opts);
      if (renderer.getPixelRatio() !== pr) renderer.setPixelRatio(pr);
      post.lowSpec = low; grass.hidden = hidden; post.enabled = enabled;
      grass.layers.forEach((l, i) => { if (l.receiveShadow !== recv[i]) { l.receiveShadow = recv[i]; l.material.needsUpdate = true; } });
      if (rebuildNeeded) rebuild();
    };
    on();
    await wait(2500); // (settle: pipelines rebuilt, frames steady)
    const gpu0 = perf.gpu;
    await wait(3000);
    const st = perfStats(3000);
    if (!st) {
      rows.push({ step: name + ' (page hidden: no data)', fps: 0, low1: 0, worst: 0, gpu: null, js: 0, submit: 0 });
      off();
      fpsEl.dataset.bisect = rows.map((r) => r.step).join('\n');
      continue;
    }
    rows.push({ step: name, fps: +st.avgFps.toFixed(1), low1: +st.lowFps1.toFixed(0), worst: Math.round(st.worstMs), gpu: perf.gpu != null ? +perf.gpu.toFixed(1) : null, js: +st.avgJs.toFixed(1), submit: +st.avgSubmit.toFixed(1), was: gpu0 });
    off();
    await wait(1500);
    fpsEl.dataset.bisect = rows.map((r) => `${r.step.padEnd(15)} ${String(r.fps).padStart(5)} fps · 1% low ${r.low1} · worst ${r.worst} ms · GPU~${r.gpu ?? 'n/a'}`).join('\n');
  }
  post.paused = false;
  console.table(rows);
  window.__bisectResult = rows;
  fpsEl.dataset.bisect = `GPU bisect (${navigator.userAgent.match(/(Safari|Chrome|Firefox)\/[\d.]+/g)?.join(' ')})\n` + fpsEl.dataset.bisect;
}
if (fpsEl && /[?&]bisect\b/.test(location.search)) setTimeout(() => gpuBisect().catch((e) => { fpsEl.dataset.bisect = 'bisect failed: ' + e.message; }), 1000);
window.__bisect = gpuBisect;

window.__perf = (reset = false) => {
  const out = { hidden: document.hidden, hiddenRecently: performance.now() - (perf.hiddenT || -1e9) < 10000, last10s: perfStats(), last1s: perfStats(1000), worstEverMs: perf.worstEver, hitches: perf.hitches.slice(), since: ((performance.now() - perf.since) / 1000).toFixed(0) + 's' };
  if (reset) Object.assign(perf, { hitches: [], worstEver: 0, since: performance.now(), n: 0, i: 0 });
  return out;
};
function perfOverlay(jsMs, subMs) {
  const now = performance.now(), dt = now - perf.last;
  perf.last = now;
  // a hidden page is throttled by the browser: those frames say nothing about the game, so they aren't recorded
  if (document.hidden) { perf.hiddenT = now; return; }
  if (now - (perf.hiddenT || 0) < 500) return; // (and the first frames back are catch-up)
  perf.at[perf.i] = now; perf.dt[perf.i] = dt; perf.js[perf.i] = jsMs; perf.sb[perf.i] = subMs;
  perf.i = (perf.i + 1) % HIST; perf.n++;
  if (perf.n > 30) { // (skip the first frames after load)
    perf.worstEver = Math.max(perf.worstEver, dt);
    if (dt > 50) { perf.hitches.push({ t: +((now - perf.since) / 1000).toFixed(1), ms: Math.round(dt), js: +jsMs.toFixed(1), submit: +subMs.toFixed(1), draws: renderer.info.render.drawCalls, tris: Math.round(renderer.info.render.triangles / 1000), gpu: perf.gpu == null ? null : +perf.gpu.toFixed(1), tag: perfTag() }); if (perf.hitches.length > 200) perf.hitches.shift(); }
  }
  // GPU time for the last frame (WebGPU/WebGL timestamp queries)
  if (renderer.backend.trackTimestamp && !perf.gpuBusy) {
    perf.gpuBusy = true;
    renderer.resolveTimestampsAsync('render').then((ms) => { if (ms > 0 && ms < 1000) perf.gpu = ms; }).catch(() => {}).finally(() => { perf.gpuBusy = false; });
  }
  if (now - perf.shown < 250) return;
  perf.shown = now;
  const a = perfStats(), b = perfStats(1000), r = renderer.info.render, o = post.opts || {};
  if (!a || !b) return;
  const tris = r.triangles > 1e6 ? `${(r.triangles / 1e6).toFixed(2)}M` : `${Math.round(r.triangles / 1e3)}k`;
  const lastHitch = perf.hitches.at(-1);
  fpsTxt.textContent = `now ${b.avgFps.toFixed(0)} fps · 10s avg ${a.avgFps.toFixed(0)} · 1% low ${a.lowFps1.toFixed(0)} · min ${a.minFps.toFixed(0)} · max ${a.maxFps.toFixed(0)}\n`
    + `frame worst ${a.worstMs.toFixed(0)} ms (10s) · ${perf.worstEver.toFixed(0)} ms (since ${((now - perf.since) / 1000).toFixed(0)}s)\n`
    + `hitches 10s: >33ms ${a.over33} · >50ms ${a.over50} · >100ms ${a.over100} · total ${perf.hitches.length}\n`
    + (lastHitch ? `last hitch ${lastHitch.ms} ms at ${lastHitch.t}s (js ${lastHitch.js} · submit ${lastHitch.submit}) ${lastHitch.tag}\n` : '')
    + `CPU js ${a.avgJs.toFixed(1)} ms · submit ${a.avgSubmit.toFixed(1)} ms · GPU ${renderer.backend.trackTimestamp ? (perf.gpu == null ? '…' : `${perf.gpu.toFixed(1)} ms`) : 'n/a'}\n`
    + `${r.drawCalls} draws · ${tris} tris · ${perfTag()}\n`
    + `${Q.tier} · ${renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2'} · ${renderer.getPixelRatio()}x · ${renderer.domElement.width}×${renderer.domElement.height}\n`
    + `AO ${o.ao && post.aoLive !== false && !post.aoOff ? `${o.aoRes.toFixed(2)}x` : 'off'} · bloom ${o.bloom && post.bloomLive !== false ? 'on' : 'off'} · shadows 1/${o.shadowEvery} · grass ${grass.layers.length ? (post.lowSpec ? 'half' : 'on') : 'off'}`
    + `\nquality notch ${post.gov ? post.gov.label : '0'}${post.gov?.off ? ' (held: ?nowatch)' : ''} · cap ${FPS_CAP || 'off'}`
    + (post.steps ? `\nsteps: ${post.steps.join(' → ')}` : '')
    + (fpsEl.dataset.bisect ? `\n\n${fpsEl.dataset.bisect}` : '');
  // graph: the last 10 s of frame times (green under 16.7 ms, amber to 33, red above), guide lines at 60 and 30 fps
  const g = fpsGraph.getContext('2d'), W = fpsGraph.width, H = fpsGraph.height, y = (ms) => H - Math.min(H, (ms / 100) * H);
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#ffffff22'; g.fillRect(0, y(16.7), W, 1); g.fillRect(0, y(33.3), W, 1);
  for (let k = 0; k < Math.min(perf.n, HIST); k++) {
    const j = (perf.i - 1 - k + HIST) % HIST, age = now - perf.at[j];
    if (age > 10000) break;
    const x = W - (age / 10000) * W, v = perf.dt[j];
    g.fillStyle = v > 33.4 ? '#ff5d5d' : v > 17.5 ? '#ffc84a' : '#7be38f';
    g.fillRect(x, y(v), Math.max(1, W / 600), H - y(v));
  }
}
const menuGate = frameGate(Math.min(30, FPS_CAP || 30));
const gate = frameGate(); // (phones: at most 60 rendered frames a second, whatever the panel's refresh rate; ?fpscap=N)
let lastPhase = 0;
renderer.setAnimationLoop((now) => {
  if (window.__pause) return; // (dev: step with __tick / __snap)
  const preview = !state.playing && !state.over && !starting && !state.asc && state.phase === 1;
  if (!(preview ? menuGate : gate)(now ?? performance.now())) return;
  if (state.phase !== lastPhase) { lastPhase = state.phase; post.resetGovernor(state.phase); } // (a new phase costs differently: old failures don't apply)
  const t0 = fpsEl && performance.now();
  if (fpsEl) perf.sub = 0;
  timer.update();
  const wallDt = timer.getDelta();
  frame(Math.min(wallDt, 1 / 20), wallDt);
  if (fpsEl) { const all = performance.now() - t0; perfOverlay(all - perf.sub, perf.sub); }
});
// (stepping outside the animation loop: advance three's frame counter too, or per-frame passes won't re-render)
window.__tick = (dt = 1 / 60, n = 1) => {
  for (let i = 0; i < n; i++) { const nf = renderer._nodes?.nodeFrame; if (nf) { nf.update(); renderer.info.frame = nf.frameId; } frame(dt, dt); }
};
// dev: step, then save the frame to .shots/<name>.jpg (vite.config.js) - works with the window in the background
if (import.meta.env.DEV) window.__snap = async (name = 'shot', n = 1) => {
  window.__tick(1 / 60, n);
  // render the graded frame into a target and read it back (a background window never presents its canvas)
  const w = canvas.width, h = canvas.height, rt = new THREE.RenderTarget(w, h);
  renderer.setRenderTarget(rt);
  post.render(look.grade || [1, 1, 1]);
  renderer.setRenderTarget(null);
  const px = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, w, h);
  rt.dispose();
  const c2 = Object.assign(document.createElement('canvas'), { width: w, height: h }), ctx = c2.getContext('2d');
  const img = ctx.createImageData(w, h);
  const stride = px.length === w * h * 4 ? w * 4 : Math.ceil((w * 4) / 256) * 256; // (WebGPU pads rows to 256 bytes)
  for (let y = 0; y < h; y++) img.data.set(px.subarray(y * stride, y * stride + w * 4), y * w * 4);
  ctx.putImageData(img, 0, 0);
  return fetch(`/__shot?name=${name}`, { method: 'POST', body: c2.toDataURL('image/jpeg', 0.85) }).then((r) => r.text());
};

/**
 * dev: the establishing shots. Take them all before and after any visual change and compare (.shots/view-*.jpg); the
 * README's screenshots come from here too. In the town it frames the hole at three sizes; on the island (?region) the
 * coast, the foothills, a village, the castle and the capital. It moves and resizes the hole: reload afterwards.
 * Use a fixed ?seed and ?time so before/after match. __views('coast') takes just the named ones.
 */
if (import.meta.env.DEV) window.__views = async (...only) => {
  const C = city, T = C.terrain, at = (q) => q && [q.x + q.r * 0.9, q.z], kind = (k) => C.settlements?.find((q) => q.kind === k);
  const coast = (a, off) => { const R = T.coastR(Math.cos(a), Math.sin(a)); return [Math.cos(a) * (R - off), Math.sin(a) * (R - off)]; };
  const u = 0, rv = T.river, riverV = rv && rv.off + Math.sin(u * rv.freq + rv.ph) * rv.amp + Math.sin(u * rv.freq * 2.7 + 1.3) * rv.amp * 0.25;
  const river = rv && [[0, riverV], [-riverV, 0], [0, -riverV], [riverV, 0]][rv.side];
  const views = state.phase === 2 ? {
    coast: [coast(0.5, 30), 30], river: [river, 14], foothills: [coast(T.ridgeA ?? 0, 640), 30], village: [at(kind('village')), 14],
    castle: [at(kind('castle')), 18], capital: [at(kind('capital')), 45], wide: [[hole.x, hole.z], 70],
  } : { start: [[0, 0], 0.45], mid: [[0, 0], 8], late: [[0, 0], 16] };
  const out = [];
  for (const [name, [pos, r]] of Object.entries(views)) {
    if (only.length && !only.includes(name)) continue;
    if (!pos) continue;
    hole.area = Math.PI * r * r;
    for (let i = 0; i < 12; i++) { hole.x = pos[0]; hole.z = pos[1]; window.__tick(1 / 30, 10); } // (camera settles, reveal runs)
    await window.__snap('view-' + name, 1);
    out.push(name);
  }
  return out;
};

function frame(dt, wallDt = dt) {
  const visibleWallDt = Math.min(wallDt, 0.1);
  let controlDt = visibleWallDt;
  let moveDt = visibleWallDt;
  if (state.draft) { dt = controlDt = moveDt = 0; } // a perk draft pauses play until the choice is made
  if (!state.draft && state.breakoutSlowmo != null) {
    state.breakoutSlowmo = Math.min(1, state.breakoutSlowmo + visibleWallDt / 0.9);
    const u = state.breakoutSlowmo;
    state.slowmo = 0.3 + 0.7 * u * u * (3 - 2 * u);
    if (u >= 1) state.breakoutSlowmo = null;
  }
  if (!state.draft && state.phase === 3 && state.slowT > 0) {
    state.slowT = Math.max(0, state.slowT - wallDt);
    const u = 1 - state.slowT / Math.max(1e-3, state.slowDuration || state.slowT);
    state.slowmo = (state.slowFrom ?? 1) + (1 - (state.slowFrom ?? 1)) * THREE.MathUtils.smoothstep(u, 0, 1);
    if (state.slowT === 0) { state.slowDuration = 0; state.slowFrom = 1; state.slowmo = 1; }
  }
  if (state.hitstop > 0) { state.hitstop -= dt; dt *= 0.1; } // hit-stop: the world freezes for a beat on a big bite
  dt *= state.slowmo; // audiovisual slow motion does not slow controls or travel
  pain.update(dt);
  const w = innerWidth, h = innerHeight;
  if (canvas.width !== Math.floor(w * renderer.getPixelRatio()) || canvas.height !== Math.floor(h * renderer.getPixelRatio())) {
    if (Q.software) renderer.setPixelRatio(Math.min(renderer.getPixelRatio(), Math.sqrt(Q.pixelBudget / (w * h))));
    renderer.setSize(w, h, false);
    post.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  if (state.asc) { state.asc.advance(visibleWallDt); if (!state.playing) state.time += visibleWallDt; } // the Ascension owns the clock (its own real-time beats) and the camera
  if (state.phase === 4) { spaceGame?.frame(dt, planetCtx(), controlDt, moveDt, controlDt); return; } // Phase 4 (src/space.js)
  if (state.phase === 3) { planetGame?.frame(dt, planetCtx(), controlDt, moveDt, controlDt); return; } // (null while the world is still forming, and for the frame after toMenu) // Phase 3 has its own loop (src/planetgame.js)

  if (state.playing && !state.draft) {
    state.time += dt;
    hints();
    for (const k of ['reverse', 'jam', 'slow', 'invuln', 'shake', 'comboT']) state[k] = Math.max(0, state[k] - dt);
    if (!state.comboT) state.combo = 0;
    const tide = state.flooded ? 2 : 1;
    state.wet = Math.max(0, state.wet - dt);
    const ramp = Math.min(1.6, 1 + state.time / HUNGER_RAMP); // the void gets hungrier the longer the run goes on
    // (gentle first 20 s; and a small hole's belly drains at 60%: its meals are small and moving, see the decay below)
    const small = THREE.MathUtils.smoothstep(hole.r, 0.6, 3);
    // the last few buildings: the town's food is gone and they're scattered, so the hunt for them isn't starved (the
    // human-like bot shrank below the size of the last building while looking for it and could never finish)
    state.leftStart = Math.max(state.leftStart || 0, state.left || 0);
    const huntAt = Math.max(8, Math.round(state.leftStart * 0.25)); // (the last quarter of the town, or the last 8)
    // (Phase 2: the capital's last quarter is the same hunt: its food is eaten and its last pieces scattered over 200 m;
    // the human-like bot reached 47 m, big enough for all of it, then starved hunting them and was sealed)
    const cap = state.phase === 2 && city.capital, capLeft = cap && (cap.left ?? cap.total);
    const hunt = (state.phase === 1 && state.left > 0 && state.left <= huntAt)
      || (cap && capLeft > 0 && capLeft <= Math.max(6, Math.round((cap.total || capLeft) * 0.25)) && cap.list.some((e) => e.alive && e.meta.tier < hole.r * 0.95));
    const drain = hunt ? 0 : state.phase === 2 ? P2.bellyDrain : BELLY_DRAIN * ramp * Math.min(1, 0.3 + state.time / 25) * (0.6 + 0.4 * small);
    state.belly = Math.max(0, state.belly - drain * state.mods.hunger * state.hm.hunger * tide * dt);
    cravings(dt);
    const [sx, sz] = window.__bot ? window.__bot(hole, city) : steer();
    const surge = (powerups.active.boost ? 1.8 : 1) * abilities.update(dt, hole) * (state.mutator === 'lowgrav' ? 1.1 : 1);
    if (BOT && abilities.list.length) abilities.auto({ hole, city, director, state }, window.__botTarget);
    if (hole.dash > 0) dashFx();
    // Phase 2 roads and fields speed travel; no surface slows movement.
    const base = state.phase === 2 ? P2.speed(hole.r) * (city.surfaceSpeed?.(hole.x, hole.z) ?? 1) : 6.5 + hole.r * 1.8;
    const speed = base * state.mods.speed * surge;
    hole.sx = steerAxis(hole.sx || 0, sx, controlDt);
    hole.sz = steerAxis(hole.sz || 0, sz, controlDt);
    const lim = Math.max(2, (state.phase === 2 ? city.bound + 400 : city.half) - hole.r * 0.95); // keep the whole hole disc on the map
    const px = hole.x, pz = hole.z;
    const kick = state.kick || { x: 0, z: 0 };
    hole.x = THREE.MathUtils.clamp(hole.x + (hole.sx * speed + kick.x) * moveDt, -lim, lim);
    hole.z = THREE.MathUtils.clamp(hole.z + (hole.sz * speed + kick.z) * moveDt, -lim, lim);
    if (state.phase === 2) { // the island's coast is the edge: the hole can wade into the shallows, no further
      const rr = Math.hypot(hole.x, hole.z), cr = city.terrain.coastR(hole.x, hole.z) + 25 - hole.r * 0.5;
      if (rr > cr) { hole.x *= cr / rr; hole.z *= cr / rr; }
      if (city.terrain.mountain(hole.x, hole.z) > 0.22) {
        if (!state.saidWall) { state.saidWall = true; flash('Too steep: the mountains wall off the island', false); }
        const height = (x, z) => city.terrain.mountain(px + x, pz + z);
        const [dx, dz] = slideAlongContour(hole.x - px, hole.z - pz, height, Math.max(0.22, height(0, 0)));
        hole.x = px + dx; hole.z = pz + dz;
      }
    }
    hole.vac = Math.max(0, (hole.vac || 0) - dt * state.mods.vacDecay);
    if (state.surgeTo) { // breakout surge
      hole.area += (state.surgeTo - hole.area) * Math.min(1, dt * 1.5);
      if (hole.area > state.surgeTo * 0.99) state.surgeTo = 0;
    }
    kick.x *= Math.max(0, 1 - dt * 5);
    kick.z *= Math.max(0, 1 - dt * 5);
    hole.vx = moveDt > 0 ? (hole.x - px) / moveDt : 0;
    hole.vz = moveDt > 0 ? (hole.z - pz) / moveDt : 0;

    const slower = (1 - level('appetite') * 0.06) * (state.card === 'lonely' ? 1.3 : 1);
    // big holes need proportionally bigger meals already; a small one starts at a quarter of the decay (a human landing a
    // person-sized bite every few seconds couldn't outgrow it and shrank while fed: human-like bot, docs/BALANCE.md)
    const early = 0.25 + 0.75 * small;
    const fed = state.phase === 2 ? P2.decayFed : DECAY_FED * early / (1 + hole.r * 0.1);
    if (!hunt) {
      const a0 = hole.area;
      hole.area *= 1 - (state.belly > 0 ? fed : state.phase === 2 ? P2.decayStarving : DECAY_STARVING * (0.4 + 0.6 * small)) * slower * dt;
      ledger(state.belly > 0 ? 'fed' : 'starve', hole.area - a0);
    }
    if (state.phase === 2) ledger(city.settlements.some((q) => Math.hypot(q.x - hole.x, q.z - hole.z) < q.r) ? 'town' : 'travel', dt);
    if (hunt && !state.saidHunt) { state.saidHunt = true; flash(state.phase === 2 ? `The last of ${city.capital?.name || 'the capital'}! The void holds its hunger: find them` : 'The last buildings! The void holds its hunger: find them', false); }
    director.update(dt, hole, state);
    events.update(dt, hole, state);
    city.alarm = director.stars; // at high heat the city evacuates: people hide indoors
    if (state.belly <= 0) state.stats.starved = true;
    for (let k = 1; k <= director.stars; k++) state.stats.starAt[k] = Math.min(state.stats.starAt[k], state.time);
    for (const rv of rivals.list) { // near misses and fights with rivals (star challenge)
      if (rv.dead || Math.hypot(rv.hole.x - hole.x, rv.hole.z - hole.z) > rv.hole.r + hole.r + 4 || rv.meetT > state.time) continue;
      rv.meetT = state.time + 15;
      state.stats.rivalMeets++;
    }
    if (director.stars > state.stars) {
      sfx.star();
      flash('★'.repeat(director.stars) + (state.phase === 2 ? ' The army closes in' : ' The city fights back'), false);
      if (!save.hinted && director.stars === 1) setTimeout(() => hint('Red rings = something is about to land. Move!'), 1500);
    }
    state.stars = director.stars;
    if ((state.leftTimer = (state.leftTimer || 0) - dt) <= 0) {
      state.leftTimer = 0.5;
      state.left = city.buildingsLeft();
      if (state.phase === 2) { // no dead ends (PLAN rule 2): if nothing standing fits, the countryside grows you at full rate
        const was = state.starved2;
        state.starved2 = !city.settlements.some((q) => q.list.some((e) => e.alive && !e.noSwallow && e.meta.tier < hole.r * 0.95));
        if (state.starved2 && !was) hint('Nothing in town fits: feast on the woods and herds to grow');
      }
    }
    const rv = rivals.update(dt, hole, true, state.time, powerups);
    if (rv === 'eaten') endRun(false, `Eaten — by ${rivals.list.find((q) => !q.dead && q.hole.r > hole.r)?.name || 'a rival'}`);
    else for (const q of rv) {
      hole.area += q.hole.area * 0.6 * state.mods.rivalMeal;
      state.rivalsEaten++;
      director.notice(15);
      state.score += q.hole.area;
      flash(`Swallowed ${q.name}!`, false);
      sfx.star();
      sparks.burst(hole.x, hole.z, hole.r, 6);
    }
    if (!state.playing) { /* eaten above */ }
    else if (hole.r < (state.phase === 2 ? 3 : DEAD_R)) endRun(false); // (Phase 2 ends with the army's seal first: army.js)
    else if (state.phase === 2 && city.capital?.left === 0) { if (PHASE3 && phase2Run()) ascend(); else endRun(true, 'capital'); }
    // Phase 2 follows a normal town clear (not Blitz, not the weekly mutator runs: their twist is the whole run)
    else if (state.left === 0 && state.phase === 1) { if (phase2Run()) breakout(); else endRun(true); }
    if (phase2Run() && state.phase === 1 && !state.regionJob && state.time > 6) prebuildRegion();
    // (time limits are for the town: after the breakout the clock is the town's clear time)
    else if (state.phase === 1 && state.card === 'rush' && state.time > 300) endRun(false, 'Too slow — Rush Hour over');
    else if (state.phase === 1 && state.hm.limit && state.time > state.hm.limit) endRun(false, 'Too slow — Against the Clock');
    else if (state.mode === 'blitz' && state.time >= BLITZ) endRun(false, 'Time! — Blitz over');
    if (state.playing && state.time >= state.happyAt) { // Happy Hour starts
      state.happyAt = Infinity;
      state.happy = 20;
      hole.shockwave();
      sfx.levelUp();
      flash('🍹 Happy Hour! Everything grows you 50% more', false);
    }
    state.happy = Math.max(0, state.happy - dt);
    if (state.phase === 2) for (const q of city.settlements) { // the hole comes near: bells, sirens, the roads fill
      if (!q.alarmed && Math.hypot(q.x - hole.x, q.z - hole.z) < q.r + 180 + hole.r * 4) {
        q.alarmed = true;
        if (q.kind === 'village' || q.kind === 'farm') sfx.bells(); else sfx.airRaid();
        news.say(`${q.name} evacuates as the hole approaches`);
        city.evacuate?.(q);
      }
    }
    if (state.phase === 2) for (const q of city.settlements) { // a settlement falls
      if (q.left === 0 && !q.gone) {
        q.gone = true;
        hole.shockwave();
        sfx.levelUp();
        flash(`${q.name} is gone`, false);
        news.say(`${q.name} swallowed whole${q.kind === 'capital' ? ' — the capital has fallen' : ''}`);
        if (q.kind !== 'farm' && q.kind !== 'capital') { state.draftsDue++; if (BOT) openDraft(); else setTimeout(openDraft, 1100); } // a real settlement: the void mutates
      }
    }
  } else if (!state.draft && state.sealing > 0) {
    state.sealing = Math.max(0, state.sealing - dt);
    hole.area *= Math.max(0, 1 - dt * 6);
  }

  if (!state.playing) rivals.update(dt, hole, false);
  const twins = state.playing && !state.draft ? powerups.update(dt, hole, rivals, scene, true) : [];
  if (!state.draft) abilities.hold(hole);
  if (powerups.active.boost && state.playing && !state.draft) surgeFx(dt);
  const eaten = state.draft ? [] : city.update(dt, [hole, ...rivals.holes, ...twins], state.jam > 0 || !state.playing);
  if (state.phase === 2 && !state.draft) rubble.update([hole, ...rivals.holes]);
  if (!state.draft) for (const ev of city.events) {
    if (ev.type === 'fall') {
      const e = ev.e, t = e.meta.tier, mine = e.eater === hole && state.playing;
      if (t >= 2.5) {
        debris.collapse(e, e.eater || hole, LOW_FX || post.lowSpec);
        if (state.phase === 2 && t >= 3 && e.mesh?.userData.crumble) rubble.spill(e, e.eater || hole, (x, z) => city.groundY(x, z));
        // big buildings: a dust front rolls out across the streets, sized to the building (scale reads in the dust)
        if (t >= 5 && !ev.crumb) debris.dustRing(e.x, e.gy || 0, e.z, t * 0.7, t * 0.45, LOW_FX || post.lowSpec ? 8 : 16, t * 0.8, 3.2 + t * 0.03, dustCol);
        if (mine) state.shake = Math.max(state.shake, Math.min(0.5, t * 0.04));
      }
      if (mine && t >= 0.5 && t > hole.r * 0.6 && state.time > (state.stopCool || 0)) {
        state.stopCool = state.time + 1;
        state.hitstop = 0.05 + Math.min(0.08, t * 0.012);
        state.punch = 1;
        sfx.bigGulp(t);
      } else if (mine && !ev.crumb && !(state.phase === 2 && (e.mover?.crumb || t < hole.r * 0.12)) && e.meta.kind !== 'poison') sfx.captureOnset();
      if (e.name === 'balloon_stand') debris.balloons(e.x, 2.5, e.z, 10 + Math.floor(Math.random() * 5));
      if (state.playing) chains.onFall(e, e.eater || hole, hole);
      if (mine && e.mover?.type === 'rail' && e.mover.train.v > 0.5) state.stats.movingTrain++;
      if (mine && t >= 0.5 && t > (state.biteTier || 0)) { state.biteTier = t; state.biteName = e.name; state.snapAt = state.time + 0.25; }
    }
    if (ev.type === 'scream' && state.playing) { shout(ev.e); sfx.eek(); }
    if (ev.type === 'honk' && state.playing) sfx.honk(ev.d);
    if (ev.type === 'clog' && state.playing) { state.jam = Math.max(state.jam, 1.5); flash('Clogged!'); sfx.hurt(); }
    if (ev.type === 'tooBig' && state.playing && !(state.time < (state.tooBigT || 0))) {
      state.tooBigT = state.time + 6;
      const need = (ev.e.meta.tier / 0.95).toFixed(1);
      hint(ev.e.name.startsWith('tree') ? `Roots too wide — grow to ${need} m` : `Too big — grow to ${need} m`);
    }
  }
  for (const e of eaten) {
    if (e.eater && e.eater !== hole && e.eater !== powerups.twin) { // a rival's meal (the split twin eats for you)
      const before = e.eater.area;
      // rubber band: rivals keep pace with you but never run away with the city
      const ahead = e.eater.r > hole.r * 1.4 + 1;
      if (e.meta.kind !== 'poison') e.eater.grow(e.meta.tier, (ahead ? 0.12 : 0.5) * growthShare(e.meta.tier, e.eater.r));
      rivals.fed(e.eater, before);
      continue;
    }
    if (!state.playing) continue;
    if (state.phase === 2) {
      state.pop += residents(e.name, e.meta.tier);
      if (e.mover?.crumb || e.meta.tier < hole.r * 0.12) { // crumbs (trees, hedges, cars at this size): no fanfare each
        const before = hole.area;
        const a0 = hole.area;
        hole.grow(e.meta.tier, growthShare(e.meta.tier, hole.r) * P2.growth * (e.mover?.crumb ? (state.starved2 ? P2.stuckGrowth : P2.crumbGrowth) : 1)); // (starved2: no dead ends, below)
        ledger(e.mover?.crumb ? 'crumb' : 'build', hole.area - a0);
        state.belly = Math.min(1, state.belly + (hole.area - before) / (before * P2.meal) + P2.crumb);
        state.eaten++;
        state.score += Math.PI * e.meta.tier ** 2;
        if ((state.crumbT = (state.crumbT || 0) - 1) <= 0) { state.crumbT = 6; sfx.gulp(e.meta.tier); sparks.burst(hole.x, hole.z, hole.r, 0.5); }
        continue;
      }
    }
    sfx.gulp(e.meta.tier);
    hole.vac = Math.min(1, (hole.vac || 0) + 0.35); // whirlpool: a short burst of suction after each bite
    if (record(e.name)) flash(`New in the book: ${title(e.name)}`, false);
    const st = state.stats;
    st.ate[e.name] = (st.ate[e.name] || 0) + 1;
    (st.times[e.name] ??= []).push(state.time);
    if (e.meta.rare) { state.rares++; sparks.burst(hole.x, hole.z, hole.r, 4); sfx.star(); }
    director.notice(notoriety(e));
    craveEat(e);
    if (e.meta.kind === 'poison') { poison(e.meta.effect); continue; }
    if (e.meta.effect === 'combo') { state.combo += 3; state.comboT = 1.2; }
    if (e.name === 'drummer') { state.combo += 1; state.comboT = Math.max(state.comboT, 1); } // each drummer is +1 combo
    const before = hole.area;
    const m = state.mods;
    const kind = VEHICLES.has(e.name) ? m.vehicleGrow : e.name.startsWith('tree') || e.name === 'bush' ? m.plantGrow
      : PEOPLE.includes(e.name) || PETS.has(e.name) ? m.peopleGrow : 1;
    const mult = (state.card === 'vehicles' ? (VEHICLES.has(e.name) ? 1.5 : 0.25) : state.card === 'glass' ? 1.5 : 1) * kind * (state.happy > 0 ? 1.5 : 1);
    if (BUILDINGS.has(e.name)) st.buildings++;
    if (e.meta.event) st.eventMeals++;
    const ga0 = hole.area;
    hole.grow(e.meta.tier, mult * growthShare(e.meta.tier, hole.r) * (state.phase === 2 ? (e.home?.kind === 'capital' ? P2.capitalGrowth : P2.growth) : 1));
    ledger('build', hole.area - ga0);
    // a full meal is MEAL of the hole's area, capped at a 6 m hole's worth so late game stays feedable
    const meal = (state.phase === 2 ? P2.meal : MEAL) * (1 + level('appetite') * 0.04);
    state.belly = Math.min(1, state.belly + (hole.area - before) / ((state.phase === 2 ? before : Math.min(before, Math.PI * 36)) * meal));
    state.eaten++;
    state.score += Math.PI * e.meta.tier ** 2;
    hole.bump = Math.min(0.25, (hole.bump || 0) + e.meta.tier / hole.r * 0.3);
    sparks.burst(hole.x, hole.z, hole.r, e.meta.tier);
    if (e.meta.tier > hole.r * 0.12) debris.crumbs(hole, e.meta.tier);
    state.combo = state.comboT > 0 ? state.combo + 1 : 1;
    state.comboT = 0.9 + m.comboT + (state.happy > 0 ? 0.3 : 0);
    state.bonus += Math.min(state.combo - 1, 8) * m.comboPay; // long chains are fun, not a money printer
    if (state.combo >= 3) combo(state.combo);
    st.maxCombo = Math.max(st.maxCombo, state.combo);
  }
  state.best = Math.max(state.best, hole.r);
  if (state.playing) {
    let top = null;
    let drafts = 0;
    while (state.mi < MILESTONES.length && hole.r >= MILESTONES[state.mi].need * city.scaleK) { if (DRAFT_AT.has(state.mi)) drafts++; top = MILESTONES[state.mi++]; }
    if (top) sizeUp(top); // several at once (ate a rival): announce only the biggest
    if (drafts) { state.draftsDue += drafts; if (BOT) openDraft(); else setTimeout(openDraft, 1100); } // after the banner
  }
  // chimney + street-food smoke near the camera
  if (!LOW_FX && !post.lowSpec) for (const e of city.smokers ??= city.entities.filter((q) => SMOKE[q.name])) {
    if (!e.alive || e.falling || (e.smokeT = (e.smokeT ?? Math.random()) - dt) > 0) continue;
    const [lx, ly, lz, c, k = 1] = SMOKE[e.name], cs = Math.cos(e.rot), sn = Math.sin(e.rot), q = Math.sqrt(k);
    e.smokeT = (0.35 + Math.random() * 0.3) * (k > 3 ? q / 2 : 1); // big plumes: fewer, bigger puffs
    if (Math.abs(e.x - camTarget.x) > camDist * 0.8 || Math.abs(e.z - camTarget.z) > camDist * 0.8) continue;
    const gs = e.gs || 1, big = k > 3; // (e.gy: Phase 2 ground height)
    debris.puff(e.x + (lx * cs + lz * sn) * gs, ly * gs + e.y + (e.gy || 0), e.z + (-lx * sn + lz * cs) * gs, (0.25 + Math.random() * 0.2) * (big ? q : 1),
      (0.8 + Math.random() * 0.4) * (big ? q * 0.6 : 1), (Math.random() - 0.5) * 0.2 * (big ? q : 1), 0.3 * k, 0.7 * k * (big ? 0.35 : 1), 2.6 * q * (big ? 1.3 : 1),
      smokeCol.set(c), Math.min(big ? 0.4 : 0.5, 0.35 + 0.05 * (k - 1)));
  }
  city.mixers.forEach((m) => m.update(dt));
  city.syncBatches();
  hole.townHalf = city.half ?? 0; hole.lowSpec = post.lowSpec; // (the cut under roads shows asphalt; low spec halves the debris)
  hole.update(dt, state.time, Math.max(0, 0.5 - state.belly) * 2, city.groundSpan(hole.x, hole.z, hole.r), city.groundTilt?.(hole.x, hole.z, hole.r));

  // camera: pull back as the hole grows
  const portrait = Math.max(1, 1.2 / camera.aspect) ** 0.7; // phones see as much width as desktops
  state.finale = Math.max(0, state.finale - dt);
  state.punch = Math.max(0, state.punch - dt * 2.5);
  const lift = state.finale > 0 ? 2.2 : 1; // victory: pull up over the emptied city
  const mini = city.scaleK < 1 ? 0.7 : 1; // Miniature: the camera leans in
  camDist += ((14 + hole.r * 8) * portrait * LENS * lift * mini - camDist) * Math.min(1, controlDt * (state.finale > 0 ? 0.8 : 2));
  camTarget.lerp(_v.set(hole.x, 0, hole.z), 1 - Math.exp(-controlDt / 0.06));
  const sh = state.shake * camDist * 0.02;
  // attract mode: slow orbit behind the menu; snaps back to north-up for play (steering is screen-relative)
  camYaw = state.finale > 0 ? camYaw + dt * 0.3 : state.playing || state.over ? Math.atan2(Math.sin(camYaw), Math.cos(camYaw)) * Math.max(0, 1 - dt * 4) : camYaw + dt * 0.06;
  if (VIEW) { camTarget.set(VIEW[0], 0, VIEW[1]); camDist = VIEW[2]; camYaw = VIEW[3] || 0; }
  const A = state.asc?.cam; // (the Ascension's region shots: dist / pitch / yaw / fov / sway come from the cinematic)
  if (A) { camDist = A.dist; camYaw = A.yaw; }
  // the finale (breakout, victory) drops to a lower, kaiju angle as it orbits and climbs
  state.lowK = THREE.MathUtils.lerp(state.lowK || 0, state.finale > 0 ? 1 : 0, Math.min(1, controlDt * 1.5));
  const pitch = A ? A.pitch : VIEW?.[4] ? THREE.MathUtils.degToRad(VIEW[4]) : PITCH - state.lowK * 0.22;
  const camD = camDist * (1 - state.punch * 0.07); // punch-in on big bites
  const horiz = Math.cos(pitch) * camD;
  camera.position.set(camTarget.x + Math.sin(camYaw) * horiz + (Math.random() - 0.5) * sh, Math.sin(pitch) * camD,
    camTarget.z + Math.cos(camYaw) * horiz + (Math.random() - 0.5) * sh);
  camera.lookAt(camTarget);
  if (!A && (pain.cx || pain.cz || pain.roll)) { const s3 = camD * 0.03; camera.position.x += pain.cx * s3; camera.position.z += pain.cz * s3; camera.lookAt(camTarget); camera.rotateZ(pain.roll); } // (hit shove)
  if (pain.age < 6 || pain.wound > 0) { camera.updateMatrixWorld(); _v.set(hole.x, 0, hole.z).project(camera); pain.setCenter(_v.x * 0.5 + 0.5, 0.5 - _v.y * 0.5); }
  if (A) { // (the cinematic's own placement: the sway, the roll and the lens)
    const hz = Math.cos(A.pitch) * A.dist;
    camera.position.set(camTarget.x + Math.sin(A.yaw) * hz + A.jx, Math.sin(A.pitch) * A.dist + A.jy, camTarget.z + Math.cos(A.yaw) * hz + A.jz);
    camera.up.set(0, 1, 0); camera.lookAt(camTarget.x, 0, camTarget.z); if (A.roll) camera.rotateZ(A.roll);
    if (Math.abs(camera.fov - A.fov) > 1e-3) { camera.fov = A.fov; camera.updateProjectionMatrix(); }
  }
  // Phase 2: the view reaches kilometres; the near plane follows so depth precision holds for paving and roads
  const far = Math.max(1600, camDist * 4, A ? 4e4 : 0), near = Math.max(0.5, camDist * 0.02);
  if (Math.abs(camera.far - far) > far * 0.1 || Math.abs(camera.near - near) > near * 0.2) { camera.far = far; camera.near = near; camera.updateProjectionMatrix(); }
  const low = post.lowSpec || LOW_FX;
  surfaceOn.value = 1; // low tiers use the lite (single-projection) shader instead of losing detail
  city.budget(camera, hole.r, low);
  // The island camera sees hundreds of slow-moving casters at once.
  const shadowInterval = Math.max(state.phase === 2 && hole.r >= 10 ? 3 : 1, post.opts?.shadowEvery || 1);
  if (shadowTick++ % shadowInterval === 0) { followSun(sun, camTarget); sun.shadow.needsUpdate = true; }
  city.shadowCam = sun.shadow.camera; // the batched landmarks pack only what the shadow map can see
  city.cullTraffic(camera); // city-wide traffic: only what the camera or the shadow map sees
  grass.update(camTarget, camDist / LENS, low, camera);
  setFogRange(camDist);
  viewScale.value = Math.max(1, camDist / 45); // surface detail must reach the ground at every size, or the town goes flat and milky
  post.setViewScale(Math.max(1, camDist / 130)); // (AO reach: only once the camera is really high)
  // the shadow box covers the casters (about 35 m x lod scale), not the whole pulled-back view: a box that grows with the hole wastes the shadow map on empty ground
  const lodK = city.lodScale ? city.lodScale(hole.r) : 1;
  const sc = sun.shadow.camera, ext = Math.min(Math.max(25, (camDist / LENS) * 0.9), Math.max(40, 38 * lodK));
  if (sc.right !== ext) { sc.left = sc.bottom = -ext; sc.right = sc.top = ext; sc.updateProjectionMatrix(); }

  sparks.update(dt);
  debris.update(dt);
  if (state.asc) wisps.sprite.visible = false; else wisps.update(dt, camTarget, camDist, look.sun.color); // (the cinematic's camera is kilometres up: 88 sprites 400 m wide were 20 screens of overdraw)
  birds.update(dt, state.phase === 2 && world.night.value < 0.5, camTarget, camDist, hole); // (no birds at night)
  if (!state.draft) chains.update(dt, hole, director);
  for (const s of bubbles) {
    if (s.t <= 0) continue;
    s.t -= dt;
    if (s.t <= 0 || !s.e.alive || s.e.falling || !state.playing) { s.t = 0; s.b.hidden = true; continue; }
    _v.set(s.e.x, s.e.y + s.e.meta.height + 0.3, s.e.z).project(camera);
    s.b.style.transform = `translate(${(_v.x * 0.5 + 0.5) * innerWidth}px, ${(-_v.y * 0.5 + 0.5) * innerHeight}px) translate(-10%, -100%)`;
  }
  world.hole.value.set(hole.x, hole.z, hole.hidden || !(state.playing || state.asc) ? 0 : hole.r, hole.vac || 0);
  world.holeY.value = hole.ry ?? 0;
  pedTime.value += dt;
  lightsTime.value += dt;
  lightsPulse.value = 0.85 + 0.15 * Math.sin(lightsTime.value * 2.2);
  surfaceTime.value += dt;
  for (const q of rivals.list) q.hole.townHalf = city.half ?? 0;
  for (const q of rivals.list) q.hole.update(dt, state.time, 0, city.groundSpan(q.hole.x, q.hole.z, q.hole.r), city.groundTilt?.(q.hole.x, q.hole.z, q.hole.r));
  const tw = powerups.twin;
  if (tw) tw.update(dt, state.time, 0, city.groundSpan(tw.x, tw.z, tw.r));
  if (state.playing) { hud(); rivals.labels(camera); }
  news.update(dt, state.pop, state.playing && state.phase === 2);
  if (state.phase === 2) minimap.update(dt, { hole, rivals: rivals.holes, boss: director.boss?.alive ? director.boss : null, heli: director.seal?.heli });
  if (!window.__headless) {
    if (document.visibilityState === 'visible' && !starting && state.playing) post.watch(dt); // exclude the intentionally capped preview
    const ts = fpsEl && performance.now();
    post.render(look.grade || [1, 1, 1]);
    if (fpsEl) perf.sub += performance.now() - ts;
    if (state.snapAt && state.time >= state.snapAt) { state.snapAt = 0; state.bite = snapshot(); }
  }
}

if (START_PLANET || START_SPACE) start(undefined, false, null, 'city'); // ?planet / ?space: straight in, no menu
else if (JUMP === 2) start(undefined, false, null, 'city'); // ?phase=2: straight into the countryside
