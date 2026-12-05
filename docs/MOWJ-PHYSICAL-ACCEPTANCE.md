# MOWJ Studio — physical acceptance protocol

One candidate revision, two benches, one result set. Closes the gates that
laboratory Chromium and WebKit runs cannot close.

A laboratory run, a virtual audio device or a headless browser never
establishes acceptance. Only the two benches below, with their recorded
artifacts, do.

## 1. Candidate under test

- Record the exact signed commit SHA for web/iPad and the exact package
  checksum for the VST3 bundle before either bench starts. Both benches must
  use the same web commit.
- Main (`6a96e6f`) and the public iPad artifact (`a4c064e`) stay frozen for
  the duration. Do not promote, deploy or move Pages during a session.
- Build the web candidate with `npm run build:studio` and serve it over HTTPS
  with COOP/COEP so shared memory is available. A build without isolated
  hosting is a different configuration and must be labelled as such.
- Verify the vendored WASM and adapter set before starting:
  `sha256sum -c native/web/gemini-resources.sha256`.
- Record OS version, browser or host version, audio device, sample rate,
  buffer size, output route and power state for each bench. A result without
  these is not an acceptance record.

## 2. Bench A — iPad / Safari

1. Fresh navigation, not a restored tab. Open Play from a stopped project and
   record gesture-to-first-PCM and gesture-to-audible-output separately.
2. Stop/Play, Pause/Play, seek while playing, loop seam, and Play during an
   in-flight Stop.
3. Repeat with one track, four active synths, and the 100-track project.
4. Background/foreground, single interruption, and recovery after the audio
   context is lost.
5. Record MIDI with count-in from a nonzero position; punch in while playing;
   edit a pattern during recording.
6. Piano Roll edits, drum sequencer edits, automation, mixer and effects
   changes during playback.
7. Freeze and unfreeze; then save, reload, and export WAV and MIDI.

Record: time to first nonzero PCM per gesture, frame gaps, page underruns,
capacity reached, RAM at peak, dropped notes, effect tails across graph
replacements, and any click, pop or discontinuity.

## 3. Bench B — Mac / Ableton

1. Load the identified VST3 (`Sy1x`), recall a project saved by the previous
   release and confirm state (`SY1STATE1`) and every automation parameter ID.
2. Host transport start/stop at 44.1 and 48 kHz at 32, 64, 128 and 256
   samples where the host offers them.
3. Sample-accurate automation, rapid control changes, held voices and effect
   tails through a graph change.
4. Record MIDI into the host, then reopen and compare the captured events.
5. Sustained 30-minute play/edit session with instrumentation on.

Record: callback deadlines and misses, CPU per engine count, mean and peak
render time, allocation and lock events on the audio thread, host-reported
dropouts, and measured physical input/output latency.

## 4. Thresholds

Use the existing criteria in [MOWJ-AUDIO-ENGINE-ACCEPTANCE.md](MOWJ-AUDIO-ENGINE-ACCEPTANCE.md).
Do not restate them per session and do not relax one because a measurement
landed close. A missed deadline is recorded even when the audio sounded clean.

## 5. Result record

Both benches write one result file per session, against the candidate SHA:

```json
{
  "candidate": "<sha or plugin checksum>",
  "bench": "ipad-safari | mac-ableton",
  "environment": {"os": "", "browserOrHost": "", "device": "", "rate": 48000, "block": 128, "route": "", "power": ""},
  "firstPcmMs": [],
  "physicalLatencyMs": null,
  "frameGaps": 0,
  "underruns": 0,
  "tracksLive": 0,
  "tracksFrozen": 0,
  "peakRamBytes": 0,
  "deadlineMisses": 0,
  "artifacts": ["rendered.wav", "midi-export.mid", "diagnostics.json"],
  "observations": ""
}
```

A session is accepted only when both files exist for the same candidate and
every failure in them is either resolved or explicitly accepted as a known
limitation by a named signer. Until then the release status stays as it is in
[MOWJ-RT-CLOSURE.md](MOWJ-RT-CLOSURE.md): scoped validation, not release.

## 6. The 32-frame callback target

The CI deadline gate holds 64-frame blocks; the original low-latency target is
the 32-frame block, so each device bench runs it once:

```sh
taskset -c 2 ./studio-probe 60 --require-deadlines --block 32   # Linux bench
./studio-probe 60 --require-deadlines --block 32                  # macOS bench
```

The budget is 725.62 us at 44.1 kHz and 666.67 us at 48 kHz. Record the
callback count and every miss. This is the device target: CI records the same
run without gating it, because a shared runner's scheduling is above that budget.

## 7. What this protocol does not cover

- Native deadline qualification on other macOS hardware and other sample rates
  than the recorded matrix.
- Full cross-engine golden parity for every preset and every engine; six
  representative HQ patches are the current coverage.
- Arbitrary live graph migration with effect tails and automation carried
  across the replacement.
