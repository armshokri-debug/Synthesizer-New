import assert from "node:assert/strict";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
  window: {},
  document: { querySelectorAll: () => [], getElementById: () => null, querySelector: () => null },
});

await import("../native/js/engine-entry");
const engine = (globalThis as any).SY1E;
const call = (name: string, ...args: unknown[]) => engine.call(name, args);
const snap = () => engine.nativeProductSnapshot();
const cutoff = () => snap().patch.cutoff;

call("setMachine", "sy1");
call("setMidiChannel", 2);
call("mapCcToParam", 128, "cutoff");
call("mapCcToParam", 21, "cutoff");
call("mapCcToParam", 123, "cutoff");
assert.deepEqual(snap().hostCcRoutes, [21]);
assert.equal(snap().macros[0].slot, 0);
assert.equal(snap().midiChannel, 2);

call("setSynthParam", "cutoff", 1000);
call("setMidiPickup", true);
call("hostCC", 1, 21, 0);
assert.equal(cutoff(), 1000);
call("hostCC", 2, 21, 1);
assert.equal(cutoff(), 1000);
call("hostCC", 2, 21, 127);
assert.equal(cutoff(), 18000);

call("setSynthParam", "cutoff", 1000);
call("setMidiMode", "twos-complement");
call("hostCC", 2, 21, 5);
assert.ok(cutoff() > 1000);

call("setLearnMode", true);
call("selectLearnParam", "cutoff");
assert.equal(snap().hostCcLearn, true);
call("hostCC", 1, 81, 5);
assert.equal(snap().hostCcLearn, true);
call("hostCC", 2, 81, 5);
assert.deepEqual(snap().hostCcRoutes, [81]);
assert.equal(snap().hostCcLearn, false);
assert.deepEqual(JSON.parse(storage.get("musicher_synth_midi_map")!), { 81: "cutoff", 128: "cutoff" });
engine.flushPatchSave();
console.log("PASS: original MIDI Learn, channel filter, soft pickup, relative CC, reserved panic and macro persistence");
