import { trimCaptureWindow, validateCaptureChunk } from "./recording-window";

/** A bounded, frame-addressed stereo capture. Rejects damaged input instead
 * of inventing silence or allowing a partial recording to become a valid asset. */
export class AudioCaptureBuffer {
  private first: number | null = null;
  private count = 0;
  private chunks: Float32Array[][] = [[], []];
  constructor(readonly maxFrames: number) {
    if (!Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > Math.floor(128 * 1024 * 1024 / 8))
      throw Error("Invalid external audio capture budget");
  }
  get firstFrame() { return this.first; }
  get frames() { return this.count; }
  get full() { return this.count === this.maxFrames; }
  begin(frame: number) {
    if (this.first !== null || !Number.isSafeInteger(frame) || frame < 0 || !Number.isSafeInteger(frame + this.maxFrames))
      throw Error("Invalid external audio capture start");
    this.first = frame;
  }
  append(raw: unknown) {
    const chunk = validateCaptureChunk(raw, this.first === null ? null : this.first + this.count);
    if (!chunk) throw Error("External audio capture discontinuity");
    const n = Math.min(chunk.count, this.maxFrames - this.count);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(chunk.left[i]) || !Number.isFinite(chunk.right[i]))
        throw Error("Invalid external audio sample");
    }
    if (n) {
      this.chunks[0].push(chunk.left.subarray(0, n));
      this.chunks[1].push(chunk.right.subarray(0, n));
      this.count += n;
    }
  }
  window(startFrame: number, endFrame: number) {
    if (this.first === null || !Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) ||
        startFrame < this.first || endFrame <= startFrame || endFrame > this.first + this.count)
      throw Error("Incomplete external audio capture window");
    const result = trimCaptureWindow(this.chunks, this.first, startFrame, endFrame);
    if (result.missingFrames) throw Error("Incomplete external audio capture window");
    return result;
  }
  clear() { this.chunks = [[], []]; this.count = 0; this.first = null; }
}
