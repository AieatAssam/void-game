# Performance without downscaling the models

How three.js games keep frame rate up without lowering model detail, what this game already did, what this pass
added, and what's left. Numbers come from the headless tools in `tools/`. That's a software renderer (SwiftShader),
so they show *relative* cost: triangles, draw calls and CPU milliseconds. They are not frame rates on real hardware.
On a real machine, `?fps` now shows CPU time (game logic vs render submission) and GPU time (WebGPU timestamp queries,
where the browser supports them), so you can see whether a frame is CPU- or GPU-bound.

## The techniques, and where the game stands

| Technique (what the research says) | Status here |
|---|---|
| **Instancing / batching.** One draw per repeated model (`InstancedMesh`) or per shared material (`BatchedMesh`). | ✅ Already done: the city is instanced per model per 40 m chunk, and animated landmarks render through merged per-part batches (ART.md → Budgets). |
| **LOD chain.** Swap in decimated copies with distance. | ✅ Already done: every model ships LOD1 (~25%) and LOD2 (~8%), chosen by distance per chunk. |
| **Frustum culling at the right granularity.** three.js culls per object, so one huge object is never culled, and one `InstancedMesh` spanning the map is culled all-or-nothing. | ➕ **Added.** The countryside terrain was one 1.7 km mesh that the camera and the shadow map always drew in full. It is now 96 m sectors sharing one vertex buffer: 249k → 16k tris in view, 236k → 14k in the shadow pass. City-wide traffic (whole-map instanced meshes, never culled) is now **culled per instance** every frame against the view and shadow frustums: 401k → 54k tris in view, 411k → 64k in the shadow pass. |
| **GPU-driven culling** (compute shaders writing indirect draws). | Not needed yet. The CPU per-instance pass above does the same job for the one group that needed it, and it works on the WebGL fallback too. |
| **Shadow budget.** Only near things cast, cheaper geometry for the shadow pass, depth-only shadow shaders. | ✅ Already done: shadow stand-ins at LOD1, 35 m cast distance, depth-only toy shadow shader. ➕ Terrain and traffic now also cull against the shadow camera (above). |
| **Vegetation LOD: density and geometry falloff.** Fewer, wider, simpler blades with distance. | Superseded: the blades are gone. Grass is a bump-mapped texture (see "Lighter shaders" below). |
| **Avoid fragment `discard` on tile-based GPUs** (Apple): it switches off hidden-surface removal. | ✅ Previous pass: hole-free ground chunks draw without it. |
| **Dynamic resolution before feature cuts.** | ✅ Previous pass. |
| **Keep the CPU side lean.** Stable object shapes, no per-frame garbage, no repeated maths in hot loops. | ➕ **Added.** Entities are created with one fixed shape (`src/entity.js`), so V8's inline caches stay monomorphic, and the hole radius is cached: the game step went 7.2 → 5.1 ms at a 2 m hole and 10.3 → 6.9 ms at 6 m, including the new collision step. |
| **Occlusion culling** (hardware queries). | Not worth it here: a top-down camera over a flat city hides very little behind anything. |
| **Texture compression (KTX2 / Basis).** Less VRAM and memory bandwidth per sample. | ➕ **Added.** The 48 scanned surface textures ship as KTX2 (`npm run ktx2`, tools/ktx2.mjs): albedo as ETC1S, normals and roughness/height/AO as UASTC (ETC1S would smear the normals and the packed channels). The browser transcodes them to the GPU's native block format (ASTC on Apple, BC on desktop, ETC2 on mobile). The albedo array is 2 MB instead of 16 MB at the top mip, and normal/RHA are a quarter of their RGBA8 size, so every triplanar sample reads 4–8× less memory. Screenshots match the JPEG path side by side. Cost: the download grows from 4.5 MB of JPEG to 10.3 MB of KTX2. A GPU with no block format at all (rare), or `?jpgtex`, falls back to the JPEGs. |
| **Static shadow caching** (render the shadow map only when something moves). | Open, and hard here: the sun's shadow box follows the camera and traffic moves every frame. A split static/dynamic shadow map is possible but not in three.js out of the box. |
| **Impostors for distant models.** | Not needed: the far LOD is already ~8% of the triangles, and the camera never sees far across the map. |

## Real-device pass (Apple Silicon Mac, WebGPU, Chrome)

Measured in a real browser on Apple GPU (same tile-based family as the iPad) with `?bot&fps&nowatch&seed=4242`,
steady state after 12 s of play, dev and production builds. Two fixes, one open item:

| Finding | Fix | Result |
|---|---|---|
| **Shadow shaders recompiled every frame (CPU).** three.js keys a shadow-pass render object by *object*, not by geometry group. The tree meshes draw two groups (bark, leaves) with different wind `positionNode`/alpha/side, so the one shared shadow override material flip-flopped between them and its node shader was rebuilt twice per tree per frame: ~6 `NodeBuilder.build` a frame, a third of all main-thread time. | Trees cast through a shadow stand-in (the existing `shadowProxies`) with **one** material for bark and leaves (`vegetation.js`, leaf cards are `aWind.y > 0`), at the LOD they are drawn at. Rule: never let a multi-material mesh cast shadows directly. | render submit 9–17 ms → ~4 ms per frame |
| **Denoised AO evaluated three times at full res (GPU).** `denoise()` is not a pass: it is inlined (16 depth-aware taps) wherever its result is read, and `lit` fed bloom's input, the light-shaft source and the composite. The shafts also ran a 24-tap radial blur per full-res pixel. | `lit` is baked to a texture once (`convertToTexture`); shaft source and blur run at half res (`post.js`). No visible change (same-frame A/B). | high tier 48 → 58 fps; frames over 20 ms 30% → 3.5% |
| **First-sight shader builds (fixed since).** three.js named each `InstancedMesh`'s uniform matrix block uniquely, so every chunk mesh built its own shader. | `look.js` puts instance matrices on the vertex-attribute path (`getUniformBufferLimit = () => 0`), where meshes share programs. | Recounted December 2026: walking the hole over the town at 0.6 to 9 m built 12 shader modules and 6 pipelines in total. |

Other readings: low tier holds 60 fps (vsync) on this Mac; late game (hole ≈ 9 m) holds 60 with a handful of
slow frames; grass costs little. The "Multiple instances of Three.js" warning is dev-server only (Vite pre-bundling);
the production build loads one copy. The overlay's GPU ms is not trustworthy on this setup (it reads 30–90 ms while
holding 60 fps): judge GPU headroom by fps with features toggled (`?noao`, `?noshafts`, `?q=`).

## Lighter shaders (December 2026)

The game is limited mostly by work per pixel, so this pass removed work that never showed. Texture reads per pixel, counted
in the generated WGSL on the high tier:

| Surface | Before | After | How |
|---|---|---|---|
| Open meadow (region) | 39 | 17 | Land is split by what it can show (`landKind` in `terrain.js`): triangles whose rock, soil and shore weights are zero draw a shader without those layers. |
| Fields and woods (region) | 39 | 27 | Same split, without the rock and snow layers. Mountains and coast keep all 39. |
| Town ground | 25 + up to 10 parallax steps | 21 | Parallax occlusion removed: no visible difference from the game camera. |
| Plain props and buildings | 21 | 15 | One projection along the surface instead of three (`?off=dom` brings three back). Clearcoat and sheen only on vehicles and fabric. |
| Terrain in the shadow map | 24 | 0 | Depth-only stand-ins; it used to run the whole colour graph per shadow texel. |
| Grass | blades | 1 read | `turfMap` in `pbr.js`, near the camera only. 15% fewer triangles in a suburb view on medium (356k to 302k). |

Draw calls stay level in town (114 to 116) and rise in the region (77 to 87 in open meadow, 116 to 129 at the capital)
because the land is split. The space shaders are unchanged.

**Planet.** Each pixel ran 7 to 15 rounds of hashed Perlin noise. The soft ones (tints, coast wiggle, climate edges, clouds of city
lights, warps) now read a small gradient-noise volume baked once (`noiseVolume` in `planetglobe.js`, `?off=softnoise` for the old
path). Rivers and torn edges keep exact noise. Back to back at 3840 x 2160: 47.8 to 31.4 ms close in and 41.3 to 28.4 ms at 450 km on high,
38.8 to 25.8 ms on medium. Two identical builds differed by 1 to 5 ms in the same test, so this gain is real. Space takes under 9 ms
at tiers 1, 5 and 9, about half of it post, so it was left alone.

Town and country frame times were taken at 3840 x 2160 as interleaved before/after batches on a Mac that was busy with other work: 31.2 to 29.6 ms
in a suburb, 31.5 to 29.3 ms in open country. The noise was about 3 ms, so read those as "a little faster", not as a measurement.
What is left is spread out: no single feature stood out above the noise.

Laptop graphics that used to start on the high tier now start on medium: Intel Arc built into Core Ultra, "Intel Graphics", Radeon Vega and
600M/700M/800M, GeForce MX and GT. `?q=` still overrides.

## CPU, uploads and load time (December 2026)

Profiled with CDP at 4x CPU throttling. Shares and counts are the reliable figures: the machine was heavily loaded.

| Finding | Fix |
|---|---|
| **three walked and re-multiplied every mesh, twice a frame.** The town scene holds about 5,600 objects (3,242 of them land sectors); the view and shadow passes each visited all of them. | Meshes that never move sit in `Fixed` groups (`look.js`), which skip the matrix update. `City.cullView` and `Terrain.cull` hide what neither the view nor the shadow map sees, land by blocks of 8 x 8 sectors first. About 250 objects are visited now. |
| **`DynamicDrawUsage` re-sends the whole buffer at every draw**, changed or not, and drops the update ranges after the first send. | `city.js` and `fx.js` use the default usage, which uploads on `needsUpdate` only. Don't set Dynamic on a buffer that is not rewritten every frame. Contact shadows send only the 64-instance blocks they touched. |
| **3 to 4 uniform writes per draw.** three sends each changed stretch of an object's small uniform block separately. | `look.js` sends the block once (WebGPU): 500 writes became 147 a frame at the village. |
| **Unused embedded textures.** Every model carries palette images that `assets.js` replaces; each cost an object URL, a fetch and a decode. | A GLTFLoader plugin skips them: 672 decodes before the menu became 0, and main-thread load work went from 12.0 s to 2.0 s (no throttle, a busy machine, one run each). |

Interleaved pairs, 4x throttle, both builds from the same source snapshot apart from these changes (the snapshot already skipped the textures). "Control" is a second copy of the old build and shows the noise:

| Scene | Before | After | Control |
|---|---|---|---|
| Suburb, CPU ms per frame | 20.6 | 15.2 | 22.6 |
| Town, CPU ms per frame | 22.5 | 14.8 | 27.5 |
| Village, CPU ms per frame | 34.4 | 21.1 | 34.4 |
| Capital, CPU ms per frame | 34.7 | 26.1 | 41.9 |
| Planet, CPU ms per frame | 11.6 | 11.7 (no change) | 10.6 |

The capital figure is the least certain: a separate single profile run there showed no gain (55.5 before, 59.8 after), with the background planet bake in both. Draws and triangles were the same before and after in every bench scene (to within the control's drift). Uploads per frame, from the same profile runs:

| Scene | Data | GPU writes |
|---|---|---|
| Town, 1 m hole | 180 to 123 KB | 280 to 199 |
| Town, 7 m hole | 265 to 205 KB | 471 to 364 |
| Village | 2,208 to 183 KB | 794 to 328 |
| Capital | 988 to 352 KB | 1,165 to 483 |

Not worth changing: with a real pointer at 4x throttle, all of `steer()` (rim magnet and aim assist included) costs 0.3 ms of a 37 ms frame in town and 0.4 of 55 ms at the capital. Still open: `project` and `_renderObjectDirect` inside three, and the background planet bake during Phase 2.

**Rules.** `cullView` must run last, once both cameras are final, and `budget()` must run before it each frame: it shows the hidden meshes again. Anything put in a `Fixed` group must not move by its own transform; change its instances instead. Code that writes an instance buffer must set `needsUpdate` (contact shadows: `touch()`), because nothing re-sends it by chance any more.

## Phase 2 (the region)

The region is 3 km of land with ten settlements, ~500 buildings and 34k trees, hedges and rocks, seen from up to ~700 m.

| Risk | What was done | Result |
|---|---|---|
| **Building the region stalls the game.** Terrain (1.3 s) and the forest scatter (2.6 s) were single long tasks. | The terrain build and scatter are generators run in 3 ms slices in the background while the town is still being eaten; the scatter's overlap test is a hash grid (it scanned every earlier placement: also speeds up every town load). Only the unsliceable part (instanced meshes, roads) runs at the breakout, under the slow-motion camera lift. | Breakout swap ~1.7 s, no long tasks |
| **First-sight shader builds** (one per InstancedMesh, see above). | Region chunks are 400 m (one mesh per model per settlement); the new meshes compile during the breakout. | ~80 new meshes instead of ~800 |
| **LOD and shadows in fixed metres** (15/60 m LOD, 35 m shadows) with a camera 150-700 m away. | Both scale with the hole (`lodScale`); tiny things hide by their share of the hole, people and cars stay visible as specks for longer. | ~100 draws, 0.4-1.2M tris at r = 12-40 |
| **34k crumbs culled one by one** (2.3 ms a frame). | Crumbs are bucketed once into 128 m cells; each frame only cells in the view or shadow frustum are packed. They are also out of the per-entity update loop: only grid cells under a hole are tested. | 0.13 ms a frame |
| **Depth precision** at 700 m (roads and paving are stacked a few cm apart). | The near plane follows the camera distance (2%); far plane = 4x the distance. | no z-fighting |
| **The crumble** would need its own material per building type. | The buildings' own instanced meshes carry per-vertex part centres and a per-instance progress slot; one crumble variant of the toy material. | no extra pipelines |

### Phase 2 on the real device (Apple Silicon, Chrome, WebGPU, visible window)

| Where | High tier | Low tier, WebGL2 fallback |
|---|---|---|
| Village (r = 12) | 60 fps (vsync), p95 17.6 ms, 112 draws, 0.72M tris | — |
| Market town (r = 18) | 60 fps, p95 17.8 ms, 119 draws, 0.69M tris | 51 fps |
| Industrial valley (r = 24) | 60 fps, p95 17.5 ms | — |
| Densest forest cell (r = 14 / 30) | 60 fps, 86–100 draws, 0.54–0.72M tris | — |
| Capital (r = 40) | 58–60 fps, 100–114 draws, 1.0–1.5M tris | 54 fps |

**The breakout on a visible run** (long-animation-frame attribution):

| Found | Fix | Result |
|---|---|---|
| The region pack (36 models, 108 files) decoded all at once when the prebuild started: a ~1 s freeze 6 s into every town. | `loadPack(..., { gentle: true })`: one model per frame. | gone |
| Prebuild steps up to 230 ms between yields (field layout, the terrain build's tail, the crumb list; `fieldAt` scanned ~300 fields per vertex). | Everything sliced; `fieldAt` uses a 64 m grid. | no step over 16 ms |
| The swap: drawing the whole new world on its first frame froze for 1.2 s (first-sight shader builds). Precompiling it (canvas or scene-pass target) froze for 1–5 s instead. | The region's meshes reveal five per frame under the dust; finish and the grass mask in separate frames. | worst frame ~200 ms, reveal frames 65–90 ms for ~0.7 s |
| The breakout dust was fill-rate bound (dozens of 30–40 m sprites). | Fewer, smaller puffs. | — |

## Phase 3 (the planet) — WP-D measurements

Method: the Browser pane is *hidden* during agent runs and throttles `requestAnimationFrame` to 1 Hz, so the numbers below are not rAF timings. `window.__bench` (tools/bench-snippet.js) steps the game with `__tick(1/60)` and waits for the GPU
(`device.queue.onSubmittedWorkDone()` on WebGPU, a 1-pixel `readPixels` on WebGL) every 10 frames: ms per frame = CPU and GPU together, no vsync. Apple Silicon, seed 4242, hole set with `__planet.setR` and settled
for 120 ticks; pixel ratio 1 is the game's own cap (`look.js`), pixel ratio 2 is the iPad / retina stress case.

| ms / frame (pr 1 / pr 2) | T1 40 km | T2 150 km | T3 450 km | T4 1200 km |
|---|---|---|---|---|
| WebGPU high | 8.1 / 26.1 | 5.5 / 18.9 | 4.8 / 15.9 | 5.2 / 14.5 |
| WebGPU `?q=low` | 6.5 / 21.0 | 4.7 / 16.3 | 4.0 / 13.9 | 3.9 / 11.7 |
| `?webgl` high | 5.5 / 19.6 | 5.7 / 19.8 | 5.3 / 18.0 | 5.2 / 15.3 |
| `?webgl&q=low` | 7.2 / 23.1 | 5.5 / 18.5 | 4.7 / 15.5 | 4.0 / 12.0 |

- **Budgets (§6.7):** draws 34-46 (budget 75 / 60), triangles 0.25-0.28 M high and 0.09-0.10 M low (budget 1.0 M / 0.45 M), CPU game step 0.6-0.9 ms per frame in `__tick` (budget 4 ms). Everything is far inside; the game is fill-bound.
- **Pixel ratio 1: 120+ fps equivalent at every tier, every backend.** Pixel ratio 2 is 38-69 fps (T1 is the heaviest: 26 ms on WebGPU high). The game caps its pixel ratio at 1, so this only matters for a device that forces a higher one; the dynamic-resolution watchdog (`post.watch`) covers it.
- **Cost of the new mid-scale terrain (WP-D):** at pixel ratio 3, T1: 42.6 ms (`?off=mid`) vs 53.9 ms: +27% of a fill-bound frame, 6.1 vs 8.2 ms at pixel ratio 1. The noise is hill octaves (3 evaluations of 4 octaves for the shading gradient) and the drainage. `?q=low` keeps two octaves and the main river only. It is gated by pixel size, so it costs nothing where a pixel outgrows it (the rivers are skipped by an `If` above 2.6 km a pixel).
- **D2 (T1 fill cost), not done, with the reason:** the dead texture fetches at T1 (`fields` A/B, `urban`, scan B: 4 of 11) priced at about 5% (`?off=fields,urban,pbr`: 24.9 vs 26.1 ms at pixel ratio 2; run-to-run noise on this pane is the same size). A no-close material variant would add a shader compile and a swap for that. Left alone.
- **Allocations (D4):** the game step allocates ~5 KB per frame (`__headless` ticks, coarse `performance.memory`), a render frame ~19 KB: no sawtooth worth chasing. The D4 rewrites were not done.
- **Texture memory:** surf 6 MB + night 3 MB + bite 6 MB + trail 0.25 MB + the baked ground (fields 4 MB, canopy / urban / relief 1 MB each, with mips ~9 MB) ~ 25 MB; `renderer.info.memory.textures` = 61-62.
- **Tier-up and first-frame hitches (`__tick` time, 40 frames after each `setR`):** the worst frame at 20 -> 45 -> 70 -> 110 km is 17-18 ms (the patch rebuilds are sliced), and at 160 / 300 / 450 / 800 / 1200 / 2000 km 2-6 ms. The one hitch is the **first frame drawn after load: ~330-350 ms** (the first `post.render` of the patch material in a page whose pane was hidden); it sits under the loading line in a visible page but should be re-checked with a visible `__perf()`.
- **Initial patch build and tier feedback:** the first `patchGen()` now yields in 3 ms slices during both the Phase 2 prebuild and direct `?planet` startup; the cap-mode handoff abandons any unfinished patch generator because that patch is no longer visible. Planet tier-up and threat slow-mo now share an eased elapsed wall-time timer, using the uncapped render delta even though simulation steps are capped at 50 ms. Tier-up feedback is 0.15 s hitstop plus a 0.4× beat eased over 0.5 s; timings and frame cost have not yet been re-measured after this change.
- **Finale at `?q=low`:** `Finale.prepare` already builds fewer shards (30, icosphere level 5) and streaks on the low tier; the lens runs in the post pass (closed form, only within ~9 shadow radii). Not re-measured visibly.

### Audio level probe (`window.__sfxProbe(scenario, secs)`)

An `OfflineAudioContext` renders the heaviest moments through the same graph. Peak / RMS in dBFS at the output:

| Scenario | Peak | RMS | Same without the compressor / clip |
|---|---|---|---|
| nuke + hit + grind + rumble + klaxon + tear, bed on at T3 DEFCON 1 | -10.5 | -21.4 | -9.7 / -22.8 |
| the finale's fall (every lane busy, rupture, hits, last mouthful) | -3.4 | -11.6 | **+0.8** / -12.6 |
| everything at once (finale + cracker + Aegis + level-up) | -3.1 | -11.5 | -1.6 / -12.5 |

Without the limiter the finale clipped (+0.8 dBFS); the finale's own bus also bypassed the master gain (it was 1.0, the rest 0.35): it is now 0.4. Chrome's compressor adds make-up gain (+9 dB on the nuke scene); a 0.6 trim after it brings the loudness back to the old mix. The output stage is
`master (duck) -> tier lowpass -> bus (mute) -> compressor -> trim -> tanh soft clip`, so it is bounded to +-1 by construction.

## Measuring on the target machine

- `?fps`: frame rate, CPU split (game logic / render submission), GPU time, draws, triangles, tier, dynamic-resolution steps.
- `?nowatch`: turns off the automatic quality fallback, so the numbers you see are for the tier you picked.
- `?q=high|medium|low`: pick the tier.
- `?noao`, `?noshafts`, `?nopost`, `?off=cav,dom,...`: switch single features off to find the cost.

If the overlay's GPU time is close to the frame time, the GPU is the limit: try `?q=medium` and `?noao` to see
which feature costs most. If CPU time is close, it's the game logic or draw submission: compare the two CPU numbers.

## Sources

- [100 Three.js tips that actually improve performance](https://www.utsubo.com/blog/threejs-best-practices-100-tips)
- [Building efficient three.js scenes (Codrops)](https://tympanus.net/codrops/2025/02/11/building-efficient-three-js-scenes-optimize-performance-while-maintaining-quality/)
- [Optimizing three.js: draw calls, instancing and batching](https://bersus.io/insights/creative-dev/threejs-optimizing-instancing-and-batching/)
- [Draw calls: the silent killer (Three.js Roadmap)](https://threejsroadmap.com/blog/draw-calls-the-silent-killer)
- [When is LOD actually beneficial in three.js? (forum)](https://discourse.threejs.org/t/when-is-it-actually-beneficial-to-use-lod-in-three-js-for-performance/87697)
- [Occlusion culling discussion (forum)](https://discourse.threejs.org/t/performance-issues-occlusion-culling/63511)
- [Per-instance frustum culling on InstancedMesh (forum)](https://discourse.threejs.org/t/ideas-on-performing-fast-per-instance-frustum-culling-on-instancedmesh/85156)
- [ComputeBatchCulling: GPU culling with WebGPU](https://www.threejs-blocks.com/docs/ComputeBatchCulling)
- [Shadow map `autoUpdate` / caching (forum)](https://discourse.threejs.org/t/renderer-shadowmap-autoupdate-false/50401)
- [Three.js performance guide (gist)](https://gist.github.com/iErcann/2a9dfa51ed9fc44854375796c8c24d92)

### Island pass (see-through, detail reach, cracks, rivals, minimap, rubble, capsules)

Visible window, Apple Silicon, Chrome, high tier, 1627×1071 at 1.5x:

| Scene | WebGPU | WebGL2 fallback |
|---|---|---|
| Town, start and 12 m | 60 fps (vsync), worst 18–19 ms, CPU ~5 ms, 130–165 draws | 60 fps, worst 18 ms, GPU ~13 ms |
| Island, 20–25 m | 60 fps, worst 18 ms, ~100 draws, 0.7M tris | 60 fps, worst 18–19 ms, GPU ~20 ms |
| Capital, 45 m hole | 60 fps, worst 18 ms, ~120 draws, 1.85M tris | |

Loading: ~3–4 s to the menu on WebGPU, ~20 s on WebGL2 (shader compiles; the precompile wait is capped at 8 s so a
background tab can't stall it, since three's WebGL backend polls compiles with requestAnimationFrame).

### Frame-time analysis and the breakout stall (`?fps`)

The `?fps` overlay now records every frame:
- **Numbers:** now, 10 s average, 1% low, min and max fps, worst frame (10 s and since load).
- **Hitch counts:** frames over 33, 50 and 100 ms.
- **Graph:** a 10 s frame-time graph.
- **Hitch log:** every frame over 50 ms, with its JS time, render-submit time and what the game was doing (phase,
  breakout, region reveal).
- **API:** `__perf()` returns all of it, and `__perf(true)` resets it.
- **Hidden pages:** frames while the page is hidden are skipped, because the browser throttles them (a sleeping laptop
  screen counts as hidden).

Measure with `nowatch`, or the quality watchdog changes resolution under you. A/B the steady state only on a quiet
machine; the pane inside the desktop app varies by ±10 fps between identical runs. Stalls over ~150 ms are unambiguous.

**What the stats found (seed 4242, visible window):**
- **One shader program per instanced mesh.** Below the uniform-buffer limit three.js reads instance matrices from a
  uniform array whose block it names per mesh. The island then needed 862 vertex programs for 311 meshes. WebGL
  compiles each program on the main thread: about 650 ms, measured with a long-task observer, even through
  `compileAsync`. That caused a 4.6 s frame at the swap and 200–600 ms frames as the island revealed.
- **The fix:** `getUniformBufferLimit` returns 0 (`look.js`), so instance matrices are always vertex attributes and
  meshes share programs. The island went from 862 programs to 58. Steady state is unchanged: WebGL 59–60 fps with the
  worst frame about 20 ms; WebGPU 54–57 fps with the worst about 22 ms.
- **The precompile built the wrong variants.** It used `renderer.compileAsync(scene, camera)` on the canvas, but the
  game draws through the post pipeline's scene pass (its own target and MRT), so the first real draw compiled again.
  `post.precompile()` now compiles in the pass's context:
  - Loading on WebGL: one mesh per material and geometry layout (every program exists before play); each mesh's own
    ~25 ms node build happens as it comes into view.
  - Loading on WebGPU: on-screen only (queueing all 1,261 town meshes cost 8 s of load and a stuttery first minute).
  - At the breakout: the island's meshes, one per frame. three's own loop ran the builds back to back and dropped
    the cinematic to 10 fps. Instanced meshes at count 0 (culled traffic, crumbs) are included.
- **Culled instance buffers** upload only the drawn prefix (`upload()` in city.js).
- **The reveal** slows to one mesh per frame while frames run long.
- **WebGL loading** dropped from 20 s to about 4 s.

| Breakout (town, switch, island) | Before | After |
|---|---|---|
| WebGL: swap frame | 4.0–4.6 s | 1.3–1.4 s |
| WebGL: reveal | ~15 frames of 200–600 ms | 3–7 frames of 90–160 ms |
| WebGL: steady island | 59 fps | 60 fps, worst frame 20 ms |
| WebGPU: swap frame | ~300 ms | 340 ms |
| WebGPU: cinematic | smooth | smooth (a few 90–130 ms frames) |
| WebGPU: reveal | 7–10 frames of 100–140 ms | 6 frames of 80–145 ms |

**Still open:** the swap frame compiles about 7 programs that exist only once the switch happens (probably the new
systems: army units, rival holes, capsules), and shadow-pass shaders aren't covered by any precompile.

## Phase 3 loop 2: real-time play, visible window (PHASE3-REVIEW-2 P1-5)

Browser pane at 1085 x 714, devicePixelRatio 2, `document.visibilityState = visible`, rAF 58 Hz, WebGPU high, `?planet&seed=7&fps`, `__planet.setR(r)`, 2.5 s settle then `__perf()` over 8 s, nothing else on the GPU:

| tier (r) | avg fps | 1% low | worst frame | JS ms | submit ms |
|---|---|---|---|---|---|
| T1 (40 km) | 52.3 | 38.2 | 30 ms | 0.66 | 1.26 |
| T2 (150 km) | 47.5 | 41.2 | 54 ms | 0.88 | 1.15 |
| T3 (450 km) | 43.7 | 31.6 | 290 ms (one hitch, a patch build) | 1.46 | 2.30 |
| T4 (1200 km) | 39.8 | 34.0 | 31 ms | 1.88 | 1.53 |

- The game is GPU-bound at this window and DPR 2 (JS 1-2 ms a frame): it holds 40-52 fps, not 60. Not reproducing the doc's 8.1 / 4.8 / 5.2 ms (pixel ratio 1).
- `__bench` (tools/bench-snippet.js) in the same visible window, with the game's own rAF loop still running (so it is inflated, about 2x): pixel ratio 1 gives 20.2 / 26.5 / 32.1 / 27.6 ms and pixel ratio 2 gives 68 / 85 / 108 / 96 ms for T1 / T2 / T3 / T4. T1 at pr 1 is over the 12 ms line in the review, so **D2 (the no-close terrain variant) is still open**: not done in this loop; do it before a low-end target.
- Not measured: `?off=mid` at T1, WebGL fps, a 25-minute continuous run. The sweeps' time stays headless.

## Phase 3: weak GPUs (this branch)

The loop-2 table above is an Apple GPU at device pixel ratio 2. It is not a number from this machine. Startup pixel ratio is `min(devicePixelRatio, Q.dpr, 1)` (`src/look.js`), so a fresh page is 1× unless `?pr=` is set. The watchdog may then climb toward `min(devicePixelRatio, Q.dpr)`. On the high tier that ceiling is 2, which is the case the loop-2 table measured. The climb now waits for five steady seconds at 58 fps and will not step back up to a ratio that just failed.

Desktops used to start on high with no look at the GPU. Low still ran ambient occlusion, bloom, SMAA and grain. This branch reads the WebGL renderer string once: SwiftShader and the other software rasterizers, and phones, start on low; integrated GPUs and a page opened with `?webgl` and no `?q=` start on medium. `?q=` still wins. Safari's measured settings are unchanged.

### Town, SwiftShader, WebGL2

Headless Chrome, ANGLE SwiftShader, 1280×720, `devicePixelRatio` 1, `?webgl&nothumbs&nowatch&seed=3&fps`. Click play, 5 s settle, median of the next animation frames. Draw calls and triangles are `renderer.info` on the last of those frames. Low and medium redraw the shadow map every second frame, so that count can be the frame without the shadow pass. These are software-raster milliseconds, not a frame rate on a real GPU. `tools/perf.mjs` is the same play-and-read path; its Playwright import is hardcoded to a path this machine does not have, so the run used that tool's steps with Playwright installed beside it.

| | quality log | post | median frame | draws | tris |
|---|---|---|---|---|---|
| main, no `?q=` | `quality: high` | AO 12 samples, bloom, SMAA, grain, shadow every frame | 2926 ms (1217–2973) | 130 | 780k |
| this branch, no `?q=` | `quality: low (software renderer)` | no AO, no bloom, FXAA, no grain, shadow every 2nd frame | 1334 ms (1260–1376) | 74 | 400k |
| this branch, `?q=medium` | `quality: medium (software renderer)` | AO 6 samples at 0.25×, no bloom, FXAA, no grain | 1484 ms (200–1519) | 58 | 386k |
| this branch, `?q=high` | `quality: high (software renderer)` | AO 8 samples at 0.35×, bloom, SMAA, grain | 2912 ms (26–3047) | 130 | 783k |

The hole was 0.45 m in every run, and the renderer pixel ratio stayed 1. Forcing high on this branch matches main: the shadow map is 2048 instead of 4096 and AO takes 8 samples instead of 12, and that did not move a SwiftShader town frame. The gain on this GPU is not starting on high. Low is about half the frame time and about half the triangles of the old default.

### Planet viewer, same GPU

`?planet=view&webgl&nowatch&still&seed=7&cam=20,-30,1.06` (camera at 1.06 planet radii). Median of 6–8 frames after the bake:

| | median frame |
|---|---|
| main, `?q=high` | 31459 ms (7–31602) |
| this branch, `?q=high` | 31010 ms (5–31828) |
| this branch, no `?q=` (low) | 30108 ms (28727–60407) |

Within the noise of a 30 s software frame. The high-tier shader cuts (one fewer hill octave, the cubic wound only on the contour, fewer atmosphere samples) do not show up here. The patch material, which is the one with the close-ground texture branches, was compiled on this branch at high and at low by showing the hidden patch for two frames: no page error, `gl.getError()` 0.

### Ground-patch CPU (Node, not a frame)

Seed 7, a land anchor, the high-tier 129² grid, unsliced. One height pass is 23–30 ms here, and the slowest row is under 1 ms, so the ~290 ms T3 hitch in the loop-2 table is not this loop on this machine. The build still yields every two height rows (it was six) so one `next()` stays short on a slower CPU. Shadow rays:

| r | spacing | height | 20 rays (previous) | this branch |
|---|---|---|---|---|
| 40 km | 5.1 km | 30.2 ms | 12.3 ms | 12.8 ms (8 rays; the march exits early, so the total barely moves) |
| 100 km | 12.7 km | 23.2 ms | 6.0 ms | 0.7 ms (rays skipped; curvature occlusion stays) |
| 140 km | 17.8 km | 26.0 ms | 1.2 ms | 0.1 ms |

`docs/wip-loop3-perf.patch` lowered `T3.rodK` from 18 to 14. That is threat damage, not a frame-time fix, and it was not applied. The patch's pixel-ratio hysteresis was.

## WebGPU frame comparison

Use production previews of the two builds on separate ports. Run the following from the project root with Chrome and Playwright installed.

```sh
BASE_PORT=5193 PORT=5192 PHASES=1,2,3,4 node tools/city-frame-time.mjs '.shots/phase-{phase}.png'
PORT=5192 PHASES=2 PROFILE=1 node tools/city-frame-time.mjs
```

The runner uses seed 7, noon, a 1280 × 720 viewport and a fixed 1.5× pixel ratio. Phase 2 places a 14 m hole beside a populated village. The runner pauses normal animation and advances the simulation one tick at a time. Each build warms up for 25 frames. Six batches of 20 measured frames alternate between builds, reversing order each time. The camera and simulation can advance slightly differently during startup.

The elapsed time includes simulation, submission and waiting for the WebGPU queue to finish. Live rendering overlaps CPU and GPU work, so use the in-game `?fps` overlay for live frame rates. Compare the median and 90th percentile alongside the mean and geometry counters. Close unrelated GPU-heavy applications before drawing conclusions.

Omit `BASE_PORT` for a single build. `PROFILE=1` then includes CPU samples and the largest visible mesh groups. `PR` sets the candidate's pixel ratio only. For example, `PR=1.215` tests the island ceiling on an automatic high-tier display whose starting maximum is 1.5×. Always label comparisons made at different scales.

The runner checks for GPU validation errors, camera distortion and accidental offscreen rendering. On Three.js r187, recheck startup and resize after changing warm-up. A scene pass left bound as the output target can produce normal draw counts with an empty canvas.
