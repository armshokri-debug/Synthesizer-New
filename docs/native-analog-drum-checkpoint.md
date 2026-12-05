# Native analog drums development checkpoint

The development core now has a compiled analog drum model based on the analog branch of `src/engine/drums.ts`. It supports all eight pads, General MIDI note mapping, per-hit velocity and pitch bend envelopes, tune/decay/tone/level/pan/color/drive/send, and closed-hat choke. Voices use fixed storage. The engine has a separate development Kerman program appended after the original 280 synth program indices; a separate per-pad FX send feeds the FX bus without passing through dry drive/EQ. The development processor exposes the new program in source; the actual JUCE wrapper has not been compiled in this environment. Production and V12 source are unchanged.

No claim of reference PCM equivalence. Oscillator, noise, humanization, filter/panner/oversampling and compressor behavior are not yet equivalent. Drum glue, all other models, patterns/sequencer, factory drum styles, persistence and V12 mapping are outstanding. The pool has a finite 128 voice capacity and reports overflow internally; no dense-load acceptance or UI exposure of the counter yet. Switching to drum mode changes the development plug-in's normalized instrument choice mapping; existing production identity is unchanged. Full JUCE real-time wrapper acceptance, V12 integration, browser regressions, macOS build and Ableton remain outstanding.

## Software gate

`scripts/golden-pcm-drums.ts` renders `v1/drum-script.json` through the pinned
revision and the current source of `src/engine/drums.ts` and
`src/engine/drum-models.ts` at 44.1, 48 and 96 kHz, measuring the dry bus and
each slot's send. The graph is `scripts/lib/offline-web-audio.ts`, a
deterministic model of the nodes the drum engines build, not a browser: the run
proves the graph, its parameters and the sound models are unchanged between
revisions, and it is not a reference PCM measurement. Chrome, WebKit and the
JUCE wrapper are still outstanding, as is the glue's loudness on a device.

Run focused component and integration regression:

```sh
c++ -std=c++17 -O3 -ffp-contract=off native/rebuild/tests/drum_analog_test.cpp -o drum-analog-test
./drum-analog-test
```
