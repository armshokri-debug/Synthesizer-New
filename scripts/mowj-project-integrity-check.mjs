// Project integrity on the exact candidate build: save and reload across a real
// browser reload, autosave recovery, duplication, project import/export, MIDI
// export, a non-silent WAV bounce and freeze/unfreeze, through the real Studio
// page and its real IndexedDB storage adapter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { CdpClient, sleep, waitForCdp } from "./studio-cdp.mjs";

const port = Number(process.env.SY1_CDP_PORT || 9293);
const chrome = spawn(process.env.SY1_CHROME_BIN || "/usr/bin/chromium",
  ["--headless", "--no-sandbox", "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required", "--remote-debugging-port=" + port, "about:blank"],
  { stdio: "ignore" });
let cdp;
try {
  cdp = new CdpClient(await waitForCdp(port));
  await cdp.connect();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  const errors = [];
  cdp.on("Runtime.exceptionThrown", e => errors.push(e.exceptionDetails.exception?.description ?? e.exceptionDetails.text));
  const open = async () => {
    await cdp.send("Page.navigate", { url: process.env.SY1_URL || "http://127.0.0.1:4178/?studio=1" });
    for (let i = 0; i < 200; i++) {
      if (await cdp.evaluate("!!window.SY1_STUDIO")) break;
      await sleep(50);
    }
    await cdp.evaluate("(async () => { await SY1_STUDIO.ready; SY1_STUDIO.open(); })()");
    await sleep(150);
  };

  // Phase A builds a real project, then saves and autosaves it.
  await open();
  const saved = await cdp.evaluate(`(async () => {
    const engine = SY1_STUDIO.engine, storage = SY1_STUDIO.storage;
    const auto = await storage.clearAutosave();
    if (!auto.ok) throw Error(auto.message);
    engine.setBars(4);
    const first = engine.getTracks()[0];
    engine.setTrackMachine(first.id, "yazd");
    first.replaceNoteSpans([
      { midi: 60, startTick: 0, endTick: 480, velocity: 0.8 },
      { midi: 67, startTick: 480, endTick: 960, velocity: 0.6 }
    ]);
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
      notes: project.tracks.reduce((n, t) => n + t.events.length, 0)
    };
  })()`);
  assert.equal(saved.listed, true, "a saved project must be listed");
  assert.equal(saved.tracks, 3);
  assert.equal(saved.notes, 4);

  // Phase B is a real browser reload before every restore or export.
  await cdp.send("Page.reload", { ignoreCache: true });
  await sleep(400);
  for (let i = 0; i < 200; i++) {
    if (await cdp.evaluate("!!window.SY1_STUDIO")) break;
    await sleep(50);
  }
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
      machine: loaded.tracks[0].machineId
    };

    // Autosave recovery must return the saved project, not the later edit.
    engine.addTrack();
    const recovery = await storage.loadAutosave();
    if (!recovery.ok || !recovery.data) throw Error("autosave missing");
    await engine.loadProject(recovery.data.project);
    const recovered = engine.getTracks().length;
    const cleared = await storage.clearAutosave();
    if (!cleared.ok) throw Error(cleared.message);

    // Duplication keeps every note under a new project ID.
    const copy = await storage.duplicateProject(${JSON.stringify(saved.id)}, "Integrity Copy");
    if (!copy.ok) throw Error("duplicate failed: " + copy.message);
    const copied = await storage.loadProject(copy.data.id);
    if (!copied.ok || !copied.data) throw Error("duplicated project not readable");
    const duplicated = { id: copied.data.id, notes: copied.data.tracks.reduce((n, t) => n + t.events.length, 0) };
    const removed = await storage.deleteProject(copy.data.id);
    if (!removed.ok) throw Error(removed.message);

    // Project export/import round trip, then MIDI and WAV export.
    const json = engine.exportProjectJson();
    await engine.loadProject(JSON.parse(json));
    const roundTrip = engine.exportProject();
    const midi = engine.exportMidiBytes();
    const take = await engine.bounceArrangementWav({ bars: 1, sampleRate: 44100 });
    const bytes = take.wav instanceof Blob
      ? new Uint8Array(await take.wav.arrayBuffer())
      : new Uint8Array(take.wav);
    let peak = 0;
    for (let i = 44; i < bytes.length; i++) peak = Math.max(peak, bytes[i]);

    // Freeze survives a saved snapshot and reload inside the same page.
    const first = engine.getTracks()[0];
    engine.setTrackFrozen(first.id, true);
    await engine.loadProject(JSON.parse(JSON.stringify(engine.exportProject())));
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
        notes: roundTrip.tracks.reduce((n, t) => n + t.events.length, 0)
      },
      wavHeader: String.fromCharCode(...bytes.subarray(0, 4)),
      wavBytes: bytes.length, wavPeak: peak, wavFrames: take.frames,
      midiHeader: String.fromCharCode(...midi.subarray(0, 4)), midiBytes: midi.length,
      frozen, unfrozen
    };
  })()`);

  assert.deepEqual(result.reloaded, { name: saved.name, tracks: 3, notes: 4, machine: "yazd" },
    "reload must restore the saved project " + JSON.stringify(result.reloaded));
  assert.equal(result.recovered, 3, "autosave must restore the saved project's tracks");
  assert.equal(result.duplicated.notes, 4, "duplication must keep every note");
  assert.notEqual(result.duplicated.id, saved.id, "duplication must use a new project ID");
  assert.deepEqual(result.roundTrip, { name: saved.name, tracks: 3, notes: 4 },
    "project JSON must round-trip " + JSON.stringify(result.roundTrip));
  assert.equal(result.midiHeader, "MThd", "MIDI export must be a standard MIDI file");
  assert(result.midiBytes > 14, "MIDI export must carry events");
  assert.equal(result.wavHeader, "RIFF", "WAV export must be a RIFF file");
  assert(result.wavFrames > 1000, "one-bar WAV must render frames");
  assert(result.wavPeak > 0, "WAV export must not be silent");
  assert(result.frozen, "freeze must survive a saved snapshot and reload");
  assert(result.unfrozen, "unfreeze must restore the live track");
  assert.deepEqual(errors, []);
  console.log("MOWJ Studio: reload persistence, autosave recovery, duplication, import/export, MIDI/WAV export and freeze/unfreeze passed",
    JSON.stringify(result));
} finally {
  cdp?.close();
  chrome.kill();
}
