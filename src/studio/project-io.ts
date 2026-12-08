import {normalizeMasterTrimDb, STUDIO_TICKS_PER_BAR, STUDIO_AUTOMATION_PROJECT_VERSION} from "./types";
import {validateProjectAutomation, hasProjectAutomation, type ProjectAutomation} from "./automation-project";
import { STUDIO_DRUM_BANK_KEY, normalizeTrackDrumBank } from "./track-drum-patterns";
import { STUDIO_TUNING_KEY, normalizeStudioTuning } from "./track-tuning";
/**
 * SY-1 Studio — Versioned Project Serialization, Export & Strict Validation (.sy1studio)
 *
 * Guarantees that corrupted, truncated, unsupported-version, or maliciously malformed
 * project files are rejected completely BEFORE any live engine state is touched.
 */

import { PARAM_CHOICES, SYNTH_PARAMS, SynthPatch, synthDefaults } from "../engine/params";
import { SY1 } from "../machines/sy1";
import { getStudioMachineDef, STUDIO_MACHINES } from "./track-engine";
import {
  STUDIO_MAX_BARS,
  STUDIO_MAX_TRACKS,
  STUDIO_MIN_BARS,
  STUDIO_PROJECT_EXTENSION,
  STUDIO_PROJECT_FORMAT,
  STUDIO_PROJECT_VERSION,
  StudioMidiEvent,
  StudioProjectData,
  StudioProjectTrackData,
  StudioRecordingMode,
  StudioSavedProjectMeta
} from "./types";

import { flattenRegions, MAX_REGIONS_PER_TRACK, type MidiRegion } from "./midi-regions";

export const STUDIO_MAX_EVENTS_PER_TRACK = 100_000;
export const STUDIO_MAX_IMPORT_BYTES = 16 * 1024 * 1024; // 16 MB safety limit

export type ProjectValidationResult =
  | { ok: true; project: StudioProjectData; warnings: string[] }
  | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function sanitizeProjectName(name: unknown): string {
  const s = typeof name === "string" ? name.trim().replace(/[\r\n\t]+/g, " ") : "";
  return (s || "Untitled Project").slice(0, 80);
}

let projectIdSeq = 0;

/** Generate a globally unique, stable local project ID (collision-free even within the same millisecond). */
export function createProjectId(): string {
  projectIdSeq = (projectIdSeq + 1) % 0x10000;
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `proj-${Date.now().toString(36)}-${projectIdSeq.toString(36)}-${rand}`;
}

export function slugifyFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "sy1-studio-project";
}

function validateAndSanitizePatch(
  rawPatch: unknown,
  warnings: string[],
  trackLabel: string,
  machineBase: Record<string, unknown> = SY1.base
): SynthPatch | null {
  if (!isPlainObject(rawPatch)) return null;
  const base: SynthPatch = Object.assign(synthDefaults(), machineBase);
  const out: SynthPatch = { ...base };

  for (const key of Object.keys(SYNTH_PARAMS)) {
    if (!(key in rawPatch)) continue;
    const def = SYNTH_PARAMS[key];
    const val = rawPatch[key];

    if (def.type) {
      const choices = PARAM_CHOICES[def.type];
      if (typeof val === "string" && choices && choices.includes(val)) {
        out[key] = val;
      } else {
        warnings.push(`${trackLabel}: reset invalid enum "${key}" to default`);
      }
    } else {
      const num = Number(val);
      if (!Number.isFinite(num)) {
        warnings.push(`${trackLabel}: reset non-numeric "${key}" to default`);
        continue;
      }
      let clamped = Math.max(def.min!, Math.min(def.max!, num));
      if (def.step) clamped = Math.round(clamped / def.step) * def.step;
      out[key] = clamped;
    }
  }

  if (STUDIO_TUNING_KEY in rawPatch) {
    const offsets = normalizeStudioTuning(rawPatch[STUDIO_TUNING_KEY]);
    if (offsets) out[STUDIO_TUNING_KEY] = offsets;
    else warnings.push(`${trackLabel}: ignored invalid Studio custom tuning`);
  }
  // Never restore latched keyboard hold from a saved project
  out.hold = "off";
  return out;
}

function validateMidiEvent(raw: unknown, idx: number, trackLabel: string): StudioMidiEvent | string {
  if (!isPlainObject(raw)) {
    return `${trackLabel}: event #${idx} is not an object`;
  }
  const type = raw.type;
  const tick = Number(raw.tick);
  if (!Number.isFinite(tick) || tick < 0 || tick > 1e9) {
    return `${trackLabel}: event #${idx} has invalid tick`;
  }
  const safeTick = Math.round(tick);

  if (type === "noteOn") {
    const midi = Number(raw.midi);
    const vel = Number(raw.velocity);
    if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
      return `${trackLabel}: event #${idx} noteOn has invalid midi pitch`;
    }
    if (!Number.isFinite(vel) || vel < 0 || vel > 1) {
      return `${trackLabel}: event #${idx} noteOn has invalid velocity`;
    }
    return {
      type: "noteOn",
      tick: safeTick,
      midi,
      velocity: Math.max(1 / 127, Math.min(1, vel))
    };
  }

  if (type === "noteOff") {
    const midi = Number(raw.midi);
    if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
      return `${trackLabel}: event #${idx} noteOff has invalid midi pitch`;
    }
    return { type: "noteOff", tick: safeTick, midi };
  }

  if (type === "cc") {
    const cc = Number(raw.cc);
    const value = Number(raw.value);
    if (!Number.isInteger(cc) || cc < 0 || cc > 127) {
      return `${trackLabel}: event #${idx} cc has invalid controller number`;
    }
    if (!Number.isFinite(value) || value < 0 || value > 127) {
      return `${trackLabel}: event #${idx} cc has invalid value`;
    }
    return { type: "cc", tick: safeTick, cc, value: Math.round(value) };
  }

  if (type === "pitchBend") {
    const value = Number(raw.value);
    if (!Number.isFinite(value) || value < -1.01 || value > 1.01) {
      return `${trackLabel}: event #${idx} pitchBend has invalid value`;
    }
    return { type: "pitchBend", tick: safeTick, value: Math.max(-1, Math.min(1, value)) };
  }

  return `${trackLabel}: event #${idx} has unknown type "${String(type)}"`;
}

/**
 * Strictly validate an untrusted project object before applying it to SY1StudioEngine.
 */
export function validateStudioProject(raw: unknown): ProjectValidationResult {
  return validateProjectWithTrackLimit(raw, STUDIO_MAX_TRACKS);
}

/** Opt-in scalable format validation; legacy playback still rejects >4 tracks. */
export function validateScalableStudioProject(raw: unknown): ProjectValidationResult {
  return validateProjectWithTrackLimit(raw, 100);
}

function validateProjectWithTrackLimit(raw: unknown, maxTracks: number): ProjectValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "Invalid project file: root must be a JSON object." };
  }

  if (raw.format !== STUDIO_PROJECT_FORMAT) {
    return {
      ok: false,
      error: `Unrecognized project format "${String(raw.format ?? "")}". Expected "${STUDIO_PROJECT_FORMAT}".`
    };
  }

  const version = Number(raw.version);
  if (!Number.isInteger(version) || version < 1) {
    return { ok: false, error: "Invalid project version." };
  }
  if (version > STUDIO_AUTOMATION_PROJECT_VERSION) {
    return {
      ok: false,
      error: `Project version ${version} is newer than supported version ${STUDIO_AUTOMATION_PROJECT_VERSION}.`
    };
  }

  const bpm = Number(raw.bpm);
  if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) {
    return { ok: false, error: "Invalid BPM: must be between 40 and 240." };
  }

  const bars = Number(raw.bars);
  if (!Number.isInteger(bars) || bars < STUDIO_MIN_BARS || bars > STUDIO_MAX_BARS) {
    return {
      ok: false,
      error: `Invalid bar length: must be an integer between ${STUDIO_MIN_BARS} and ${STUDIO_MAX_BARS}.`
    };
  }

  if (!Array.isArray(raw.tracks)) {
    return { ok: false, error: "Invalid project file: tracks must be an array." };
  }
  if (raw.tracks.length < 1 || raw.tracks.length > maxTracks) {
    return {
      ok: false,
      error: `Invalid track count (${raw.tracks.length}): must be between 1 and ${maxTracks}.`
    };
  }

  const warnings: string[] = [];
  const seenIds = new Set<string>();
  const seenRegions = new Set<string>();
  const tracks: StudioProjectTrackData[] = [];

  for (let i = 0; i < raw.tracks.length; i++) {
    const rt = raw.tracks[i];
    const label = `Track ${i + 1}`;
    if (!isPlainObject(rt)) {
      return { ok: false, error: `${label} is malformed.` };
    }

    const id = typeof rt.id === "string" && rt.id.trim() ? rt.id.trim().slice(0, 64) : "";
    if (!id) {
      return { ok: false, error: `${label} is missing a valid track id.` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate track id "${id}".` };
    }
    seenIds.add(id);

    const name = typeof rt.name === "string" && rt.name.trim() ? rt.name.trim().slice(0, 64) : `SY-1 Track ${i + 1}`;
    const rawMachineId = typeof rt.machineId === "string" ? rt.machineId.trim().slice(0, 32) : "sy1";
    const machineDef = STUDIO_MACHINES.some((m) => m.id === rawMachineId)
      ? getStudioMachineDef(rawMachineId)
      : SY1;
    const presetId = typeof rt.presetId === "string" && rt.presetId.trim() ? rt.presetId.trim().slice(0, 64) : "custom";
    const matchedPreset = machineDef.presets.find((p) => p.id === presetId) || SY1.presets.find((p) => p.id === presetId);
    const matchedKit =
      machineDef.kind === "drums" && presetId.startsWith("kit:")
        ? machineDef.kits?.find((k) => `kit:${k.id}` === presetId)
        : undefined;
    const presetName =
      typeof rt.presetName === "string" && rt.presetName.trim()
        ? rt.presetName.trim().slice(0, 64)
        : matchedKit
          ? matchedKit.name
          : matchedPreset
            ? matchedPreset.name
            : "Custom";

    const patch = validateAndSanitizePatch(rt.patch, warnings, label, machineDef.base);
    if (!patch) {
      return { ok: false, error: `${label} is missing a valid patch object.` };
    }

    if (machineDef.kind === "drums" && isPlainObject(rt.patch) && STUDIO_DRUM_BANK_KEY in rt.patch) {
      const bank = normalizeTrackDrumBank(rt.patch[STUDIO_DRUM_BANK_KEY]);
      if (bank) patch[STUDIO_DRUM_BANK_KEY] = bank;
      else warnings.push(`${label}: ignored invalid Studio drum bank`);
    }

    const volume = Number(rt.volume);
    const pan = Number(rt.pan);
    const midiChannel = Number(rt.midiChannel ?? 0);
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
      return { ok: false, error: `${label} has invalid volume.` };
    }
    if (!Number.isFinite(pan) || pan < -1 || pan > 1) {
      return { ok: false, error: `${label} has invalid pan.` };
    }
    if (!Number.isInteger(midiChannel) || midiChannel < 0 || midiChannel > 16) {
      return { ok: false, error: `${label} has invalid MIDI channel.` };
    }

    if (!Array.isArray(rt.events)) {
      return { ok: false, error: `${label} is missing a valid events array.` };
    }
    if (rt.events.length > STUDIO_MAX_EVENTS_PER_TRACK) {
      return {
        ok: false,
        error: `${label} exceeds maximum event count (${STUDIO_MAX_EVENTS_PER_TRACK}).`
      };
    }

    const events: StudioMidiEvent[] = [];
    for (let j = 0; j < rt.events.length; j++) {
      const ev = validateMidiEvent(rt.events[j], j, label);
      if (typeof ev === "string") {
        return { ok: false, error: ev };
      }
      events.push(ev);
    }

    let regions: MidiRegion[] | undefined;
    if (rt.regions !== undefined) {
      if (!Array.isArray(rt.regions) || rt.regions.length > MAX_REGIONS_PER_TRACK)
        return { ok: false, error: `${label} has an invalid region list.` };
      regions = [];
      let sourceEventCount = 0;
      for (const region of rt.regions) {
        if (!isPlainObject(region) || typeof region.id !== "string" || !region.id.trim() || region.id.length > 128 ||
            seenRegions.has(region.id) || region.trackId !== id || typeof region.loop !== "boolean" ||
            !Array.isArray(region.events))
          return { ok: false, error: `${label} has an invalid region or duplicate id.` };
        const coordinates = [region.startTick, region.length, region.sourceLength, region.offset];
        if (coordinates.some(n => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > 1_000_001_920) ||
            region.length === 0 || region.sourceLength === 0)
          return { ok: false, error: `${label} has invalid region timing.` };
        seenRegions.add(region.id);
        sourceEventCount += region.events.length;
        if (sourceEventCount > STUDIO_MAX_EVENTS_PER_TRACK)
          return { ok: false, error: `${label} exceeds maximum source event count.` };
        const source: StudioMidiEvent[] = [];
        for (let j = 0; j < region.events.length; j++) {
          const event = validateMidiEvent(region.events[j], j, label);
          if (typeof event === "string") return { ok: false, error: event };
          if (event.tick > Number(region.sourceLength))
            return { ok: false, error: `${label} has an event outside its region source.` };
          source.push(event);
        }
        regions.push({ id: region.id, trackId: id, startTick: Number(region.startTick),
          length: Number(region.length), sourceLength: Number(region.sourceLength),
          offset: Number(region.offset), loop: region.loop, events: source });
      }
      try {
        const playback = flattenRegions(regions);
        if (playback.some(event => event.tick > 1e9)) throw new Error("Event exceeds the tick limit.");
        events.length = 0;
        for (const event of playback) events.push(event);
      } catch {
        return { ok: false, error: `${label} exceeds region playback limits.` };
      }
    }

    tracks.push({
      id,
      name,
      machineId: machineDef.id,
      presetId,
      presetName,
      patch,
      volume,
      pan,
      mute: Boolean(rt.mute),
      solo: Boolean(rt.solo),
      armed: Boolean(rt.armed),
      midiChannel,
      ...(rt.freezeMode === "live" || (rt.freezeMode === "frozen" && !rt.armed && !midiChannel)
        ? { freezeMode: rt.freezeMode as "frozen" | "live" } : {}),
      events,
      ...(regions ? { regions } : {})
    });
  }

  let automation: ProjectAutomation | undefined;
  if (raw.automation !== undefined || version === STUDIO_AUTOMATION_PROJECT_VERSION) {
    if (version !== STUDIO_AUTOMATION_PROJECT_VERSION)
      return {ok:false,error:"Automation requires project version 2."};
    try {
      automation=validateProjectAutomation(raw.automation,tracks,bars*STUDIO_TICKS_PER_BAR);
      if(!hasProjectAutomation(automation)) return {ok:false,error:"Version 2 requires non-empty automation."};
    } catch(error) {
      return {ok:false,error:String(error)};
    }
  }
  const loopEnabled = raw.loopEnabled !== undefined ? Boolean(raw.loopEnabled) : true;
  const rawLoopStart = Number(raw.loopStartBar ?? 1);
  const rawLoopEnd = Number(raw.loopEndBar ?? bars);
  const loopStartBar = Number.isInteger(rawLoopStart)
    ? Math.max(1, Math.min(bars, rawLoopStart))
    : 1;
  const loopEndBar = Number.isInteger(rawLoopEnd)
    ? Math.max(loopStartBar, Math.min(bars, rawLoopEnd))
    : bars;

  const focusedTrackId =
    typeof raw.focusedTrackId === "string" && seenIds.has(raw.focusedTrackId)
      ? raw.focusedTrackId
      : tracks[0].id;

  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim().slice(0, 64)
      : createProjectId();
  const savedAt =
    Number.isFinite(Number(raw.savedAt)) && Number(raw.savedAt) > 0
      ? Number(raw.savedAt)
      : Date.now();

  const rawMode = isPlainObject(raw.recordingSettings) ? raw.recordingSettings.mode : undefined;
  const recordingMode: StudioRecordingMode =
    rawMode === "takes" || rawMode === "replace" || rawMode === "overdub" ? rawMode : "overdub";

  return {
    ok: true,
    project: {
      format: STUDIO_PROJECT_FORMAT,
      version: automation ? STUDIO_AUTOMATION_PROJECT_VERSION : STUDIO_PROJECT_VERSION,
      ...(automation ? {automation} : {}),
      id,
      name: sanitizeProjectName(raw.name),
      savedAt,
      ...(normalizeMasterTrimDb(raw.masterTrimDb)!==0?{masterTrimDb:normalizeMasterTrimDb(raw.masterTrimDb)}:{}),
      bpm: Math.round(bpm),
      bars,
      loopEnabled,
      loopStartBar,
      loopEndBar,
      focusedTrackId,
      recordingSettings: {
        metronome: isPlainObject(raw.recordingSettings) && raw.recordingSettings.metronome === true,
        countIn: isPlainObject(raw.recordingSettings) && raw.recordingSettings.countIn === true,
        clickVolume: isPlainObject(raw.recordingSettings) && typeof raw.recordingSettings.clickVolume === "number" && Number.isFinite(raw.recordingSettings.clickVolume)
          ? Math.max(0, Math.min(1, raw.recordingSettings.clickVolume)) : 0.25,
        ...(recordingMode !== "overdub" ? { mode: recordingMode } : {})
      },
      tracks
    },
    warnings
  };
}

export function serializeStudioProject(project: StudioProjectData): string {
  return JSON.stringify(project, null, 2);
}

export function parseStudioProjectJson(text: string): ProjectValidationResult {
  return parseProjectJson(text, validateStudioProject);
}
export function parseScalableStudioProjectJson(text: string): ProjectValidationResult {
  return parseProjectJson(text, validateScalableStudioProject);
}
function parseProjectJson(text: string, validate: (raw: unknown) => ProjectValidationResult): ProjectValidationResult {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, error: "Project file is empty." };
  }
  if (text.length > STUDIO_MAX_IMPORT_BYTES) {
    return {
      ok: false,
      error: `Project file exceeds maximum size (${Math.round(STUDIO_MAX_IMPORT_BYTES / (1024 * 1024))} MB).`
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: "Corrupted project file: invalid JSON syntax." };
  }
  return validate(parsed);
}

export function createProjectBlob(project: StudioProjectData): Blob {
  return new Blob([serializeStudioProject(project)], { type: "application/json" });
}

export function projectFilename(project: StudioProjectData): string {
  return `${slugifyFilename(project.name)}${STUDIO_PROJECT_EXTENSION}`;
}

export function summarizeProjectMeta(project: StudioProjectData): StudioSavedProjectMeta {
  let noteCount = 0;
  for (const t of project.tracks) {
    for (const ev of t.events) {
      if (ev.type === "noteOn") noteCount++;
    }
  }
  return {
    id: project.id,
    name: project.name,
    savedAt: project.savedAt,
    bpm: project.bpm,
    bars: project.bars,
    trackCount: project.tracks.length,
    noteCount
  };
}
