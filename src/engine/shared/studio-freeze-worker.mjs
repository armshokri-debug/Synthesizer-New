// Worker-only render preparation. This is not a live track replacement API.
// The caller retains the original editable project and must invalidate/rebuild
// the asset when its notes, patch, automation, tempo or sample rate changes.
import {createStudioWasm} from './studio-wasm.mjs';
export function renderFrozenTrack(module, rate, bpm, frames, track) {
  if(!Number.isInteger(frames)||frames<1||frames>128*1024*1024/8||!Number.isFinite(rate)||rate<8000||rate>192000||!Number.isFinite(bpm)||bpm<20||bpm>400||frames>Math.floor(2049*60*rate/bpm)||track?.frozen)throw Error('Invalid freeze request');
  const source={...track,volume:1,pan:0,mute:false,solo:false,midiChannel:0};
  const engine=createStudioWasm(module,rate,{format:'sy1-native-studio-playback',version:1,tracks:[source],focusedTrackIndex:0,masterTrimDb:0});
  try {
    const left=new Float32Array(frames),right=new Float32Array(frames);
    if(!engine.transport(0,bpm,true))throw Error('Invalid freeze transport');
    for(let i=0;i<frames;i+=256){if(!engine.renderClocked(left,right,i,Math.min(256,frames-i),false))throw Error('Freeze render failed');}
    return {rate,bpm,left,right};
  } finally {engine.dispose();}
}
// Run in a dedicated module Worker, never in AudioWorklet or the UI thread.
if(typeof WorkerGlobalScope!=='undefined'&&self instanceof WorkerGlobalScope){
  self.onmessage=({data:m})=>{
    try {const frozen=renderFrozenTrack(m.module,m.rate,m.bpm,m.frames,m.track);self.postMessage({type:'frozen',id:m.id,frozen},[frozen.left.buffer,frozen.right.buffer]);}
    catch(e){self.postMessage({type:'error',id:m?.id,reason:String(e)});}
  };
}
