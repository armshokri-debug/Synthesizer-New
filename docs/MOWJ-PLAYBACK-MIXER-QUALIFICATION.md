# MOWJ playback latency and mixer qualification — 2026-12-06

Baseline (0c594bf, run 47639519380) and Worker prewarm (73868fc, run 47641648234) both passed the software gates. Observed Play-to-first-rendered-PCM in milliseconds:

| Configuration | Baseline cold | Prewarm cold | Baseline warm samples | Prewarm warm samples |
|---|---:|---:|---|---|
| Chromium development | 107 | 87 | 5, 8 | 3, 10 |
| Chromium production | 110 | 109 | 2, 5 | 8, 3 |
| WebKit development | 794 | 735 | 13, 20 | 10, 11 |
| WebKit production | 635 | 648 | 10, 12 | 30, 7 |

These are single observations on separate CI runners, not paired benchmarks or physical iPad latency. No stable cold-start improvement is established. Keep full capacity qualification; do not lower its workload. The browser test now enables existing startup traces by default (explicit MOWJ_STARTUP_PROFILE=0 disables them). The mixer regression additionally captures an opt-in fixed 8192-frame stereo window from the acknowledged playback frame, correlates the startup mixer's command ID and applied frame, and reports peak, settled RMS, repeated-run maximum absolute/RMS differences and first divergent sample. The old peak gate remains intact; an additional aligned peak gate uses the same threshold. No DSP or mixer smoothing changes are made; the remaining issue requires evidence before changing the algorithm. No public deployment or Main change.

Physical iPad and Mac/Ableton qualification remains outstanding.

## Reproduced red gate (0413944, run 47645618479)

A real mixer failure assertion was reproduced: peak ratio 0.94497, above the 0.90 gate. However the same aligned sample window has settled RMS 0.007062 versus 0.020669 (ratio 0.342), and every startup mixer command was acknowledged exactly 128 frames before transport. Unchanged live restarts already differ from frame zero; their maximum absolute errors (0.06799–0.09095) exceed the reference signal peak (0.05214). The live signal is not a repeatable gain reference. The native mixer has an intentional 12 ms exponential smoothing law, and the parked graph preserves DSP state; peak comparison during the attack does not isolate a gain change.

The regression now separates two acceptance cases:
- Actual live graph: keep reuse/receipt checks and the numeric 0.90 reduction limit on settled RMS versus all five live references. Log the original transient peak ratio, including any result above 0.90.
- Actual retained graph, one live route and one frozen stem: use identical PCM on both starts, exact unchanged-repeat verification, retain both original 0.90 peak gates, and compare every stereo sample with the expected frame-anchored 12 ms gain ramp. The settled gain must match 0.31/0.83 within 0.01; max/rms ramp errors must be <=1e-5/1e-6 respectively.

This changes the live test's measured statistic, not the numerical reduction threshold, and adds a strictly controlled peak/PCM test. It does not claim that all live DSP differences are benign or that the parked effect-tail lifecycle is solved. Do not clear oscillator/effect state, change the smoothing law, or rebuild the graph to make the test pass. The actual tests must pass before accepting the change.

Worklet preloading (0413944) reduced the observed development WebKit first PCM to 541 ms, while production was 732 ms (previous 723/659). Registration still took 611 ms in production, and the concurrent capacity measurement took 410 ms in development. No stable cold-start improvement is established. The exact worklet/Worker scheduling contention and retained effect-tail lifecycle remain open.

## Deterministic mixer result (1b447ed)

The controlled frozen-stem repeat matched every sample (maximum absolute and RMS error zero). Target gain 0.3734939759; measured settled ratio 0.3737494689, peak ratio 0.4950771313, maximum ramp error 3.4584e-7 and RMS ramp error 4.4774e-8. Live settled RMS ratio against the lowest repeat was 0.403739. This verifies the actual mixer gain law, not deterministic restart of a stateful synth. WebKit cold PCM 575/649 ms remains open; capacity and worklet registration alternate as critical path.

## Independent cross-platform capture

The earlier Ubuntu and macOS ARM runner hashes disagree in six 128-frame cases (both rates, 4/6/8 engines) and three 256-frame cases (44.1 kHz, 4/6/8 engines). Intel and Ubuntu hashes matched all 32 cases. The new capture mode preserves the original 4096-block fixture and captures all samples for those nine cases plus a 128-frame/44.1 kHz/one-engine exact control. Captured runs are not timing qualification; file writes and buffer collection are outside measured render scope. The comparison reports absolute and RMS error, first divergent sample and instance/channel, magnitude spectra and band energy deltas. No audibility claim follows from a hash mismatch. No DSP or shipping files are changed.

## Cross-platform PCM result (379ccc2)

Independent Ubuntu and macOS ARM captures completed successfully. The control matched bit-for-bit; all nine historical mismatch hashes were reproduced. Maximum absolute error was 2.9802322387695312e-8, worst RMS error 8.672884592666635e-11, relative error -183.98 to -193.44 dB. The first divergence was sample 333652 at 44.1 kHz or 410922 at 48 kHz, instance 1, left channel. Maximum relative magnitude-spectral error 3.5456976791388834e-10. These are tiny numerical differences in the scoped fixture, not evidence of audible degradation. No DSP modification is justified by these data.

## Gesture ownership and startup contention

The global capture-phase unlock previously called standalone prepareAudio for every first gesture, including the first Play in the shared Studio. It constructs a standalone synth FX bus and begins independent HQ voice-worklet registration, although Studio transport does not use either. The new route uses the existing context/unlock mechanism, starts only the Studio processor registration on an active shared Studio or its explicit open gesture, and lets the actual audition/standalone note paths initialize their own engines on demand. Native/plugin and non-candidate routes remain unchanged. No context is created before a gesture and no capacity check is skipped. The browser check now observes real addModule calls and verifies one successful Studio registration and no standalone HQ registration on the arrangement-only path. Actual latency improvement remains to be measured; this does not establish a physical iPad latency result.

## Initial context and qualified standby architecture

The isolated gesture path (1d09281) verified one Studio registration and no independent synth worklet, but WebKit production first PCM remained 775 ms (registration 756 ms); Chromium production was 220 ms on that runner. No stable cold-start gain was shown. Module registration is tied to the actual AudioContext, so warming only a generic Worker cannot eliminate that cost.

The candidate now attempts creation of the single shared AudioContext when Studio becomes active. This intentionally changes the previous no-context-before-gesture policy for the Studio candidate only: no explicit resume, silent unlock buffer, transport or user audio is started by this preparation. A newly created suspended context is eligible for an already existing parked standby graph, including mandatory actual-rate capacity qualification. OS interruption of an existing context is not treated as preactivation. Any preparation failure leaves the normal trusted-gesture path available. The first Play resumes before awaiting any pending standby acknowledgement. Initial standby is valid for at most 60 seconds from preparation start and only for its exact project/control signature; edits and expiry force fresh preparation, not reuse of a stale qualification. Already-played retained graphs keep the existing lifecycle. Native and legacy audition paths are unchanged.

The browser test keeps the immediate first-Play case and adds one fresh production WebKit context after a 1000 ms project-opening dwell on the same runner. It records context state, completed registrations, standby readiness and actual first PCM, and rejects explicit resume before a gesture. This is not a physical-device latency or autoplay qualification.

Visibility, focus and pageshow recovery now require a previously unlocked context, preventing the newly prepared context from being resumed by lifecycle events before a user gesture. Recovery for a previously unlocked context still works across OS suspension.

## Retained graph Stop / tail lifecycle

Previously park immediately stopped native rendering even when the previous note or effect still had audio history. A later Play could resume that frozen history. The retained-graph park path now advances the existing native stopped renderer (no MIDI dispatch or advancing song clock) until the protected output has remained below the existing -100 dBFS first-PCM threshold for two continuous seconds. This guard exceeds the native delay's 1.5 s maximum tap and avoids sleeping during an ordinary delayed repeat. Initial standby is still DSP-idle. An early Play leaves the drain on the same renderer; the existing scheduled transport/mixer command ordering is unchanged. Stopped-tail measurements are separate from playback diagnostics. There is deliberately no arbitrary time cutoff of an audible tail: a long decay or persistent signal can continue to consume DSP while stopped. This is scoped to reusable stopped graphs, not arbitrary graph migration or project closure; cancellation/disposal retains its existing semantics. The new control test checks an injected delayed repeat and idle behavior; the real WASM test compares stopped PCM and early restart against a continuously rendered native reference at 44.1/48 kHz. No native/WASM binary or sound-engine algorithm has changed.

## Physical first-Play feedback after Pages publication

Pages verification for 76d0e71 completed. Physical iPad feedback reports a slow first Play and fast restarts. The latest hosted WebKit production first PCM was 106 ms with no dwell and 31 ms with one-second dwell. Two code-level gaps were identified independently of the physical cause: initial standby expired after 60 seconds with no proactive renewal, and the renderer-ready timeout could expire while a suspended Safari context delayed processor construction. This candidate preloads modules/Worker on the iPad landing page, starts the parked processor readiness deadline on activation, and renews the exact admitted workload before expiry without graph reconstruction, rejecting a reduced budget or changed generation. No capacity threshold or DSP algorithm changes. Trace separates tap-to-handler, tap-to-rendered PCM and observed UI delay. Hardware latency is not yet verified.
