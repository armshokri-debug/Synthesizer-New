# Golden PCM fixtures

One file describes a performance; every runner renders it. A fixture is
versioned (`v1/`, …) and never edited to make a run pass: a mismatch is a
DSP or a contract change, and it is either justified with a stated tolerance
for a language pair or fixed in the source.

## Why it exists

The repository compares implementations in more than one way, and each
comparison used to carry its own inline script:

- `scripts/audio-dsp-parity.ts` renders the portable classes (`HQEngine`,
  `AnalogEngine`) against a pinned reference revision.
- `scripts/golden-pcm.ts` renders the worklet processors (`analog`, `sy1`,
  `fm`, `vector`, `strings`) against the same pinned revision, driven by this
  fixture.
- `scripts/golden-pcm-drums.ts` renders the drum engines against the same
  pinned revision, driven by `v1/drum-script.json`. They have no worklet
  processor — a drum hit is built from Web Audio nodes — so that runner builds
  the scene into `scripts/lib/offline-web-audio.ts`, a deterministic node
  graph, instead of a browser.
- The C++ and WASM gates use the same idea through the `native/web` probes.

A shared fixture means a new engine is covered by producing a fixture and a
runner, not by editing a test. That is the difference between coverage that
grows and coverage that drifts.

## Fixture schema (`v1`)

| Field | Meaning |
| --- | --- |
| `version` | Fixture generation. A breaking change adds `v2`; it does not rewrite `v1`. |
| `blocks` | Render blocks, 128 frames each. |
| `framesPerBlock` | Frame count of one render call. |
| `tolerance` | Allowed absolute error per sample. `0` means bit-exact. |
| `engines` | Worklet processors this fixture covers. |
| `rates` | Sample rates the fixture is rendered at. |
| `script` | Timed messages: `block` plus `messages`, with `atFrames` inside the block. |

Messages use the worklet protocol the processors already share: `on`
(`id`, `midi`, `vel`, `cents`, `atFrames`, `glide`), `off`, `kill`, `glide`,
`mod` (`v`), `bend` (`v`) and `alloff`. Times are frames so one fixture
applies at every sample rate.

## Drum fixture (`v1/drum-script.json`)

A drum engine is not a note engine: it plays slots (`kick` … `bell`) with a
kit, a per-slot control set and one shared bus, so its fixture describes a
performance in those terms.

| Field | Meaning |
| --- | --- |
| `version` | Fixture generation (`drum-v1`), versioned beside `worklet-script.json`. |
| `blocks` | Render blocks, 128 frames each. |
| `framesPerBlock` | Frame count of one render call. |
| `tolerance` | Allowed absolute error per sample. `0` means bit-exact. |
| `engines` | Engine id, kit model and `drumGlue` the runner renders it with. |
| `rates` | Sample rates the scene is rendered at. |
| `patch` | The kit: `kitModel`, `drumGlue`, and `Tune`/`Decay`/`Tone`/`Level`/`Pan`/`Color`/`Drive`/`Send` per slot. |
| `hits` | `block`, optional `atFrames`, `voice`, `vel`: one scheduled hit each. |

`analog-drum` renders the eight analog voices through a clean bus (`drumGlue`
0); `glue-drum` renders the same hits through the glued bus (`drumGlue` 1), so
the compressor, its makeup gain and the saturation curve are measured on their
own. The runner measures two points — the dry bus, and the sends each slot hands
delay and reverb (before those effects) — so the send path is compared too.

The run pins two files at the reference revision: `src/engine/drums.ts` (the
voices and the bus) and `src/engine/drum-models.ts` (the sound models and the
drive curve). The pinned engine's import of the sound models is pointed at the
pinned models, so a change in either one is part of the comparison. `bus.ts`
(the shared noise buffer) and `tempo.ts` are the same module for both
revisions, so they are not compared.

## What the drum run does and does not prove

The drum engines build their sound from Web Audio nodes, so that runner needs a
graph. `scripts/lib/offline-web-audio.ts` is that graph: the node subset the
engines use, with parameters, envelopes, filters, oscillators and a compressor
evaluated per sample. It is deterministic, and both revisions go through the
same model.

So a drum run proves that the graph structure, the parameter values, the sound
models and the slot patch are unchanged between two revisions. It does not prove
that Chrome or Safari renders the same samples: that belongs to a browser gate,
and no run here claims it.

## Tolerance policy

- Same language, same engine, two source revisions: `0`. Bit-exact is the
  fair budget, and any difference is a change in the DSP.
- Across languages (TypeScript/Web Audio against C++ against WASM): the
  tolerance belongs to the pair and is recorded with the result, together
  with the measured maximum error, RMS error and spectral difference. A
  cross-language run never claims bit-exactness, and no verified DSP is
  modified only to make two languages hash the same.
- A fixture whose tolerance would have to grow is a finding, not a pass.

## Running

```sh
bun scripts/golden-pcm.ts            # worklet processors against the pinned revision
bun scripts/golden-pcm-drums.ts      # drum engines against the pinned revision
bun scripts/audio-dsp-parity.ts      # portable classes against the pinned revision
```

All three need full history, so their workflow checks out with `fetch-depth: 0`.

## Adding coverage

1. Add an engine id to a fixture and the source file it names.
2. Add the runner entry (a source path and the reference revision).
3. Record the measured result in the pull request or the checkpoint note,
   with the error budget for the language pair.

A drum scene adds its slots to `v1/drum-script.json` and needs no runner
change: `analog-drum` and `glue-drum` already render every slot of the kit.
