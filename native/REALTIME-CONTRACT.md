# SY-1 native audio and the V12 interface

Approved UI reference for Tehran, Yazd and Tabriz: gh-pages commit `03928d56f3dc74babef90c9ee760c44652833166`.
Remediation baseline: `fda7b32378e677ff3f6412be232f68fd1b2c5d25`.
Development is on local branch `audit/native-realtime-acceptance`.

## Compatibility in this branch

The current WebView bridge still takes named commands with JSON arguments and emits the existing host, macro and scope updates. Existing serialized plug-in states and the 16 automation parameter IDs retain their format. Numeric DAW events reach the same handlers with the existing numeric rounding and offsets. UI writes may use heap memory on their producer thread. The callback reads queue slots in place, without taking the producer mutex. `post` returns false when the queue is full and `droppedUiCommands()` exposes the cumulative count. The existing editor has no rejection recovery handshake.

The callback still embeds QuickJS. This branch is not an allocation-free audio engine. Strings DSP uses a fixed-size smoother list. Plug-in source removes allocating temporary numeric C++ strings, reserves the input vector to the declared limit and maintains equal-time output MIDI ordering without a temporary stable-sort buffer. The separate JUCE callback was not built or measured in the Linux environment. Legacy callback lifecycle/state mutexes, QuickJS work, graph-node construction and MIDI buffer growth are outside those fixes.

## Proposed native boundary for V12 integration

- On the control side, translate V12 commands, presets and saved state into stable numeric IDs and prepared snapshots. Use a versioned capability/schema handshake. Preserve existing macro IDs and state migration.
- On the audio side, consume bounded fixed-size events carrying an absolute sample frame, sequence number, target and typed payload. Use distinct queues for realtime host data and control work. Validate positions and capacity before publishing, report queue pressure to the control thread and acknowledge snapshot generations before reclaiming memory.
- Share the sample clock for note, drum, automation and record start/stop events. Hand recorded audio, MIDI and meters back through preallocated streams. Serialize files outside the render callback. Keep the event-offset, equal-frame order and host latency contract in acceptance tests.
- Build macOS VST3 with the JUCE wrapper and validate in Ableton on the intended Mac. For iPadOS, use an AUv3 instrument app extension and a native containing app sharing the DSP core. Verify the approved V12 UI and touch controls in the platform host. See https://developer.apple.com/documentation/audiotoolbox/incorporating-audio-effects-and-instruments.
- Use Pages for static V12 web assets or a separate browser runtime. The VST3/AUv3 binary is hosted by the native application and OS. Browser DSP, if needed, requires a distinct WebAssembly/AudioWorklet build and separate realtime and parity acceptance.

## Prepared renderer

`host/realtime_core.hpp` is a standalone C++ renderer with no QuickJS dependency. It is separate from the JUCE production callback. A control thread constructs the fixed topology, prepares the existing FX graph and transfers ownership of immutable stereo drum PCM. Destruction is also a control-thread operation, after rendering has stopped. The API does not publish or swap graph generations.

A single producer publishes typed events in monotonically increasing absolute sample-frame order. Equal-frame events preserve publication order. Invalid events and full input queues return false. A single consumer reads the 8,192-frame stereo capture stream. Late events are applied at the first available frame and counted. Drum voice exhaustion and capture overflow have independent counters. Check all counters and producer return values when validating a workload.

The current command set covers note-on and note-off with voice ID, velocity and cents, drum hits by PCM asset index, output gain and PCM capture start/stop. The prototype rejects MIDI note 0 because the legacy worklet adapter treats it as an unspecified note. The host sees 128 frames of explicit lookahead latency. Effects can contribute their own signal latency. Captured frames use the engine sample clock before the host lookahead. The 128-frame internal render remains concentrated in a single host callback when the host buffer is smaller.

Full integration requires a native representation for the procedural drum state and every control, preset, tuning, MIDI and automation operation. The callback must also consume real host transport, seek and loop events, publish live edits with generation acknowledgments and return MIDI and audio recording streams. Keep the existing bridge active until those paths have passed parity and deadline validation.

Run the targeted Linux harness from the repository root:

```sh
c++ -std=c++17 -O3 -pthread native/tests/realtime_core_test.cpp \
  -Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc,--wrap=free,--wrap=pthread_mutex_lock,--wrap=pthread_mutex_trylock \
  -o /tmp/sy1-realtime-core-test
/tmp/sy1-realtime-core-test
```
