import { describe, expect, test } from "bun:test";
import { readMidiInputTimestamp } from "../src/engine/midi";

describe("Web MIDI input timestamp boundary", () => {
  test("preserves source timestamp including zero and fractions", () => {
    for (const timeStamp of [0, 10.125, 123456.75]) {
      expect(readMidiInputTimestamp({ timeStamp })).toBe(timeStamp);
    }
  });
  test("does not invent a timestamp when the input has none", () => {
    for (const timeStamp of [undefined, null, NaN, Infinity, -1, "42"]) {
      expect(readMidiInputTimestamp({ timeStamp })).toBeUndefined();
    }
  });
});
