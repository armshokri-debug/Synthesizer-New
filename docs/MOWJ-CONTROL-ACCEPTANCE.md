# Studio control acceptance — actual input and confirmed results

Physical iPad feedback on the released 0301222 build: first Play faster, Record not working. Do not equate programmatic engine calls or a green startup fixture with a passing button.

## Changes and invariants

- Reuse the prequalified stopped renderer for Play and Record, including count-in, only if the existing exact workload validation accepts it. Drum edits and changed armed/frozen tracks still go through the capacity checks.
- Load the recorder from its same-origin static module on the web. Keep the existing embedded native-WebView source byte-for-byte; tests compare the implementations. Failed registrations are evicted and retried once on a real Record. Preload after the playback renderer is ready rather than competing with its critical path.
- Require the real recorder's first render receipt before arming PCM capture; no successful UI state from a missing recorder. Preserve the existing sample-accurate scheduling lead, memory/time limits, count-in and take semantics. Stop cancels pending capture and stale epochs.
- Preserve trusted button identity through pointerdown/up/click even when unrelated asynchronous engine notifications request a full render. Do not dispatch on pointerdown, synthesize duplicate clicks, or change destructive-action confirmations. Display pending state separately from confirmed recording. Catch synchronous control errors and transport promise failures.
- Punch-in waits for exact live routing and current ARP settings, not for needless synchronization when they already match. No native engine changes.

## Acceptance

The new Chromium/WebKit iPad-viewport suite uses trusted tap/click/keyboard input on actual rendered controls. It injects a single recorder fetch failure, requires retry and real non-silent WAV plus MIDI events from cold Record and live punch-in, confirms graph identity, tests Stop/Pause/rewind and canceled count-in, tests a forced redraw during a held button, and exercises actual settings, track, workspace and browser actions. It logs observation latency and a precise action inventory. A handler's presence is not functional acceptance. Other existing suites continue testing DSP, MIDI/ARP, drum recording, edit gestures and project/score integrity. The logged notVerifiedByThisSuite set is explicitly open for complete touch acceptance (including dialogs, project import/export, other instrument controls and hardware MIDI). Physical iPad timing and actual sound still require device verification.

Project import had an additional definite lifecycle defect: the input element was replaced immediately after its chooser opened, and asynchronous Save & Continue could lose user activation. A persistent chooser now opens in the trusted gesture; the selected file is validated before asking about unsaved edits. Project Save displays its in-flight state immediately. The trusted-input suite also exercises persistence, independent Save As, rename/cancel, opening saved data, real project download/import, favorites, and timeline zoom. Every independent browser suite runs even after another fails, preserving its actual exit status.
