# MOWJ Studio audio engine verification

**Status: release blocked.** Integration started from `c58c1cf8fa9cdc057213a6053da912d003000eef` on `dev/mowj-audio-engine`.

## Performance

The dense native probe uses four live tracks. Profiling its baseline attributed approximately 46.7% of sampled self time to Analog, 19.6% to HQ, 16.5% to FM and 9.3% to reverb. Studio mixing was approximately 0.5%. The Analog changes reuse coefficients, pitch increments and filter calculations while their inputs are stable. The Analog reference fixture matched 1,179,648 float samples bit for bit. Offline WASM process CPU for four dense Tabriz instruments improved approximately 2.1% at 44.1 kHz and 2.7% at 48 kHz in paired 10-second renders. The historical 93/254 miss counts came from a deadline probe. Local profiling identifies the dominant processing costs, while the exact cause of those historical outliers remains undetermined.

The candidate still exceeded the callback budget in the four-live-track offline native probe. All eight PCM comparisons matched the baseline. The candidate had zero clipped samples. The counts below are from one 20-second simulated run per configuration. OS wall deadlines and thread CPU deadlines are tested independently.

| Frames | CPU misses at 44.1 kHz | CPU misses at 48 kHz |
| ---: | ---: | ---: |
| 32 | 37 | 69 |
| 64 | 19 | 8 |
| 128 | 5 | 7 |
| 256 | 3 | 0 |

## Studio and browser evidence

- The candidate build uses the shared engine for Studio Play. Main and live deployment use their existing entry points. The existing AudioContext supplies the browser rate and latency preferences. Render load, quantum size, frame discontinuities and PCM peaks are available in Studio settings. The browser does not expose a portable hardware underrun counter.
- The headless browser exercised project round trips, WAV output and Studio Play at 1, 4, 8, 16, 32, 64 and 100 editable tracks. Separate headless runs covered actual 44.1 kHz and 48 kHz Studio contexts with 128-frame quanta. The live-instrument budget is four. Other tracks use frozen PCM, with the editable source retained.
- Chromium OfflineAudioContext matched its real WASM PCM reference with zero error at both rates. The command fixture also verified non-quantum-aligned transport, targeted MIDI and the finite end position. The native ABI fixture reported zero scoped C++ allocations and frees.
- The OPFS streaming fixture exercised 100 tracks, multiple pages, seeks and loops at both rates, addressing 169,344,000 stereo PCM bytes at 44.1 kHz and 184,320,000 bytes at 48 kHz. The fixture shares one rendered stem among duplicate tracks. After introducing shared preallocated page storage for identical stems, the rerun reported two startup FIFO underflows per rate and zero FIFO overflows. The streaming capability passed its functional checks and the zero-underrun gate remains open.
- A 30-minute headless run was started. Chromium logged nine virtual output FIFO underflows in its startup window, so the strict run failed the zero-underrun criterion. A constant-signal AudioWorklet control also logged a startup FIFO underflow in each browser latency mode. This establishes that the virtual audio environment can report underflows even without Studio DSP.
- No physical audio device is available in this environment. Browser measurements and offline throughput leave hardware latency, native device buffer control and real-device deadline qualification open.

## Release gates still open

Zero missed deadlines under dense load, continuous playback across the full rate and buffer matrix, hardware MIDI and audio output, and continuity through every kind of automation, drum overdub, effect edit, graph replacement and project recovery require further qualification.

## Verified checkpoint 280b01d — December 3, 2026

GitHub Actions run 47054000235 passed native, web-baseline and WASM jobs. The native candidate passed all eight 20-second simulated four-live-track rate/buffer cases (44.1/48 kHz, 32/64/128/256 frames) with zero wall and thread-CPU deadline misses and no clipping; paired PCM hashes matched. Exact Analog and reference reverb PCM probes passed, as did the existing HQ/FM parity probes. The baseline had two misses at 48 kHz/128 frames in the same run; timing remains environment-dependent. This is not evidence of a physical-device or 30-minute pass.

The isolated native capacity diagnostic lifts the four-live-track ceiling ONLY in a disposable source copy, sweeps dense Analog/HQ/FM/drum tracks from one until the first failed five-second simulated configuration, and confirms the highest passing prefix with an independent 20-second simulation (descending if necessary, retaining failures). Per-rate/per-buffer results are workload- and runner-specific lower bounds, not universal maximums. Runtime live-budget policy remains unchanged pending actual evidence and browser/hardware qualification. Streaming and transition release gates remain open.

## Independent virtual-output startup comparison

An isolated Chromium process/profile per sample rate, graph type and startup order compares a constant-signal AudioWorklet with the real 100-track OPFS fixture, using the same interactive latency hint and virtual sink. Early-resume and suspended preparation are compared. Logs preserve Chromium FIFO warnings separately from worklet frame gaps, processor failures, clipping and frozen-page errors. The experiment is diagnostic; virtual-device warning counts do not certify hardware or close the zero-underrun release gate. No production transport policy is changed before results are available.

## Capacity and startup results (runs 47071183860 and 47071970560)

The completed capacity sweep confirmed 20-second passing counts for dense mixed live tracks: at 44.1 kHz, 9/7/7/9 tracks for 32/64/128/256 frames; at 48 kHz, 10/8/8/13. These are isolated native observations, not browser or hardware capacity guarantees. The current runtime cap is unchanged.

The completed WASM job of run 47071970560 reported zero virtual FIFO underflows in all four constant-signal controls and four warning lines in each of the four Studio scenarios, no FIFO overflows, no worklet frame gaps, no clipping and successful paged playback. Startup order alone did not remove the warnings. The factory string lookup setup previously walked 62,440 patch entries containing 8,960 text occurrences but only 49 unique values for each new Engine. A generated vocabulary now builds exactly the same per-instance string map from unique entries. This removes redundant setup work without altering preset values or render arithmetic. The effect on startup warnings still requires the paired browser experiment. The release gate remains open.

## Follow-up startup measurement (run 47072700188)

WASM and web-baseline passed. The four constant-signal controls again emitted zero virtual FIFO underflow warning lines. Studio emitted 2, 3, 3 and 3 warning lines (11 versus 16 in the preceding run); this is an observed reduction, not controlled causal proof. No worklet frame gaps or clipping were reported. The new startup profile captures epoch timestamps for instantiation, native initialization, preflight, each live track, initial page publication and readiness. One- and four-live-track controls without freeze are added at both rates and preparation orders; the ASCII string path avoids encode/decode overhead while retaining UTF-8 fallback. Physical-device and zero-underflow acceptance remain open.

## Control discontinuity (run 47073316693)

Native, web-baseline and all eight native capacity jobs passed. The original WASM offline PCM and 100-track OPFS smoke tests passed. The extended startup experiment failed in the first case (44100 Hz, early resume, constant-signal control), before any Studio graph was instantiated in that independent process; the remaining 15 cases did not run. This demonstrates that a worklet-frame discontinuity can occur in the virtual environment independently of Studio DSP, not that Studio is free of defects. The diagnostic now retains first-gap expected/actual frame numbers and epoch timestamps, records connection phases, observes the full window, and executes all 16 cases before enforcing the unchanged strict continuity/clipping gate. No production audio behavior or latency configuration is changed. Zero-underflow release acceptance remains open.

## First live construction bottleneck (run 47094978566)

Native, native capacity and web-baseline passed. Startup evidence completed 16/16 cases; 15 passed continuity/clipping. The 44.1 kHz prepared single-track case recorded one 384-frame discontinuity (expected 128, observed 512) near connection. All four constant-signal controls had zero FIFO warnings; all 12 DSP cases had 3–6 FIFO warning lines each. First live-track setup took about 27–53 ms, whereas subsequent tracks generally took 3–7 ms and initial page publication about 0–1 ms. The likely expensive path is first construction/patch setup, not page publication; exact cause requires finer phase measurement. The next comparison adds a Worker-only disposable warmup of the same compiled module and first live track, with no transfer of engine state or PCM to the real graph. Cold/warm cases both remain strictly checked. This opt-in path does not change the default runtime, live budget or sound. A shared compiled module does not guarantee shared JIT tiers or eliminate allocation costs; accept only measured evidence.

## Experimental lifecycle candidate

**Release remains blocked.** This candidate branches from `fd44e21e0529b1e326a6ce690f0f44df1fe26875`; the prior startup run is [47096370362](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47096370362). That run passed native, web, the native capacity matrix and the normal WASM smoke tests. Its extended startup comparison passed 27/28 cases. The last case (48 kHz, prepared, 100 tracks) skipped 512 AudioWorklet frames near connection. Its four constant-signal controls reported no FIFO warnings, and the Studio cases continued to report startup FIFO warnings.

- The session's Worker generates the HQ oscillator tables with the same compiled C++ WASM module. An AudioWorklet instance copies the immutable bytes before creating any Engine. The offline freeze Worker also reuses the tables across stems. VST3/JUCE continues using native tables and the existing signed-off host interfaces.
- A browser-specific Worker probe renders dense, targeted MIDI through the selected project patches in 128-frame blocks, with warmup and repeated measurements. Admission requires each measured window to stay within 40% of its aggregate frame time. The remainder is reserved for variability, mixing and graph overlap. The 16-track upper bound limits the fixed WASM arena. Explicit live, armed and routed tracks must pass together. The probe is a workload estimate and does not qualify audio-thread deadlines or establish a native live-track policy.
- A paged seek prepares a complete slot map while the old epoch continues refilling. The renderer acknowledges the new epoch by publishing its page position. Replacement graphs are prepared before publication. Web transport schedules the incoming clock and complementary gain ramps at one future AudioContext frame and retires the outgoing graph after the ramp. Replacement waits while live notes are held or recording is active. Preparation errors keep the old graph running.
- Setup still constructs the WASM instance and resident tracks inside the AudioWorklet scope. Page PCM copies and message delivery still consume time on that thread. The crossfade does not migrate sounding arrangement voices, effect tails or automation state from the outgoing graph. JUCE graph replacement and real-device transition acceptance are open.

### Local evidence

- Prepared-table WASM built with Emscripten 3.1.74 matched lazy-table WASM in all 16 rate/block/transport combinations (44.1/48 kHz, 32/64/128/256, direct and looped). Chromium's offline comparison against standalone WASM returned zero error and verified transport frame 1027 and targeted MIDI frame 1050 at both rates.
- In an eight-case local Chromium startup comparison covering one live track and the 100-track fixture, first-track allocation was 19–66 ms with lazy generation and 3–7 ms with worker-built tables. All eight passed functional continuity. Virtual FIFO warnings persisted. The strict 48 kHz Chromium 30-minute test terminated on its first FIFO underflow warning.
- The 100-track OPFS browser test completed at both rates with 96 distinct frozen assets, at 169,344,000 and 184,320,000 stereo PCM bytes. It exercised page changes, two loop wraps and seeks. That check verifies functional streaming with a virtual sink. Use `SY1_DISTINCT_STEMS=1` to reproduce the independent-asset workload.
- The normal Studio entry point played all seven track-count fixtures at both rates in Chromium and reported zero frame gaps or clipped frames during the measured playback windows. At 100 tracks the Worker admitted seven live tracks at 44.1 kHz and five at 48 kHz. This reflects the particular projects and host load.
- The Studio UI transport probe exercised a scheduled graph swap after releasing a held live note, followed by MIDI recording, pause, count-in and WAV recording. TypeScript, the candidate build and 173 existing browser-side unit tests passed. The native ABI fixture reported zero scoped C++ allocations and frees and exact PCM across both rates and all four supported block sizes.
- A follow-up run reproduced a late transport message during graph replacement. The successor now confirms that its render-side queue accepted the exact frame before either gain is scheduled. A rejected or expired candidate is discarded while the current graph keeps playing. Three consecutive Chromium transport runs passed after this change.
- The local four-live-track, 20-second native deadline matrix reported late callbacks in seven of eight rate/block pairs, with zero clipped samples. The 48 kHz/256 pair passed this run. Both CPU-time and wall-time outliers were observed. Those results do not supersede the different GitHub-hosted result for the prior checkpoint.

### Remaining architecture and acceptance work

The shared DSP layer should consume a prepared graph, a fixed sample clock and bounded event/page queues. Native control code can allocate, validate and warm replacement graphs before publishing them into the JUCE render thread. A generic graph edit should retain engine state for unchanged tracks and explicitly hand off or drain changed voices and effects. The audio thread should exchange handles at a timestamp and release resources from the control side after retirement. The existing VST3 plugin IDs, parameters and serialized project state are part of the compatibility contract.

The existing Web deployment uses private WASM memories. To keep graph preparation and large PCM writes off the AudioWorklet thread without adding MIDI lookahead latency, shared WASM memory needs an isolated browser context with explicit platform support and a bounded, single-writer handoff. The current portable path needs bounded incremental initialization and staged page placement before a render-side switch. Native and Web can share DSP arithmetic and event semantics while using different resource mechanisms. Qualification still requires steady and transient workloads, sustained notes and effect tails through edits, and real-device 30-minute playback and native host tests.

## Graph continuity and sample-addressed controls

This work continues from `b2e06a6c3713e998f989dda34c340703cf0f4713` on `dev/mowj-audio-engine-rt-lifecycle`. The release gate remains open.

- Native local playback now publishes a fully prepared graph through a four-slot exchange. The audio callback owns both generations briefly and swaps compatible engine handles without destroying either engine. The compatibility key covers project and track identity, patch, MIDI score, routing and sequencer mode. The local sample clock and existing voice, effect, cursor, automation-value and mixer-smoothing state carry across compatible replacements. A change of project or transport configuration starts the new clock as requested. Changed or removed tracks still need a separately qualified tail retirement policy.
- Web uses active and staged banks for disk-backed PCM. Staged PCM is copied by the worklet message handler before the requested frame. The audio callback flips the selected bank without copying PCM. Page arrays reserve virtual capacity and become readable when a page is published. Web also queues validated Studio mixer changes by absolute sample frame and applies them between render spans using the existing gain ramps. This covers mixer automation. Migration of live Web synth/effect states across separate WASM instances and removal of setup and PCM copies from the entire Worklet thread remain open.
- Native regression compared uninterrupted playback and replacement during a held note and a later reverb tail. PCM matched exactly at 44.1/48 kHz and 32/64/128/256-frame blocks. The allocation probe observed zero C++ allocations and frees in the tested render and handoff scopes. The JUCE processor source passed compile-time checks with the VST3 automation bridge enabled. No plug-in audio device was available for that check.
- Chromium OfflineAudioContext matched its real WASM PCM reference exactly at both rates. Transport, targeted MIDI and mixer changes were acknowledged at frames 1027, 1050 and 1179. The 100-track fixture with 96 distinct frozen assets passed OPFS reads, seeks and loop wraps at both rates. The Studio transport probe passed graph replacement, MIDI and WAV capture. TypeScript, the candidate build and 173 existing regression tests passed.
- Chromium still logged virtual-output FIFO warnings during the functional streaming test. The incremental 48 kHz strict 30-minute test terminated on its first FIFO warning. Sustained deadlines, JUCE/VST3 playback in Ableton, real output latency and audible continuity of changed/removed tracks all remain open release criteria.
