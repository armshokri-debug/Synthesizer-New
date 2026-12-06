// Project integrity on the exact candidate build: save and reload, autosave
// recovery, duplication, project import/export, MIDI export, WAV bounce and
// freeze/unfreeze, through the real Studio page and its real storage adapter.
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
  await cdp.send("Page.navigate", { url: process.env.SY1_URL || "http://127.0.0.1:4178/?studio=1" });
  for (let i = 0; i < 200; i++) { if (await cdp.evaluate("!!window.SY1_STUDIO")) break; await sleep(50); }

  const result = await cdp.evaluate(`(async () => {
    await SY1_STUDIO.ready;
    SY1_STUDIO.open();
    const engine = SY1_STUDIO.engine, storage = SY1_STUDIO.storage;
    await storage.clearAutosave();
    engine.setBars(4);
    const first = engine.getTracks()[0];
    engine.setTrackMachine(first.id, "yazd");
    first.replaceNoteSpans([
      { midi: 60, startTick: 0, endTick: 480, velocity: 0.8 },
      { midi: 67, startTick: 480, endTick: 960, velocity: 0.6 }
    ]);
    engine.addTrack("bam");
    const saved = engine.exportProject();
    const notes = p => p.tracks.reduce((n, t) => n + (t.regions || []).reduce((m, r) => m + r.events.length, 0), 0);

    // Save and reload through the storage adapter.
    const put = await storage.saveProject(saved);
    if (!put.ok) throw Error("save failed: " + put.error);
    const listed = await storage.listProjects();
    if (!listed.ok || !listed.value.some(p => p.id === saved.id)) throw Error("saved project not listed");
    const back = await storage.loadProject(saved.id);
    if (!back.ok || !back.value) throw Error("reload failed");
    await engine.loadProject(back.value);
    const reloaded = { tracks: engine.getTracks().length, notes: engine.exportProject().tracks.reduce((n, t) => n + t.events.length, 0) };

    // Autosave, then recover after an edit that changes the project.
    const auto = await storage.saveAutosave(engine.exportProject());
    if (!auto.ok) throw Error("autosave failed");
    engine.addTrack();
    const recovery = await storage.loadAutosave();
    if (!recovery.ok || !recovery.value) throw Error("autosave not found");
    await engine.loadProject(recovery.value.project);
    const recoveredNotes = notes(engine.exportProject());
    await storage.clearAutosave();

    // Duplication keeps every note under a new project ID.
    const copy = await storage.duplicateProject(saved.id, "Integrity Copy");
    if (!copy.ok) throw Error("duplicate failed: " + copy.error);
    const copied = await storage.loadProject(copy.value.id);
    if (!copied.ok || !copied.value) throw Error("duplicated project not readable");
    const duplicated = { id: copied.value.id, notes: notes(copied.value) };
    await storage.deleteProject(copy.value.id);

    // Project export/import, MIDI export and a one-bar WAV bounce.
    const json = engine.exportProjectJson();
    await engine.loadProject(JSON.parse(json));
    const roundTrip = { name: engine.exportProject().name, notes: notes(engine.exportProject()) };
    const midi = engine.exportMidiBytes();
    const header = String.fromCharCode(...midi.slice(0, 4));
    const wav = await engine.bounceArrangementWav({ bars: 1, sampleRate: 44100 });
    const frames = wav.L.length;

    // Freeze keeps its state across a save and reload, then releases it.
    engine.setTrackFrozen(first.id, true);
    const frozenSnapshot = engine.exportProject();
    await engine.loadProject(JSON.parse(JSON.stringify(frozenSnapshot)));
    const frozen = engine.getTrackFrozen(first.id);
    engine.setTrackFrozen(first.id, false);
    const unfrozen = !engine.getTrackFrozen(first.id);
    await storage.deleteProject(saved.id);
    return { reloaded, recoveredNotes, duplicated, roundTrip, header, midiBytes: midi.length,
      frames, frozen, unfrozen, savedNotes: notes(saved) };
  })()`);

  assert.deepEqual(result.reloaded, { tracks: 3, notes: 4 }, JSON.stringify(result.reloaded));
  assert.equal(result.recoveredNotes, 6, "autosave must restore both tracks and every note");
  assert.equal(result.duplicated.notes, 6, "duplication must keep every note");
  assert.notEqual(result.duplicated.id, result.reloaded.id);
  assert.deepEqual(result.roundTrip, { name: "Untitled Project", notes: 6 }, JSON.stringify(result.roundTrip));
  assert.equal(result.header, "MThd", "MIDI export must be a standard MIDI file");
  assert(result.midiBytes > 14, "MIDI export must carry events");
  assert(result.frames >= 44100 / 2, "one-bar WAV bounce must produce audio frames");
  assert(result.frozen, "freeze must survive save and reload");
  assert(result.unfrozen, "unfreeze must restore the live track");
  assert.equal(result.savedNotes, 4, "the saved project must keep its notes");
  assert.deepEqual(errors, []);
  console.log("MOWJ Studio: save/reload, autosave recovery, duplication, import/export, MIDI/WAV export and freeze/unfreeze passed", JSON.stringify(result));
} finally {
  cdp?.close();
  chrome.kill();
}
