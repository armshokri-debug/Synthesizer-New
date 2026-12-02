# SY-1 product integration checkpoint

Base `51bcfa1097df9ded25b069cf3c8c3377e22c6bbc`. These changes are in the original `SY1` CMake target and its `SY1Processor`, with the existing V12 editor, class identity `Sy1x`, 16 macro IDs and `SY1STATE1` serialization. No V12 UI or preset data changes. The separate native-development target retains its prior queue behavior.

## Production path

- Project restore prepares the replacement graph off the audio thread. The callback swaps owned storage at a block boundary and publishes the new state without taking the processor's previous lifecycle mutex. The control side destroys retired graphs. A second restore waits for the retirement slot while the current graph still renders. Queue positions preserve controls posted after a restore was submitted.
- Timed production host MIDI, transport and macro functions reuse the existing V12 control handlers through a typed QuickJS argument bridge. They retain the previous normalized numeric precision and event timestamps.
- The production VST3 target forwards real host queues through the shared borrowed-queue scope. Its original 16 macros carry explicit validated points through the output FIFO and merge with existing MIDI before dispatch to the V12 handler at the original sample offsets. The production path retains JUCE's existing wrapper lock and listener policy. Explicit point dispatch is distinct from interpolation of continuous VST3 ramps and from sample-accurate changes inside every synth kernel.
- A timing fixture records total callback wall time, callback thread CPU time and the CPU time of the native graph inside the same callback. Off-CPU wall time includes time spent descheduled or blocked, along with measurement overhead; it does not identify the reason for each delay. The prior development-plugin run contained CPU durations that independently exceeded the deadline. Subtracting its separately reported maxima would not give per-callback scheduler delay.

## Gates still open

The product continues to run its legacy QuickJS control plane and original compiled graph. The rebuilt native engine has not replaced that audio path. V12 Studio still has no production native path for its mixer, timeline and recording, and full live controls/automation, fidelity, an existing Ableton-project load and 30-minute acceptance have not been qualified. The previous reported Mac performance test was on the separate development plug-in.

## Local validation build

Prepare the existing embedded editor resources offline with `plugin/prepare.sh` (local Bun and lockfile-matched dependencies) or stage the matching resource archive. With pinned JUCE 8.0.15 and a Mac SDK, `SY1_MACOS_PRODUCT=1 JUCE_DIR=... bash plugin/build-offline-macos.sh` generates the VST3 manifest, signs and verifies the bundle and writes a validation ZIP to a separate build directory. It does not invoke an installer or touch any installed plug-ins. This recipe is intended for release qualification only once the integration gates pass.

The targeted Linux headless fixture uses the original `SY1Processor`. Configure with `-DSY1_TESTS=ON -DSY1_TESTS_HEADLESS=ON -DSY1_PRODUCT_VST3_QUEUE_BRIDGE=ON` and run the CTest targets. The optional `SY1HostTest --timing-source-smoke` is diagnostic only; it is not the multi-instance matrix or the sustained acceptance workload.
