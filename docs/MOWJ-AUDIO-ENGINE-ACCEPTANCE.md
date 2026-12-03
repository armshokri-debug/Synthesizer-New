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
