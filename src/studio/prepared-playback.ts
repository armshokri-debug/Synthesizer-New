import { computeOrbitRateHzForBpm, getVectorDrawnPath } from '../engine/vector';
import { getStudioMachineDef, SY1TrackEngine } from './track-engine';
import type { StudioProjectData, StudioProjectTrackData } from './types';

/** Serialized host macro binding consumed by NativeProductState. */
export interface PreparedMacroBinding {
  slot: number;
  key: string;
  seed: number;
  lo: number;
  hi: number;
  step: number;
  log: boolean;
  choices: string[];
}

/** Shared control-side serializer, used by the native and scalable web paths. */
export function preparedTrack(data: StudioProjectTrackData, track: SY1TrackEngine, bpm: number) {
  const machine = getStudioMachineDef(track.machineId);
  const bank = track.isDrumTrack() ? track.getTrackDrumBank() : null;
  return { trackId: data.id, nativePatch: {
    machine: machine.id, preset: data.presetId, patch: data.patch,
    drumModel: machine.kind === 'drums' ? machine.drumModel || 'analog' : undefined,
    pattern: bank ? bank.patterns[bank.selected] : null,
    tempo: bpm, sync: true, playing: false, midiOut: false, master: 1,
    vectorPath: machine.engine === 'vector' ? getVectorDrawnPath().flat() : [],
    orbitRateHz: machine.engine === 'vector' ? computeOrbitRateHzForBpm(track.patch, bpm) : null,
    tuning: Array.from({length:128}, (_, note) => track.centsFor(note)),
    macros: [] as PreparedMacroBinding[] // optional bindings supplied by the native Studio resolver
  }, volume: data.volume, pan: data.pan, mute: data.mute, solo: data.solo,
  midiChannel: data.midiChannel, events: data.events };
}
export function preparedPlayback(project: StudioProjectData, resolve: (data: StudioProjectTrackData) => ReturnType<typeof preparedTrack>, limit: 4 | 100) {
  const focus = project.tracks.findIndex(t => t.id === project.focusedTrackId);
  if (focus < 0 || project.tracks.length < 1 || project.tracks.length > limit) throw Error('Invalid native Studio project layout');
  return {format:'sy1-native-studio-playback', version:1, masterTrimDb:project.masterTrimDb??0,
    focusedTrackIndex:focus, editableProject:project, tracks:project.tracks.map(data=>{
      const track=resolve(data),automation=project.automation?.[data.id];
      return automation?{...track,automation}:{...track,automation:undefined};
    })};
}
