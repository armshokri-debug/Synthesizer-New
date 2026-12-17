import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium, webkit } = createRequire(import.meta.url)(process.env.PW_ROOT);
const browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
const screenshots = process.env.MOWJ_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const errors = [];
  page.on("pageerror", error => errors.push(String(error)));
  await page.goto("http://127.0.0.1:4178/?studio=1");
  await page.waitForFunction(() => !!window.SY1_STUDIO);
  await page.evaluate(async () => {
    await SY1_STUDIO.ready;
    SY1_STUDIO.open();
    const engine = SY1_STUDIO.engine;
    const project = engine.exportProject();
    const first = project.tracks[0];
    const pattern = [[0, 57, 480], [480, 60, 240], [720, 64, 240], [960, 62, 480], [1440, 67, 480],
      [1920, 65, 480], [2400, 64, 240], [2640, 62, 240], [2880, 60, 480], [3360, 57, 480]];
    const events = [0, 3840, 7680, 11520].flatMap(offset => pattern.flatMap(([tick, midi, duration], index) => [
      { type: "noteOn", tick: tick + offset, midi, velocity: .48 + index * .035 },
      { type: "noteOff", tick: tick + offset + duration, midi },
    ]));
    await engine.loadProject({
      ...project,
      name: "Amber Sketch",
      bars: 8,
      automation: undefined,
      tracks: [{ ...first, id: "compact-midi", armed: false, regions: undefined, events }],
      focusedTrackId: "compact-midi",
    });
    engine.setTrackMachine("compact-midi", "sy1");
  });
  const root = page.locator("#st-piano-roll");
  if (!(await root.isVisible())) await page.locator('.mw-edit-tabs [data-st-action="mowj-edit-midi"]').click();
  if (await page.locator("#st-dock-expand").getAttribute("aria-pressed") === "true") {
    await page.locator("#st-dock-expand").click();
  }
  await root.waitFor();
  const capture = async name => {
    if (screenshots) {
      await page.evaluate(() => document.fonts.ready.then(() => true));
      await page.screenshot({ path: join(screenshots, name + ".png"), animations: "disabled" });
    }
  };
  const notes = () => page.evaluate(() => SY1_STUDIO.engine.regions.wholeTrackNotes("compact-midi"));
  const fit = await root.locator(".st-pr-toolbar").evaluate(toolbar => {
    const controls = [...toolbar.querySelectorAll(".st-pr-tool-grp button, summary")];
    return new Set(controls.map(control => Math.round(control.getBoundingClientRect().top))).size;
  });
  assert.equal(fit, 1, "MIDI tools fit one row at desktop width");
  await capture("MOWJ-MIDI-Split");

  await page.locator("#st-arr-grid-menu").click();
  await page.locator("#st-arr-automation").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#st-arr-automation").isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), "st-arr-grid-menu");
  await page.locator("#st-arr-zoom-menu").click();
  await page.locator('[data-st-action="arr-zoom-in"]').click();
  assert.ok(await page.locator('[data-st-toolbar-menu="arr-zoom"]').evaluate(menu => menu.open));
  await page.locator('[data-st-action="arr-zoom-fit"]').click();
  await page.keyboard.press("Escape");

  await page.locator("#st-pr-timing-menu").click();
  await page.locator("#st-pr-quantize-strength").selectOption("75");
  assert.equal(await page.locator("#st-pr-quantize-strength").inputValue(), "75");
  await capture("MOWJ-MIDI-Timing");
  await page.locator("#st-pr-expression-menu").click();
  assert.equal(await page.locator("#st-pr-quantize-strength").isVisible(), false);
  await page.locator("#st-pr-vel-mode").waitFor();
  await page.locator("#st-pr-view-menu").click();
  await page.locator("#st-pr-snap").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#st-pr-snap").isVisible(), false);

  await page.locator("#st-dock-expand").click();
  await root.locator("#st-pr-scroll").evaluate(scroll => {
    const note = scroll.querySelector('[data-pr-note-idx="0"]');
    if (note) scroll.scrollTop = Math.max(0, note.offsetTop - 165);
  });
  const note = root.locator('[data-pr-note-idx="0"]');
  const before = await notes();
  assert.equal(before[0].midi, 57);
  const noteBox = await note.boundingBox();
  assert.ok(noteBox && noteBox.width >= 14);
  const row = await root.evaluate(el => Number(el.dataset.prRowH));
  const x = noteBox.x + 5;
  const y = noteBox.y + noteBox.height / 2;
  const ghost = root.locator(".st-pr-note.st-edit-ghost");
  const pitch = ghost.locator(".st-pr-note-lbl");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 14, y - row * 2, { steps: 4 });
  await pitch.waitFor();
  const higherPitch = await pitch.textContent();
  const sourcePitch = await note.getAttribute("data-pr-name");
  assert.notEqual(higherPitch, sourcePitch);
  assert.deepEqual(await notes(), before, "drag preview leaves data untouched until drop");
  await page.mouse.move(x + 14, y + row * 2, { steps: 4 });
  const lowerPitch = await pitch.textContent();
  assert.notEqual(lowerPitch, higherPitch);
  assert.notEqual(lowerPitch, sourcePitch);
  await page.mouse.up();
  assert.equal((await notes()).find(note => note.midi === 55)?.midi, 55);
  await page.keyboard.press("Meta+z");
  assert.deepEqual(await notes(), before);

  const original = await note.boundingBox();
  const ox = original.x + 5;
  const oy = original.y + original.height / 2;
  await page.keyboard.down("Alt");
  await page.mouse.move(ox, oy);
  await page.mouse.down();
  await page.mouse.move(ox + 40, oy - row * 2, { steps: 5 });
  assert.equal(await pitch.textContent(), higherPitch);
  assert.ok(await ghost.evaluate(el => el.classList.contains("is-copy")));
  assert.deepEqual(await notes(), before);
  await capture("MOWJ-MIDI-Focus-Pitch");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  const copied = await notes();
  assert.equal(copied.length, before.length + 1);
  assert.ok(copied.some(note => note.midi === 59));
  assert.equal(copied[0].midi, 57);
  assert.equal(await ghost.count(), 0);

  await page.setViewportSize({ width: 820, height: 1024 });
  await page.locator("#st-pr-options").click();
  const menu = await page.locator('[data-st-toolbar-menu="edit"] .st-toolbar-menu-panel').boundingBox();
  assert.ok(menu && menu.x >= 0 && menu.x + menu.width <= 820 && menu.y >= 0 && menu.y + menu.height <= 1024);
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("PASS compact layout and disclosures, live pitch preview, normal and Option-drag, tablet bounds");
} finally {
  await browser.close();
}
