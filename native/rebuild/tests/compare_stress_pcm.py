"""Compare complete portable float32 captures, with no audibility pass/fail assumption."""
import json
from pathlib import Path
import sys

import numpy as np


def compare(reference, candidate, frames, count):
    shape = (4096, count, frames, 2)
    a = np.memmap(reference, dtype="<f4", mode="r").reshape(shape)
    b = np.memmap(candidate, dtype="<f4", mode="r").reshape(shape)
    if not np.isfinite(a).all() or not np.isfinite(b).all():
        raise ValueError(f"Nonfinite PCM in {reference.name}")
    delta = b.astype(np.float64) - a
    # Search in time order, independent of the on-disk instance-major stride.
    changed = np.flatnonzero((a.view("<u4") != b.view("<u4")).transpose(0, 2, 1, 3))
    first = None
    if changed.size:
        block, offset, instance, channel = np.unravel_index(changed[0], (4096, frames, count, 2))
        key = (block, instance, offset, channel)
        first = dict(sample=int(block * frames + offset), instance=int(instance), channel=int(channel),
                     reference=float(a[key]), candidate=float(b[key]))
    # Welch-style averaged spectra per instance and channel, with non-overlapping Hann windows.
    nfft = 4096
    window = np.hanning(nfft)
    def spectrum(pcm):
        signal = pcm.transpose(1, 3, 0, 2).reshape(count, 2, -1, nfft)
        return np.mean(np.abs(np.fft.rfft(signal * window, axis=-1)) ** 2, axis=-2)
    power_a, power_b = spectrum(a), spectrum(b)
    significant = (power_a >= power_a.max() * 1e-10) & (power_a > 0)  # −100 dB power floor
    dba = 10 * np.log10(np.maximum(power_a[significant], 1e-300))
    dbb = 10 * np.log10(np.maximum(power_b[significant], 1e-300))
    db_delta = dbb - dba
    return dict(firstDivergence=first, differingSamples=int(changed.size),
                maxAbsError=float(np.max(np.abs(delta))), rmsError=float(np.sqrt(np.mean(delta**2))),
                spectralMaxAbsDb=float(np.max(np.abs(db_delta), initial=0)),
                spectralRmsDb=float(np.sqrt(np.mean(db_delta**2))) if db_delta.size else 0)


if __name__ == "__main__":
    reference_dir, candidate_dir = map(Path, sys.argv[1:])
    references = sorted(reference_dir.glob("*.f32"))
    if len(references) != 9 or {p.name for p in references} != {p.name for p in candidate_dir.glob("*.f32")}:
        raise ValueError("Both inputs must contain the same nine complete PCM captures")
    for reference in references:
        rate, frames, count = map(int, reference.stem.split("-"))
        print(json.dumps(dict(rate=rate, blockFrames=frames, instances=count,
                              **compare(reference, candidate_dir / reference.name, frames, count))))
