import { DRUM_LABELS, type DrumVoice } from "../engine/drums";
import { synthDefaults, type SynthPatch } from "../engine/params";
import { MACHINES } from "../machines";
import { SY1 } from "../machines/sy1";
import type { MachineDef } from "../machines/types";

export type TrackEngineKind = "hq" | "analog" | "strings" | "fm" | "vector" | "drums";

/** All 15 Iranian city synthesizers & drum machines supported natively per Studio track. */
export const STUDIO_MACHINES: readonly MachineDef[] = MACHINES;

/** All 11 synthesizers supported natively per Studio track. */
export const STUDIO_SYNTH_MACHINES: readonly MachineDef[] = MACHINES.filter((m) => m.kind === "synth");

/** All 4 drum machines supported natively per Studio track. */
export const STUDIO_DRUM_MACHINES: readonly MachineDef[] = MACHINES.filter((m) => m.kind === "drums");

export function getStudioMachineDef(machineId?: string): MachineDef {
  return STUDIO_MACHINES.find((m) => m.id === machineId) || SY1;
}

export function engineKindForMachine(m: MachineDef): TrackEngineKind {
  if (m.kind === "drums") return "drums";
  if (m.id === "tabriz") return "analog";
  if (m.id === "shiraz") return "strings";
  if (m.id === "kashan") return "fm";
  if (m.id === "nishapur") return "vector";
  return "hq";
}

export function getDrumLabelsForTrack(
  machineId: string,
  patch: SynthPatch,
  presetId?: string
): Record<DrumVoice, string> {
  const m = getStudioMachineDef(machineId);
  const labels: Record<DrumVoice, string> = { ...DRUM_LABELS, ...(m.drumLabels || {}) };
  if (m.kind === "drums" && m.kits && m.kits.length > 0) {
    let kit = m.kits.find((k) => presetId === `kit:${k.id}` || presetId === k.id);
    if (!kit && m.styles && presetId) {
      const style = m.styles.find((s) => s.id === presetId);
      if (style) kit = m.kits.find((k) => k.id === style.kit);
    }
    if (!kit && typeof patch.kitModel === "string" && patch.kitModel) {
      kit = m.kits.find((k) => k.patch.kitModel === patch.kitModel);
    }
    if (kit && kit.labels) {
      Object.assign(labels, kit.labels);
    }
  }
  return labels;
}

export function buildMachinePresetPatch(
  machineId: string,
  presetId: string
): { machineId: string; presetId: string; presetName: string; patch: SynthPatch } {
  const m = getStudioMachineDef(machineId);
  if (m.kind === "drums" && m.kits && presetId.startsWith("kit:")) {
    const kitId = presetId.slice(4);
    const kit = m.kits.find((k) => k.id === kitId);
    if (kit) {
      const patch: SynthPatch = Object.assign(synthDefaults(), m.base, kit.patch);
      patch.hold = "off";
      return {
        machineId: m.id,
        presetId: `kit:${kit.id}`,
        presetName: kit.name,
        patch
      };
    }
  }
  const preset = m.presets.find((p) => p.id === presetId) || m.presets[0];
  const patch: SynthPatch = Object.assign(synthDefaults(), m.base, preset ? preset.patch : {});
  patch.hold = "off";
  return {
    machineId: m.id,
    presetId: preset ? preset.id : "init",
    presetName: preset ? preset.name : "Init",
    patch
  };
}

export function buildSy1PresetPatch(presetId: string): { presetId: string; presetName: string; patch: SynthPatch } {
  const built = buildMachinePresetPatch("sy1", presetId);
  return {
    presetId: built.presetId,
    presetName: built.presetName,
    patch: built.patch
  };
}
