# SY-1 Phases 5 and 6

Source base: `191169c0f0ce7e6a707d4061d1893ba082502503`, verified against the product-path bundle. The original `SY1` target keeps the `Sy1x` VST3 class, the 16 `macro1` through `macro16` IDs, and the `SY1STATE1` envelope. No installation, project writes, publication, or UI design edits were performed.

## Phase 5 — FAIL

The production processor now renders through the rebuilt C++ `Engine`. The editor uses the original bridge. Its V12 model resolves machine and parameter defaults, edits, preset and kit changes, tuning, vector paths, pattern state, tempo, and macro controls on the control side. QuickJS still loads the compatibility model to resolve V12 state. The production callback never renders the legacy graph or hands control back to QuickJS. The C++ callback receives a published snapshot and bounded MIDI events, generates drum pattern audio and outputs GM drum MIDI with a 60 ms gate. Incoming DAW drums are not echoed.

The native Studio mixer, timeline, MIDI editor and full recording path are not connected. The independent V12 web project remains unchanged and its 185 unit tests pass. Native parity for every V12 instrument, effect, tuning change, MIDI-learn behavior and archived preset is incomplete. The rebuilt engine's existing drum and FX fidelity limits still apply. The old playback source is available in the bundle at the base commit. The separately identified development VST3 has not replaced the product.

## Phase 6 — FAIL

The production source handles available macro mappings through the original VST3 queue IDs and uses continuous interpolation between valid normalized points. It applies choices discretely and numeric settings using V12 range and step metadata. Project load prepares the compatibility model on the control side, publishes bounded immutable patch storage, refreshes the editor through a generation number, and removes stale editor MIDI from older restore generations. Unsupported DSP targets and native Studio do not reach complete automation coverage.

The production-identity VST3 was compiled and loaded headlessly on Linux. The Linux component fixture checks continuous automation against different host offsets at 44.1/48 kHz and at all four prescribed buffer sizes. It also checks legacy state-envelope restoration, MIDI onset and dense MIDI handling. The production processor fixture covers the original 16 macro IDs, a synthesized legacy state document, restore epoch behavior, pad hit output and host MIDI echo suppression. A syntax-only validation compiled the existing editor source with the WebView enabled. There was no end-to-end live WebView host test, real Mac/Ableton project validation, or universal real-time claim. Normal production VST3 rendering uses the bounded JUCE wrapper overlay. The stock FL Studio-specific lifecycle guard remains, and the host test does not qualify AU, Standalone or every host/transport workload. See the final validator transcripts under `evidence/`.

## Signed macOS validation procedure

The source package supplies the pinned JUCE 8.0.15 archive and the matching embedded V12 resources. The build uses a local Xcode SDK and CMake. Run `Build-SY1-Validation.command` from the extracted package. It verifies the manifest, compiles the original VST3 target, signs after JUCE creates the VST3 manifest, verifies the bundle with `codesign`, and writes a validation ZIP outside the installed VST3 directories. Its order and early stop on sign failure were tested with mocked tools. No macOS binary was built in this environment. Keep the validation bundle outside any VST3 scan locations while the release gates are open.
