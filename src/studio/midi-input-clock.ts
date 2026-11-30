/**
 * Estimate event arrival in the AudioContext render-clock domain from a paired
 * callback-time sample. This compensates short main-thread dispatch delays,
 * not hardware/output latency. Never extrapolate across a transport epoch.
 * Invalid/stale/future timestamps retain callback-time capture semantics.
 */
export const MAX_MIDI_DISPATCH_AGE_MS = 100;

export function estimateMidiCaptureTime(
  receivedAtMs: number | undefined,
  callbackAtMs: number,
  audioNow: number,
  earliestAudioTime: number,
): number {
  if (receivedAtMs === undefined || !Number.isFinite(receivedAtMs) ||
      !Number.isFinite(callbackAtMs) || receivedAtMs < 0 ||
      !Number.isFinite(audioNow) || !Number.isFinite(earliestAudioTime)) return audioNow;
  const age = callbackAtMs - receivedAtMs;
  if (age < 0 || age > MAX_MIDI_DISPATCH_AGE_MS) return audioNow;
  const estimate = audioNow - age / 1000;
  return estimate >= Math.max(0, earliestAudioTime) ? estimate : audioNow;
}
