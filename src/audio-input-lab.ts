import { requestExternalAudioCapture, type ExternalAudioCapture } from "./studio/external-audio-capture";
import { makeAudioAsset, type AudioAsset } from "./studio/audio-assets";
import { createAudioAssetStore } from "./studio/audio-asset-store";
const projectId = "isolated-audio-lab";
const store = createAudioAssetStore();
const record = document.querySelector<HTMLButtonElement>("#record")!;
const stop = document.querySelector<HTMLButtonElement>("#stop")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel")!;
const status = document.querySelector<HTMLElement>("#status")!;
const list = document.querySelector<HTMLElement>("#takes")!;
const urls = new Set<string>();
let ctx: AudioContext | undefined, controller: AbortController | undefined, active: ExternalAudioCapture | undefined;
let generation = 0;
const message = (value: string) => { status.textContent = value; };
function draw(asset: AudioAsset, saved: boolean) {
  const row = document.createElement("article");
  row.dataset.asset = asset.id; row.dataset.saved = String(saved);
  const title = document.createElement("strong");
  title.textContent = asset.name + " · " + (asset.frames / asset.sampleRate).toFixed(2) + " s";
  const meta = document.createElement("small");
  meta.textContent = " · " + asset.sampleRate + " Hz / 24-bit stereo" + (saved ? "" : " / NOT SAVED — download now");
  const canvas = document.createElement("canvas"); canvas.width = 1024; canvas.height = 120;
  canvas.setAttribute("aria-label", "Recorded audio waveform");
  const g = canvas.getContext("2d")!;
  g.strokeStyle = "#67c9b8"; g.lineWidth = Math.max(1, canvas.width / asset.peaks.length);
  g.beginPath();
  asset.peaks.forEach(([min,max], i) => {
    const x = (i+.5) * canvas.width / asset.peaks.length;
    g.moveTo(x, 60 - max * 58); g.lineTo(x, 60 - min * 58);
  }); g.stroke();
  const url = URL.createObjectURL(asset.wav); urls.add(url);
  const audio = document.createElement("audio"); audio.controls = true; audio.preload = "metadata"; audio.src = url;
  audio.addEventListener("play", () => { for (const other of list.querySelectorAll("audio")) if (other !== audio) other.pause(); });
  const download = document.createElement("a"); download.href = url; download.download = asset.id + ".wav"; download.textContent = "Download WAV";
  const play = document.createElement("button"); play.textContent = "Play take";
  play.onclick = () => { void audio.play().catch(e => message("Playback failed: " + String(e))); };
  row.append(title, meta, canvas, audio, play, download); list.prepend(row);
}
async function load() {
  record.disabled = true;
  try {
    const assets = await store.list(projectId);
    for (const meta of assets) {
      const asset = await store.get(projectId, meta.id);
      if (asset) draw(asset, true);
    }
    message("Ready — " + assets.length + " saved take(s)");
  } catch (e) { message("Recovery failed: " + String(e)); }
  finally { record.disabled = false; }
}
record.onclick = async () => {
  const token = ++generation;
  record.disabled = true; cancel.disabled = false;
  controller = new AbortController();
  const signal = controller.signal;
  try {
    ctx ??= new AudioContext();
    // Resume synchronously from the trusted click before requesting input.
    await ctx.resume();
    message("Waiting for audio input…");
    const handle = await requestExternalAudioCapture(ctx, {signal});
    if (token !== generation) { handle.cancel(); return; }
    active = handle; stop.disabled = false; message("Recording input…");
    const take = await handle.finished;
    active = undefined; stop.disabled = true; cancel.disabled = true;
    message("Preparing waveform and saving…");
    const asset = await makeAudioAsset(projectId, take, "Audio take " + new Date().toLocaleTimeString());
    if (token !== generation) return;
    try {
      await store.add(asset, () => token === generation);
      if (token === generation) { draw(asset, true); message("Saved — reload to verify recovery"); }
    } catch (e) {
      if (token === generation) { draw(asset, false); message("Save failed; download WAV before closing: " + String(e)); }
    }
  } catch (e) {
    if (token === generation) message("Recording stopped: " + String(e));
  } finally {
    if (token === generation) { active = undefined; controller = undefined; record.disabled = false; stop.disabled = true; cancel.disabled = true; }
  }
};
stop.onclick = () => {
  if (!active || !ctx) return;
  stop.disabled = true; cancel.disabled = true; message("Finalizing audio…");
  void active.stop(Math.round(ctx.currentTime * ctx.sampleRate)).catch(() => {});
};
cancel.onclick = () => {
  generation++; controller?.abort(); active?.cancel();
  active = undefined; controller = undefined;
  record.disabled = false; stop.disabled = true; cancel.disabled = true; message("Cancelled");
};
window.addEventListener("pagehide", () => { generation++; controller?.abort(); active?.cancel(); for (const url of urls) URL.revokeObjectURL(url); void ctx?.close(); void store.close(); });
void load();
