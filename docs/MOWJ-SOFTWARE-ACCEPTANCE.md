# MOWJ Studio — software acceptance and downloadable candidate

One push to `dev/mowj-transport-state` runs one coordinated set of software
gates and publishes a studio build that can be downloaded from the run page.
Nothing is merged, deployed or promoted: Main stays `6a96e6f`, the architecture
checkpoint `be0b071` and the public release `a4c064e`.

## What one push runs

| Job | Workflow | Runs |
| --- | --- | --- |
| `acceptance` | `software-acceptance.yml` | `npm run test:acceptance` (lint, 202 unit tests, controls, real WASM, real native DSP), the vendored resource manifest, and the C++ engines against the pinned checkpoint |
| `presets` | `software-acceptance.yml` | every factory preset bank in TypeScript, the generated C++ constants and the compiled WASM module |
| `vst3` | `software-acceptance.yml` | the product VST3 on Linux Intel (`ubuntu-24.04`) and Linux ARM (`ubuntu-24.04-arm`) with host validation |
| `candidate` | `software-acceptance.yml` | needs `acceptance`, `presets` and `vst3`: the built studio, its WASM gate against the built resources, a manifest of every artifact, the downloadable candidate and tarball |
| `mac` | `mowj-mac-qualification.yml` | the production-identity VST3 on macOS Intel (`macos-15-intel`) and ARM (`macos-15`) with pluginval and the Steinberg validator, packaged for Ableton |
| `verify` | `mowj-ipad-pages.yml` | the experimental iPad build: the qualified WASM, the C++ ABI, the controls, and its artifact for this commit. It never touches the production Pages tree |
| `studio` | `studio-integration-check.yml` | the browser gates (Chrome, `vite preview`) |
| `golden` | `golden-pcm.yml` | the worklet and drum fixtures against the pinned checkpoint |
| `deadline` | `native-deadline-qualification.yml` | the callback budget matrix, ten seconds at 64-frame blocks and a sustained minute at 128-frame blocks; a strict miss fails the workflow, and the 32-frame run is measured and recorded without gating |
| `preview` | `software-acceptance.yml` (job) | publishes the exact candidate to the independent preview site once its checksums are verified, and attaches the URL as `mowj-preview-published`; without the `PREVIEW_TOKEN` secret it records that it did not publish |
| `package` | `software-acceptance.yml` (job) | collects the successful macOS, iPad and VST3 runs for this commit, checks every stamp, and packages them with `SHA256SUMS` as `MOWJ-Physical-Acceptance` |

AI Studio is a source backup destination only. Its workflow is
`workflow_dispatch` and no release gate waits for it; the resource manifest
that it used to check is now part of `acceptance`.

## macOS and Ableton

`mac` builds the production-identity plugin on both macOS architectures from
JUCE `8.0.15`, runs pluginval at strictness 10 across 44.1/48 kHz and 32-256
frame blocks, runs the Steinberg VST3 validator, seals the bundle with
`codesign --verify --deep --strict`, and uploads `MOWJ-Mac-Ableton-x86_64.zip`
and `MOWJ-Mac-Ableton-arm64.zip` with the qualification kit, source commit
and architecture. Results: Intel `10 m 36 s` (job 145617092182) and ARM
`2 m 53 s` (job 145617091903), both passed at `f96e2c8`.

## Approved city designs

`city-performance.ts` is the approved function exactly as `a4c064e` has it: a
city track's faceplate keeps its city view on the Studio instrument page too.
Every city layout has the same three views, always mutually exclusive: Main
shows the V16 artwork alone, with no parameter cards and no sound-editing tabs
over it; Edit Sound (`data-tehran-action=sound`) hides the artwork and shows
every sound control; Edit MIDI (`data-tehran-action=midi`) hides both and shows
the piano roll. Bushehr keeps its own dedicated design. The page filter and the
sound view are unchanged. The design gates measure all three views and record
screenshots of each on desktop and iPad, and the already-approved design
checkpoints are `28c4b0c`, `70f47d0` and `a4c064e`.

`preview` publishes only after the iPad build of the release and the browser
design gates of the same release have both passed, so the independent site never
carries an unvalidated candidate.

## Independent iPad preview

`verify` in `mowj-ipad-pages.yml` builds the experimental preview (no shared
preparation), checks its WASM, C++ ABI and controls, and attaches it as
`mowj-ipad-web` with its `source-commit.txt`. It never touches the production
Pages tree and does not attempt to reconstruct it.

`preview` (a job in `software-acceptance.yml`) takes that exact candidate,
checksums it without its own manifest (`find . -type f ! -name SHA256SUMS`) and
publishes it to a separate GitHub Pages repository. The candidate's service
worker derives its cache prefix from the deployment path (`sy1-` at a site root,
`mowj-preview-` elsewhere), so it can never delete the stable release's cache
and the root service worker cannot serve it. The preview URL and the
checksums are attached as `mowj-preview-published`.

The independent preview site is the public repository
`armshokri-debug/Synthesizer-Preview`, served at
`https://armshokri-debug.github.io/Synthesizer-Preview/?studio=1`. The `preview`
job publishes the verified iPad build (`mowj-ipad-web`) of the commit to its
`main` branch and attaches the URL and checksums as `mowj-preview-published`.
It never publishes the generic desktop build.

Two settings remain, and only those: add a fine-grained `PREVIEW_TOKEN` secret
with Contents: write on that repository (the `PREVIEW_REPOSITORY` variable is
optional and defaults to its name), and set its Pages source to "Deploy from a
branch", branch `main`, folder `/`. Until then the `preview` job records that
it did not publish, and nothing on Main or the production site changes.

## One commit for every artifact

Every release artifact is stamped with `source-commit.txt` (the Linux candidate,
both Mac kits and the experimental iPad build) or `<runner>.commit` (both VST3
bundles), and each workflow checks its stamp against `GITHUB_SHA` before it
uploads. `package` (a job in `software-acceptance.yml`) collects the successful macOS,
iPad and VST3 runs for the same commit, checks every stamp against it, copies
the studio candidate, both Mac kits, both VST3 bundles and the iPad build into
`MOWJ-Physical-Acceptance-<commit>.zip`, and verifies its `SHA256SUMS` (which
never lists itself). It uploads the package and its zip checksum.

## Factory preset banks, in TypeScript, C++ and WASM

`scripts/factory-presets-check.ts` reads the banks the TypeScript machines
declare, compares them with the generated `native/rebuild/factory_presets.hpp`
(regenerated from the same sources) and then renders every program twice: once
through the real C++ engine (`native/web/factory_preset_probe.cpp`) and once
through the compiled `public/shared-studio/studio.wasm`.

- 280 factory programs across 11 machines, identical in TypeScript and C++.
- Every program rendered by both real renderers at 48 kHz, every one audible.
- The C++/WASM comparison carries a stated budget of `1e-6` absolute plus
  `1e-4` relative, because the WASM build uses SIMD and the probe is compiled
  for the host. It is never called bit-exact.

## Real-renderer PCM, not a node-graph model

`native/web/compare-pcm.sh`, `compare-fx-pcm.sh` and `compare-fm-pcm.sh` build
the same probe against `be0b071` and against the current source and compare the
rendered files:

- 1,179,648 bit-identical synth samples: 3 rates, 4 filters, 3 block sizes,
  automation, glide, polyphony and release.
- 4,514,400 bit-identical FX samples per pair: 3 rates, 3 partitions, stereo
  sends, decay tails and live FX changes.
- 1,179,648 bit-identical FM samples: 8 algorithms, 3 rates, 3 block sizes,
  ratio, pitch bend, vibrato, glide and release.

The worklet and drum fixtures (`golden-pcm.yml`) add the browser-side engines:
`analog`, `sy1`, `fm`, `vector` and `strings` bit-exact at 44.1, 48 and 96 kHz,
and the drum kit and its glue bus bit-exact at the same rates, with the glue
reaching the comparison (GLUE 0 and GLUE 1 render different buses). The drum
fixture is rendered through a deterministic node-graph model, stated as such: it
proves the drum graph and its parameters are unchanged, not a browser's samples.

## Automation, modulation and effect tails

The native suite in `acceptance` covers the real C++ engines:

- `fx_automation_test`: FX automation time constants and sample-domain block
  invariance at 44.1 and 48 kHz.
- `reverb_test`: reference-topology impulse, max error `3.77e-15` at 44.1 kHz
  and `1.57e-10` at 48 kHz, stereo isolation and modulated decay.
- `fx_eco_test`: inactive wet paths, active effects exact PCM, no stale tails on
  wake, block invariance at two rates.
- `tick_filter_ramp_test`: exact PCM for instant and ramped setters at 4 block
  sizes and both rates.
- `live_controls_test` and `studio_macro_test`: typed live control routing and
  focused numeric automation with exact sample offsets.

## State-preserving graph transitions

- Native: `studio_playback_test` holds `held voice and reverb PCM across a
  graph swap` at two rates and four block sizes, and drains a removed track's
  effect tail without callback allocation.
- WASM handover: `native/web/score-continuity.mjs` renders the shared
  prepare/attach pair and requires `identical uninterrupted and edited Web PCM,
  private and shared WASM, 8 rate/buffer pairs`.
- WASM in place: `native/web/state-transition-wasm.mjs` refuses a part swap
  that would cut a sounding note, replaces a part ahead of the renderer's
  position and writes four parameters in place, then measures the replaced part
  against the same run without it. Recorded results:
  `44100: beat 0.0464 kept, energy 105.403 -> 4684.608, new part window
  530.158 against 330.264 (difference 0.7048), no page miss` and
  `48000: beat 0.0427 kept, energy 90.391 -> 5062.257, new part window
  1380.406 against 1186.590 (difference 0.8951), no page miss`.

## Sustained native deadline

`native-deadline-qualification.yml` runs the matrix, the fixed-arithmetic
control, the Studio probe recording 32-frame blocks for ten seconds and the same
probe for one sustained minute at 48 kHz with 128-frame blocks, on a pinned
core. The strict gate is 64-frame blocks with `--require-deadlines`; the
32-frame and 128-frame runs are measured and recorded, and only 64 frames can
fail the workflow. `product_sustain_stress` adds held six-note chords and full
cutoff/resonance sweeps with `0/4096` CPU and wall misses at both rates.

## VST3 on Intel and ARM Linux

`vst3` fetches JUCE `8.0.15`, bundles the engine and the UI
(`plugin/prepare.sh`), configures the headless product build and builds
`SY1_VST3` plus the host simulation on `ubuntu-24.04` (x86_64) and
`ubuntu-24.04-arm` (aarch64). `ctest -R production-native-host` runs against
the built plugin, and each job uploads the VST3 bundle with its build record.
The product identity, bundle id and formats are the repository's own.

## Downloadable candidate

`candidate` builds `npm run build:studio`, re-runs the WASM gate against the
built resources, writes `dist/source-commit.txt` and uploads
`mowj-studio-candidate` (the whole `dist`) and
`mowj-studio-candidate-tarball` (`mowj-studio-candidate.tar.gz`). Both are
downloaded from the run's page under Artifacts.

## What this does not establish

- The independent preview site needs two external settings, and only those:
  add a `PREVIEW_TOKEN` secret with contents write on its repository (the
  `PREVIEW_REPOSITORY` variable is optional and defaults to its name), and set
  its Pages source to "Deploy from a branch", branch `main`, folder `/`.
  Until then the `preview` job records that it did not publish, and
  the production Pages tree, its service worker and the stable `ipad/` release
  are never touched.
- No physical-device acceptance: the protocol in
  [physical acceptance](MOWJ-PHYSICAL-ACCEPTANCE.md) still needs the two
  benches. A runner, a virtual audio device and a headless browser never close
  it.
- No Ableton session on the user's Mac: both kits are built and validated on
  the macOS runners, but the session itself is the bench.
- No realtime browser audio in a hosted runner: the built preview loads, and
  the Gemini-style job records Chromium and WebKit beside the gate instead of
  claiming a pass. `web` PCM on a device stays an item of its own.
- The missing `52da5bc` checkpoint was not reconstructed.
