import { projectRecordedStudioTake } from "../../src/studio/native-studio-take";
// Engine bundle for the plugin: the web app's whole sound engine, unchanged
// (notes, mono/legato, HOLD, sustain, arpeggiator, presets, drum machines, FX bus).
import * as synth from "../../src/engine/synth";
import * as drums from "../../src/engine/drums";
import { getSync, getTempo, isHostSynced, setTempo } from "../../src/engine/tempo";
import { getEngine, getHQState } from "../../src/engine/hq";
import * as bus from "../../src/engine/bus";
import { getHostCcRoutes, getCcLearnTarget, getParamMacro, paramNorm } from "../../src/engine/cc-map";
import { SYNTH_PARAMS, PARAM_CHOICES } from "../../src/engine/params";
import { getVectorDrawnPath, computeOrbitRateHzForBpm } from "../../src/engine/vector";
import { getPluginMidiOut } from "../../src/engine/daw";
import { applyEngineCall } from "../../src/engine/calls";
(globalThis as any).SY1E = { ...synth, drums, bus, getTempo, setTempo, getSync, isHostSynced, getEngine, getHQState, call: applyEngineCall };

// Called only from the plug-in control thread. The Web Audio graph never
// renders in this context. Resolve V12 patch, bank and tuning with their
// original state/registry semantics before publication to the native renderer.
(globalThis as any).SY1E.nativeProductSnapshot = () => {
  const machine = synth.getMachine();
  const patch = synth.getSynthPatch();
  return {
    machine: machine.id, drumModel: machine.kind === "drums" ? machine.drumModel || "analog" : undefined, preset: synth.getSynthPresetId(),
    patch, tempo: getTempo(), sync: getSync(), playing: drums.isDrumPlaying(),
    master: bus.getMasterVolume(), midiOut: getPluginMidiOut(), pattern: machine.kind === "drums" ? drums.getPattern() : null,
    vectorPath: machine.engine === "vector" ? getVectorDrawnPath().flat() : [],
    orbitRateHz: machine.engine === "vector" ? computeOrbitRateHzForBpm(patch, getTempo()) : null,
    hostCcRoutes: getHostCcRoutes(), hostCcLearn: !!getCcLearnTarget(),
    midiChannel: Number(localStorage.getItem("musicher_synth_midi_channel")) || 0,
    macros: Object.keys(SYNTH_PARAMS).flatMap(key => {
      const slot = getParamMacro(key);
      if (slot === undefined) return [];
      const definition = SYNTH_PARAMS[key];
      return [{ slot, key, seed: paramNorm(key, patch[key]), lo: definition.min,
                hi: definition.max, step: definition.step, log: definition.curve === "log",
                choices: definition.type ? PARAM_CHOICES[definition.type] : [] }];
    }),
    // Use the same gated tuning as the original V12 sound engine.
    tuning: Array.from({ length: 128 }, (_, note) => synth.centsFor(note))
  };
};

(globalThis as any).SY1E.projectRecordedStudioTake = projectRecordedStudioTake;
