// Worker-only render preparation. This is not a live track replacement API.
// The caller retains the original editable project and must invalidate/rebuild
// the asset when its notes, patch, automation, tempo or sample rate changes.
import {FREEZE_PAGE_FRAMES,FREEZE_BANK_SLOTS,splitPreparedAutomation} from './studio-freeze-plan.mjs';
import {buildStudioTables,createStudioWasm} from './studio-wasm.mjs';
function renderTrack(module, rate, bpm, frames, track, consume, tables, stem=false) {
  if(!Number.isInteger(frames)||frames<1||!Number.isFinite(rate)||rate<8000||rate>192000||!Number.isFinite(bpm)||bpm<20||bpm>400||frames>Math.floor(2049*60*rate/bpm)||track?.frozen)throw Error('Invalid freeze request');
  // Bake qualified device lanes into pre-fader sound. Mixer automation
  // stays on the mix graph; neither drop nor double-apply a lane.
  const {device}=splitPreparedAutomation(track);
  const source={...track,automation:stem?track.automation:Object.keys(device).length?device:undefined,
    volume:stem?track.volume:1,pan:stem?track.pan:0,mute:false,solo:false,midiChannel:0};
  const engine=createStudioWasm(module,rate,{format:'sy1-native-studio-playback',version:1,tracks:[source],focusedTrackIndex:0,masterTrimDb:0},undefined,tables);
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
export function renderFrozenTrack(module,rate,bpm,frames,track,tables){
  if(!Number.isInteger(frames)||frames<1||frames>128*1024*1024/8)throw Error('Invalid in-memory freeze duration');
  const left=new Float32Array(frames),right=new Float32Array(frames);
  renderTrack(module,rate,bpm,frames,track,(at,l,r)=>{left.set(l,at);right.set(r,at);},tables);
  return {rate,bpm,left,right};
}
// Post-channel-fader and pan, pre-master, no output protection/normalization.
// Reject unrepresentable PCM instead of silently clipping a 24-bit export.
export function renderExportStem(module,rate,bpm,frames,track,tables){
  if(!Number.isInteger(frames)||frames<1||frames>128*1024*1024/8)throw Error('Invalid stem duration');
  const left=new Float32Array(frames),right=new Float32Array(frames);
  renderTrack(module,rate,bpm,frames,track,(at,l,r)=>{
    for(let i=0;i<l.length;i++){
      if(!Number.isFinite(l[i])||!Number.isFinite(r[i]))throw Error('Non-finite stem PCM');
      if(Math.abs(l[i])>1||Math.abs(r[i])>1)throw Error('Stem exceeds 0 dBFS; lower channel gain and retry');
    }
    left.set(l,at);right.set(r,at);
  },tables,true);
  return {rate,bpm,left,right};
}
function qualifyLiveTracks(module,rate,project,minimum,tables,mark){
  const block=128, blocks=32, allowedMs=1000*block*blocks/rate*.40;
  const left=new Float32Array(block),right=new Float32Array(block);
  const notes=[43,48,55,60,64,69,72,76];
  function passes(count){
    mark?.('probeGraphStart:'+count);
    const engine=createStudioWasm(module,rate,{
      ...project,tracks:project.tracks.slice(0,count)
    },undefined,tables,count);
    mark?.('probeGraphReady:'+count);
    try {
      function window(){
        // Exercise the automation mixer on the active sample clock during
        // qualification, rather than timing only the stopped graph.
        if(project.tracks.slice(0,count).some(track=>track.automation)&&!engine.transport(0,120,true))
          throw Error('Studio automation capacity clock failed');
        const start=performance.now();
        for(let i=0;i<blocks;i++){
          if(i===0||i===blocks/2){
            for(let track=0;track<count;track++)for(const note of notes){
              const status=i===0?144:128;
              if(!engine.live(0,status,note,100,true,track))throw Error('Studio capacity probe MIDI failed');
            }
          }
          if(!engine.renderClocked(left,right,0,block,false))throw Error('Studio capacity probe render failed');
        }
        return performance.now()-start;
      }
      for(let warmup=0;warmup<4;warmup++)window();
      mark?.('probeWarmupEnd:'+count);
      for(let measured=0;measured<4;measured++){
        const elapsed=window();
        mark?.('probeWindow:'+count+':'+measured,elapsed);
        if(elapsed>allowedMs)return false;
      }
      return true;
    } finally {engine.dispose();}
  }
  // Keep the highest verified prefix. No running playback state enters this probe.
  for(let n=project.tracks.length;n>=minimum;n--)if(passes(n))return n;
  return 0;
}
async function renderFile(m,tables){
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
      },tables);
      handle.flush();
    } finally {handle.close();}
    const file=await entry.getFile();
    if(file.size!==m.frames*8)throw Error('Incomplete frozen stem');
    return {paged:true,rate:m.rate,bpm:m.bpm,frames:m.frames,file,name};
  }catch(error){await m.directory.removeEntry(name);throw error;}
}
async function copyPages(sources,layout,pages) {
  for(const {page,physical} of pages) {
    if(!Number.isInteger(physical)||physical<0||physical>=2*FREEZE_BANK_SLOTS||
       !Number.isSafeInteger(page)||page<0)throw Error('Invalid shared page descriptor');
    const start=page*FREEZE_PAGE_FRAMES;
    await Promise.all(sources.map(async ({index,frames,file})=>{
      const length=Math.min(FREEZE_PAGE_FRAMES,frames-start);
      if(length<1)throw Error('Shared page outside source');
      const data=await file.slice(start*8,(start+length)*8).arrayBuffer();
      if(data.byteLength!==length*8)throw Error('Incomplete shared page read');
      const [left,right]=layout[index][physical];
      left.set(new Float32Array(data,0,length));
      right.set(new Float32Array(data,length*4,length));
    }));
  }
}

if(typeof WorkerGlobalScope!=='undefined'&&self instanceof WorkerGlobalScope){
  // This Worker belongs to a session that pins one compiled module revision.
  let oscillatorTables;
  const moduleReadyEpoch=performance.timeOrigin+performance.now();
  self.onmessage=async({data:m})=>{
    try {
      if (m.type==='graph') {
        const memory=new WebAssembly.Memory({initial:4096,maximum:4096,shared:true});
        const owner=new Int32Array(new SharedArrayBuffer(2*Int32Array.BYTES_PER_ELEMENT));
        const engine=createStudioWasm(m.initializer,m.rate,m.project,undefined,undefined,m.budget,memory);
        const layout=engine.pageLayout();
        const initial=m.initialPages.map(({page,slot})=>({page,physical:slot}));
        await copyPages(m.sources,layout,initial);
        for(const {page,physical} of initial)
          if(!engine.labelPage(physical,page))throw Error('Invalid shared graph startup page');
        if(m.pagePort){
          const port=m.pagePort;
          port.onmessage=async({data:{ticket,pages}})=>{
            try{
              await copyPages(m.sources,layout,pages);
              Atomics.store(owner,1,ticket);
              port.postMessage({ticket});
            }catch(error){port.postMessage({ticket,error:String(error)});}
          };
        }
        // Ownership ends here. No Wasm function is called by the Worker after
        // publication, including destruction. The attachment owns this arena.
        Atomics.store(owner,0,1);
        self.postMessage({type:'graph',id:m.id,memory,owner});
        return;
      }
      const timings=m.type==='qualify'&&m.profile?[{label:'workerModuleReady',epochMs:moduleReadyEpoch}]:null;
      const mark=timings?(label,durationMs)=>timings.push({label,epochMs:performance.timeOrigin+performance.now(),durationMs}):undefined;
      mark?.('workerTablesStart');
      oscillatorTables??=m.tables??buildStudioTables(m.module);
      mark?.('workerTablesReady');
      if (m.type==='tables') {
        const tables=oscillatorTables.slice(0);
        self.postMessage({type:'tables',id:m.id,tables},[tables]);
        return;
      }
      if (m.type==='qualify') {
        const budget=qualifyLiveTracks(m.module,m.rate,m.project,m.budget,oscillatorTables,mark);
        mark?.('workerReply');
        self.postMessage({type:'qualified',id:m.id,budget,timings});
        return;
      }
      if(m.type==='stem'){
        const stem=renderExportStem(m.module,m.rate,m.bpm,m.frames,m.track,oscillatorTables);
        self.postMessage({type:'stem',id:m.id,stem},[stem.left.buffer,stem.right.buffer]);
        return;
      }
      const frozen=m.directory?await renderFile(m,oscillatorTables):renderFrozenTrack(m.module,m.rate,m.bpm,m.frames,m.track,oscillatorTables);
      self.postMessage({type:'frozen',id:m.id,frozen},m.directory?[]:[frozen.left.buffer,frozen.right.buffer]);
    }catch(error){self.postMessage({type:'error',id:m?.id,reason:String(error)});}
  };
}
