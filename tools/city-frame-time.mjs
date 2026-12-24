// PHASES=2,3,4 PORT=4173 node tools/city-frame-time.mjs 'preview-{phase}.png'
// BASE_PORT adds a second build at 1.5x for paired tests. PR overrides the candidate scale.
// Measures simulation + submission + GPU completion, serialized to remove
// display refresh limits. This is a frame cost test, not a live FPS estimate.
import { chromium, channel } from './browser.mjs';

const browser = await chromium.launch({ headless: true, channel, args: ['--ignore-gpu-blocklist'] });
try {
  for (const phase of (process.env.PHASES || '1').split(',').map(Number)) {
    const runs = [];
    const ports = [process.env.BASE_PORT, process.env.PORT || '4173'].filter(Boolean);
    for (const port of ports) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("console", m => { if (/GPUValidationError|GPUDeviceLost|shader compilation failed/i.test(m.text())) errors.push(m.text()); });
      const url = new URL('http://localhost:' + port);
      url.search = 'nothumbs&seed=7&time=noon&nowatch&pr=' + (port === process.env.BASE_PORT ? 1.5 : process.env.PR || 1.5) + '&' + ['', '', 'region&bot', 'planet', 'space'][phase];
      await page.goto(url.href);
      if (phase <= 2) {
        await page.waitForSelector('#menu:not([hidden])', { timeout: 180000 });
        await page.evaluate(() => document.getElementById('play').click());
      }
      await page.waitForFunction(n => {
        const state = window.__game?.().state;
        return state?.phase === n && state.playing && !state.breaking;
      }, phase, { timeout: 180000 });
      await page.waitForTimeout(phase === 1 ? 15000 : 1200);
      if (phase === 2) await page.evaluate(() => {
        // Always profile a populated village, beyond the empty breakout town.
        const { city, hole } = window.__game();
        const q = city.settlements.find(s => s.kind === 'village');
        window.__pause = true;
        window.__bot = () => [0, 0];
        city.reveal = city.meshes.length;
        hole.area = Math.PI * 14 ** 2;
        hole.x = q.x + q.r * 0.9;
        hole.z = q.z;
        hole.sx = hole.sz = 0;
        window.__tick(1/30, 35);
      });
      const profiler = ports.length === 1 && process.env.PROFILE && await page.context().newCDPSession(page);
      if (profiler) {
        await profiler.send('Profiler.enable');
        await profiler.send('Profiler.setSamplingInterval', { interval: 200 });
        await profiler.send('Profiler.start');
      }
      if (process.argv[2] && port !== process.env.BASE_PORT) await page.screenshot({ path: process.argv[2].replace('{phase}', String(phase)) });
      if (profiler) console.table(await page.evaluate(() => {
        const { scene, camera, THREE } = window.__game();
        const frustum = new THREE.Frustum().setFromProjectionMatrix(
          new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem);
        const rows = [];
        scene.traverseVisible(m => {
          if (!m.isMesh || !m.layers.test(camera.layers) || (m.frustumCulled && !frustum.intersectsObject(m))) return;
          const count = m.isInstancedMesh ? m.count : 1;
          const triangles = count * (m.geometry.index ?? m.geometry.attributes.position).count / 3;
          rows.push({ model: m.userData.list?.[0]?.name ?? m.name, count, triangles });
        });
        return rows.sort((a,b) => b.triangles - a.triangles).slice(0, 12);
      }));
      await page.evaluate(() => { window.__pause = true; });
      runs.push({ page, errors, port, profiler, times: [], submit: [], triangles: 0, draws: 0 });
    }
    // Alternate batches so load changes affect both builds. Warm each pipeline once.
    for (let batch = 0; batch <= 6; batch++) {
      for (const run of batch % 2 ? runs : [...runs].reverse()) {
        const result = await run.page.evaluate(async count => {
          const { renderer, state } = window.__game();
          if (Math.abs(window.__game().camera.aspect - innerWidth / innerHeight) > 1e-5) throw new Error("Incorrect camera aspect ratio");
          if (renderer.getRenderTarget() !== null) throw new Error("Canvas output is still bound to an offscreen target");
          const queue = renderer.backend.device?.queue;
          if (!queue || !state.playing) throw new Error('Requires an active WebGPU game');
          window.__pause = true;
          const times = [], submit = [];
          let triangles = 0, draws = 0;
          for (let i = 0; i < count; i++) {
            await queue.onSubmittedWorkDone();
            renderer.info.reset();
            const start = performance.now();
            window.__tick();
            const cpu = performance.now() - start;
            const info = window.__info();
            await queue.onSubmittedWorkDone();
            submit.push(cpu);
            times.push(performance.now() - start);
            triangles += info.tris;
            draws += info.calls;
          }
          return { times, submit, triangles, draws, pixelRatio: renderer.getPixelRatio() };
        }, batch ? 20 : 25);
        if (!batch) continue;
        run.times.push(...result.times);
        run.submit.push(...result.submit);
        run.triangles += result.triangles;
        run.draws += result.draws;
        run.pixelRatio = result.pixelRatio;
      }
    }
    for (const {page, errors, profiler, port, times, submit, triangles, draws, pixelRatio} of runs) {
      times.sort((a, b) => a - b);
      const result = {
        phase, port, pixelRatio, samples: times.length, draws: draws / times.length,
        submitMs: submit.reduce((a,b) => a+b) / times.length,
        meanMs: times.reduce((a,b) => a+b) / times.length,
        medianMs: times[60], p90Ms: times[108], meanTriangles: triangles / times.length,
      };
      if (errors.length) throw new Error(errors.slice(0, 3).join("\n"));
      console.log(JSON.stringify(result));
      if (profiler) {
        const {profile} = await profiler.send('Profiler.stop');
        console.table(profile.nodes.sort((a, b) => b.hitCount - a.hitCount).slice(0, 16)
          .map(({callFrame: f, hitCount}) => ({ fn: f.functionName, location: f.url.split('/').pop() + ':' + (f.lineNumber + 1), hitCount })));
      }
      await page.close();
    }
  }
} finally {
  await browser.close();
}
