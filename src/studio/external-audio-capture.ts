import { encodeWav, ensureRecorderWorklet, RECORDER_MAX_SECONDS } from "../engine/daw";
import { AudioCaptureBuffer } from "./audio-capture-buffer";

export interface ExternalAudioTake {
  wav: Blob;
  sampleRate: number;
  firstFrame: number;
  endFrame: number;
  frames: number;
}
export interface ExternalAudioCapture {
  readonly firstFrame: number;
  readonly frames: number;
  readonly finished: Promise<ExternalAudioTake>;
  /** Frame in the same AudioContext clock as the MIDI transport. */
  stop(endFrame?: number): Promise<ExternalAudioTake>;
  cancel(): void;
}
type Options = { deviceId?: string; maxFrames?: number; signal?: AbortSignal };

/** Call only in response to an explicit recording gesture. No microphone
 * monitoring, no implicit permission request, and no existing mix graph edits.
 * A late permission grant after cancellation releases all input tracks. */
export async function requestExternalAudioCapture(ctx: AudioContext, options: Options = {}): Promise<ExternalAudioCapture> {
  const { signal, deviceId } = options;
  const maxFrames = options.maxFrames ?? Math.min(
    Math.floor(128 * 1024 * 1024 / 8), Math.floor(ctx.sampleRate * RECORDER_MAX_SECONDS));
  const capture = new AudioCaptureBuffer(maxFrames);
  if (signal?.aborted) throw Error("External audio capture cancelled");
  if (ctx.state !== "running") throw Error("Activate the audio context before recording input");
  if (!navigator.mediaDevices?.getUserMedia) throw Error("Audio input is unavailable in this browser");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    echoCancellation: false, noiseSuppression: false, autoGainControl: false
  }, video: false });
  try {
    if (signal?.aborted) throw Error("External audio capture cancelled");
    if (!await ensureRecorderWorklet(ctx)) throw Error("Audio input recorder unavailable");
    if (signal?.aborted || ctx.state !== "running") throw Error("External audio capture cancelled");
    return await connectInputRecorder(ctx, stream, capture, signal);
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }
}

function connectInputRecorder(ctx: AudioContext, stream: MediaStream, capture: AudioCaptureBuffer,
  signal?: AbortSignal): Promise<ExternalAudioCapture> {
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  const node = new AudioWorkletNode(ctx, "sy1-recorder", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: 2, channelCountMode: "explicit", channelInterpretation: "speakers",
    processorOptions: { pooled: true, external: true }
  });
  let closed = false, stopping = false, requestedEnd: number | undefined;
  let firstReceipt = -1, finalFrames = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveReady!: (value: ExternalAudioCapture) => void, rejectReady!: (error: Error) => void;
  let resolveTake!: (value: ExternalAudioTake) => void, rejectTake!: (error: Error) => void;
  const ready = new Promise<ExternalAudioCapture>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const finished = new Promise<ExternalAudioTake>((resolve, reject) => { resolveTake = resolve; rejectTake = reject; });
  // Consumers may attach to finished after readiness; failure is still observable.
  void finished.catch(() => {});
  const tracks = stream.getTracks();
  const cleanup = () => {
    if (closed) return;
    closed = true; clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    ctx.removeEventListener("statechange", contextChanged);
    node.onprocessorerror = null; node.port.onmessage = null; node.port.onmessageerror = null;
    for (const track of tracks) {
      track.removeEventListener("ended", inputEnded); track.stop();
    }
    try { node.port.postMessage("stop"); } catch {}
    try { source.disconnect(); } catch {}
    try { node.disconnect(); } catch {}
    try { sink.disconnect(); } catch {}
    try { node.port.close(); } catch {}
    capture.clear();
  };
  const fail = (reason: unknown) => {
    if (closed) return;
    const error = reason instanceof Error ? reason : Error(String(reason));
    cleanup(); rejectReady(error); rejectTake(error);
  };
  const cancel = () => fail(Error("External audio capture cancelled"));
  const inputEnded = () => fail(Error("Audio input disconnected"));
  const contextChanged = () => { if (ctx.state !== "running") fail(Error("Audio input context interrupted")); };
  const stop = (endFrame?: number) => {
    if (closed || stopping) return finished;
    if (capture.firstFrame === null) { fail(Error("Audio input not ready")); return finished; }
    if (endFrame !== undefined && (!Number.isSafeInteger(endFrame) || endFrame <= capture.firstFrame)) {
      fail(Error("Invalid recording end frame")); return finished;
    }
    requestedEnd = endFrame; stopping = true; clearTimeout(timer);
    timer = setTimeout(() => fail(Error("Audio input stop acknowledgement missing")), 2000);
    try { node.port.postMessage(endFrame === undefined ? "stop" : { type: "stopAt", frame: endFrame }); } catch (error) { fail(error); }
    return finished;
  };
  const handle: ExternalAudioCapture = {
    get firstFrame() { return firstReceipt; },
    get frames() { return closed ? finalFrames : capture.frames; },
    finished, stop, cancel
  };
  node.onprocessorerror = () => fail(Error("Audio input processor failed"));
  node.port.onmessageerror = () => fail(Error("Audio input message error"));
  node.port.onmessage = ({ data }) => {
    if (closed) return;
    try {
      if (data?.error) throw Error(String(data.error) + (Number.isFinite(data.actualFrame) ? ` (expected=${data.expectedFrame}, actual=${data.actualFrame}, quantum=${data.quantum})` : ""));
      if (data && Number.isFinite(data.start)) {
        capture.begin(data.frame); firstReceipt = data.frame; clearTimeout(timer); resolveReady(handle);
      }
      if (data?.l) {
        if (!capture.full) capture.append(data);
        if (capture.full && !stopping) {
          void stop(capture.firstFrame! + capture.frames);
        } else if (data.pooled && !capture.full) {
          const left = new Float32Array(8192), right = new Float32Array(8192);
          node.port.postMessage({ type: "buffer", left, right }, [left.buffer, right.buffer]);
        }
      }
      if (data?.done) {
        if (!stopping || capture.firstFrame === null) throw Error("Unexpected audio input stop");
        const firstFrame = capture.firstFrame;
        const endFrame = requestedEnd ?? firstFrame + capture.frames;
        const result = capture.window(firstFrame, endFrame);
        const wav = encodeWav(result.chunks, result.frames, ctx.sampleRate);
        const take = { wav, sampleRate: ctx.sampleRate, firstFrame, endFrame, frames: result.frames };
        finalFrames = take.frames; cleanup(); resolveTake(take);
      }
    } catch (error) { fail(error); }
  };
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    ctx.addEventListener("statechange", contextChanged);
    for (const track of tracks) track.addEventListener("ended", inputEnded);
    if (signal?.aborted || ctx.state !== "running" || !stream.getAudioTracks().some(t => t.readyState === "live")) {
      fail(Error("Audio input unavailable")); return ready;
    }
    timer = setTimeout(() => fail(Error("Audio input did not establish a continuous clock")), 5000);
    source.connect(node); node.connect(sink); sink.connect(ctx.destination);
  } catch (error) { fail(error); }
  return ready;
}
