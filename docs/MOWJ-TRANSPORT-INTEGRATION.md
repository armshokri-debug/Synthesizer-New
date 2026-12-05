# Transport state machine — engine integration

Branch `dev/mowj-transport-state`, based on `dev/mowj-architecture` at
`be0b071`. Nothing here is merged into Main (`6a96e6f`) or the public iPad
artifact (`a4c064e`), and nothing is deployed.

## Ownership

`src/studio/transport-state.ts` is the only owner of the transport's phases
and ordering. `SY1StudioEngine` no longer stores `playing`, `recording`,
`preparingRecord`, `finalizingRecord`, `sharedPreparing` or
`transportEpoch`; they are getters over the machine's state, so no second
copy can disagree with it.

| Command | Route |
| --- | --- |
| Play | `request("play")` → unlock → prepare → `settle(epoch, "ready")` → clock |
| Play behind a Stop receipt | queued under the receipt's epoch, started at its settle |
| Record from rest | one `request("record")`; `play` continues that decision instead of asking again |
| Record during playback | punch-in: capture only, the clock and backing scores keep running |
| Stop | snapshot the run, `request("stop")`, finalize, `settle`, then any queued Play |
| Pause | `request("pause")`: hold the position, finalize only what capture opened |
| Seek | refused while a start owns the graph or a recording owns the capture |

The native session stays an external owner and publishes through `adopt`,
the one transition that emits no engine action. Capture opens at the anchor
(`beginCapture`) and never during count-in, in both the shared renderer
(`makeSharedTransport`) and the legacy scheduler (`stepScheduler`).

## Verification

Only what the workflows actually ran is listed; no laboratory run is
called a physical acceptance.

| Gate | Workflow | Result |
| --- | --- | --- |
| TypeScript (`tsc --noEmit`) | DAW architecture contract | pass |
| Transport state machine, 18 cases | DAW architecture contract | pass |
| DAW acceptance contract A01–A18 | DAW architecture contract | pass |
| Full `tests/` suite (`bun test --preload … tests`) | Studio integration checks | pass |
| DSP PCM parity against pre-optimization source | Studio integration checks | pass |
| Production build (`npm run build`) | Studio integration checks | pass |
| Browser transport, MIDI workflow, mixer, four tracks, finite score, stall PCM | Studio integration checks | pass |
| Transport overlap, count-in and continuity (`scripts/mowj-transport-overlap-check.mjs`) | Studio integration checks | pass |
| Instrument page: Edit, track isolation, lossless return, uninterrupted transport | Studio integration checks | pass |
| Yazd and Tehran page geometry, tabs and section coverage | Studio integration checks | pass |
| Instrument host contract across nine city families (`scripts/mowj-instrument-host-check.mjs`) | Studio integration checks | pass |

Runs: [47477671841](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47477671841) (contract, 16 cases at that commit),
[47478730699](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47478730699) (suite, parity and build),
[47485123024](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47485123024) (full integration job green at `a7a08f4`, 1 m 35 s).

## Instrument faceplate regression — closed

Three browser gates failed on this branch with and without the transport
work: `studio-unified-edit-verify`, `yazd-design-verify` and
`tehran-design-verify`. They were measured at `9daa8c5` and at `9fcc2a6` in
one run, both failing identically (jobs `145548483894`, `145548483638`).

Root cause, from a run that reported the matched rules rather than the
symptom (job `145559838491`): `city-performance.ts` keeps one module-level
view for the standalone Tehran performance workspace, and `cityFrameView`
injected it into every city faceplate. The Studio instrument page therefore
rendered with `data-tehran-view="main"`, and each city sheet hides
`.synth-sections` and `.synth-tabs` unless that view is `sound` — so every
Studio faceplate of the sy1, yazd, tehran, tabriz, bam, isfahan and shiraz
styles was an empty shell, and the Edit gate found no rendered control to
press.

One rule fixes every city instrument instead of a patch per sheet:

- `city-performance.ts` keeps the workspace summary and its sound view in
  the standalone layout, and returns no workspace attribute for a Studio
  track faceplate. The explicit MIDI page stays, because the Studio page
  renders that one inline.
- `panel-page.ts` applies the page filter on both hosts through
  `markPanelPage`: the machine layouts also hide every `.synth-sec` that is
  not marked `.is-on-page`, and only the standalone pass applied that mark.
  The page logic lives in a module with no DOM at import time, so the
  render-only unit tests do not pull a document or window into their graph.
- `drum-export.ts` no longer requires a document to register its drag
  listener, so a non-DOM consumer of that module graph is not broken at
  import.

`scripts/mowj-instrument-host-check.mjs` holds the contract for all nine
instrument families (sy1, yazd, tehran, bushehr, tabriz, kashan, nishapur,
shiraz, kerman): every machine renders its sections, every rendered section
keeps a box, every faceplate that shows a key edits the focused track, and
returning releases the Studio host.

## WebKit startup profile

`webkit-startup-profile.yml` builds the candidate, installs the pinned
Playwright WebKit and runs the startup-profile parity script against it.

First run (job `145564878262`): the container had no audio device, the
browser reached a trusted Play tap, and the wait for `firstPcmMs` and a
non-zero output peak timed out.

Second run (job `145571885737`): a controlled virtual audio device is now
up — PulseAudio 16.1 with `mowj-out`, a 48 kHz null sink, confirmed by
`pactl` — and the same wait still times out. So the missing PCM is not the
absent device: the Linux WebKit port in this headless container does not
advance the candidate's render clock.

The stage attribution after the Worker reply therefore remains open, and it
is not obtainable from this runner. It needs WebKit on macOS or iOS (the Mac
bench or the iPad), where the earlier laboratory marks came from. The
workflow stays so that bench can run the same profile unchanged.

## Native deadline qualification

`native-deadline-qualification.yml` compiles the matrix and its arithmetic
control with the same flags, runs the control on three pinned cores, the
matrix on one, then the full Studio path with PCM hashes. Run `145571144868`
at `4d3c009`:

| Measurement | Result |
| --- | --- |
| Control, no MOWJ DSP, cores 1/2/3 | CPU peak 182.82 / 133.27 / 136.50 µs, **0 late of 4096** on each |
| DSP matrix, 32 configurations, core 2 | **0 wall and 0 CPU misses of 256** in every case |
| Tightest budget, 48 kHz / 32 frames / 8 engines | peak 156.98 µs of 666.67 µs (24 %) |
| 48 kHz / 256 frames / 8 engines | peak 1084.51 µs of 5333.33 µs (20 %) |
| Studio path, 44.1 kHz / 32 / 4 tracks | callbacks 13782, p99 154.37 µs, peak 270.48 µs, 0 misses, hash `4b3fbd19bafef145` |
| Studio path, 48 kHz / 32 / 4 tracks | callbacks 15000, p99 149.54 µs, peak 233.01 µs, 0 misses, hash `66b94726cd0ca814` |

The two PCM hashes are identical to the run that had one late callback
(`828.01 µs` at 48 kHz / 32 on callback 2292, job `145570505565`), so the
audio is deterministic while the callback tail is not: that single event is
an executor tail, not a DSP change, and it did not recur in the next run of
the same binaries. Until a bench repeats it, the 48 kHz / 32 gate stays
unqualified for the Studio path while the DSP matrix is clean.

## Not established here

- Any physical iPad/Safari or Mac/Ableton result; use
  [MOWJ-PHYSICAL-ACCEPTANCE.md](MOWJ-PHYSICAL-ACCEPTANCE.md).
- Native deadline qualification; no native matrix was run for this change.
- WebKit cold start; the stage attribution for the remaining capacity gap is
  still open.
