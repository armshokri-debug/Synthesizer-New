# Saved-project readiness audit

Baseline: published product candidate 4c622a52c80c5bfebcc65c8f5b333eb25f599acd, shipped by Main 830cffdd; exact web artifact from green run 47662584206. Architecture aac16ce4 differs from Main only in tests and documentation. No production changes in this audit branch.

## Source findings (not measured causes yet)
- main.ts: enterStudioMode gates native restore only; web open does not await readyHydrate. Edit MIDI does await it. A saved project can replace default tracks after Studio is exposed.
- storage.ts loadAutosave validates, then engine.loadProject validates again, stops and clears old graph, rebuilds every track. Standby readiness is not a project lifecycle barrier.
- shared standby is debounced, exact-project qualification is necessary; playShared waits for standby or prepares a graph and recorder on demand. Do not bypass qualification, cache invalidation or Safari gesture rules.
- studio-panel.ts change notifications compute a content signature over all track events and schedule autosave even for many transport-only notifications. Pagehide and visibility flush need separate data-loss review.
- Existing browser startup tests build a synthetic arrangement in the current document after readiness; they don't measure a true stored-project reload.

## Baseline methodology
Use exact published bytes, real IndexedDB saves/readback, reload the same origin, actual trusted Studio/Play/Record taps, persisted content checks, real PCM and recording receipts. Small and dense workloads; compare immediate and prepared start, and a separate deliberately delayed autosave-read race (never blend its injected delay into natural timing statistics). Record raw per-stage evidence, not just averages or green flags. Every scenario runs even if another fails; the baseline is allowed to expose failures, not relax the gate. Repeat the identical fixtures and method on the candidate after architectural changes. No user storage access or physical hardware claims.

## Candidate design constraints
Single project lifecycle owner, project generation/revision, cancel superseded work, prepare exact project before exposing transport readiness, visible loading/error state, synchronous gesture unlock with suspended-context distinction; keep Play/Record data-safe on restore/switch, preserve audio tails and recording. Avoid duplicate validation or compilation only if the existing validated immutable ownership contract is preserved. Separate project edits from transport/UI status and autosave. Preserve original data and existing 87 rendered-handler acceptance. Compare startup phases and total opening-to-PCM, not merely moving the wait earlier. No changes until baseline evidence and review.
