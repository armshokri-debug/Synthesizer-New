# Native rebuild checkpoint

Protected reference: `e441382`. Development branch: `dev/native-engine-rebuild`.

- [x] Preserve original plug-in and web/V12 source.
- [x] Standalone C++ development VST3 playback for HQ Tehran, Tabriz, Kashan FM, Shiraz strings and Nishapur vector.
- [x] JUCE variable host-buffer spans and MIDI event offsets. The three new voice adapters call the existing instrument algorithms directly. The legacy worklet render keeps the reference quantum.
- [x] C++ allocation/deallocation probe and the existing exact DSP test command.
- [x] Separate build and validation workflow for Intel and ARM64 Macs.
- [ ] Carry automation points through the VST3 wrapper as bounded typed events and eliminate wrapper locks.
- [ ] Validate processor and wrapper with RealtimeSanitizer. The current optional instrumentation covers the processor entry, requires a supporting compiler and does not cover outer JUCE wrapper work.
- [ ] Port remaining machine patches, drum patterns and exact FX algorithms. Confirm deterministic and perceptual parity.
- [ ] Integrate original plug-in identity and state, V12 editor, arrangement, MIDI editing, recording and automation.
- [ ] Fix the three browser regressions.
- [ ] Full Release performance and 30-minute acceptance, macOS installer and physical Ableton session.

## Design and validation references

Surge XT guided separation of processor, voices and control lifetime. Its GPL-3.0 code was not copied. Signalsmith DSP and Basics are MIT, but no algorithms were imported because the task requires the original instruments and effect transfer functions. JUCE and its existing pinned SDK integration remain the plug-in framework.

- [Surge XT](https://github.com/surge-synthesizer/surge)
- [Signalsmith DSP](https://github.com/Signalsmith-Audio/dsp) and [Signalsmith Basics](https://github.com/Signalsmith-Audio/basics)
- [JUCE](https://github.com/juce-framework/JUCE) and [AudioProcessor contract](https://docs.juce.com/master/classjuce_1_1AudioProcessor.html)
- [Steinberg SDK and reference validator](https://github.com/steinbergmedia/vst3sdk)
- [Clang RealtimeSanitizer](https://clang.llvm.org/docs/RealtimeSanitizer.html)
- [Tracktion pluginval](https://github.com/Tracktion/pluginval)
- [Apple Audio System Trace](https://developer.apple.com/documentation/audiotoolbox/analyzing-audio-performance-with-instruments)

## Verified wrapper constraint

The pinned JUCE 8.0.15 source in `juce_audio_plugin_client_VST3.cpp` calls `processParameterChanges` before processAudio. MIDI-emulated controller parameters put all points into the MIDI buffer with their sample offsets. Ordinary parameters use `getPointFromQueue(paramQueue, numPoints - 1)` and set the parameter without forwarding its offset. In addition, processAudio acquires `getCallbackLock()` around the processor call. The current development VST3 therefore retains those upstream limitations. A processor-only sanitizer run cannot certify the wrapper.

## Reproduce

```sh
cmake -S plugin -B build-native -DCMAKE_BUILD_TYPE=Release -DSY1_NATIVE_DEVELOPMENT=ON
cmake --build build-native --config Release --target SY1NativeDevelopment_VST3 --parallel
c++ -std=c++17 -O3 -ffp-contract=off native/rebuild/tests/engine_test.cpp -o engine-test
./engine-test
```

Use a separate Clang build directory with `-DSY1_NATIVE_RTSAN=ON` for instrumentation. The option fails configuration if the compiler/runtime or attribute is unavailable.

Build both Mac architectures through the dedicated workflow. It stages an unsigned development installer in addition to the raw VST3. The installer targets /Library/Audio/Plug-Ins/VST3 and writes only SY-1 Native Development.vst3. For rollback, close Ableton and remove only that development bundle, then rescan. Validate its separate identity in a temporary Ableton set. At the full integration gate, capture eight simultaneous tracks with fixed dense MIDI and rapid cutoff/resonance automation at each requested rate and buffer size. Compare aligned PCM and MIDI against the reference. Use Audio System Trace to e.g. separate callback CPU consumption from scheduler interruptions, then run the complete continuous 30-minute workload. Keep copies of the production bundle and original Ableton set for rollback.
