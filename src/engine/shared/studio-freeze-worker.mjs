// Worker-only render preparation. This is not a live track replacement API.
// The caller retains the original editable project and must invalidate/rebuild
// the asset when its notes, patch, automation, tempo or sample rate changes.
import {FREEZE_PAGE_FRAMES} from './studio-freeze-plan.mjs';
import {createStudioWasm} from './studio-wasm.mjs';
function renderTrack(module, rate, bpm, frames, track, consume) {
  if(!Number.isInteger(frames)||frames<1||!Number.isFinite(rate)||rate<8000||rate>192000||!Number.isFinite(bpm)||bpm<20||bpm>400||frames>Math.floor(2049*60*rate/bpm)||track?.frozen)throw Error('Invalid freeze request');
  const source={...track,volume:1,pan:0,mute:false,solo:false,midiChannel:0};
  const engine=createStudioWasm(module,rate,{format:'sy1-native-studio-playback',version:1,tracks:[source],focusedTrackIndex:0,masterTrimDb:0});
  try {
    const capacity=Math.min(FREEZE_PAGE_FRAMES,frames);
    const left=new Float32Array(capacity),right=new Float32Array(capacity);
    if(!engine.transport(0,bpm,true))throw Error('Invalid freeze transport');
    for(let start=0;start<frames;start+=capacity){
      const size=Math.min(capacity,frames-start);
      for(let i=0;i<size;i+=256)
        if(!engine.renderClocked(left,right,i,Math.min(256,size-i),false))throw Error('Freeze render failed');
      consume(start,left.subarray(0,size),right.subarray(0,size));
    }
  } finally {engine.dispose();}
}
export function renderFrozenTrack(module,rate,bpm,frames,track){
  if(!Number.isInteger(frames)||frames<1||frames>128*1024*1024/8)throw Error('Invalid in-memory freeze duration');
  const left=new Float32Array(frames),right=new Float32Array(frames);
  renderTrack(module,rate,bpm,frames,track,(at,l,r)=>{left.set(l,at);right.set(r,at);});
  return {rate,bpm,left,right};
}
async function renderFile(m){
  const name='stem-'+m.id;
  const entry=await m.directory.getFileHandle(name,{create:true});
  try {
    const handle=await entry.createSyncAccessHandle();
    try {
      renderTrack(m.module,m.rate,m.bpm,m.frames,m.track,(at,left,right)=>{
        for(let i=0;i<left.length;i++)
          if(!Number.isFinite(left[i])||!Number.isFinite(right[i])||Math.abs(left[i])>1||Math.abs(right[i])>1)
            throw Error('Invalid freeze PCM');
        const offset=at*8;
        if(handle.write(left,{at:offset})!==left.byteLength||
            handle.write(right,{at:offset+left.byteLength})!==right.byteLength)
          throw Error('Incomplete freeze page write');
      });
      handle.flush();
    } finally {handle.close();}
    const file=await entry.getFile();
    if(file.size!==m.frames*8)throw Error('Incomplete frozen stem');
    return {paged:true,rate:m.rate,bpm:m.bpm,frames:m.frames,file,name};
  }catch(error){await m.directory.removeEntry(name);throw error;}
}
if(typeof WorkerGlobalScope!=='undefined'&&self instanceof WorkerGlobalScope){
  self.onmessage=async({data:m})=>{
    try {
      const frozen=m.directory?await renderFile(m):renderFrozenTrack(m.module,m.rate,m.bpm,m.frames,m.track);
      self.postMessage({type:'frozen',id:m.id,frozen},m.directory?[]:[frozen.left.buffer,frozen.right.buffer]);
    }catch(error){self.postMessage({type:'error',id:m?.id,reason:String(error)});}
  };
}
