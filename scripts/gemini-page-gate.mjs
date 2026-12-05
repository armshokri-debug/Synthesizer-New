// Gemini-style page gate: the built preview, its qualified resources and the
// Studio boot, measured in the runner's own Chrome.
//
//   SY1_CHROME_BIN=/path/to/chrome node scripts/gemini-page-gate.mjs http://127.0.0.1:4178/
//
// A runner has no audio output, so this gate does not measure realtime PCM and
// never claims to: it asserts what the page and the resources can prove, and
// reports whether the engine's PCM was measurable at all. Realtime audio on a
// device stays an item of its own (docs/MOWJ-PHYSICAL-ACCEPTANCE.md).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)(process.env.PW_ROOT);
const base = new URL(process.argv[2] ?? 'http://127.0.0.1:4178/');
const expectedCommit = process.env.GITHUB_SHA ?? readFileSync('dist/source-commit.txt', 'utf8').trim();

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.SY1_CHROME_BIN,
  args: ['--autoplay-policy=no-user-gesture-required']
});
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // The qualified resources: the app fetches these exact bytes.
  const wasm = await context.request.get(new URL('shared-studio/studio.wasm', base).href);
  assert(wasm.ok(), 'the wasm module is not served');
  assert.deepEqual([...(await wasm.body()).subarray(0, 4)], [0, 97, 115, 109], 'the wasm module has no wasm header');
  const commit = await context.request.get(new URL('source-commit.txt', base).href);
  assert(commit.ok(), 'the build is not stamped');
  assert.equal((await commit.text()).trim(), expectedCommit, 'the served build is another commit');

  await page.addInitScript(() => {
    window.gateContexts = [];
    const Original = window.AudioContext || window.webkitAudioContext;
    if (Original) {
      const observed = new Proxy(Original, {
        construct(target, args, newTarget) {
          const instance = Reflect.construct(target, args, newTarget);
          window.gateContexts.push(instance);
          return instance;
        }
      });
      if (window.AudioContext) window.AudioContext = observed;
      else window.webkitAudioContext = observed;
    }
  });
  await page.goto(new URL('?studio=1', base).href);
  await page.waitForFunction(() => !!window.SY1_STUDIO);
  const boot = await page.evaluate(async () => {
    await SY1_STUDIO.ready;
    SY1_STUDIO.open();
    const engine = SY1_STUDIO.engine;
    const project = engine.exportProject();
    await engine.loadProject({ ...project, bars: 8 });
    engine.setLoopEnabled(false);
    engine.seekToTick(0);
    return {
      contexts: window.gateContexts.map((c) => ({ state: c.state, rate: c.sampleRate })),
      tracks: engine.getTracks().length,
      playing: engine.isPlaying()
    };
  });
  assert.deepEqual(errors, [], 'the page raised an error');
  assert.equal(boot.contexts.length, 1, 'the studio opened more than one AudioContext');
  assert.equal(boot.tracks, 4, 'the default project does not have four tracks');
  assert.equal(boot.playing, false, 'the studio started playing on boot');

  // Play through a trusted tap; the engine's PCM is recorded, never asserted
  // here, because this runner has no audio output.
  let measured = 'unavailable';
  try {
    await page.locator('#st-play-btn:visible').first().tap({ timeout: 5000 });
    await page.waitForFunction(
      () => {
        const engine = SY1_STUDIO.engine;
        return engine.isPlaying() && engine.getSharedAudioDiagnostics()?.outputPeak > 0;
      },
      {},
      { timeout: 12000 }
    );
    measured = await page.evaluate(() => {
      const audio = SY1_STUDIO.engine.getSharedAudioDiagnostics();
      return `peak ${Number(audio.outputPeak).toFixed(6)}`;
    });
    await page.evaluate(() => SY1_STUDIO.engine.stop());
  } catch (error) {
    measured = `unavailable in this environment (${String(error).split('\n')[0]})`;
  }
  console.log(
    `PASS preview ${base.href}: qualified wasm, commit ${expectedCommit.slice(0, 7)}, studio booted with ` +
      `${boot.contexts.length} context at ${boot.contexts[0].rate} Hz and ${boot.tracks} tracks; ` +
      `realtime PCM ${measured}`
  );
} finally {
  await browser.close();
}
