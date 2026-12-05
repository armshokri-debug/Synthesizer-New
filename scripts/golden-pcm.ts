// Golden-PCM fixture runner: renders one versioned performance through every
// worklet processor twice — the current source and a pinned architecture
// checkpoint — and compares the samples with the fixture's tolerance.
//
// It is the worklet counterpart of scripts/audio-dsp-parity.ts, which covers
// the portable classes. Both need full history (`fetch-depth: 0`), because the
// reference is read from git.
//
//   bun scripts/golden-pcm.ts                 # every engine in the fixture
//   GOLDEN_ENGINES=analog bun scripts/golden-pcm.ts
//
// The fixture is never edited to make this pass: a mismatch is a DSP change
// or a broken contract, and it is reported, not absorbed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

const REFERENCE = process.env.GOLDEN_REFERENCE ?? "be0b0716bd59dbf18980acafb75d09b0af1ad0e2";
const FIXTURE = process.env.GOLDEN_FIXTURE ?? "diagnostics/golden-pcm/v1/worklet-script.json";

interface Message {
  t: string;
  id?: number;
  midi?: number;
  vel?: number;
  cents?: number;
  glide?: number;
  atFrames?: number;
  v?: number;
}
interface Step {
  block: number;
  messages: Message[];
}
interface Fixture {
  version: string;
  blocks: number;
  framesPerBlock: number;
  tolerance: number;
  engines: string[];
  rates: number[];
  script: Step[];
}

const fixture: Fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));

// The worklet files read these as globals, so the harness provides them
// before the module is evaluated and keeps the registered constructor.
const registry = new Map<string, new () => any>();
(globalThis as any).registerProcessor = (name: string, ctor: new () => any) => {
  registry.set(name, ctor);
};
(globalThis as any).AudioWorkletProcessor = class {
  port = { onmessage: null as ((event: { data: unknown }) => void) | null, postMessage: () => {} };
};
(globalThis as any).currentTime = 0;
(globalThis as any).currentFrame = 0;

function digest(left: Float32Array[], right: Float32Array[]): string {
  let hash = 2166136261;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of [left, right]) {
    for (const block of channel) {
      for (const sample of block) {
        view.setFloat32(0, sample, true);
        for (let byte = 0; byte < 4; byte++) {
          hash ^= view.getUint8(byte);
          hash = Math.imul(hash, 16777619) >>> 0;
        }
      }
    }
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Import one processor module and return the constructor it registered. The
 * registry is cleared first: both files register under the same processor
 * name, and comparing the current source with itself would prove nothing.
 */
async function loadProcessor(path: string): Promise<new () => any> {
  registry.clear();
  await import("../" + path);
  const constructors = [...registry.values()];
  assert(constructors.length === 1, path + " registered " + constructors.length + " processors");
  return constructors[0];
}

function render(ctor: new () => any, rate: number): {
  left: Float32Array[];
  right: Float32Array[];
  peak: number;
} {
  (globalThis as any).sampleRate = rate;
  const processor = new ctor();
  const left: Float32Array[] = [];
  const right: Float32Array[] = [];
  let peak = 0;
  for (let block = 0; block < fixture.blocks; block++) {
    for (const step of fixture.script) {
      if (step.block !== block) continue;
      for (const message of step.messages) {
        const data: Record<string, unknown> = { ...message };
        if (message.atFrames !== undefined) data.at = message.atFrames / rate;
        processor.port.onmessage({ data });
      }
    }
    const output = [new Float32Array(fixture.framesPerBlock), new Float32Array(fixture.framesPerBlock)];
    processor.process([], [output]);
    left.push(output[0]);
    right.push(output[1]);
    for (const sample of [...output[0], ...output[1]]) {
      assert(Number.isFinite(sample), "non-finite sample in " + fixture.version);
      peak = Math.max(peak, Math.abs(sample));
    }
  }
  return { left, right, peak };
}

const engines = process.env.GOLDEN_ENGINES
  ? process.env.GOLDEN_ENGINES.split(",").map((name) => name.trim()).filter(Boolean)
  : fixture.engines;

for (const engine of engines) {
  const path = `src/engine/worklet/${engine}-processor.ts`;
  const temporary = `src/engine/worklet/.${engine}-golden-reference.ts`;
  writeFileSync(temporary, execFileSync("git", ["show", `${REFERENCE}:${path}`], { encoding: "utf8" }), {
    flag: "wx"
  });
  try {
    // Both files resolve their relative imports from the same directory, so
    // the pinned reference is evaluated exactly as the current source is.
    const reference = await loadProcessor(temporary);
    const current = await loadProcessor(path);
    for (const rate of fixture.rates) {
      const a = render(reference, rate);
      const b = render(current, rate);
      let maximum = 0;
      let rms = 0;
      let count = 0;
      let worst = "";
      for (let channel = 0; channel < 2; channel++) {
        const left = channel === 0 ? a.left : a.right;
        const right = channel === 0 ? b.left : b.right;
        for (let block = 0; block < left.length; block++) {
          for (let i = 0; i < left[block].length; i++) {
            const difference = Math.abs(left[block][i] - right[block][i]);
            if (difference > maximum) {
              maximum = difference;
              worst = `block ${block} sample ${i} channel ${channel}`;
            }
            rms += difference * difference;
            count++;
            if (fixture.tolerance === 0) {
              assert(
                Object.is(left[block][i], right[block][i]),
                `${engine} PCM mismatch at ${rate} Hz, ${worst}: ${left[block][i]} vs ${right[block][i]}`
              );
            } else {
              assert(
                difference <= fixture.tolerance,
                `${engine} PCM error ${difference} above ${fixture.tolerance} at ${rate} Hz, ${worst}`
              );
            }
          }
        }
      }
      assert(b.peak > 0.001, `${engine} rendered silence at ${rate} Hz`);
      console.log(
        `PASS ${engine} ${rate} Hz ${fixture.version}: peak ${b.peak.toFixed(6)}, ` +
          `pcm ${digest(b.left, b.right)}, reference ${digest(a.left, a.right)}, ` +
          `max error ${maximum.toExponential(3)}, rms ${Math.sqrt(rms / Math.max(1, count)).toExponential(3)}` +
          (worst ? `, ${worst}` : "")
      );
    }
  } finally {
    unlinkSync(temporary);
  }
}
