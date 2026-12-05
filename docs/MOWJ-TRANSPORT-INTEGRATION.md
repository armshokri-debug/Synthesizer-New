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

Runs: [47477671841](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47477671841) (contract, 16 cases at that commit),
[47478730699](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47478730699) (suite, parity and build),
[47480021341](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47480021341) (browser checks).

## Open failures that pre-date this work

Three browser gates fail on this branch with and without the integration:

- `scripts/studio-unified-edit-verify.mjs` — the original faceplate control
  does not edit the selected track.
- `scripts/yazd-design-verify.mjs` — the Yazd panel renders no sections.
- `scripts/tehran-design-verify.mjs` — the Tehran panel geometry check.

They were measured at the pre-integration commit `9daa8c5` and at
`9fcc2a6` in one run: both revisions fail the same three checks, and the
other checks pass on both. See the `compare` jobs of
[47480021341](https://github.com/armshokri-debug/Synthesizer-New/actions/runs/47480021341).

They are a real instrument-panel regression on this branch, not a
consequence of the transport work, and they are not relaxed here. The
instrument page renders zero sections and its faceplate keys do not edit the
patch, so the legacy faceplate needs its own investigation before the
integration candidate can pass this job end to end.

## Not established here

- Any physical iPad/Safari or Mac/Ableton result; use
  [MOWJ-PHYSICAL-ACCEPTANCE.md](MOWJ-PHYSICAL-ACCEPTANCE.md).
- Native deadline qualification; no native matrix was run for this change.
- WebKit cold start; the stage attribution for the remaining capacity gap is
  still open.
