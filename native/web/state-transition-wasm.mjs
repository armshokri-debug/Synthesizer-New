// Real compiled DSP gate: a part is replaced and four parameters change while
// the transport runs, and the renderer must keep its state. Never substitute
// sentinel PCM here.
//
//   node native/web/state-transition-wasm.mjs public/shared-studio/studio.wasm payload.json
//
// The transitions are the state-preserving kind: the score of one track is
// swapped and per-track parameters are written in place. No graph is built and
// no transport is restarted, so the clock, the mixer and the other tracks keep
// running and a swap that would cut a sounding note is refused. The replaced
// part is then measured against the same run without the swap: the two renders
// must differ where the new part starts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStudioWasm, prepareStudioScore } from '../../src/engine/shared/studio-wasm.mjs';

const module = await WebAssembly.compile(readFileSync(process.argv[2] ?? 'public/shared-studio/studio.wasm'));
const project = JSON.parse(readFileSync(process.argv[3] ?? 'studio-payload.json', 'utf8'));
const BLOCK = 128;
const FRAMES = 65536;
const BPM = 120;
// A swapped-in note two beats in: one second at 120 bpm, so 48000 frames at
// 48 kHz. The comparison window starts there and the scene ends 0.36 s later.
const WINDOW = 48000;
const PLAYED_PART = project.tracks[0].events;

/** Sum of squares over both channels, so a silent window is measurable. */
function energy(left, right, from, to) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += left[i] * left[i] + right[i] * right[i];
  return sum;
}

function run(rate, swap) {
  const engine = createStudioWasm(module, rate, project, undefined, undefined, 4);
  const left = new Float32Array(FRAMES);
  const right = new Float32Array(FRAMES);
  let cursor = 0;
  const renderUntil = (until) => {
    for (; cursor < until; cursor += BLOCK) {
      assert(engine.renderClocked(left, right, cursor, BLOCK, false), `render failed at frame ${cursor}`);
    }
  };
  try {
    assert(engine.transport(0, BPM, true, false, 0, 4), 'transport refused the opening position');
    renderUntil(1024);
    const before = energy(left, right, 0, 1024);
    assert(before > 0, 'the scene produced no sound before the transition');
    const beatBefore = engine.beatAt(0);

    // While the first note is held, a part that would cut it must be refused:
    // the renderer keeps the state it is sounding and does not drop the note.
    assert(
      !engine.replaceScore([
        { track: 0, events: prepareStudioScore([{ tick: 4, type: 'noteOn', midi: 60, velocity: 0.8 }]) }
      ]),
      'the renderer replaced a part that would cut a held note'
    );
    assert(engine.playing(), 'the transport stopped after a refused replacement');

    // The note is released: the track's part may now be replaced ahead of the
    // renderer, keeping everything it already played and adding note 67.
    renderUntil(3072);
    const accepted =
      !swap ||
      engine.replaceScore([
        {
          track: 0,
          events: prepareStudioScore([
            ...PLAYED_PART,
            { tick: 960, type: 'noteOn', midi: 67, velocity: 0.9 },
            { tick: 1020, type: 'noteOff', midi: 67 }
          ])
        }
      ]);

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
    renderUntil(FRAMES);
    assert(engine.playing(), 'the transport stopped across the transitions');
    assert(!engine.pageMissed(), 'a page was missed across the transitions');
    assert(engine.beatAt(0) >= beatBefore, 'the clock restarted across the transitions');
    assert(left.every(Number.isFinite) && right.every(Number.isFinite), 'non-finite sample after the transitions');
    const after = energy(left, right, 0, FRAMES);
    assert(after > 0, 'the scene produced no sound after the transitions');
    return { left, right, before, after, beatBefore, accepted };
  } finally {
    engine.dispose();
  }
}

for (const rate of [44100, 48000]) {
  const swapped = run(rate, true);
  const plain = run(rate, false);
  assert(swapped.accepted, 'the renderer refused a part replacement ahead of its position');
  const tail = energy(swapped.left, swapped.right, WINDOW, FRAMES);
  const other = energy(plain.left, plain.right, WINDOW, FRAMES);
  let difference = 0;
  for (let i = WINDOW; i < FRAMES; i++) {
    difference = Math.max(
      difference,
      Math.abs(swapped.left[i] - plain.left[i]),
      Math.abs(swapped.right[i] - plain.right[i])
    );
  }
  assert(
    difference > 1e-3,
    `the replaced part was not rendered: the swap and the unswapped run differ by only ${difference.toExponential(3)}`
  );
  console.log(
    `PASS ${rate}: held-note swap refused, part replaced ahead of the position, 4 changes in place; ` +
      `beat ${swapped.beatBefore.toFixed(4)} kept, energy ${swapped.before.toFixed(3)} -> ${swapped.after.toFixed(3)}, ` +
      `new part window ${tail.toFixed(3)} against ${other.toFixed(3)} (difference ${difference.toFixed(4)}), no page miss`
  );
}
