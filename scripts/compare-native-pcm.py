#!/usr/bin/env python3
"""Compare the exact stress fixture: [callback, instance, frame, stereo]."""
import argparse
import json
from pathlib import Path
import numpy as np

BLOCKS = 4096
CASES = [(r, b, n) for b in (128, 256) for r in (44100, 48000)
         for n in (1, 4, 6, 8)
         if (b == 128 and n > 1) or (b == 256 and r == 44100 and n > 1)
         or (b == 128 and r == 44100 and n == 1)]

def analyze(a, b, rate, frames, count):
    if a.shape != b.shape or a.ndim != 4 or a.shape[1:] != (count, frames, 2):
        raise ValueError("fixture shape mismatch")
    if not np.isfinite(a).all() or not np.isfinite(b).all():
        raise ValueError("nonfinite PCM")
    # Block order is identical to the existing native FNV hash; compare all
    # channels/instances, not only the mixed output (which could cancel error).
    diff = a.astype(np.float64) - b.astype(np.float64)
    unequal = np.flatnonzero(diff)
    first = None
    if unequal.size:
        cb, track, frame, ch = map(int, np.unravel_index(unequal[0], a.shape))
        first = dict(callback=cb, instance=track, channel=ch,
                     sample=cb * frames + frame)
    max_abs = float(np.max(np.abs(diff)))
    rms = float(np.sqrt(np.mean(np.square(diff))))
    reference_rms = float(np.sqrt(np.mean(np.square(a, dtype=np.float64))))
    # Compare energy spectra over every complete nonoverlapping 2048-frame
    # Hann window, at the same sample rate and aligned by instance/channel.
    # This is not a psychoacoustic model or an audibility threshold.
    nfft = 2048
    win = np.hanning(nfft)
    spectral = np.zeros(3, dtype=np.float64)
    bands = [(0, 250), (250, 2000), (2000, 8000), (8000, rate / 2 + 1)]
    band_a = np.zeros(len(bands))
    band_b = np.zeros(len(bands))
    freq = np.fft.rfftfreq(nfft, 1 / rate)
    for i in range(count):
        for ch in range(2):
            x = a[:, i, :, ch].reshape(-1).astype(np.float64)
            y = b[:, i, :, ch].reshape(-1).astype(np.float64)
            n = len(x) // nfft * nfft
            X = np.fft.rfft(x[:n].reshape(-1, nfft) * win, axis=1)
            Y = np.fft.rfft(y[:n].reshape(-1, nfft) * win, axis=1)
            ax, ay = np.abs(X), np.abs(Y)
            spectral += [np.sum((ax - ay)**2), np.sum(ax**2), np.sum(ay**2)]
            for j, (lo, hi) in enumerate(bands):
                ix = (freq >= lo) & (freq < hi)
                band_a[j] += np.sum(ax[:, ix]**2)
                band_b[j] += np.sum(ay[:, ix]**2)
    def ratio_db(x, y, power=False):
        if x == 0 or y == 0:
            return None
        return float((10 if power else 20) * np.log10(x / y))
    return dict(sample_count=int(a.size), differing_samples=int(unequal.size),
                max_abs=max_abs, rms_error=rms, reference_rms=reference_rms,
                error_relative_db=ratio_db(rms, reference_rms),
                first_divergence=first,
                magnitude_spectral_relative_error=float(np.sqrt(spectral[0]/spectral[1])) if spectral[1] else None,
                band_energy_db=[dict(low_hz=lo, high_hz=min(hi,rate/2),
                                     candidate_relative_db=ratio_db(float(band_b[j]), float(band_a[j]), True))
                                for j, (lo, hi) in enumerate(bands)])

def manifest(root):
    entries = {}
    for line in (root / "capture.log").read_text().splitlines():
        if line.startswith("CAPTURE "):
            _, r, f, c, size, digest = line.split()
            key = (int(r), int(f), int(c))
            if key in entries:
                raise ValueError("duplicate capture")
            entries[key] = (int(size), digest)
    if set(entries) != set(CASES):
        raise ValueError("missing or unexpected capture cases")
    return entries

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("reference", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    rev = (args.reference / "revision.txt").read_text().strip()
    if rev != (args.candidate / "revision.txt").read_text().strip():
        raise ValueError("source revision mismatch")
    ma, mb = manifest(args.reference), manifest(args.candidate)
    report = dict(revision=rev, reference_host=(args.reference/"host.txt").read_text(),
                  candidate_host=(args.candidate/"host.txt").read_text(), cases=[])
    for r, f, c in CASES:
        shape = (BLOCKS, c, f, 2)
        size = BLOCKS*c*f*2
        if ma[r,f,c][0] != size or mb[r,f,c][0] != size:
            raise ValueError("wrong sample count")
        name = f"{r}-{f}-{c}.f32"
        for root in (args.reference, args.candidate):
            if (root/name).stat().st_size != size*4:
                raise ValueError("wrong PCM file length")
        a = np.memmap(args.reference/name, mode="r", dtype="<f4", shape=shape)
        b = np.memmap(args.candidate/name, mode="r", dtype="<f4", shape=shape)
        result = analyze(a,b,r,f,c)
        result.update(rate=r, block=f, instances=c, reference_hash=ma[r,f,c][1],
                      candidate_hash=mb[r,f,c][1])
        report["cases"].append(result)
        print("PCM_COMPARE", json.dumps(result, allow_nan=False), flush=True)
    args.output.write_text(json.dumps(report, indent=2, allow_nan=False)+"\n")

if __name__ == "__main__":
    main()
