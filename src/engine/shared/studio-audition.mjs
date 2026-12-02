// One pass of the current arrangement. Engine and cache construction run while
// this dedicated output is suspended, so existing playback is never suspended.
import {createScalableStudioSession} from './studio-node.mjs';

export async function auditionSharedArrangement(project, options) {
  const {signal, latencyHint, sinkId, volume, onVolume, onReady} = options;
  signal.throwIfAborted();
  const context = new AudioContext({latencyHint});
  let session, output, unsubscribe;
  let rejectInterrupted;
  const interrupted = new Promise((_, reject) => { rejectInterrupted = reject; });
  interrupted.catch(()=>{});
  const abort = () => {
    rejectInterrupted(signal.reason);
    if (context.state !== 'closed') void context.close().catch(()=>{});
    session?.dispose();
  };
  signal.addEventListener('abort', abort, {once:true});
  try {
    await context.suspend();
    if (sinkId) {
      if (!context.setSinkId) throw Error('Selected output device is unavailable');
      await context.setSinkId(sinkId);
    }
    const bpm = project.editableProject.bpm;
    const frames = Math.ceil(project.editableProject.bars*4*60*context.sampleRate/bpm);
    session = await createScalableStudioSession(context);
    signal.throwIfAborted();
    const prepared = await session.prepare(project,bpm,frames,{},{
      initialTransport:{beat:0,bpm,playing:true},renderFrames:frames
    });
    signal.throwIfAborted();
    output = context.createGain();
    output.gain.value = volume();
    unsubscribe = onVolume(gain=>output.gain.setTargetAtTime(gain,context.currentTime,.015));
    prepared.node.connect(output);output.connect(context.destination);
    const failed = new Promise((_,reject)=>prepared.onError(reason=>reject(Error(reason))));
    const playback = Promise.all([prepared.ready,prepared.finished]);
    // Subscribe before resuming: the processor may finish a short mix immediately.
    const running = Promise.race([playback,failed,interrupted]);
    running.catch(()=>{});
    await Promise.race([context.resume(),interrupted]);
    await Promise.race([prepared.ready,failed,interrupted]);
    onReady?.({rate:context.sampleRate,...prepared.report});
    await running;
  } finally {
    signal.removeEventListener('abort',abort);
    unsubscribe?.();
    output?.disconnect();
    session?.dispose();
    if(context.state!=='closed')await context.close();
  }
}
