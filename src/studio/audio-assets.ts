import type { ExternalAudioTake } from "./external-audio-capture";

export type WaveformPeak = [number, number];
export interface AudioAsset {
  id: string;
  projectId: string;
  name: string;
  createdAt: number;
  frames: number;
  sampleRate: number;
  firstFrame: number;
  endFrame: number;
  wav: Blob;
  peaks: WaveformPeak[];
}
export const AUDIO_ASSET_MAX_BYTES = 100_663_340; // 128 MiB of float stereo capture -> 24-bit WAV
export const AUDIO_PROJECT_MAX_BYTES = 256 * 1024 * 1024;
export const AUDIO_PROJECT_MAX_TAKES = 128;

function checkId(id: string) {
  if (typeof id !== "string" || !id.trim() || id.length > 128) throw Error("Invalid audio asset identity");
}
export async function inspectAudioTake(take: ExternalAudioTake, bins = 512): Promise<WaveformPeak[]> {
  const { wav, frames, sampleRate, firstFrame, endFrame } = take;
  if (!(wav instanceof Blob) || !Number.isSafeInteger(frames) || frames < 1 ||
      !Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000 ||
      !Number.isSafeInteger(firstFrame) || firstFrame < 0 ||
      !Number.isSafeInteger(endFrame) || endFrame - firstFrame !== frames ||
      wav.size !== 44 + frames * 6 || wav.size > AUDIO_ASSET_MAX_BYTES ||
      !Number.isInteger(bins) || bins < 1 || bins > 2048) throw Error("Invalid captured audio");
  const h = new DataView(await wav.slice(0, 44).arrayBuffer());
  const tag = (o: number) => String.fromCharCode(...new Uint8Array(h.buffer, o, 4));
  if (tag(0) !== "RIFF" || h.getUint32(4, true) !== wav.size - 8 || tag(8) !== "WAVE" ||
      tag(12) !== "fmt " || h.getUint32(16, true) !== 16 || h.getUint16(20, true) !== 1 ||
      h.getUint16(22, true) !== 2 || h.getUint32(24, true) !== sampleRate ||
      h.getUint32(28, true) !== sampleRate * 6 || h.getUint16(32, true) !== 6 ||
      h.getUint16(34, true) !== 24 || tag(36) !== "data" || h.getUint32(40, true) !== frames * 6)
    throw Error("Invalid PCM WAV header");
  const n = Math.min(bins, frames);
  const peaks: WaveformPeak[] = Array.from({length: n}, () => [1, -1]);
  // One bounded working buffer. Preserve both channels' extremes, including single-sample transients.
  for (let first = 0; first < frames; first += 65536) {
    const end = Math.min(frames, first + 65536);
    const bytes = new Uint8Array(await wav.slice(44 + first * 6, 44 + end * 6).arrayBuffer());
    if (bytes.length !== (end - first) * 6) throw Error("Truncated WAV data");
    for (let i = 0; i < end - first; i++) {
      const peak = peaks[Math.floor((first + i) * n / frames)];
      for (let ch = 0; ch < 2; ch++) {
        const offset = i * 6 + ch * 3;
        let v = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        const x = v < 0 ? v / 8388608 : v / 8388607;
        peak[0] = Math.min(peak[0], x); peak[1] = Math.max(peak[1], x);
      }
    }
  }
  return peaks;
}

export async function makeAudioAsset(projectId: string, take: ExternalAudioTake, name = "Audio take"): Promise<AudioAsset> {
  checkId(projectId);
  const peaks = await inspectAudioTake(take);
  return { ...take, id: crypto.randomUUID(), projectId, name: name.trim().slice(0, 80) || "Audio take", createdAt: Date.now(), peaks };
}

/** A non-destructive clip points at immutable PCM; position uses seconds to
 * avoid accidentally changing source duration when project BPM changes.
 * Tempo-following/time stretch is a separate policy, not implicit resampling. */
export interface AudioClip { assetId: string; startSeconds: number; sourceFrame: number; frames: number; }
export function makeAudioClip(asset: AudioAsset, startSeconds: number, sourceFrame = 0, frames = asset.frames - sourceFrame): AudioClip {
  if (!Number.isFinite(startSeconds) || startSeconds < 0 ||
      !Number.isSafeInteger(sourceFrame) || sourceFrame < 0 || !Number.isSafeInteger(frames) ||
      frames < 1 || sourceFrame + frames > asset.frames) throw Error("Invalid audio clip bounds");
  return { assetId: asset.id, startSeconds, sourceFrame, frames };
}
