import { CLIP_RANGE, getMasterVolume, masterGainFor } from "../engine/bus";
import { normalizeMasterTrimDb } from "./types";

let cachedStudioMasterClipCurve: Float32Array | null = null;

/**
 * Transparent Studio master safety soft-clipper:
 * - Exact mathematical identity y = x for |x| <= 0.98 (-0.175 dBFS), so any
 *   single SY-1 track (already soft-clipped by its own SY-1 FX bus) passes
 *   through unaltered.
 * - Smooth tanh knee above 0.98 asymptotically capped at 1.0 when multiple
 *   hot tracks sum together.
 */
export function makeStudioMasterClipCurve(): Float32Array {
  if (cachedStudioMasterClipCurve) return cachedStudioMasterClipCurve;
  const n = 8193;
  const c = new Float32Array(n);
  const knee = 0.98;
  const head = 1 - knee;
  for (let i = 0; i < n; i++) {
    const x = ((i / (n - 1)) * 2 - 1) * CLIP_RANGE;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + head * Math.tanh((a - knee) / head);
    c[i] = x < 0 ? -y : y;
  }
  cachedStudioMasterClipCurve = c;
  return c;
}

export interface StudioMasterBus {
  ctx: BaseAudioContext;
  sum: GainNode;
  trim: GainNode;
  clipIn: GainNode;
  clip: WaveShaperNode;
  tap: GainNode;
  out: GainNode;
  analyser: AnalyserNode;
  preClipSplit: ChannelSplitterNode | null;
  preClipAnalysers: AnalyserNode[];
}

export function createStudioMasterBus(
  ctx: BaseAudioContext,
  options: { connectToDestination?: boolean; unityOut?: boolean; trimDb?: number } = {}
): StudioMasterBus {
  const connectToDest = options.connectToDestination !== false;
  const sum = ctx.createGain();
  sum.gain.value = 1;
  const trim = ctx.createGain();
  trim.gain.value = Math.pow(10, normalizeMasterTrimDb(options.trimDb) / 20);

  const clipIn = ctx.createGain();
  clipIn.gain.value = 1 / CLIP_RANGE;

  const clip = ctx.createWaveShaper();
  clip.curve = makeStudioMasterClipCurve() as any;
  clip.oversample = "none";

  const tap = ctx.createGain();
  tap.gain.value = 1;

  const out = ctx.createGain();
  out.gain.value = options.unityOut ? 1 : masterGainFor(getMasterVolume());

  const analyser = ctx.createAnalyser();
  analyser.fftSize = connectToDest ? 2048 : 256;

  sum.connect(trim);
  trim.connect(clipIn);
  clipIn.connect(clip);
  // Monitor channels independently: a mono analyser can hide opposite-phase peaks.
  const preClipSplit = connectToDest && !options.unityOut ? ctx.createChannelSplitter(2) : null;
  const preClipAnalysers: AnalyserNode[] = [];
  if(preClipSplit){
    trim.connect(preClipSplit);
    for(let c=0;c<2;c++){const a=ctx.createAnalyser();a.fftSize=4096;preClipSplit.connect(a,c);preClipAnalysers.push(a);}
  }
  clip.connect(tap);

  if (connectToDest) {
    tap.connect(out);
    out.connect(analyser);
    analyser.connect(ctx.destination);
  }

  return { ctx, sum, trim, clipIn, clip, tap, out, analyser, preClipSplit, preClipAnalysers };
}

/** Disconnect all nodes of a StudioMasterBus cleanly. */
export function disposeStudioMasterBus(bus: StudioMasterBus | null): void {
  if (!bus) return;
  try { bus.sum.disconnect(); } catch (e) {}
  try { bus.trim.disconnect(); } catch (e) {}
  try { bus.preClipSplit?.disconnect(); } catch (e) {}
  for(const a of bus.preClipAnalysers)try{a.disconnect();}catch(e){}
  try { bus.clipIn.disconnect(); } catch (e) {}
  try { bus.clip.disconnect(); } catch (e) {}
  try { bus.tap.disconnect(); } catch (e) {}
  try { bus.out.disconnect(); } catch (e) {}
  try { bus.analyser.disconnect(); } catch (e) {}
}
