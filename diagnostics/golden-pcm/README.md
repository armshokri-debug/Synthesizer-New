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
  `fm`, `vector`) against the same pinned revision, driven by this fixture.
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
bun scripts/audio-dsp-parity.ts      # portable classes against the pinned revision
```

Both need full history, so their workflow checks out with `fetch-depth: 0`.

## Adding coverage

1. Add an engine id to a fixture and the processor file it names.
2. Add the runner entry (a source path and the reference revision).
3. Record the measured result in the pull request or the checkpoint note,
   with the error budget for the language pair.
