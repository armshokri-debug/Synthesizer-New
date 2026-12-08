# MOWJ Studio RC1 — isolated integrated qualification

Candidate source: `b9b01eb8bbc32dc69ba0b4762081851be8b1bb11` (PR #13 head inspected on 2026-12-08).
Published Main at inspection: `830cffdd692c0a77539442d26df34ec3f39af836`.

## Composition
- GitHub ancestry verifies architecture `06266556247eb3f91062adbdf27e437230c69321`, MIDI #8 `f8dc489742b001c630e9d9e46563d9ff83973749`, mixer #9 `1a3156468b138480931be6df50ed74999691441f`, and arrangement #10 `db4a09a62252c56d806430ddc7d4cc4f77102fa9` are already ancestors of this source. Do not reapply them.
- #11 diverges by two commits but its eleven automation package files were compared directly. Seven are byte-identical: integration doc, lane editor, recorder, lane interactions and three model/editor/recording tests. The other four retain subsequent candidate changes: dock CSS, lane path formatting, finite loop/grid guards, and corresponding UI fixture. Preserve the integrated versions; do not overwrite them with the older parallel branch.
- PR #7 is a separate historical integration from an older baseline, not a verified ancestor. Its outstanding timing/recording acceptance requirements need review against the current implementation rather than wholesale merge.
- No application source, lockfile, preset, renderer artifact, production deployment, plugin identity or original branch is changed by this qualification setup.

## Required evidence on this exact candidate
All enabled workflows must finish successfully on the same SHA. Existing suites are reused, not replaced by smoke tests.
1. Legacy/pinned-resource regression: lint, unit tests, control inventory, PCM, Chromium/WebKit, production build, renderer parity and transport/recording.
2. Stored-project restoration: both browsers, published/verified comparison, dense Play/Record timing.
3. Shared automation: newly built pinned Emscripten WASM, PCM, live timing, Touch/Latch, restore and freeze checks.
4. Native core: C++ playback/automation/capture and allocation tests.
5. Native product: Intel and Apple Silicon, production identity, pluginval and Steinberg qualification via existing script.
6. External audio input: Chromium/WebKit, byte-exact recovery and asset tests.
7. Automation editor/legacy offline PCM and browser gestures.

The candidate stays opt-in. Do not promote it based on an earlier branch's green result. No Pages publish, merge to Main, hardware claims or release authorization. Physical iPad/Ableton testing, sustained zero-dropout/deadline qualification and full preset parity remain separate. Review any failed or skipped gates before requesting release approval.

## RC1 gate correction
Run 48123762963 passed lint, all 321 unit tests and controls, then rejected the V2 fixture against the pinned pre-automation WASM. Preserve fail-closed ABI validation. The shared regression now explicitly generates a genuine V1 project, while the default native host fixture continues to exercise V2. Run the same V1 regression against freshly built automation WASM in addition to existing V2 ABI/adapter/browser PCM probes. No renderer or DSP behavior is changed. Fresh exact-head CI is required.

## Second RC1 findings
- Run 48125466861 passed the repaired WASM regression; Chromium shared transport then reported a repeated 128-frame recorder callback at 44.1 kHz (expected 235648, actual 235520; identical previous/current AudioContext time). The strict recorder correctly rejected it. Root cause remains unverified; do not suppress or fabricate missing frames. Keep this release gate open and retain the exact evidence.
- Run 48125466778 failed the native control fixture on both Mac architectures: the synchronous EndTake command was followed by an already queued mixer notification before the awaited pause resolved. The fixture also never selected Touch and previously bypassed only the export gate. The correction explicitly enables the same candidate build flag in the Node fixture loader, selects Touch, and checks synchronous EndTake ordering and exactly-once behavior while permitting only legitimate subsequent mixer notifications. Native production code is unchanged. Requalification required.

## Scheduled PCM capture candidate
Chromium restore run 48129105491 failed dense-immediate-record: recorder expected frame 24320 but received 24448, before the renderer's confirmed transport start 29996. Previous general run also reported a repeated quantum. Initial shared Record now requests callback readiness without collecting PCM, then arms the recorder at the renderer's exact scheduled start frame. Count-in/initialization frames are outside the take. The first partial quantum is trimmed at the source; missed start, repeated or missing in-take quanta remain terminal. Existing punch-in, external and standalone capture behavior is unchanged. Both recorder sources are synchronized and deterministic tests cover two sample rates, sub-quantum boundaries, pre-start gaps, and late/repeated/missing in-take frames. No claim of solving actual in-take device clock discontinuities or physical dropout immunity. Intel VST3 succeeded on 6dc22d3; ARM and general runner were cancelled. All gates must requalify.

## RC2 integration handoff
RC2 descends from exact green DSP head 288feb023faee7c55eeb91d1806c40fc56bf075e, including RC1 and MIDI timing fixes. No product source changes in the handoff. Previous RC1's pinned WASM predates optimized DSP and automation ABI, so a new read-only workflow builds exact current WASM with emsdk 3.1.74, verifies browser gesture, automation, 100-track independent assets and actual restore of the same hashed artifact in Chromium/WebKit. The package job only runs after both browser restore gates. Intel and ARM VST3 packages reuse the exact validated binaries and existing isolated installation/qualification scripts. Separate legacy UI, external input, native core and MIDI/DAW checks rerun on RC2. All final tests and private device acceptance remain open until receipts exist. No merge or deployment.
