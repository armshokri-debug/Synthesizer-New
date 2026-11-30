# Consolidated development candidate — not released

Source pins:
- Web audio stability: 49f9411a7b7b995221e80e8c853af6767f26a9d4
- Studio/MIDI integration: 227ded5d675d076fb37fb36f242ebf3b0961c916
- Native conservative state publication: af4d2d6b8174aff8c0747549693910512abbb075

Reconciled overlapping Studio engine changes explicitly, retaining finite-score live-note fallback, finite drum buffering and MIDI arrival capture. Native paths were verified identical to their original baseline before applying the prior state publication fixes. The pinned old macOS workflow is excluded because it checks out another commit. No test runs are claimed for the combined revision. Default experimental score configuration remains as in the audio stability branch. Production still uses QuickJS; rebuilt native C++ checkpoint unavailable in this repository. Not V10/V12 visual parity, fully sample-accurate automation or real-time safe native acceptance. Preserve original branches and main. Final comprehensive verification and physical device acceptance required before any merge or release.
