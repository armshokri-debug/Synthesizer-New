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
