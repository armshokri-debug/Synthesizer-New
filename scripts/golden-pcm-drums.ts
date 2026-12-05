// Drum golden-PCM runner: renders one versioned drum performance through the
// drum engines twice — the current source and the pinned architecture
// checkpoint — and compares the samples with the fixture's tolerance.
//
// The drum engines have no worklet processor: every hit is built from Web Audio
// nodes (src/engine/drums.ts, src/engine/drum-models.ts). So instead of an
// AudioWorkletNode this runner builds the scene into scripts/lib/offline-web-audio.ts,
// a deterministic node graph, and renders it sample by sample. Both revisions go
// through that one model, so the comparison covers the graph and its parameters;
// it does not claim a browser's samples (that belongs to a browser gate).
//
//   bun scripts/golden-pcm-drums.ts
//   DRUM_ENGINES=glue-drum bun scripts/golden-pcm-drums.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

import { OfflineRenderer, seedRandom } from "./lib/offline-web-audio";

// The engines take their offline path inside this class: no warm-up shift and
// no cleanup timers, exactly as a browser's OfflineAudioContext would render.
(globalThis as any).OfflineAudioContext = OfflineRenderer;

const REFERENCE = process.env.DRUM_REFERENCE ?? "be0b0716bd59dbf18980acafb75d09b0af1ad0e2";
const FIXTURE = process.env.DRUM_FIXTURE ?? "diagnostics/golden-pcm/v1/drum-script.json";

interface Hit {
  block: number;
  atFrames?: number;
  voice: string;
  vel: number;
}
interface Engine {
  id: string;
  kitModel: string;
  drumGlue: number;
}
interface DrumFixture {
  version: string;
  blocks: number;
  framesPerBlock: number;
  tolerance: number;
  engines: Engine[];
  rates: number[];
  patch: Record<string, unknown>;
  hits: Hit[];
}

const fixture: DrumFixture = JSON.parse(readFileSync(FIXTURE, "utf8"));

interface DrumEngines {
  createTrackDrumBus(ctx: any, main: any, glue: number): any;
  triggerTrackDrum(options: any): void;
}

function digest(left: Float32Array, right: Float32Array): string {
  let hash = 2166136261;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of [left, right]) {
    for (let i = 0; i < channel.length; i++) {
      view.setFloat32(0, channel[i], true);
      for (let byte = 0; byte < 4; byte++) {
        hash ^= view.getUint8(byte);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
    }
  }
  return hash.toString(16).padStart(8, "0");
}

/** Build the fixture's scene into a fresh graph and render it at one rate. */
function render(engines: DrumEngines, engine: Engine, rate: number): {
  captures: { left: Float32Array; right: Float32Array }[];
  peaks: number[];
} {
  // The shared noise buffer is filled with random samples: seed the sequence so
  // one run's bytes are the same bytes in every run.
  seedRandom(0x5a17);
  const frames = fixture.blocks * fixture.framesPerBlock;
  const renderer = new OfflineRenderer(rate, frames);
  const ctx = renderer as any;
  // Two measure points: the kit's dry bus, and the per-slot sends into delay
  // and reverb (what each slot hands the effects, measured before them).
  const main = ctx.createGain();
  main.connect(renderer.sink);
  const send = renderer.createTap();
  const dest = { main, send };
  const patch = { ...fixture.patch, kitModel: engine.kitModel, drumGlue: engine.drumGlue };
  const drumBus = engines.createTrackDrumBus(ctx, main, engine.drumGlue);
  const openHatRef = { node: null as any };
  for (const hit of fixture.hits) {
    const at = (hit.block * fixture.framesPerBlock + (hit.atFrames ?? 0)) / rate;
    engines.triggerTrackDrum({
      ctx,
      dest,
      drumBus,
      patch,
      fallbackModel: engine.kitModel,
      openHatRef,
      voice: hit.voice,
      vel: hit.vel,
      at,
      deterministic: true
    });
  }
  const captures = renderer.render();
  // Every measure point must carry sound: a path that was never connected (a
  // gain left at zero, an edge missing) would compare silence with silence.
  const peaks = captures.map((capture, index) => {
    let peak = 0;
    for (const sample of [...capture.left, ...capture.right]) {
      assert(Number.isFinite(sample), "non-finite sample in " + fixture.version);
      peak = Math.max(peak, Math.abs(sample));
    }
    const name = index === 0 ? "dry" : "send";
    assert(peak > 0.001, `${engine.id} measured silence on the ${name} path at ${rate} Hz`);
    return peak;
  });
  return { captures, peaks };
}

async function loadEngines(path: string): Promise<DrumEngines> {
  return (await import("../" + path)) as DrumEngines;
}

const engines = process.env.DRUM_ENGINES
  ? fixture.engines.filter((engine) => process.env.DRUM_ENGINES!.split(",").map((id) => id.trim()).includes(engine.id))
  : fixture.engines;

// Two engines that differ only in their glue must not render the same dry bus:
// if they do, the glue is not reaching the comparison at all.
const dryBus = new Map<number, { glue: number; id: string; digest: string }[]>();

const path = "src/engine/drums.ts";
const models = "src/engine/drum-models.ts";
const temporary = "src/engine/.drums-golden-reference.ts";
const modelsTemporary = "src/engine/.drum-models-golden-reference.ts";

// The pinned sources are read from git, and the pinned drum engine's import of
// the sound models is pointed at the pinned models, so a change in either file
// is part of the comparison rather than hiding behind the current one.
const pinnedDrums = execFileSync("git", ["show", `${REFERENCE}:${path}`], { encoding: "utf8" });
assert(
  pinnedDrums.includes('from "./drum-models"'),
  "the pinned drum engine no longer imports ./drum-models; point the reference at the sound models it uses"
);
writeFileSync(temporary, pinnedDrums.replace('from "./drum-models"', 'from "./.drum-models-golden-reference"'), { flag: "wx" });
writeFileSync(modelsTemporary, execFileSync("git", ["show", `${REFERENCE}:${models}`], { encoding: "utf8" }), { flag: "wx" });
try {
  // Both files resolve their relative imports from the same directory, so the
  // pinned reference is evaluated exactly as the current source is.
  const reference = await loadEngines(temporary);
  const current = await loadEngines(path);
  for (const engine of engines) {
    for (const rate of fixture.rates) {
      const a = render(reference, engine, rate);
      const b = render(current, engine, rate);
      assert.equal(b.captures.length, a.captures.length, `${engine.id} built another measure point at ${rate} Hz`);
      let maximum = 0;
      let rms = 0;
      let count = 0;
      let worst = "";
      for (let tap = 0; tap < a.captures.length; tap++) {
        const name = tap === 0 ? "dry" : "send";
        for (const [left, right] of [
          [a.captures[tap].left, b.captures[tap].left],
          [a.captures[tap].right, b.captures[tap].right]
        ] as const) {
          for (let i = 0; i < left.length; i++) {
            const difference = Math.abs(left[i] - right[i]);
            if (difference > maximum) {
              maximum = difference;
              worst = `${name} sample ${i}`;
            }
            rms += difference * difference;
            count++;
            if (fixture.tolerance === 0) {
              assert(
                Object.is(left[i], right[i]),
                `${engine.id} PCM mismatch at ${rate} Hz, ${worst}: ${left[i]} vs ${right[i]}`
              );
            } else {
              assert(
                difference <= fixture.tolerance,
                `${engine.id} PCM error ${difference} above ${fixture.tolerance} at ${rate} Hz, ${worst}`
              );
            }
          }
        }
      }
      assert(b.peaks[0] > 0.001, `${engine.id} rendered silence on the dry path at ${rate} Hz`);
      const bus = dryBus.get(rate) || [];
      bus.push({ glue: engine.drumGlue, id: engine.id, digest: digest(b.captures[0].left, b.captures[0].right) });
      dryBus.set(rate, bus);
      console.log(
        `PASS ${engine.id} ${rate} Hz ${fixture.version}: peak ${b.peaks.map((peak) => peak.toFixed(6)).join("/")}, ` +
          `pcm ${b.captures.map((capture) => digest(capture.left, capture.right)).join("/")}, ` +
          `reference ${a.captures.map((capture) => digest(capture.left, capture.right)).join("/")}, ` +
          `max error ${maximum.toExponential(3)}, rms ${Math.sqrt(rms / Math.max(1, count)).toExponential(3)}` +
          (worst ? `, ${worst}` : "")
      );
    }
  }
  for (const [rate, list] of dryBus) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (Math.abs(list[i].glue - list[j].glue) < 1e-6) continue;
        assert(
          list[i].digest !== list[j].digest,
          `${list[i].id} and ${list[j].id} render the same dry bus at ${rate} Hz: the glue is not part of the comparison`
        );
      }
    }
  }
  console.log(
    `PASS drum engines ${engines.length}, ${fixture.hits.length} hits, ` +
      `${fixture.blocks * fixture.framesPerBlock} frames at ${fixture.rates.join("/")} Hz: ` +
      "rendered through scripts/lib/offline-web-audio.ts, a deterministic node-graph model (not a browser)"
  );
} finally {
  for (const file of [temporary, modelsTemporary]) {
    try {
      unlinkSync(file);
    } catch (e) {}
  }
}
