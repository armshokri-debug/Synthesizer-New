// Project integrity on the exact candidate build: save and reload across a real
// browser reload, autosave recovery, duplication, project import/export, MIDI
// export, a non-silent WAV bounce and freeze/unfreeze, through the real Studio
// page and its real IndexedDB storage adapter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpClient, sleep, waitForCdp } from "./studio-cdp.mjs";

const port = Number(process.env.SY1_CDP_PORT || 9293);
const profile = await mkdtemp(join(tmpdir(), "mowj-integrity-"));
const chrome = spawn(process.env.SY1_CHROME_BIN || "/usr/bin/chromium",
  ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    "--user-data-dir=" + profile, "--autoplay-policy=no-user-gesture-required", "--remote-debugging-port=" + port, "about:blank"],
  { stdio: "ignore" });
const exited = once(chrome, "exit");
let cdp;
try {
  cdp = new CdpClient(await waitForCdp(port));
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const errors = [];
  cdp.on("Runtime.exceptionThrown", e => errors.push(e.exceptionDetails.exception?.description ?? e.exceptionDetails.text));
  const waitReady = async () => {
    for (let i = 0; i < 200; i++) {
      try { if (await cdp.evaluate("!!window.SY1_STUDIO")) return; } catch { /* navigating */ }
      await sleep(50);
    }
    throw Error("Studio did not initialize");
  };
  const open = async () => {
    await cdp.send("Page.navigate", { url: process.env.SY1_URL || "http://127.0.0.1:4178/?studio=1" });
    await waitReady();
    await cdp.evaluate("(async () => { await SY1_STUDIO.ready; SY1_STUDIO.open(); })()");
    await sleep(150);
  };

  // Phase A builds a real project, then saves and autosaves it.
  await open();
  const saved = await cdp.evaluate(`(async () => {
    const engine = SY1_STUDIO.engine, storage = SY1_STUDIO.storage;
    const auto = await storage.clearAutosave();
    if (!auto.ok) throw Error(auto.message);
    engine.setBars(1);
    const first = engine.getTracks()[0];
    engine.setTrackMachine(first.id, "yazd");
    first.replaceNoteSpans([
      { midi: 60, startTick: 0, endTick: 480, velocity: 0.8 },
      { midi: 67, startTick: 480, endTick: 960, velocity: 0.6 }
    ]);
    const second = engine.getTracks()[1];
    engine.setTrackMachine(second.id, "tehran");
    second.replaceNoteSpans([{ midi: 48, startTick: 240, endTick: 720, velocity: 0.65 }]);
    engine.setTrackVolume(first.id, 0.7);
    engine.setTrackPan(first.id, -0.25);
    engine.setTrackVolume(second.id, 0.5);
    engine.setTrackPan(second.id, 0.25);
    engine.addTrack("bam");
    const project = engine.exportProject();
    const put = await storage.saveProject(project);
    if (!put.ok) throw Error("save failed: " + put.message);
    const listed = await storage.listProjects();
    if (!listed.ok) throw Error("list failed: " + listed.message);
    const autosave = await storage.saveAutosave(engine.exportProject());
    if (!autosave.ok) throw Error("autosave failed: " + autosave.message);
    return {
      id: put.data.id,
      listed: listed.data.some(p => p.id === put.data.id),
      name: project.name,
      tracks: project.tracks.length,
      notes: project.tracks.reduce((n, t) => n + t.events.length, 0),
      trackData: project.tracks.map(({ id, machineId, presetId, volume, pan, events, regions }) => ({ id, machineId, presetId, volume, pan, events, regions }))
    };
  })()`);
  assert.equal(saved.listed, true, "a saved project must be listed");
  assert.equal(saved.tracks, 3);
  assert.equal(saved.notes, 6);

  // Phase B is a real browser reload before every restore or export.
  await cdp.send("Page.reload", { ignoreCache: true });
  await sleep(400);
  await waitReady();
  const result = await cdp.evaluate(`(async () => {
    await SY1_STUDIO.ready;
    SY1_STUDIO.open();
    await new Promise(r => setTimeout(r, 120));
    const engine = SY1_STUDIO.engine, storage = SY1_STUDIO.storage;
    const reload = await storage.loadProject(${JSON.stringify(saved.id)});
    if (!reload.ok || !reload.data) throw Error("reload failed: " + (reload.ok ? "missing" : reload.message));
    await engine.loadProject(reload.data);
    const loaded = engine.exportProject();
    const reloaded = {
      name: loaded.name,
      tracks: loaded.tracks.length,
      notes: loaded.tracks.reduce((n, t) => n + t.events.length, 0),
      machine: loaded.tracks[0].machineId,
      trackData: loaded.tracks.map(({ id, machineId, presetId, volume, pan, events, regions }) => ({ id, machineId, presetId, volume, pan, events, regions }))
    };

    // Autosave recovery must return the saved project, not the later edit.
    engine.addTrack();
    const recovery = await storage.loadAutosave();
    if (!recovery.ok || !recovery.data) throw Error("autosave missing");
    await engine.loadProject(recovery.data.project);
    const recovered = engine.exportProject().tracks.map(({ id, machineId, presetId, volume, pan, events, regions }) => ({ id, machineId, presetId, volume, pan, events, regions }));
    const cleared = await storage.clearAutosave();
    if (!cleared.ok) throw Error(cleared.message);

    // Duplication keeps every note under a new project ID.
    const copy = await storage.duplicateProject(${JSON.stringify(saved.id)}, "Integrity Copy");
    if (!copy.ok) throw Error("duplicate failed: " + copy.message);
    const copied = await storage.loadProject(copy.data.id);
    if (!copied.ok || !copied.data) throw Error("duplicated project not readable");
    const duplicated = { id: copied.data.id, name: copied.data.name, notes: copied.data.tracks.reduce((n, t) => n + t.events.length, 0), trackData: copied.data.tracks.map(({ id, machineId, presetId, volume, pan, events, regions }) => ({ id, machineId, presetId, volume, pan, events, regions })) };
    const removed = await storage.deleteProject(copy.data.id);
    if (!removed.ok) throw Error(removed.message);

    // Project export/import round trip, then MIDI and WAV export.
    const json = engine.exportProjectJson();
    await engine.loadProject(JSON.parse(json));
    const roundTrip = engine.exportProject();
    const midi = engine.exportMidiBytes();
    const take = await engine.bounceArrangementWav({ bars: 1, sampleRate: 44100 });
    // Decode the PCM payload, not the header or arbitrary nonzero bytes.
    const inspectWav = async take => {
      const bytes = new Uint8Array(await take.wav.arrayBuffer());
      const view = new DataView(bytes.buffer);
      const ascii = (i, n) => String.fromCharCode(...bytes.subarray(i, i + n));
      if (ascii(0,4) !== "RIFF" || ascii(8,4) !== "WAVE" ||
          ascii(12,4) !== "fmt " || view.getUint16(20,true) !== 1 ||
          view.getUint16(22,true) !== 2 || view.getUint16(34,true) !== 24 ||
          ascii(36,4) !== "data") throw Error("Invalid stereo 24-bit PCM WAV");
      const size = view.getUint32(40,true);
      if (size !== bytes.length - 44 || size % 6 !== 0 ||
          view.getUint32(4,true) !== bytes.length - 8 ||
          view.getUint32(24,true) !== take.sampleRate) throw Error("Invalid WAV length or sample rate");
      let peak = 0, energy = 0;
      for (let i = 44; i < bytes.length; i += 3) {
        let v = bytes[i] | bytes[i+1] << 8 | bytes[i+2] << 16;
        if (v & 0x800000) v -= 0x1000000;
        const x = v / 8388608;
        peak = Math.max(peak, Math.abs(x));
        energy += x*x;
      }
      return { frames:size/6, rate:take.sampleRate, peak, rms:Math.sqrt(energy/(size/3)) };
    };
    const wav = await inspectWav(take);
    const sharedWav = await inspectWav(await engine.bounceSharedArrangementWav());

    // Freeze survives a saved snapshot and reload inside the same page.
    const first = engine.getTracks()[0];
    let armedGuard = false;
    engine.setTrackArmed(first.id, true);
    try { engine.setTrackFrozen(first.id, true); } catch (e) { armedGuard = /Disarm/.test(String(e)); }
    engine.setTrackArmed(first.id, false);
    engine.setTrackMidiChannel(first.id, 0);
    engine.setTrackFrozen(first.id, true);
    const frozenPut = await storage.saveProject(engine.exportProject());
    if (!frozenPut.ok) throw Error(frozenPut.message);
    const frozenLoad = await storage.loadProject(frozenPut.data.id);
    if (!frozenLoad.ok || !frozenLoad.data) throw Error("Frozen project not readable");
    await engine.loadProject(frozenLoad.data);
    const frozen = engine.getTrackFrozen(first.id);
    engine.setTrackFrozen(first.id, false);
    const unfrozen = !engine.getTrackFrozen(first.id);
    const cleanup = await storage.deleteProject(${JSON.stringify(saved.id)});
    if (!cleanup.ok) throw Error(cleanup.message);
    return {
      reloaded, recovered, duplicated,
      roundTrip: {
        name: roundTrip.name,
        tracks: roundTrip.tracks.length,
        notes: roundTrip.tracks.reduce((n, t) => n + t.events.length, 0),
        trackData: roundTrip.tracks.map(({ id, machineId, presetId, volume, pan, events, regions }) => ({ id, machineId, presetId, volume, pan, events, regions }))
      },
      wav, sharedWav, armedGuard,
      midiHeader: String.fromCharCode(...midi.subarray(0, 4)), midiBytes: midi.length,
      frozen, unfrozen
    };
  })()`);

  assert.deepEqual(result.reloaded, { name: saved.name, tracks: 3, notes: 6, machine: "yazd", trackData: saved.trackData },
    "reload must restore the saved project " + JSON.stringify(result.reloaded));
  assert.deepEqual(result.recovered, saved.trackData, "autosave must restore all saved tracks, regions and mixer settings");
  assert.equal(result.duplicated.notes, 6, "duplication must keep every note");
  assert.equal(result.duplicated.name, "Integrity Copy");
  assert.deepEqual(result.duplicated.trackData, saved.trackData);
  assert.notEqual(result.duplicated.id, saved.id, "duplication must use a new project ID");
  assert.deepEqual(result.roundTrip, { name: saved.name, tracks: 3, notes: 6, trackData: saved.trackData },
    "project JSON must round-trip " + JSON.stringify(result.roundTrip));
  assert.equal(result.midiHeader, "MThd", "MIDI export must be a standard MIDI file");
  assert(result.midiBytes > 14, "MIDI export must carry events");
  for (const [label, wav] of Object.entries({ legacy: result.wav, shared: result.sharedWav })) {
    assert(wav.frames > 1000, label + ": WAV must render frames");
    assert(wav.peak > 1e-5 && wav.rms > 1e-6, label + ": WAV must contain non-silent PCM " + JSON.stringify(wav));
  }
  assert(result.armedGuard, "Freeze must reject an armed track");
  assert(result.frozen, "freeze must survive a saved snapshot and reload");
  assert(result.unfrozen, "unfreeze must restore the live track");
  assert.deepEqual(errors, []);
  console.log("MOWJ Studio: reload persistence, autosave recovery, duplication, import/export, MIDI/WAV export and freeze/unfreeze passed",
    JSON.stringify(result));
} finally {
  cdp?.close();
  if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
  await exited;
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
