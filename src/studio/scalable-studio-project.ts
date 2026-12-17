import { parseScalableStudioProjectJson, validateScalableStudioProject, serializeStudioProject, STUDIO_MAX_IMPORT_BYTES } from './project-io';
import { preparedPlayback, preparedTrack } from './prepared-playback';
import { requireAutomationRenderer } from './automation-project';
import { SY1TrackEngine } from './track-engine';
import type { StudioProjectData } from './types';
import type { createScalableStudioSession } from '../engine/shared/studio-node.mjs';

/** Control-only project adapter. Never attaches legacy audio nodes, never
 * enables the existing four-track UI or invokes a legacy playback fallback. */
export function readScalableProject(raw: unknown): StudioProjectData {
  if (typeof raw === 'string' && new TextEncoder().encode(raw).byteLength > STUDIO_MAX_IMPORT_BYTES) throw Error('Scalable project exceeds import budget');
  const result = typeof raw === 'string' ? parseScalableStudioProjectJson(raw) : validateScalableStudioProject(raw);
  if (result.ok === false) throw Error(result.error);
  return result.project;
}
export function saveScalableProject(raw: unknown): string {
  const json = serializeStudioProject(readScalableProject(raw));
  if (new TextEncoder().encode(json).byteLength > STUDIO_MAX_IMPORT_BYTES) throw Error('Scalable project exceeds import budget');
  return json;
}
export function exportScalablePlayback(raw: unknown) {
  const project = readScalableProject(raw);
  requireAutomationRenderer(project.automation);
  return preparedPlayback(project, data => {
    // Resolve the same machine, tuning and drum-bank defaults as V12 restore.
    const track = new SY1TrackEngine({id:data.id,name:data.name,machineId:data.machineId,presetId:data.presetId,
      volume:data.volume,pan:data.pan,midiChannel:data.midiChannel});
    try {
      track.loadPatchSnapshot({...data.patch},data.presetId,data.presetName,data.machineId);
      return preparedTrack({...data,patch:{...track.patch}},track,project.bpm);
    } finally { track.dispose(); }
  }, 100);
}
/** Prepare a disconnected candidate from an actual editable project rather
 * than a synthetic native payload. Caller owns readiness, transport and node disposal. */
export async function prepareScalableProject(session: Awaited<ReturnType<typeof createScalableStudioSession>>, raw: unknown, options?: {liveIds?:string[],maxLive?:number,maxBytes?:number}) {
  const payload = exportScalablePlayback(raw);
  const project = payload.editableProject;
  const frames = Math.ceil(project.bars*4*60*session.sampleRate/project.bpm);
  return session.prepare(payload, project.bpm, frames, options);
}
