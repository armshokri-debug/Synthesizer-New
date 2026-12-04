# Architecture checkpoint

- Gemini/main source `6a96e6fe5c8e12c05209d256b7e308495a92f7da`, retained in `backup/mowj-architecture-main-2026-12-04`.
- Public iPad artifact `a4c064e2e1e8a9b2308641dee88cb8cc3079db68`, retained in `backup/mowj-architecture-online-2026-12-04`. The [candidate run](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47318407818) and [editor run](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47318407964) are available for comparison.
- Local source baseline recorded 183 passing Bun tests. The older online baseline measured roughly 810 ms in Chromium and 974 ms in laboratory WebKit for the cold single-track case. These networked measurements are historical and depend on the fixture and host.
- Native control bundle is evaluated as a classic script. The Vite-only Studio mode flag crossed the recording adapter's dependency on Studio types into the Bun-generated IIFE. The native bundle now binds the environment at build time and performs a classic-script syntax check.

## Ownership inventory

- Vendored QuickJS ships with its [license](../native/third_party/quickjs/LICENSE).
- The Web Audio compatibility code has a [provenance notice](../native/wa/NOTICE.md).
- JUCE 8.0.15 is an external pinned native build dependency. Review the license files from that exact upstream version and the distribution terms applicable to binaries.
- JavaScript dependencies and resolved versions are recorded in [package-lock.json](../package-lock.json). Their individual license terms apply.
- City artwork, UI artwork, and factory content need a per-asset provenance and distribution-rights review. The inventory does not establish ownership or grant distribution rights.

## Rendering paths and qualification

| Path | Current ownership and resource lifecycle | Qualification boundary |
| --- | --- | --- |
| Web Studio candidate | The C++ Studio ABI owns playback frames and C++ DSP. Non-realtime workers qualify live capacity and render frozen tracks. The isolated backend prepares WASM memory on a Worker and attaches it in the AudioWorklet. The compatible backend uses private WASM memory in the Worklet. | Worklet and shared-WASM fixture tests cover compatible live score and mixer edits. Continuous PCM through arbitrary instrument/topology changes, private-memory startup budgets, and physical iPad latency remain open. |
| Web individual instruments and legacy Studio audition | The TypeScript/Web Audio engines still implement audition, the original faceplates and legacy playback/export routes. | Six representative HQ Studio/standalone patches have exact internal parity. This coverage does not replace per-preset and per-engine parity between TypeScript/Web Audio and C++. Preserve these engines pending that coverage. |
| Native JUCE VST3 | The prepared C++ core handles product and Studio rendering. The control bundle handles state projection. The host retains `Sy1x`, `SY1STATE1` and the existing parameter mapping. | Linux host/bridge and scoped-allocation evidence covers the tested paths. A JUCE/Steinberg harness and physical Ableton each exercise separate boundaries. |
| Standalone validation | Native offline tests and WASM probes use the C++ core. | This validates the DSP core, rather than a standalone product/host package. |

The editor refactor moves registry/preset resolution, master-bus ownership, MIDI note editing and mixer rendering into independent modules with re-exports at existing import locations. The source files for Studio orchestration and panel interactions still contain stateful coordination. The milestone does not consolidate their transport or event ownership.

The WASM regression command uses the actual Studio export, all four supported block sizes at 44.1/48 kHz, direct and looped PCM comparisons, compatible edits, and prepared playback for 100 editable tracks. The project fixture includes four engine families and uses shared frozen assets where the fixture permits reuse. Full preset and hardware coverage still requires independent acceptance tests.

## Measured during this milestone

- Web behavior suite: 183 of 183, the same count as the prior Main baseline. Vite development candidate and production builds are separate targets in the browser gate.
- Native code passed its functional suites. The 4,096-block six-note sustain sweep reported the following timings at 32 samples while other builds ran on the same virtual executor. The thread CPU and wall columns count separate deadline violations. This run cannot attribute the outliers to a particular DSP operation, and its functional result does not qualify the audio deadline.

| Rate | Instances | CPU mean | CPU peak | CPU late | Wall late |
| --- | ---: | ---: | ---: | ---: | ---: |
| 44.1 kHz | 1 | 16.66 µs | 753.49 µs | 1 | 1 |
| 44.1 kHz | 8 | 187.11 µs | 3,164.07 µs | 18 | 18 |
| 48 kHz | 1 | 15.43 µs | 249.73 µs | 0 | 0 |
| 48 kHz | 8 | 211.16 µs | 18,852.46 µs | 55 | 56 |

A trusted tap, the first nonzero audio frame recorded by the worklet, the main-thread receipt of that frame, and the device output delay are separate measures. The browser script reports the main-thread observation separately from the worklet's startup result and the latency values reported by the AudioContext. On-device speaker/headphone timing requires loopback or external capture.

## Browser startup checkpoint

The candidate preloads the WebAssembly binary when the Studio view opens, before Play and without creating or resuming an AudioContext. Shared preparation siblings are preloaded only on the enabled, cross-origin-isolated path. The graph and device still require separate readiness. The public iPad source marker returned the original checkpoint during this milestone.

One paired Chromium laboratory run used the same project, production configuration and a 1.25 s wait after Studio setup. The earlier revision requested the binary after the trusted tap. The revised build reports one resource-timing entry for the preload, completed around 1.57 s before the tap. The local timing comparison includes browser and system variance.

| Build | First Play to PCM | Repeat 1 | Repeat 2 | Browser-reported output latency |
| --- | ---: | ---: | ---: | ---: |
| Before preload | 201 ms | 9 ms | 5 ms | 32 ms |
| With preload | 173 ms | 5 ms | 2 ms | 32 ms |

The repeat samples are individual successful runs below 20 ms, rather than a release percentile or physical-device result. Browser-reported base latency was 10 ms in this run.

## Physical acceptance runs

Use the verified source marker with the exact deployed revision or plugin package checksum. Record OS, browser/host, audio device, sample rate, buffer, output route and battery/power mode. Retain the rendered WAV or loopback, browser diagnostics, and plugin/host load and dropout counters.

| Bench | Perform | Acceptance to record |
| --- | --- | --- |
| iPad Safari and Chrome | Open from a fresh navigation, tap Play from the stopped project, then alternate Stop/Play, Pause/Play, seek and loop. Repeat with a single track, several active synths and a 100-track project. Repeat after interruption and with available isolated hosting. | Gesture to first nonzero PCM and physical output delay separately. Record distribution, capacity, memory, frame gaps, page underruns and audio artifacts during a 30-minute play/edit session. |
| iPad editor and project | Edit parameters and automation, switch instruments, record MIDI, enter drum patterns, change mixer/effects, freeze and unfreeze. Save/reopen, then validate WAV and MIDI exports. | Original timing and sound, no lost notes, expected effect decay, and intact project and export data. |
| Mac with Ableton | Load the identified VST3, reopen an existing set, exercise host transport and automation, then run 44.1/48 kHz at 32/64/128/256 where offered. Compare sustained and transient loads and edit the active arrangement. | Keep `Sy1x`, `SY1STATE1`, existing parameter IDs, sample-accurate automation, and the agreed CPU/deadline and audio continuity criteria. Preserve logs and measured physical I/O latency. |

Use the [existing audio-engine acceptance criteria](MOWJ-AUDIO-ENGINE-ACCEPTANCE.md) for all thresholds.

### Additional observations

- The recorded published iPad baseline (`a4c064e`) played the fixture in headless Chromium over HTTPS with trusted Play taps. PCM started at 669 ms on first Play and at 11/9 ms on repeat clicks. Browser-reported output latency was 32 ms. There were no reported frame gaps in those observation windows. This is measured against the live artifact. The paired local production builds run under different network conditions.
- The isolated production build, served with COOP/COEP, rendered the same fixture in laboratory Chromium at 159 ms on first Play and 6/5 ms on repeat clicks. The short sample cannot qualify sustained playback or browser support breadth.
- A separate pinned-CPU Linux grid at 44.1/48 kHz, 32/64/128/256 frames and 1/4/6/8 engines exceeded the deadline in 23 of 32 cases on both clock measures. The four-engine subset exceeded it in five of eight cases. These are native synthesized load results. The cause of the outliers still requires profiling, and the measurements are independent of macOS and Ableton behavior.
- The fixed-arithmetic control uses identical loop work per block, independent of Studio. On the same pinned CPU and 48 kHz/32-sample deadline, it reported 8/4,096 violations on each clock, with a 2.70 ms CPU peak and a 121 µs mean. This confirms that timing outliers can occur without MOWJ DSP in this executor. The native DSP deadline failures remain open.
- The browser tab uses MOWJ STUDIO while the Studio workspace is open. The standalone instrument view restores its original title. This does not change plugin identifiers, city faceplates or project state.


Reproduce the fixed-arithmetic timing control on Linux, using a core allowed by the local affinity mask.

```sh
c++ -std=c++17 -O3 -ffp-contract=off native/rebuild/tests/deadline_clock_control.cpp -o /tmp/mowj-clock-control
taskset -c 4 /tmp/mowj-clock-control
```
