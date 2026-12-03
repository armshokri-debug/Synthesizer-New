#!/usr/bin/env python3
"""Generate the test session fixture and validate hardware capture evidence."""
import argparse
import csv
import hashlib
import json
import math
import platform
import shutil
import struct
import subprocess
import wave
from pathlib import Path

RATES = (44100, 48000)
BUFFERS = (32, 64, 128, 256)
DURATION = 1800
ROOT = Path(__file__).resolve().parent


def vlq(value):
    out = [value & 127]
    while value > 127:
        value >>= 7
        out.append((value & 127) | 128)
    return bytes(reversed(out))


def midi_fixture(path, seconds=DURATION):
    ticks_per_beat = 480
    end = int(seconds * 2 * ticks_per_beat)
    chunks = [b"\x00\xff\x51\x03\x07\xa1\x20" + vlq(end) + b"\xff\x2f\x00"]
    for lane in range(4):
        channel = lane if lane < 3 else 9
        step = 960 if lane < 3 else 240
        notes = (48 + lane * 5, 55 + lane * 5, 60 + lane * 5) if lane < 3 else (36,)
        events = []
        for tick in range(0, end, step):
            length = min(step - ticks_per_beat // 8, end - tick - 1)
            for note in notes:
                events.append((tick, 0x90 | channel, note, 96))
                events.append((tick + length, 0x80 | channel, note, 0))
            if lane < 3:
                events.append((tick + length // 2, 0xB0 | channel, 1, (tick // step * 7) % 128))
        previous = 0
        data = bytearray()
        for tick, status, a, b in sorted(events):
            data += vlq(tick - previous) + bytes((status, a, b))
            previous = tick
        data += vlq(end - previous) + b"\xff\x2f\x00"
        chunks.append(data)
    path.write_bytes(b"MThd" + struct.pack(">IHHH", 6, 1, len(chunks), ticks_per_beat)
                     + b"".join(b"MTrk" + struct.pack(">I", len(chunk)) + chunk for chunk in chunks))


def prepare(folder):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "captures").mkdir(exist_ok=True)
    fixture = folder / "MOWJ-4-Live-30min.mid"
    midi_fixture(fixture)
    for rate in RATES:
        generate_loopback(folder / f"loopback-{rate}.wav", rate)
    manifest = folder / "hardware-matrix.csv"
    if not manifest.exists():
        with manifest.open("w", newline="") as stream:
            out = csv.writer(stream)
            out.writerow(("sample_rate", "buffer_frames", "capture_file", "audible_clicks",
                          "host_dropouts", "graph_and_automation", "cpu_average_pct",
                          "cpu_peak_pct", "loopback_file", "tester_notes"))
            for rate in RATES:
                for block in BUFFERS:
                    out.writerow((rate, block, f"captures/{rate}-{block}.wav", "", "", "", "", "",
                                  f"captures/loopback-{rate}-{block}.wav", ""))
    host = {"platform": platform.platform(), "processor": platform.processor(),
            "fixture_sha256": hashlib.sha256(fixture.read_bytes()).hexdigest()}
    for label in ("source-commit", "architecture", "SHA256"):
        metadata = ROOT / f"{label}.txt"
        if metadata.is_file():
            host[label] = metadata.read_text().strip()
    if shutil.which("system_profiler"):
        host["audio_devices"] = subprocess.run(
            ["system_profiler", "SPAudioDataType"], capture_output=True, text=True, timeout=30
        ).stdout
    (folder / "host.json").write_text(json.dumps(host, indent=2))
    print(folder)


def generate_loopback(path, rate):
    silence = bytes(rate * 4)
    pulse = b"".join(struct.pack("<hh", n, n) for n in
                     (int(4096 * math.sin(2 * math.pi * 1000 * i / rate))
                      for i in range(rate // 50)))
    with wave.open(str(path), "wb") as target:
        target.setparams((2, 2, rate, 0, "NONE", "not compressed"))
        target.writeframes(silence)
        for _ in range(8):
            target.writeframes(pulse + silence[len(pulse):])


def loopback_latency(path):
    """Read pulse arrival times from synchronized reference and return channels."""
    with wave.open(str(path), "rb") as audio:
        rate = audio.getframerate()
        if rate not in RATES or audio.getnchannels() != 2 or audio.getsampwidth() != 2:
            raise SystemExit("Expected a synchronized stereo 16-bit loopback WAV at 44100 or 48000")
        edges = [[], []]
        frame = 0
        last = [-rate, -rate]
        while raw := audio.readframes(65536):
            for samples in struct.iter_unpack("<hh", raw):
                for channel, sample in enumerate(samples):
                    if abs(sample) > 1024 and frame - last[channel] > rate // 2:
                        edges[channel].append(frame)
                        last[channel] = frame
                frame += 1
    if any(len(channel) != 8 for channel in edges):
        raise SystemExit("Expected eight detected pulses on each channel. Check routing and levels.")
    offsets = [right - left for left, right in zip(*edges)]
    if any(offset < 0 or offset > rate // 4 for offset in offsets):
        raise SystemExit("Ambiguous return-pulse timing. Check reference and return channel assignments.")
    return {"rate": rate, "offset_samples": offsets,
            "offset_ms": [round(1000 * offset / rate, 3) for offset in offsets]}


def inspect_wave(path, rate, duration=DURATION):
    with wave.open(str(path), "rb") as audio:
        if audio.getframerate() != rate or audio.getnchannels() != 2 or audio.getsampwidth() not in (2, 3):
            return "Expected stereo 16/24-bit integer PCM at the requested rate"
        if audio.getnframes() < duration * rate:
            return f"Capture shorter than {duration} s"
        width = audio.getsampwidth()
        peak_limit = (1 << (width * 8 - 1)) - 1
        audible = False
        total_bytes = 0
        while raw := audio.readframes(65536):
            total_bytes += len(raw)
            if width == 2:
                for value, in struct.iter_unpack("<h", raw):
                    if value <= -peak_limit - 1 or value >= peak_limit:
                        return "Full-scale PCM sample"
                    audible |= abs(value) > 2
            else:
                for offset in range(0, len(raw), width):
                    value = int.from_bytes(raw[offset:offset+width], "little", signed=True)
                    if value <= -peak_limit - 1 or value >= peak_limit:
                        return "Full-scale PCM sample"
                    audible |= abs(value) > 2
        if total_bytes != audio.getnframes() * 2 * width:
            return "Truncated PCM data"
        if not audible:
            return "Capture is silent"
    return None


def verify(folder):
    with (folder / "hardware-matrix.csv").open(newline="") as stream:
        rows = list(csv.DictReader(stream))
    actual = [(int(row["sample_rate"]), int(row["buffer_frames"])) for row in rows]
    if sorted(actual) != sorted((rate, block) for rate in RATES for block in BUFFERS):
        raise SystemExit("Hardware matrix must contain the eight unique configurations")
    results = []
    for row in rows:
        path = folder / row["capture_file"]
        problems = []
        try:
            issue = inspect_wave(path, int(row["sample_rate"]))
        except (OSError, EOFError, wave.Error) as error:
            issue = str(error)
        if issue:
            problems.append(issue)
        if row["audible_clicks"] != "0" or row["host_dropouts"] != "0":
            problems.append("Measured and audible fault counts must both be recorded as zero")
        if row["graph_and_automation"] != "PASS":
            problems.append("Graph and automation observations still need a recorded pass")
        try:
            average = float(row.get("cpu_average_pct", ""))
            peak = float(row.get("cpu_peak_pct", ""))
            if not (math.isfinite(peak) and 0 <= average <= peak):
                raise ValueError
            cpu = {"average_pct": average, "peak_pct": peak}
        except ValueError:
            cpu = None
            problems.append("Record a valid average and peak CPU measurement")
        rate = int(row["sample_rate"])
        try:
            latency = loopback_latency(folder / row.get("loopback_file", ""))
            if latency["rate"] != rate:
                raise ValueError("Loopback rate does not match the capture")
        except (SystemExit, ValueError, OSError, EOFError, wave.Error) as error:
            latency = None
            problems.append(f"Loopback: {error}")
        notes = row.get("tester_notes", "").strip()
        if not notes:
            problems.append("Record the host version, routing and timing observations")
        results.append({"rate": rate, "buffer": int(row["buffer_frames"]),
                        "cpu": cpu, "latency": latency, "notes": notes, "issues": problems})
    complete = not any(item["issues"] for item in results)
    (folder / "qualification-report.json").write_text(json.dumps({
        "evidence_complete": complete, "results": results
    }, indent=2))
    for item in results:
        print(item["rate"], item["buffer"], "PASS" if not item["issues"] else "OPEN", *item["issues"])
    return 0 if complete else 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("prepare", "verify", "latency"))
    parser.add_argument("--folder", type=Path, default=ROOT / "MOWJ-Evidence")
    parser.add_argument("--capture", type=Path)
    args = parser.parse_args()
    if args.action == "prepare":
        prepare(args.folder)
        return 0
    if args.action == "latency":
        if args.capture is None:
            parser.error("latency requires --capture")
        print(json.dumps(loopback_latency(args.capture), indent=2))
        return 0
    return verify(args.folder)


if __name__ == "__main__":
    raise SystemExit(main())
