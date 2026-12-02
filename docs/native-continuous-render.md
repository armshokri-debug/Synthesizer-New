# Continuous native render

Recovered source commit: `5e45930b9e749adeb1570c426611b45aceff74e1`.

The rebuilt audio core renders each requested range immediately. Its five synth engines advance the reference's control-rate state on a persistent 128-frame cadence. Interpolation, filter coefficient refresh, modulation, and voice cleanup track that cadence across host callbacks and MIDI event boundaries. There is no 128-frame render-ahead, new audio FIFO, or added output latency. Noise-generating voices use deterministic per-voice streams. Their noise realization differs from the reference's shared generator.

The permanent `block_events_test --require-invariance` gate compares stereo PCM exactly against a 4096-frame host call at both rates. The fixture covers overlapping MIDI voices and sample-offset note, modulation, pitch-bend, filter and FX events. It exercises Tehran, Tabriz, Kashan, Shiraz, Nishapur, and a representative drum style. Separate tests cover 72 triggerable native pads, source-derived settings for 79 styles and all 632 factory pattern slots, including host tempo and seek behavior. These checks establish native block partition invariance and factory data/trigger coverage. Full closed-loop UI and reference audio-equivalence testing remain open.

The protected production VST3 keeps its original identity and source. Native Development uses a separate identity and provides no V12 editor. The stock JUCE 8.0.15 VST3 wrapper takes `getCallbackLock()` in `processAudio`. Its ordinary parameter handling forwards the last point in each queue to the JUCE parameter with no sample offset. The separate MIDI-controller-emulation branch does forward offsets. The native event cursor is prepared to receive sorted sample offsets, but full VST3 host automation and callback-level lock freedom remain open.

The offline host-boundary check runs under Clang RealtimeSanitizer with a local Steinberg SDK checkout. It builds a separate validator that instruments the processing fixture at the VST3 entry point. It neither modifies the installed plug-in nor suppresses the wrapper's reports.

```sh
CC=clang-20 CXX=clang++-20 bash plugin/tests/run-vst3-rtsan.sh /path/to/local/vst3sdk /path/to/development.vst3
```
