# Automation subsystem — integration contract

This package is self-contained (Phase 3). Nothing outside `src/studio/automation/`,
`src/ui/automation/` and `tests/studio-automation*.test.ts` was modified. ChatGPT
owns the wiring below; no engine, persistence or panel behaviour changed here.

## Modules

| File | Role |
| --- | --- |
| `src/studio/automation/model.ts` | Pure data model: param defs, point normalization, deterministic binary-search evaluation, loop wrap, snapping. No imports except `../types` constants. |
| `src/studio/automation/lane-editor.ts` | All writes: lanes per `trackId:paramId`, atomic undo/redo with a real memory budget (64 entries / 1 MB), point clipboard, selection. |
| `src/studio/automation/recording.ts` | Read/Touch/Latch state machine, ownership policy, point thinning. |
| `src/ui/automation/lane-render.ts` | Deterministic lane HTML (SVG curve + handles) and value formatting. |
| `src/ui/automation/lane-interactions.ts` | Bound-once delegated gestures; every edit goes through `AutomationEditor`. |
| `src/ui/automation/automation.css` | Lane styling (Studio tokens, scoped classes only). |

## Renderer integration (Play/apply path)

1. Store one `AutomationEditor` per engine session (or reuse a singleton like
   `studioEngine`). Supply it with an `AutomationEditorHost`:
   `totalTicks()` → `studioEngine.getTotalTicks()`,
   `def(paramId)` → parameter definition lookup (mixer params from
   `mixerParamDefs()`, instrument/FX params from the machine definitions with
   their natural ranges).
2. **During playback**, per block (not per sample): for every track, for every
   lane whose parameter is used in that block, call
   `evaluateLane(lanePoints, def, playheadTick)`. The returned value is the
   block-level control value — feed it into the existing control dispatch the
   mixer/track engines already use (volume → `setTrackVolume`-equivalent path,
   pan → pan, instrument/FX params → the track's `setParam` path). Use the
   block's START tick so automation is sample-aligned with the block and never
   evaluated per-sample in JavaScript.
3. **Looped playback**: wrap the playhead with `wrapLoopTick(tick, loopStart,
   loopEnd)` before evaluating.
4. **Parameter range mapping**: values are natural units; map to engine units
   where the engine differs (e.g. filter cutoff in Hz) at dispatch time.
5. **Live editing while playing** is safe: lanes are immutable maps; readers
   hold the previous array until the writer publishes a new one.

## Recording integration

- Instantiate one `AutomationRecorder`.
- Mode selection (`setMode("read" | "touch" | "latch")`) — recommended UI: the
  track header automation toggle cycles Read → Touch → Latch.
- On a real control gesture (trusted pointer/knob event) while recording:
  `beginTouch(paramId, def, transportTick, value)` → feed `moveTouch` on every
  control notification → `endTouch` on release. While latched, call
  `latchTick(paramId, transportTick)` per transport tick.
- Every `RecordedSpan` returned is deterministic; commit its points with
  `editor.setLane(trackId, paramId, span.points)` (one undoable edit). For
  Touch mode, after release resume reading the lane (readAgain=true).
- **Real-time safety for the native/WASM path**: the recorder/editor never run
  on the audio thread. The audio-side integration should receive block-level
  values through the existing control-call queue (same channel the mixer uses),
  one call per block per automated parameter — no allocations, no locks.

## Project format integration

Serialize lanes as:
```json
"automation": { "<trackId>": { "<paramId>": [ { "tick": 1920, "value": 0.8, "curve": "linear" } ] } }
```
Restore with `editor.setLane(...)` per lane (or a batched `reset()` +
`setLane` sequence while `editor.reset()` clears history first — cross-project
undo must not leak, matching the region-editor contract).

## UI integration

- Render lanes with `renderAutomationLaneHtml(spec)` inside the dock (new
  "Automation" dock tab or a toggle under Piano Roll), then call
  `bindAutomationLanes({ editor, specFor, onChange, onError })` once.
- `specFor(body)` maps `data-auto-body="trackId:paramId"` back to the
  `AutoLaneSpec` (points, param def, total ticks, colour, selection, grid).
- `onChange` should persist (project autosave hooks already exist in the panel)
  and re-render the lane only.
- `onError(message)` mirrors the Studio status line contract.
- Keyboard/pointer gestures are handled inside the module; no new
  `data-st-action` values are added, so the 93-handler control acceptance
  inventory is unchanged.

## Bounds (verified by tests)

- `MAX_POINTS_PER_LANE = 4096`, deterministic same-tick collapse.
- Editor history: 64 entries **and** 1 MB retained-bytes budget.
- Recorder: default 512 buffered points with thinning, tick spacing 60, value
  epsilon 0.005.
