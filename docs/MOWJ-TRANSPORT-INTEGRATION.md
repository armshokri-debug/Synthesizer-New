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
Playwright WebKit and runs the startup-profile parity script against it. On
the Ubuntu runner WebKit 26.0 loads the app and takes a trusted Play tap,
but never reaches first PCM: the wait for `firstPcmMs` and a non-zero output
peak times out (job `145564878262`), with the container falling back to
ALSA and reporting no audio device.

So the stage attribution after the Worker reply cannot be closed on this
runner: it stops before the render clock produces its first frame, and a
profile without PCM cannot separate Worker startup, module transfer, import
evaluation and message delivery. The workflow stays in place for a bench
that has an audio device, and the earlier laboratory marks remain the only
WebKit evidence.

## Not established here

- Any physical iPad/Safari or Mac/Ableton result; use
  [MOWJ-PHYSICAL-ACCEPTANCE.md](MOWJ-PHYSICAL-ACCEPTANCE.md).
- Native deadline qualification; no native matrix was run for this change.
- WebKit cold start; the stage attribution for the remaining capacity gap is
  still open.
