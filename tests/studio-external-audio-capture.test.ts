import { expect, test } from "bun:test";
import { AudioCaptureBuffer } from "../src/studio/audio-capture-buffer";
import { encodeWav } from "../src/engine/daw";

const chunk = (frame: number, count: number, value = .25) => ({
  frame, count, l: new Float32Array(count).fill(value), r: new Float32Array(count).fill(-value)
});
function rejected(action: () => unknown) {
  try { action(); return false; } catch { return true; }
}
test("external capture preserves exact sample boundaries and produces stereo 24-bit PCM", async () => {
  const buffer = new AudioCaptureBuffer(20);
  buffer.begin(1000); buffer.append(chunk(1000, 8)); buffer.append(chunk(1008, 8, .5));
  const window = buffer.window(1006, 1012);
  expect(window.frames).toBe(6);
  expect(Array.from(window.chunks[0][0])).toEqual([.25, .25]);
  expect(Array.from(window.chunks[0][1])).toEqual([.5, .5, .5, .5]);
  const wav = await encodeWav(window.chunks, window.frames, 48000).arrayBuffer();
  const header = new DataView(wav);
  expect(wav.byteLength).toBe(44 + 36);
  expect(header.getUint16(22, true)).toBe(2);
  expect(header.getUint16(34, true)).toBe(24);
  expect(header.getUint32(24, true)).toBe(48000);
  expect(header.getUint32(40, true)).toBe(36);
});
test("external capture rejects missing, duplicate and invalid frames without mutating its buffer", () => {
  const buffer = new AudioCaptureBuffer(16);
  expect(rejected(() => buffer.append(chunk(0, 4)))).toBe(true);
  buffer.begin(100);
  expect(rejected(() => buffer.begin(100))).toBe(true);
  buffer.append(chunk(100, 4));
  for (const raw of [chunk(105, 4), chunk(100, 4), chunk(104, 4, NaN)]) {
    expect(rejected(() => buffer.append(raw))).toBe(true);
    expect(buffer.frames).toBe(4);
  }
  expect(rejected(() => buffer.window(100, 105))).toBe(true);
  expect(rejected(() => buffer.window(99, 104))).toBe(true);
  buffer.append(chunk(104, 4)); expect(buffer.window(100, 108).frames).toBe(8);
});
test("external capture enforces a hard frame limit without padding or truncating requested windows", () => {
  const buffer = new AudioCaptureBuffer(10);
  buffer.begin(40); buffer.append(chunk(40, 8)); buffer.append(chunk(48, 8));
  expect(buffer.full).toBe(true); expect(buffer.frames).toBe(10);
  expect(buffer.window(40, 50).frames).toBe(10);
  expect(rejected(() => buffer.window(40, 51))).toBe(true);
  buffer.clear(); expect(buffer.frames).toBe(0); expect(buffer.firstFrame).toBeNull();
  expect(rejected(() => new AudioCaptureBuffer(Infinity))).toBe(true);
});
