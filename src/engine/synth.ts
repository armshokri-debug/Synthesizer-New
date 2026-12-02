/**
 * SY-1 Engine — Core controller: machines, patches, presets and notes.
 *
 * One patch object is shared by both engines (HQ and Classic) and the FX bus.
 * Each machine (see src/machines) keeps its own saved patch and preset.
 * Notes from the keyboard, pads and MIDI enter through noteOn/noteOff and are
 * routed to the drum machine, the arpeggiator, or straight to the voices
 * (with mono/legato, HOLD, sustain pedal and tuning applied).
 */

import { mirrorCall } from "./mirror";

import { getAudioCtx, getAudioCtxIfAny, getSynthBus, makeDriveCurve, setMainToFx, setReverbSize, unlockAudio } from "./bus";
import { getCustomTuning, setCustomTuning, setOrbitSyncFormat, SYNC_DIVS, SYNTH_PARAMS, SynthPatch, synthDefaults, tuningCents } from "./params";
import { createHQVoice, EngineId, hqPost, initHQ, setEngine, useHQ } from "./hq";
import { createStringsVoice, initStrings, stringsPost, useStrings } from "./strings";
import { createFmVoice, fmPost, initFm, useFm } from "./fm";
import { analogPost, createAnalogVoice, initAnalog, useAnalog } from "./analog";
import { createVectorVoice, initVector, syncVectorOrbitRate, vectorPost } from "./vector";
import {
  activeSynthVoices,
  createSynthVoice,
  getVoiceModWheel,
  getVoicePitchBend,
  setVoiceModWheel,
  setVoicePitchBend,
  SynthVoice
} from "./voice";
import { arpAllOff, arpHandover, arpHeldNotes, arpNoteOff, arpNoteOn, arpReleaseLatched, arpReleasePhysical, arpTakeState, configureArp } from "./arp";
import { getTempo, onTempoChange, setTempo } from "./tempo";
import {
  configureDrums,
  drumVoiceForNote,
  loadBank,
  setDrumKit,
  setDrumTempoSource,
  useDrumBank,
  isDrumPlaying,
  setDrumHitListener,
  startDrums,
  stopDrums,
  triggerDrum
} from "./drums";
import { allOff as midiOutAllOff, configureDaw, drumHit, modWheelOut, pitchBendOut, scheduledNote, syncHeldNotes } from "./daw";
import { getMachineDef, MACHINES } from "../machines";
import type { DrumKitDef, MachineDef, PresetDef } from "../machines/types";

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function midiToFreq(m: number): number {
  return 440 * Math.pow(2, (m - 69) / 12);
}

export function midiToName(m: number): string {
  return NOTE_NAMES[m % 12] + (Math.floor(m / 12) - 1);
}

// ------------------------------------------------------------------ state ----
const MACHINE_KEY = "sy1_machine";
const patchKey = (id: string) => `sy1.m.${id}.patch`;
const presetKey = (id: string) => `sy1.m.${id}.preset`;

/** The one shared patch object (mutated in place so engines keep their reference). */
const synthPatch: SynthPatch = synthDefaults();
let machine: MachineDef = getMachineDef("sy1");
let synthPresetId = "init";

try {
  const saved = localStorage.getItem(MACHINE_KEY);
  if (saved) machine = getMachineDef(saved);
  // one-time migration of the patch saved before machines existed
  const legacy = localStorage.getItem("musicher_synth_patch");
  if (legacy && !localStorage.getItem(patchKey("sy1"))) {
    localStorage.setItem(patchKey("sy1"), legacy);
    localStorage.setItem(presetKey("sy1"), localStorage.getItem("musicher_synth_preset") || "custom");
  }
} catch (e) {}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: (() => void) | null = null;
function savePatchSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  const id = machine.id;
  pendingSave = () => {
    saveTimer = null;
    pendingSave = null;
    try {
      const { hold: _hold, ...toSave } = synthPatch;
      localStorage.setItem(patchKey(id), JSON.stringify(toSave));
      localStorage.setItem(presetKey(id), synthPresetId);
    } catch (e) {}
  };
  saveTimer = setTimeout(pendingSave, 300);
}

/** Save a pending patch change now (the plugin, when the DAW saves the project). */
export function flushPatchSave(): void {
  if (!pendingSave) return;
  if (saveTimer) clearTimeout(saveTimer);
  pendingSave();
}

export function getSynthPatch(): SynthPatch {
  return synthPatch;
}
export function getSynthPresetId(): string {
  return synthPresetId;
}
export function getMachine(): MachineDef {
  return machine;
}
export function getMachines(): MachineDef[] {
  return MACHINES;
}

// ------------------------------------------------- drum kits and styles ----
// Drum machines choose a KIT (the sound of the 8 slots) and a STYLE (tempo,
// swing, patterns) separately. The preset id of a drum machine is its style.
const kitKey = (id: string) => `sy1.m.${id}.kit`;
const KEEP_KIT_KEY = "sy1.drums.keepKit";
let drumKitId = "";
let drumKitEdited = false;
const kitListeners = new Set<() => void>();

export function getDrumKitId(): string { return drumKitId; }
export function isDrumKitEdited(): boolean { return drumKitEdited; }
export function getDrumKitDef(): DrumKitDef | undefined { return machine.kits?.find((k) => k.id === drumKitId); }
export function onDrumKitChange(cb: () => void): () => void { kitListeners.add(cb); return () => kitListeners.delete(cb); }

/** "Keep kit": choosing a style keeps the loaded kit instead of loading the style's own. */
export function getKeepKit(): boolean {
  try { return localStorage.getItem(KEEP_KIT_KEY) === "1"; } catch (e) { return false; }
}
function setKeepKit__impl(on: boolean): void {
  try { localStorage.setItem(KEEP_KIT_KEY, on ? "1" : "0"); } catch (e) {}
}

function syncDrumLabels(): void {
  const kit = getDrumKitDef();
  setDrumKit(machine.drumModel, { ...(machine.drumLabels || {}), ...(kit?.labels || {}) });
}

function saveKitSoon(): void {
  try { localStorage.setItem(kitKey(machine.id), JSON.stringify({ id: drumKitId, edited: drumKitEdited })); } catch (e) {}
}

/** Load a kit's sound; the pattern bank, tempo, swing and accent stay as they are. */
function applyDrumKit__impl(id: string): void {
  const kit = machine.kits?.find((k) => k.id === id);
  if (!kit) return;
  const groove = { drumSwing: synthPatch.drumSwing, drumAccent: synthPatch.drumAccent };
  const next = Object.assign(synthDefaults(), machine.base, kit.patch, groove);
  next.hold = "off";
  applyPatchObject(next);
  drumKitId = kit.id;
  drumKitEdited = false;
  syncDrumLabels();
  saveKitSoon();
  kitListeners.forEach((cb) => cb());
  presetChangeListeners.forEach((cb) => cb(synthPresetId));
  savePatchSoon();
}

/** Load a style: tempo, swing, accent and its patterns (and its own kit unless keepKit). */
function applyDrumStyle__impl(id: string, keepKit = getKeepKit()): void {
  const st = machine.styles?.find((x) => x.id === id);
  if (!st) return;
  if (!keepKit || !drumKitId) applyDrumKit(st.kit);
  const base = machine.base as Record<string, any>;
  setSynthParam("drumSwing", st.swing ?? base.drumSwing ?? 0, { fromPreset: true });
  setSynthParam("drumAccent", st.accent ?? base.drumAccent ?? 0.5, { fromPreset: true });
  loadBank(st.patterns);
  setTempo(st.bpm);
  synthPresetId = st.id;
  presetChangeListeners.forEach((cb) => cb(synthPresetId));
  savePatchSoon();
}

export type ParamChangeCallback = (key: string, value: any) => void;
export type PresetChangeCallback = (presetId: string) => void;
const paramChangeListeners = new Set<ParamChangeCallback>();
const presetChangeListeners = new Set<PresetChangeCallback>();
const machineListeners = new Set<(m: MachineDef) => void>();

export function onParamChange(cb: ParamChangeCallback): () => void {
  paramChangeListeners.add(cb);
  return () => paramChangeListeners.delete(cb);
}
export function onPresetChange(cb: PresetChangeCallback): () => void {
  presetChangeListeners.add(cb);
  return () => presetChangeListeners.delete(cb);
}
export function onMachineChange(cb: (m: MachineDef) => void): () => void {
  machineListeners.add(cb);
  return () => machineListeners.delete(cb);
}

// ----------------------------------------------------------- parameters ----
function syncedLfoRate(): number | null {
  const s = Math.round(synthPatch.lfoSync || 0);
  if (s <= 0) return null;
  const div = SYNC_DIVS[Math.min(SYNC_DIVS.length, s) - 1];
  return getTempo() / 60 / div.beats; // cycles per second
}

function setSynthParam__impl(
  key: string,
  value: any,
  { fromPreset = false, internal = false }: { fromPreset?: boolean; internal?: boolean } = {}
): void {
  const def = SYNTH_PARAMS[key];
  if (!def) return;
  if (key === "hold" && fromPreset) {
    value = "off";
  }
  const before = synthPatch[key];
  if (def.type) {
    synthPatch[key] = value;
  } else {
    let v = Math.max(def.min!, Math.min(def.max!, Number(value)));
    if (def.step) v = Math.round(v / def.step) * def.step;
    synthPatch[key] = v;
  }

  if (!fromPreset && !internal && key !== "hold" && key !== "oriental") {
    if (machine.kind === "drums" && machine.styles) {
      // drum machines: turning a knob edits the kit (or the groove), the style keeps its name
      if (key !== "drumSwing" && key !== "drumAccent" && !drumKitEdited) {
        drumKitEdited = true;
        saveKitSoon();
        presetChangeListeners.forEach((cb) => cb(synthPresetId));
      }
    } else if (synthPresetId !== "custom") {
      synthPresetId = "custom";
      presetChangeListeners.forEach((cb) => cb(synthPresetId));
    }
  }

  if (key === "hold" && synthPatch.hold !== "on" && before === "on") {
    releaseHeldByHold();
    arpReleaseLatched().forEach((m) => markKey(m, false));
    if (synthPatch.arpOn === "on" && !arpHeldNotes().length) {
      stopArpStepVoices();
    }
  }

  // Side effects of performance params
  if (!internal) {
    if (key === "lfoRate" && !fromPreset && (synthPatch.lfoSync || 0) > 0) {
      // turning RATE by hand frees the LFO from the tempo
      synthPatch.lfoSync = 0;
      paramChangeListeners.forEach((cb) => cb("lfoSync", 0));
    }
    if (key === "lfoSync") {
      const r = syncedLfoRate();
      if (r !== null) setSynthParam("lfoRate", r, { internal: true });
    }
    if (key === "arpOn" && synthPatch.arpOn !== before) handleArpToggle(synthPatch.arpOn === "on");
    if (key === "polyMode" && value !== before) releaseEverything();
    if (key === "hold" || key === "polyMode" || key === "arpOn") syncOut();
  }

  // Shared FX bus
  const ctx = getAudioCtxIfAny();
  const bus = ctx ? getSynthBus(ctx, synthPatch) : null;
  if (bus && ctx) {
    const now = ctx.currentTime;
    const v = synthPatch[key];
    if (key === "drive") {
      bus.drive.curve = makeDriveCurve(v) as any;
      bus.driveComp.gain.setTargetAtTime(1 / (1 + v * 1.5), now, 0.02);
    } else if (key === "eqLow") bus.eqLow.gain.setTargetAtTime(v, now, 0.02);
    else if (key === "eqMid") bus.eqMid.gain.setTargetAtTime(v, now, 0.02);
    else if (key === "eqHigh") bus.eqHigh.gain.setTargetAtTime(v, now, 0.02);
    else if (key === "delayTime") bus.delay.delayTime.setTargetAtTime(v, now, 0.05);
    else if (key === "delayFb") bus.fb.gain.setTargetAtTime(Math.min(0.95, v), now, 0.02);
    else if (key === "delayMix") bus.delayWet.gain.setTargetAtTime(v * 0.7, now, 0.02);
    else if (key === "revMix") bus.revWet.gain.setTargetAtTime(v * 0.9, now, 0.02);
    else if (key === "chorusMix") bus.chorusWet.gain.setTargetAtTime(v * 0.9, now, 0.03);
    else if (key === "chorusRate") bus.chorusLfo.frequency.setTargetAtTime(v, now, 0.05);
    else if (key === "chorusDepth") {
      bus.chorusDepthL.gain.setTargetAtTime(0.004 * v, now, 0.05);
      bus.chorusDepthR.gain.setTargetAtTime(-0.004 * v, now, 0.05);
    } else if (key === "volume") bus.master.gain.setTargetAtTime(v, now, 0.02);
    else if (key === "revSize") setReverbSize(bus, v);
  }

  activeSynthVoices.forEach((vc) => vc.update(key));
  hqPost({ t: "param", key, value: synthPatch[key] });
  stringsPost({ t: "param", key, value: synthPatch[key] });
  fmPost({ t: "param", key, value: synthPatch[key] });
  analogPost({ t: "param", key, value: synthPatch[key] });
  vectorPost({ t: "param", key, value: synthPatch[key] });
  if (key === "orbitSync") {
    setOrbitSyncFormat(synthPatch.orbitSync === "on");
    syncVectorOrbitRate(synthPatch);
    paramChangeListeners.forEach((cb) => cb("orbitRate", synthPatch.orbitRate));
  } else if (key === "orbitRate") {
    syncVectorOrbitRate(synthPatch);
  }
  if (!fromPreset && (key === "oriental" || key === "tuning" || key === "tuneRoot" || key === "scaleAlt" || key === "microTone")) {
    retuneActiveVoices();
  }
  paramChangeListeners.forEach((cb) => cb(key, synthPatch[key]));
  savePatchSoon();
}

function updateCustomTuningOffsets__impl(offsets?: number[]): number[] {
  const machineId = machine.id;
  const clean = offsets ? setCustomTuning(machineId, offsets) : getCustomTuning(machineId);
  retuneActiveVoices();
  paramChangeListeners.forEach((cb) => cb("tuning", synthPatch.tuning));
  return clean;
}

// tempo changes re-sync a synced LFO and synced Orbit
onTempoChange(() => {
  const r = syncedLfoRate();
  if (r !== null) setSynthParam("lfoRate", r, { internal: true });
  syncVectorOrbitRate(synthPatch);
});

function applyPatchObject(next: Record<string, unknown>): void {
  Object.keys(next).forEach((k) => setSynthParam(k, next[k], { fromPreset: true }));
  const r = syncedLfoRate();
  if (r !== null) setSynthParam("lfoRate", r, { internal: true });
}

function findPreset(id: string): PresetDef | undefined {
  return machine.presets.find((p) => p.id === id);
}

function applySynthPreset__impl(id: string): void {
  // drum machines: a preset is a style played on its own kit
  if (machine.kind === "drums" && machine.styles) {
    applyDrumStyle(id, false);
    return;
  }
  const preset = findPreset(id);
  if (!preset) return;
  setSynthParam("hold", "off", { internal: true });
  releaseEverything();
  const next = Object.assign(synthDefaults(), machine.base, preset.patch);
  if (machine.kind === "synth" && machine.base.arpOn === undefined && preset.patch.arpOn === undefined) {
    ["arpOn", "arpMode", "arpRate", "arpOct", "arpGate", "arpSwing"].forEach((k) => (next[k] = synthPatch[k]));
  }
  next.hold = "off";
  applyPatchObject(next);
  if (machine.kind === "drums" && preset.patterns) {
    loadBank(preset.patterns);
  }
  if (preset.bpm) setTempo(preset.bpm);
  synthPresetId = id;
  presetChangeListeners.forEach((cb) => cb(synthPresetId));
  savePatchSoon();
}

function stepPreset__impl(dir: number): void {
  const list = machine.presets;
  const i = list.findIndex((p) => p.id === synthPresetId);
  const next = list[(Math.max(0, i) + dir + list.length) % list.length];
  if (next && machine.kind === "drums" && machine.styles) applyDrumStyle(next.id);
  else if (next) applySynthPreset(next.id);
}

/** Switch instrument: stop everything, load its saved patch (or first preset). */
function setMachine__impl(id: string): void {
  const next = getMachineDef(id);
  setSynthParam("hold", "off", { internal: true });
  releaseEverything();
  stopDrums();
  machine = next;
  drumKitId = "";
  drumKitEdited = false;
  // drum machines feed delay/reverb only through per-voice sends; synths feed them directly
  setMainToFx(machine.kind !== "drums");
  if (machine.kind === "drums") {
    setDrumKit(machine.drumModel, machine.drumLabels);
    useDrumBank(machine.id, machine.presets[0]?.patterns);
  }
  try { localStorage.setItem(MACHINE_KEY, machine.id); } catch (e) {}
  let restored = false;
  try {
    const saved = JSON.parse(localStorage.getItem(patchKey(machine.id)) || "null");
    if (saved && typeof saved === "object") {
      const full = Object.assign(synthDefaults(), machine.base);
      Object.keys(SYNTH_PARAMS).forEach((k) => { if (k !== "hold" && k in saved) full[k] = saved[k]; });
      full.hold = "off";
      applyPatchObject(full);
      synthPresetId = localStorage.getItem(presetKey(machine.id)) || "custom";
      restored = true;
      if (machine.kind === "drums" && machine.kits) {
        let saved: { id?: string; edited?: boolean } = {};
        try { saved = JSON.parse(localStorage.getItem(kitKey(machine.id)) || "{}") || {}; } catch (e) {}
        const style = machine.styles?.find((x) => x.id === synthPresetId);
        if (machine.kits.some((k) => k.id === saved.id)) {
          drumKitId = String(saved.id);
          drumKitEdited = !!saved.edited;
          syncDrumLabels();
        } else {
          // a sound saved before kits existed: name it after its style's kit, marked as edited
          drumKitId = style?.kit || machine.kits[0].id;
          drumKitEdited = true;
        }
      }
    }
  } catch (e) {}
  if (!restored) {
    synthPresetId = machine.presets[0]?.id || "custom";
    if (machine.presets[0]) applySynthPreset(machine.presets[0].id);
    // Every machine opens with oriental off by default
    setSynthParam("oriental", "off", { internal: true });
    if (machine.id === "isfahan" || machine.id === "shiraz") {
      setSynthParam("glide", 0, { internal: true });
      setSynthParam("scoop", 0, { internal: true });
      setSynthParam("tahrir", 0, { internal: true });
    }
  }
  setSynthParam("hold", "off", { internal: true });
  // already playing: start loading this machine's engine now
  if (getAudioCtxIfAny()) prepareAudio();
  machineListeners.forEach((cb) => cb(machine));
  presetChangeListeners.forEach((cb) => cb(synthPresetId));
}

// ------------------------------------------------------- pitch bend etc. ----
function setPitchBend__impl(norm: number): void {
  setVoicePitchBend(norm);
  const v = getVoicePitchBend();
  pitchBendOut(v);
  hqPost({ t: "bend", v });
  stringsPost({ t: "bend", v });
  fmPost({ t: "bend", v });
  analogPost({ t: "bend", v });
  vectorPost({ t: "bend", v });
}
export function getPitchBend(): number {
  return getVoicePitchBend();
}
function setModWheel__impl(norm: number): void {
  setVoiceModWheel(norm);
  const v = getVoiceModWheel();
  modWheelOut(v);
  hqPost({ t: "mod", v });
  stringsPost({ t: "mod", v });
  fmPost({ t: "mod", v });
  analogPost({ t: "mod", v });
  vectorPost({ t: "mod", v });
}
export function getModWheel(): number {
  return getVoiceModWheel();
}

/** Unlock audio and start loading the HQ and Strings engines. Call on any user gesture. */
export function prepareAudio(): void {
  unlockAudio();
  const ctx = getAudioCtx();
  if (ctx) {
    const input = getSynthBus(ctx, synthPatch).input;
    initHQ(ctx, input, () => synthPatch);
    // the special engines load only when their machine is used (less work on the first tap)
    if (machine.engine === "strings") initStrings(ctx, input, () => synthPatch);
    if (machine.engine === "fm") initFm(ctx, input, () => synthPatch);
    if (machine.engine === "analog") initAnalog(ctx, input, () => synthPatch);
    if (machine.engine === "vector") initVector(ctx, input, () => synthPatch);
  }
}

/** Switch engines (releases every note first so nothing hangs). */
function switchEngine__impl(id: EngineId): void {
  allNotesOff();
  setEngine(id);
}

// ------------------------------------------------------------------ notes ----
const heldVoices = new Map<number, SynthVoice>(); // midi -> voice
const heldNotesOrder = new Map<number, number>(); // midi -> vel in played order
const physicallyHeld = new Set<number>();
const sustainedNotes = new Set<number>();
const pendingHandoverVoices: SynthVoice[] = [];
let sustainPedal = false;
// mono mode
const monoStack: number[] = [];
let monoVoice: SynthVoice | null = null;
let monoMidi = -1;
let lastMonoHz = 0;

export const downKeys = new Map<string, number>(); // computer key -> midi

export function centsFor(midi: number): number {
  if (synthPatch.oriental !== "on") return 0;
  return tuningCents(synthPatch.tuning || "shur", midi, Number(synthPatch.tuneRoot) || 0, machine.id, Number(synthPatch.scaleAlt) || 0, synthPatch.microTone || "24tet");
}

export function freqFor(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12 + centsFor(midi) / 1200);
}

function retuneActiveVoices(): void {
  const ctx = getAudioCtxIfAny();
  if (!ctx) return;
  const now = ctx.currentTime;
  heldVoices.forEach((v, m) => {
    if (!v.isReleased() && v.retune) v.retune(freqFor(m), 0.005, now);
  });
  if (monoVoice && !monoVoice.isReleased() && monoMidi >= 0 && monoVoice.retune) {
    const hz = freqFor(monoMidi);
    monoVoice.retune(hz, 0.005, now);
    lastMonoHz = hz;
  }
}

export function isNoteSounding(midi: number): boolean {
  if (synthPatch.arpOn === "on") return arpHeldNotes().includes(midi);
  if (synthPatch.polyMode === "mono") {
    if (holding() && (sustainedNotes.has(midi) || physicallyHeld.has(midi))) return true;
    return monoVoice !== null && !monoVoice.isReleased() && monoMidi === midi;
  }
  const v = heldVoices.get(midi);
  return !!v && !v.isReleased();
}

function holding(): boolean {
  return sustainPedal || synthPatch.hold === "on";
}

function startVoice(midi: number, vel: number, at: number, fromHz = 0, glide = 0): SynthVoice {
  const ctx = getAudioCtx();
  if (machine.engine === "vector") {
    return createVectorVoice(ctx, synthPatch, midi, centsFor(midi), vel, at, fromHz, glide);
  }
  if (machine.engine === "strings" && useStrings()) {
    return createStringsVoice(midi, centsFor(midi), vel, at, fromHz, glide);
  }
  if (machine.engine === "analog" && useAnalog()) {
    return createAnalogVoice(midi, centsFor(midi), vel, at, fromHz, glide);
  }
  if (machine.engine === "fm" && useFm()) {
    return createFmVoice(midi, centsFor(midi), vel, at, fromHz, glide);
  }
  if (useHQ()) return createHQVoice(midi, centsFor(midi), vel, at, fromHz, glide);
  return createSynthVoice(ctx, freqFor(midi), Math.max(at, ctx.currentTime), synthPatch, vel, fromHz, glide);
}

function markKey(midi: number, on: boolean): void {
  const el = document.querySelector(`.key[data-midi="${midi}"]`);
  if (el) el.classList.toggle("is-pressed", on);
}

function syncKeyHighlights(): void {
  document.querySelectorAll<HTMLElement>(".key[data-midi]").forEach((el) => {
    const m = Number(el.dataset.midi);
    el.classList.toggle("is-pressed", isNoteSounding(m));
  });
}

function flushPendingHandoverVoices(at: number): void {
  if (!pendingHandoverVoices.length) return;
  for (const v of pendingHandoverVoices) {
    if (!v.isReleased()) v.release(at);
  }
  pendingHandoverVoices.length = 0;
}

function stopArpStepVoices(): void {
  flushPendingHandoverVoices(getAudioCtxIfAny()?.currentTime || 0);
  Array.from(activeSynthVoices).forEach((v) => v.kill());
  hqPost({ t: "alloff" });
  stringsPost({ t: "alloff" });
  fmPost({ t: "alloff" });
  analogPost({ t: "alloff" });
  vectorPost({ t: "alloff" });
}

function handleArpToggle(toOn: boolean): void {
  if (machine.kind === "drums") return;
  if (toOn) {
    const notes: { midi: number; vel: number; physical: boolean }[] = [];
    heldNotesOrder.forEach((vel, midi) => {
      const physical = physicallyHeld.has(midi);
      if (
        physical ||
        sustainedNotes.has(midi) ||
        heldVoices.has(midi) ||
        (monoVoice && !monoVoice.isReleased() && monoMidi === midi)
      ) {
        notes.push({ midi, vel, physical });
      }
    });
    heldVoices.forEach((v) => {
      if (!v.isReleased()) pendingHandoverVoices.push(v);
    });
    heldVoices.clear();
    if (monoVoice && !monoVoice.isReleased()) {
      pendingHandoverVoices.push(monoVoice);
    }
    monoVoice = null;
    monoMidi = -1;
    monoStack.length = 0;
    physicallyHeld.clear();
    sustainedNotes.clear();
    heldNotesOrder.clear();

    if (notes.length > 0) {
      arpHandover(notes);
      if (pendingHandoverVoices.length > 0) {
        flushPendingHandoverVoices((getAudioCtxIfAny()?.currentTime ?? 0) + 0.02);
      }
    } else {
      flushPendingHandoverVoices(getAudioCtxIfAny()?.currentTime ?? 0);
      arpAllOff();
    }
    syncKeyHighlights();
  } else {
    const notes = arpTakeState();
    stopArpStepVoices();
    const keep = notes.filter((n) => n.physical || holding());
    if (keep.length > 0) {
      prepareAudio();
      const ctx = getAudioCtx();
      const now = ctx ? ctx.currentTime : 0;
      for (const n of keep) {
        heldNotesOrder.set(n.midi, n.vel);
        if (n.physical) physicallyHeld.add(n.midi);
        else sustainedNotes.add(n.midi);
      }
      if (synthPatch.polyMode === "mono") {
        monoStack.length = 0;
        for (const n of keep) {
          if (n.physical) monoStack.push(n.midi);
        }
        const priorityMidi = monoStack.length > 0 ? monoStack[monoStack.length - 1] : keep[keep.length - 1].midi;
        const priorityNote = keep.find((n) => n.midi === priorityMidi) || keep[keep.length - 1];
        if (ctx) {
          monoVoice = startVoice(priorityNote.midi, priorityNote.vel, now);
        }
        monoMidi = priorityNote.midi;
        lastMonoHz = freqFor(priorityNote.midi);
      } else {
        for (const n of keep) {
          if (ctx) {
            heldVoices.set(n.midi, startVoice(n.midi, n.vel, now));
          }
        }
      }
    }
    syncKeyHighlights();
  }
}

function releaseVoiceNow(midi: number): void {
  const v = heldVoices.get(midi);
  if (v) {
    heldVoices.delete(midi);
    const ctx = getAudioCtxIfAny();
    if (ctx) v.release(ctx.currentTime);
  }
  if (!physicallyHeld.has(midi) && !sustainedNotes.has(midi)) {
    heldNotesOrder.delete(midi);
  }
  markKey(midi, false);
}

function releaseHeldByHold(): void {
  if (holding()) return;
  const ctx = getAudioCtxIfAny();
  flushPendingHandoverVoices(ctx ? ctx.currentTime : 0);
  sustainedNotes.forEach((m) => {
    if (!physicallyHeld.has(m)) {
      heldNotesOrder.delete(m);
      if (synthPatch.polyMode === "mono") markKey(m, false);
      else releaseVoiceNow(m);
    }
  });
  sustainedNotes.clear();
  if (synthPatch.polyMode === "mono") {
    if (monoStack.length === 0) {
      if (monoVoice && ctx) monoVoice.release(ctx.currentTime);
      monoVoice = null;
      if (monoMidi >= 0) markKey(monoMidi, false);
      monoMidi = -1;
    } else {
      const top = monoStack[monoStack.length - 1];
      if (monoMidi !== top && ctx) {
        const hz = freqFor(top);
        const glide = synthPatch.glide || 0;
        if (monoVoice && !monoVoice.isReleased() && synthPatch.legato === "on" && monoVoice.retune) {
          monoVoice.retune(hz, Math.max(0.003, glide), ctx.currentTime);
        } else {
          if (monoVoice) monoVoice.release(ctx.currentTime, 0.01);
          monoVoice = startVoice(top, heldNotesOrder.get(top) ?? 0.8, ctx.currentTime, glide > 0.004 ? lastMonoHz : 0, glide);
        }
        if (monoMidi >= 0) markKey(monoMidi, false);
        monoMidi = top;
        lastMonoHz = hz;
      }
      markKey(top, true);
    }
  }
}

function setSustainPedal__impl(down: boolean): void {
  sustainPedal = down;
  if (!down) releaseHeldByHold();
  syncOut();
}

/** MIDI out / take: send the notes that sound now (the arpeggiator sends its own steps). */
function syncOut(): void {
  if (machine.kind === "drums") return;
  const arp = synthPatch.arpOn === "on";
  const cands: number[] = Array.from(heldNotesOrder.keys());
  heldVoices.forEach((_, m) => cands.push(m));
  if (monoMidi >= 0) cands.push(monoMidi);
  syncHeldNotes(cands, (m) => !arp && isNoteSounding(m), (m) => heldNotesOrder.get(m) ?? 0.8);
}
export function getSustainPedal(): boolean {
  return sustainPedal;
}

// mono/legato voice handling
function monoOn(midi: number, vel: number): void {
  const ctx = getAudioCtx();
  // Pressing a HOLD-latched note stops that note (toggle)
  if (synthPatch.hold === "on" && sustainedNotes.has(midi) && !physicallyHeld.has(midi)) {
    sustainedNotes.delete(midi);
    heldNotesOrder.delete(midi);
    markKey(midi, false);
    if (midi === monoMidi) {
      const remaining = Array.from(heldNotesOrder.keys());
      const nextMidi = monoStack.length > 0 ? monoStack[monoStack.length - 1] : remaining.length > 0 ? remaining[remaining.length - 1] : -1;
      if (nextMidi >= 0) {
        const hz = freqFor(nextMidi);
        const glide = synthPatch.glide || 0;
        if (monoVoice && !monoVoice.isReleased() && synthPatch.legato === "on" && monoVoice.retune) {
          monoVoice.retune(hz, Math.max(0.003, glide), ctx.currentTime);
        } else {
          if (monoVoice) monoVoice.release(ctx.currentTime, 0.01);
          monoVoice = startVoice(nextMidi, heldNotesOrder.get(nextMidi) ?? 0.8, ctx.currentTime, glide > 0.004 ? lastMonoHz : 0, glide);
        }
        monoMidi = nextMidi;
        lastMonoHz = hz;
        markKey(nextMidi, true);
      } else {
        if (monoVoice) monoVoice.release(ctx.currentTime);
        monoVoice = null;
        monoMidi = -1;
      }
    }
    return;
  }
  physicallyHeld.add(midi);
  sustainedNotes.delete(midi);
  heldNotesOrder.delete(midi);
  heldNotesOrder.set(midi, vel);
  const i = monoStack.indexOf(midi);
  if (i >= 0) monoStack.splice(i, 1);
  monoStack.push(midi);
  const glide = synthPatch.glide || 0;
  const hz = freqFor(midi);
  if (monoVoice && !monoVoice.isReleased() && synthPatch.legato === "on" && monoVoice.retune) {
    monoVoice.retune(hz, Math.max(0.003, glide), ctx.currentTime);
  } else {
    if (monoVoice) monoVoice.release(ctx.currentTime, 0.01);
    monoVoice = startVoice(midi, vel, ctx.currentTime, glide > 0.004 && lastMonoHz ? lastMonoHz : 0, glide);
  }
  if (monoMidi >= 0 && monoMidi !== midi && !holding()) markKey(monoMidi, false);
  monoMidi = midi;
  lastMonoHz = hz;
  markKey(midi, true);
}

function monoOff(midi: number): void {
  if (!physicallyHeld.has(midi)) return;
  physicallyHeld.delete(midi);
  const ctx = getAudioCtxIfAny();
  const i = monoStack.indexOf(midi);
  if (i >= 0) monoStack.splice(i, 1);
  if (holding()) {
    if (heldNotesOrder.has(midi)) sustainedNotes.add(midi);
    return;
  }
  heldNotesOrder.delete(midi);
  if (midi !== monoMidi) return;
  if (monoStack.length && ctx) {
    // fall back to the previous held note (classic mono behaviour)
    const prev = monoStack[monoStack.length - 1];
    const hz = freqFor(prev);
    const glide = synthPatch.glide || 0;
    if (monoVoice && !monoVoice.isReleased() && synthPatch.legato === "on" && monoVoice.retune) {
      monoVoice.retune(hz, Math.max(0.003, glide), ctx.currentTime);
    } else {
      if (monoVoice) monoVoice.release(ctx.currentTime, 0.01);
      monoVoice = startVoice(prev, heldNotesOrder.get(prev) ?? 0.8, ctx.currentTime, glide > 0.004 ? lastMonoHz : 0, glide);
    }
    markKey(monoMidi, false);
    monoMidi = prev;
    lastMonoHz = hz;
    markKey(prev, true);
    return;
  }
  if (monoVoice && ctx) monoVoice.release(ctx.currentTime);
  monoVoice = null;
  markKey(monoMidi, false);
  monoMidi = -1;
}

function polyOn(midi: number, vel: number): void {
  const ctx = getAudioCtx();
  if (synthPatch.hold === "on" && sustainedNotes.has(midi) && !physicallyHeld.has(midi)) {
    sustainedNotes.delete(midi);
    heldNotesOrder.delete(midi);
    releaseVoiceNow(midi);
    return;
  }
  physicallyHeld.add(midi);
  sustainedNotes.delete(midi);
  heldNotesOrder.delete(midi);
  heldNotesOrder.set(midi, vel);
  const prev = heldVoices.get(midi);
  if (prev) {
    prev.release(ctx.currentTime);
    heldVoices.delete(midi);
  }
  heldVoices.set(midi, startVoice(midi, vel, ctx.currentTime));
  markKey(midi, true);
}

function polyOff(midi: number): void {
  if (!physicallyHeld.has(midi)) return;
  physicallyHeld.delete(midi);
  if (holding()) {
    if (heldVoices.has(midi)) sustainedNotes.add(midi);
    return;
  }
  heldNotesOrder.delete(midi);
  releaseVoiceNow(midi);
}

/** Note on from keyboard, pads or MIDI (velocity 0..1). */
function noteOn__impl(midi: number, velocity = 1): void {
  prepareAudio();
  const ctx = getAudioCtx();
  if (!ctx) return;
  if (machine.kind === "drums") {
    const v = drumVoiceForNote(midi);
    if (v) triggerDrum(v, velocity);
    markKey(midi, true);
    return;
  }
  if (synthPatch.arpOn === "on") {
    arpNoteOn(midi, velocity);
    if (!arpHeldNotes().length) stopArpStepVoices();
    markKey(midi, isNoteSounding(midi));
    return;
  }
  if (synthPatch.polyMode === "mono") monoOn(midi, velocity);
  else polyOn(midi, velocity);
  syncOut();
}

function noteOff__impl(midi: number): void {
  if (machine.kind === "drums") {
    markKey(midi, false);
    return;
  }
  if (synthPatch.arpOn === "on") {
    arpNoteOff(midi);
    if (!arpHeldNotes().length) stopArpStepVoices();
    markKey(midi, isNoteSounding(midi));
    return;
  }
  if (synthPatch.polyMode === "mono") monoOff(midi);
  else polyOff(midi);
  syncOut();
}

/** Release only physically held keys (window blur / tab hidden); keeps HOLD-latched notes and sustain pedal. */
function releasePhysicalNotes__impl(): void {
  const fromKeys = Array.from(downKeys.values());
  downKeys.clear();
  fromKeys.forEach((m) => noteOff(m));

  const heldArr = Array.from(physicallyHeld);
  if (synthPatch.polyMode === "mono") {
    heldArr.forEach((m) => monoOff(m));
  } else {
    heldArr.forEach((m) => polyOff(m));
  }

  if (synthPatch.arpOn === "on") {
    const dropped = arpReleasePhysical(synthPatch.hold === "on");
    dropped.forEach((m) => markKey(m, false));
  }
  syncOut();
}

/** Stop every sound and forget held state (keeps the sustain pedal flag off too). */
function releaseEverything(): void {
  arpAllOff();
  const ctx = getAudioCtxIfAny();
  flushPendingHandoverVoices(ctx ? ctx.currentTime : 0);
  physicallyHeld.clear();
  sustainedNotes.clear();
  heldNotesOrder.clear();
  Array.from(heldVoices.keys()).forEach((m) => releaseVoiceNow(m));
  if (monoVoice && ctx) monoVoice.release(ctx.currentTime);
  monoVoice = null;
  monoStack.length = 0;
  monoMidi = -1;
  Array.from(activeSynthVoices).forEach((v) => v.kill());
  hqPost({ t: "alloff" });
  stringsPost({ t: "alloff" });
  fmPost({ t: "alloff" });
  analogPost({ t: "alloff" });
  vectorPost({ t: "alloff" });
  document.querySelectorAll(".key.is-pressed").forEach((el) => el.classList.remove("is-pressed"));
  midiOutAllOff();
}

function allNotesOff__impl(): void {
  sustainPedal = false;
  downKeys.clear();
  setVoicePitchBend(0);
  hqPost({ t: "bend", v: 0 });
  stringsPost({ t: "bend", v: 0 });
  fmPost({ t: "bend", v: 0 });
  analogPost({ t: "bend", v: 0 });
  vectorPost({ t: "bend", v: 0 });
  releaseEverything();
}

// ------------------------------------------------------------ wiring up ----
configureArp({
  getPatch: () => synthPatch,
  play: (midi, vel, at, off) => {
    flushPendingHandoverVoices(at);
    const v = startVoice(midi, vel, at);
    v.release(off);
    scheduledNote(midi, vel, at, off);
  }
});
setDrumHitListener(drumHit);
configureDaw({
  isDrums: () => machine.kind === "drums",
  getTap: () => {
    const ctx = getAudioCtxIfAny();
    if (!ctx) return null;
    return { ctx, tap: getSynthBus(ctx, synthPatch).tap };
  },
  startDrums: (at) => { prepareAudio(); startDrums(at); },
  stopDrums,
  isDrumPlaying,
  takeName: () => {
    const preset = machine.presets.find((p) => p.id === synthPresetId);
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `SY-1 ${machine.name}${preset ? " " + preset.name : ""} ${stamp}`.replace(/[\\/:*?"<>|]+/g, "-");
  }
});
configureDrums(
  () => synthPatch,
  () => {
    const ctx = getAudioCtxIfAny();
    if (!ctx) return null;
    const bus = getSynthBus(ctx, synthPatch);
    return { main: bus.input, send: bus.sendIn };
  }
);
setDrumTempoSource(getTempo);

/** Load the remembered machine at startup (call once, before the first render). */
export function initMachine(): void {
  setMachine(machine.id);
}

/** mirrored for the plugin (see mirror.ts) */
export function setSynthParam(...args: Parameters<typeof setSynthParam__impl>): ReturnType<typeof setSynthParam__impl> {
  return mirrorCall("setSynthParam", setSynthParam__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function applySynthPreset(...args: Parameters<typeof applySynthPreset__impl>): ReturnType<typeof applySynthPreset__impl> {
  return mirrorCall("applySynthPreset", applySynthPreset__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function stepPreset(...args: Parameters<typeof stepPreset__impl>): ReturnType<typeof stepPreset__impl> {
  return mirrorCall("stepPreset", stepPreset__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function setMachine(...args: Parameters<typeof setMachine__impl>): ReturnType<typeof setMachine__impl> {
  return mirrorCall("setMachine", setMachine__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function applyDrumKit(...args: Parameters<typeof applyDrumKit__impl>): ReturnType<typeof applyDrumKit__impl> {
  return mirrorCall("applyDrumKit", applyDrumKit__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function applyDrumStyle(...args: Parameters<typeof applyDrumStyle__impl>): ReturnType<typeof applyDrumStyle__impl> {
  return mirrorCall("applyDrumStyle", applyDrumStyle__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function setKeepKit(...args: Parameters<typeof setKeepKit__impl>): ReturnType<typeof setKeepKit__impl> {
  return mirrorCall("setKeepKit", setKeepKit__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function updateCustomTuningOffsets(...args: Parameters<typeof updateCustomTuningOffsets__impl>): ReturnType<typeof updateCustomTuningOffsets__impl> {
  return mirrorCall("updateCustomTuningOffsets", updateCustomTuningOffsets__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function setPitchBend(...args: Parameters<typeof setPitchBend__impl>): ReturnType<typeof setPitchBend__impl> {
  return mirrorCall("setPitchBend", setPitchBend__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function setModWheel(...args: Parameters<typeof setModWheel__impl>): ReturnType<typeof setModWheel__impl> {
  return mirrorCall("setModWheel", setModWheel__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function setSustainPedal(...args: Parameters<typeof setSustainPedal__impl>): ReturnType<typeof setSustainPedal__impl> {
  return mirrorCall("setSustainPedal", setSustainPedal__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function noteOn(midi: number, velocity = 1): ReturnType<typeof noteOn__impl> {
  // Resolve the default before JSON serialization: undefined array entries
  // become null, which a native numeric conversion treats as zero velocity.
  return mirrorCall("noteOn", noteOn__impl, [midi, velocity]);
}

/** mirrored for the plugin (see mirror.ts) */
export function noteOff(...args: Parameters<typeof noteOff__impl>): ReturnType<typeof noteOff__impl> {
  return mirrorCall("noteOff", noteOff__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function releasePhysicalNotes(...args: Parameters<typeof releasePhysicalNotes__impl>): ReturnType<typeof releasePhysicalNotes__impl> {
  return mirrorCall("releasePhysicalNotes", releasePhysicalNotes__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function allNotesOff(...args: Parameters<typeof allNotesOff__impl>): ReturnType<typeof allNotesOff__impl> {
  return mirrorCall("allNotesOff", allNotesOff__impl, args);
}

/** mirrored for the plugin (see mirror.ts) */
export function switchEngine(...args: Parameters<typeof switchEngine__impl>): ReturnType<typeof switchEngine__impl> {
  return mirrorCall("switchEngine", switchEngine__impl, args);
}
