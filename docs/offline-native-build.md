# SY-1 offline native build and validation

The development target has a separate VST3 identity. Its checked-in C++ factory data contains 280 programs for the eleven original synth machines, including each machine's Init patch. The data is generated from the repository's defaults, base patches, factory patches, and built-in tuning tables. With local Node 24, use `node native/rebuild/tools/generate-presets.mjs` to regenerate it. Node is unnecessary to compile the native target. MIDI transport, arpeggiator/preset control semantics, custom tuning state, and parity of the effects and preset transitions remain incomplete.

## Local Mac build

Requirements are macOS with Xcode Command Line Tools or full Xcode, CMake 3.22+, and a local copy of the JUCE 8.0.15 source tree. If using the offline source package, verify its SHA-256 manifest and extract the separate upstream JUCE archive beside the source checkout. The build never clones or fetches dependencies. The V12/reference WebView build separately needs an already installed Bun and staged, lockfile-compatible node_modules to prepare resources.

```sh
export JUCE_DIR=/absolute/path/to/JUCE-8.0.15
bash plugin/build-offline-macos.sh
```

The script builds the architecture of the running shell. Set `SY1_ARCH=arm64` or `SY1_ARCH=x86_64` to override it. It creates an unsigned development package in `build-native-offline-<arch>`. Set `SY1_PLUGINVAL` and `SY1_VST3_VALIDATOR` to existing local pluginval and Steinberg validator executables. Set `SY1_REQUIRE_VALIDATORS=1` to require both before packaging. Repository authentication, GitHub Actions, Bun and a JS package registry are unnecessary for this native build.

This is the development identity, which can coexist with the production VST3. Quit Ableton before installation. To roll back, remove only `/Library/Audio/Plug-Ins/VST3/SY-1 Native Development.vst3` with Ableton closed, then rescan. Avoid editing or replacing the VST3 used by the original projects.

## Acceptance boundary

This does not yet meet acceptance for the integrated product. A production-ready installer can only follow parity and full integration. Run the references and focused Linux-compatible test with:

```sh
bash native/rebuild/tests/run-tests.sh
bash native/tests/perf/check_cpu_fix.sh
```

After integration, run the release fixture and capture device output with 1, 4, 6, and 8 Ableton instances at 44.1 and 48 kHz, using 32, 64, 128, and 256 samples. Include dense deterministic MIDI, live automation, recording, and preset changes, then run the sustained 30-minute fixture only after targeted gates pass. Compare latency-aligned PCM against the reference and record callback deadline, memory, mutex, MIDI and continuity evidence. A self-contained source-only build additionally requires the pinned JUCE release tree to be staged in the archive.
