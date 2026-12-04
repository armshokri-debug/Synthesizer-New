# MOWJ real-time acceptance follow-up

Baseline: `09eaa050ff700a3890469da0479788e04403fca1`. Production source checkpoints: Main `6a96e6f` and iPad Pages `a4c064e`.

## Native deadline evidence

Run the original executable with `--matrix` and the current executable with both `--matrix` and `--profile`. Compile both with `c++ -std=c++17 -O3 -ffp-contract=off`. The inputs are identical: 4,096 callbacks per combination of 44.1/48 kHz, 32/64/128/256 frames and 1/4/6/8 engines. CPU and elapsed time are reported separately.

| Run | Cases missing a CPU deadline | Cases missing a wall deadline | CPU misses | Wall misses |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 23/32 | 23/32 | 100 | 110 |
| Current harness, uninstrumented | 25/32 | 25/32 | 139 | 158 |
| Current harness, per-engine timing | 25/32 | 25/32 | 233 | 246 |

The render hashes match in all 32 cases across the three runs. No DSP code changed. The profile includes additional thread CPU clock calls and is a diagnostic run, not acceptance. It retains every late callback with its block index, automation CPU time and render CPU time. Linux thread-wide page faults and context switches appear separately. At 48 kHz / 32 samples the four-engine case had 91.38 µs mean render time and 0.95 µs mean automation time. Eight engines had 708.34 µs CPU p99 in the instrumented run, above the 666.67 µs deadline. The prior fixed-arithmetic control also missed deadlines on this executor. Scheduling or measurement effects therefore remain plausible for the tail outliers, and a DSP cause cannot be excluded. These measurements provide no evidence of a deadline improvement.

## Transport and mixer

The Play toggle now sends Play while a Stop receipt is in flight. Audio unlock precedes the asynchronous receipt, and a newer Stop invalidates the queued Play. The transport's frame-to-beat projection is independently tested at loop and arrangement boundaries. The browser test records PCM frame and time, including a separate overlapping Stop and Play probe after a trusted initial gesture.

| Browser | Baseline cold PCM | Candidate cold PCM | Candidate warm PCM | Overlapping Stop/Play PCM |
| --- | ---: | ---: | ---: | ---: |
| WebKit | 358 ms | 385 ms | 13 / 10 ms | 95 ms |
| Chromium | 128 ms | 108 ms | 8 / 5 ms | 49 ms |

The measurements are local A/B samples, not percentiles. The overlapping probe starts after the initial touch has unlocked audio and does not model a suspended iPad resuming. Browser output latency is separate. Experimental early Worklet and oscillator-table preparation did not improve WebKit cold PCM in their paired runs. Both experiments were removed; the raw results remain in the evidence directory.

The existing browser mixer gate passed locally in this checkpoint and the prior intermittent failure remains in evidence. A deterministic WASM comparison changes gain at frame 512, requires bit-exact equality before the command, compares equal renderer frames after the gain settles and requires private/shared output to match exactly at both rates and all four block sizes. The intermittent browser observation remains open.

## Release status

The paired browser run, 184 unit tests, 538 preset lifecycle checks, existing transport/editor browser checks and 100-track prepared WASM playback provide scoped validation. Native functional tests passed, including held voices and reverb across the tested graph swap, sample-accurate automation, and the 30-minute constant-memory WAV counting-sink test. The sink measures export memory and duration, not physical playback. They do not establish full golden parity across engines or voice, automation and effect-tail continuity through arbitrary graph replacement. The earlier macOS VST3 and Gemini jobs validated the prior source checkpoint. Physical iPad/Safari and Mac/Ableton qualification, including sustained sessions, I/O latency and callback deadlines, remains necessary. The cold WebKit and native deadline gates remain open.

[Raw evidence](evidence/rt-closure)
