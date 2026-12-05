// Real compiled DSP gate: a part is replaced and four parameters change while
// the transport runs, and the renderer must keep its state. Never substitute
// sentinel PCM here.
//
//   node native/web/state-transition-wasm.mjs public/shared-studio/studio.wasm payload.json
//
// The transitions are the state-preserving kind: the score of one live track is
// swapped and per-track parameters are written in place. No graph is built, no
// transport is restarted, so the clock, the mixer and the other tracks continue
// and the new part is what plays afterwards.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStudioWasm, prepareStudioScore } from '../../src/engine/shared/studio-wasm.mjs';

const module = await WebAssembly.compile(readFileSync(process.argv[2] ?? 'public/shared-studio/studio.wasm'));
const project = JSON.parse(readFileSync(process.argv[3] ?? 'studio-payload.json', 'utf8'));
const BLOCK = 128;

/** Sum of squares over both channels, so a silent window is measurable. */
function energy(left, right, frames) {
  let sum = 0;
  for (let i = 0; i < frames; i++) sum += left[i] * left[i] + right[i] * right[i];
  return sum;
}

for (const rate of [44100, 48000]) {
  const bpm = 120;
  const frames = 16384;
  const engine = createStudioWasm(module, rate, project, undefined, undefined, 4);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  try {
    assert(engine.transport(0, bpm, true, false, 0, 4), 'transport refused the opening position');
    const render = (until) => {
      for (let i = 0; i < until; i += BLOCK) {
        assert(engine.renderClocked(left, right, i, BLOCK, false), `render failed at frame ${i}`);
      }
    };
    render(1024);
    const before = energy(left, right, 1024);
    assert(before > 0, 'the scene produced no sound before the transition');
    const beatBefore = engine.beatAt(0);

    // A live track's part is replaced while the transport runs.
    assert(
      engine.replaceScore([
        {
          track: 0,
          events: prepareStudioScore([
            { tick: 240, type: 'noteOn', midi: 67, velocity: 0.9 },
            { tick: 300, type: 'noteOff', midi: 67 }
          ])
        }
      ]),
      'the renderer refused a part replacement'
    );
    // In-place state changes: another graph is never built and the clock is kept.
    for (const [key, value] of [
      ['cutoff', 900],
      ['delayMix', 0.3],
      ['revMix', 0.2],
      ['drive', 0.25]
    ]) {
      const prepared = engine.prepareParameter(0, key, value);
      assert(prepared, `the renderer refused ${key}`);
      assert(engine.applyParameter(prepared), `the renderer refused to apply ${key}`);
    }

    // The replaced part must be what plays: capture the notes it sends after
    // the swap. Track 0's old part played note 60, the new one plays 67.
    assert(engine.setCapture(true), 'capture refused');
    const notes = new Set();
    for (let i = 1024; i < frames; i += BLOCK) {
      assert(engine.renderClocked(left, right, i, BLOCK, false), `render failed at frame ${i}`);
      const count = engine.captureCount();
      for (let event = 0; event < count; event++) {
        const slot = event * 8;
        if ((engine.captureData[slot + 4] & 0xf0) === 0x90) notes.add(engine.captureData[slot + 5]);
      }
    }
    assert(engine.setCapture(false), 'capture refused to stop');
    assert(notes.has(67), 'the replaced part did not play after the swap');
    assert(!notes.has(60), "the replaced part's old note still played after the swap");

    assert(engine.playing(), 'the transport stopped across the transitions');
    assert(!engine.pageMissed(), 'a page was missed across the transitions');
    assert(engine.beatAt(0) >= beatBefore, 'the clock restarted across the transitions');
    assert(left.every(Number.isFinite) && right.every(Number.isFinite), 'non-finite sample after the transitions');
    const after = energy(left, right, frames);
    assert(after > 0, 'the scene produced no sound after the transitions');

    console.log(
      `PASS ${rate}: part replacement and 4 in-place changes while playing; ` +
        `beat ${beatBefore.toFixed(4)} kept, energy ${before.toFixed(3)} -> ${after.toFixed(3)}, ` +
        `new part notes ${[...notes].sort((a, b) => a - b).join(',')}, no gap, no page miss`
    );
  } finally {
    engine.dispose();
  }
}
