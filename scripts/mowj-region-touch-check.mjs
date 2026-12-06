// Touch and keyboard gate for the Studio arrangement: select a region with a
// real touch, copy/paste it to the focused track at the playhead, undo and redo
// both the paste and a track deletion, and prove nothing throws.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { CdpClient, sleep, waitForCdp } from "./studio-cdp.mjs";

const port = Number(process.env.SY1_CDP_PORT || 9291);
const out = process.env.SY1_EVIDENCE_DIR || "mowj-evidence";
fs.mkdirSync(out, { recursive: true });
const profile = "/tmp/sy1-region-touch-" + Date.now();
const chrome = spawn(process.env.SY1_CHROME_BIN || "/usr/bin/chromium",
  ["--user-data-dir=" + profile, "--headless", "--no-sandbox", "--disable-dev-shm-usage",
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
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 1, mobile: true });
  await cdp.send("Page.navigate", { url: process.env.SY1_URL || "http://127.0.0.1:4178/" });
  for (let i = 0; i < 200; i++) { if (await cdp.evaluate("!!window.SY1_STUDIO")) break; await sleep(50); }
  await cdp.evaluate(`(async () => {
    await SY1_STUDIO.ready;
    SY1_STUDIO.open();
    const e = SY1_STUDIO.engine;
    e.setBars(8);
    const [a, b] = e.getTracks();
    e.setTrackMachine(a.id, "yazd");
    e.setTrackMachine(b.id, "bam");
    e.setFocusedTrack(a.id);
    a.replaceNoteSpans([
      { midi: 60, startTick: 0, endTick: 480, velocity: 0.8 },
      { midi: 64, startTick: 480, endTick: 960, velocity: 0.7 }
    ]);
    e.seekToTick(1920);
  })()`);
  await sleep(160);

  const tap = async (selector) => {
    const box = await cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert(box, "Missing tap target " + selector);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(120);
  };

  const key = async (k, modifiers = 0, code = "Key" + k.toUpperCase()) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, modifiers, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) });
    await sleep(140);
  };

  assert(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length") >= 2, "Two tracks required");
  const source = await cdp.evaluate("SY1_STUDIO.engine.getTracks()[0].id");
  await tap('[data-track-id="' + source + '"] [data-region-id]');
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.regions.selection().length"), 1, "touch must select the region");
  const before = await cdp.evaluate("SY1_STUDIO.engine.regions.regions(SY1_STUDIO.engine.getFocusedTrack().id).length");

  await key("c", 2, "KeyC");
  const target = await cdp.evaluate("SY1_STUDIO.engine.getTracks()[1].id");
  await cdp.evaluate("SY1_STUDIO.engine.setFocusedTrack(" + JSON.stringify(target) + ")");
  await sleep(100);
  await key("v", 2, "KeyV");
  const pasted = await cdp.evaluate(`(() => {
    const e = SY1_STUDIO.engine;
    return e.regions.regions(${JSON.stringify(target)}).map(r => r.startTick);
  })()`);
  assert.deepEqual(pasted, [1920], "paste must land on the focused track at the playhead " + JSON.stringify(pasted));
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.regions.regions(" + JSON.stringify(source) + ").length"), before, "copy must not move the source");

  await key("z", 2, "KeyZ");
  assert.deepEqual(await cdp.evaluate("SY1_STUDIO.engine.regions.regions(" + JSON.stringify(target) + ")"), [], "undo must remove the paste");
  await key("z", 10, "KeyZ");
  assert.deepEqual(await cdp.evaluate("SY1_STUDIO.engine.regions.regions(" + JSON.stringify(target) + ").map(r => r.startTick)"), [1920], "redo must restore the paste");

  // Track deletion: contextual menu, confirmation, then one Undo and Redo.
  const addTrack = await cdp.evaluate("SY1_STUDIO.engine.getTracks().at(-1).id");
  await cdp.evaluate("document.querySelector('#st-add-track-btn').click()");
  await sleep(120);
  const added = await cdp.evaluate("SY1_STUDIO.engine.getTracks().at(-1).id");
  assert.notEqual(added, addTrack, "add track button must append a track");
  await cdp.evaluate("document.querySelector('[data-st-action=track-menu][data-track-id=' + JSON.stringify(" + JSON.stringify(added) + ") + ']').click()");
  await sleep(120);
  assert(await cdp.evaluate("!!document.querySelector('.st-track-menu')"), "track menu must open");
  await cdp.evaluate("document.querySelector('[data-st-action=delete-track][data-track-id=' + JSON.stringify(" + JSON.stringify(added) + ") + ']').click()");
  await sleep(120);
  assert(await cdp.evaluate("!!document.querySelector('#st-delete-track-dialog')"), "deletion must ask for confirmation");
  const count = await cdp.evaluate("SY1_STUDIO.engine.getTracks().length");
  await cdp.evaluate("document.querySelector('#st-delete-track-confirm-btn').click()");
  await sleep(140);
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"), count - 1, "confirmed deletion must remove the track");
  await cdp.evaluate("document.querySelector('#st-undo-btn').click()");
  await sleep(160);
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"), count, "Undo must restore the deleted track");
  assert(await cdp.evaluate("!!SY1_STUDIO.engine.getTrack(" + JSON.stringify(added) + ")"), "Undo must restore the same track");
  await cdp.evaluate("document.querySelector('#st-redo-btn').click()");
  await sleep(160);
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"), count - 1, "Redo must delete it again");

  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(out + "/region-touch-ipad.png", Buffer.from(data, "base64"));
  assert.deepEqual(errors, []);
  console.log("MOWJ Studio: touch selection, copy/paste at the playhead, unified Undo/Redo and confirmed track deletion passed");
} finally {
  cdp?.close();
  chrome.kill();
}
