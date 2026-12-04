export interface RenderPosition {
  beat: number;
  frame: number;
  playing: boolean;
  cycle: number;
}

interface TimelineCommand {
  bpm: number;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  endBeat: number;
}

/** Project the last acknowledged renderer position to a graph cutover frame. */
export function beatAtFrame(
  frame: number, sampleRate: number, position: RenderPosition, command: TimelineCommand | null
): number {
  const {beat, frame: anchor, playing} = position;
  if (!command || !playing || frame <= anchor) return beat;
  const samplesPerBeat = sampleRate * 60 / command.bpm;
  const end = command.loop ? command.loopEnd : command.endBeat;
  const remaining = Math.max(0, Math.round((end - beat) * samplesPerBeat));
  const elapsed = frame - anchor;
  if (elapsed < remaining) return beat + elapsed / samplesPerBeat;
  if (!command.loop) return end;
  const length = Math.max(1, Math.round((end - command.loopStart) * samplesPerBeat));
  return command.loopStart + ((elapsed - remaining) % length) / samplesPerBeat;
}
