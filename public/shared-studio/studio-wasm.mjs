import {FREEZE_PAGE_FRAMES,FREEZE_PAGE_SLOTS,FREEZE_BANK_SLOTS,MAX_WEB_LIVE,splitPreparedAutomation,DEVICE_AUTOMATION_TARGETS} from './studio-freeze-plan.mjs';
const PAGE_BANKS = 2;
// Experimental adapter shared by the browser worklet and the offline smoke test.
// No JS DSP: all synthesis, mixer and timeline rendering use studio_abi.cpp.
function instantiateStudio(module, mark, sharedMemory, attach=false) {
  const imports = {};
  // A standalone module may import WASI process/error functions. Never fake a
  // successful syscall or allow unknown imports to silently return zero.
  for (const {module: namespace, name, kind} of WebAssembly.Module.imports(module)) {
    if(kind==='memory'&&namespace==='env'&&name==='memory'&&sharedMemory){
      (imports.env??={}).memory=sharedMemory;
      continue;
    }
    if (kind !== 'function') throw Error(`Unsupported WASM import ${namespace}.${name}`);
    const allowed = (namespace === 'wasi_snapshot_preview1' && ['proc_exit','fd_write','fd_close','fd_seek'].includes(name)) ||
      (namespace === 'env' && name === 'emscripten_notify_memory_growth');
    if (!allowed) throw Error(`Unsupported WASM import ${namespace}.${name}`);
    (imports[namespace] ??= {})[name] = () => { throw Error(`Unexpected WASM syscall ${namespace}.${name}`); };
  }
  mark?.('beforeInstance');
  const e = new WebAssembly.Instance(module, imports).exports;
  mark?.('afterInstance');
  if (typeof e._initialize !== 'function') throw Error('Expected standalone reactor WASM');
  if(!attach)e._initialize();
  return e;
}

const num = (v,lo,hi) => typeof v==='number' && Number.isFinite(v) && v>=lo && v<=hi;
const integer = (v,lo,hi) => num(v,lo,hi) && Number.isInteger(v);
export const STUDIO_SCORE_CAPACITY = 1024;

export function encodeStudioEvent(event) {
  const {tick,type}=event; if(!integer(tick,0,512*4*480))throw Error('Invalid event tick');
  let s,a,b;
  if(type==='noteOn'||type==='noteOff'){
    if(!integer(event.midi,0,127)||(type==='noteOn'&&!num(event.velocity,0,1)))throw Error('Invalid note');
    s=type==='noteOn'?144:128;a=event.midi;b=type==='noteOn'?Math.max(1,Math.round(event.velocity*127)):0;
  } else if(type==='cc'){
    if(!integer(event.cc,0,127)||!num(event.value,0,127))throw Error('Invalid CC');s=176;a=event.cc;b=Math.round(event.value);
  } else if(type==='pitchBend'){
    if(!num(event.value,-1,1))throw Error('Invalid bend');const v=Math.min(16383,Math.round(8192+event.value*8192));s=224;a=v&127;b=v>>7;
  } else throw Error('Unsupported timeline event');
  return [tick,s,a,b];
}

export function prepareStudioScore(events) {
  const tuples=events.map(encodeStudioEvent).sort((a,b)=>a[0]-b[0]);
  const packed=new Int32Array(tuples.length*4);
  for(let i=0;i<tuples.length;i++)packed.set(tuples[i],i*4);
  return packed;
}

export function buildStudioTables(module) {
  const e = instantiateStudio(module);
  const address = e.sy1_web_build_hq_tables();
  if (!address) throw Error('Could not build Studio oscillator tables');
  return e.memory.buffer.slice(address, address + e.sy1_web_hq_table_bytes());
}

export function createStudioWasm(module, rate, project, mark, tables, liveBudget=4, sharedMemory, attach=false) {
  const e = instantiateStudio(module, mark, sharedMemory, attach);
  const memory = e.memory.buffer;
  if(attach){
    if(!e.sy1_web_left()||!e.sy1_web_right())throw Error('Studio shared renderer was not prepared');
    const views=project.tracks.map((t,index)=>t.frozen?.paged&&t.frozen.backing===undefined
      ?getPageChannels(e,memory,index):undefined);
    mark?.('sharedGraphAttached');
    return createRenderer(e,memory,project,views);
  }
  if (tables !== undefined) {
    const size = e.sy1_web_hq_table_bytes();
    if (!(tables instanceof ArrayBuffer) || tables.byteLength !== size) throw Error('Invalid Studio oscillator tables');
    const address = e.sy1_web_reserve_hq_tables();
    if (!address) throw Error('Could not reserve Studio oscillator tables');
    new Uint8Array(e.memory.buffer, address, size).set(new Uint8Array(tables));
    mark?.('tablesInstalled');
  }
  const check = (ok, name) => { if (!ok) throw Error(`Native Studio rejected ${name}`); };
  check(Number.isInteger(liveBudget)&&liveBudget>=1&&liveBudget<=MAX_WEB_LIVE&&e.sy1_web_init_budget(rate,liveBudget), 'sample rate and live budget');
  mark?.('nativeInit');
  const bytes = new Uint8Array(memory);
  function text(i, value) {
    if (typeof value !== 'string' || value.includes('\0')) throw Error('Invalid native string');
    // TextEncoder is not guaranteed to be exposed in AudioWorkletGlobalScope.
    // ASCII is already UTF-8. Retain the previous Unicode encoder for other input.
    const p=e.sy1_web_text(i);
    if(value.length>255)throw Error('Native string too long');
    let ascii=true;
    for(let j=0;j<value.length;j++){
      const c=value.charCodeAt(j);
      if(c>127){ascii=false;break;}
      bytes[p+j]=c;
    }
    if(ascii){bytes[p+value.length]=0;return p;}
    const encoded=encodeURIComponent(value);let n=0;
    for(let j=0;j<encoded.length;j++){
      if(n>=255)throw Error('Native string too long');
      if(encoded[j]==='%'){bytes[p+n++]=parseInt(encoded.slice(j+1,j+3),16);j+=2;}
      else bytes[p+n++]=encoded.charCodeAt(j);
    }
    bytes[p+n]=0;return p;
  }
  const bool = v => typeof v==='boolean';
  const mixValid=t=>t && num(t.volume,0,1)&&num(t.pan,-1,1)&&bool(t.mute)&&bool(t.solo);
  if (project?.format!=='sy1-native-studio-playback'||project.version!==1||!Array.isArray(project.tracks)||!integer(project.tracks.length,1,100)||!integer(project.focusedTrackIndex,0,project.tracks.length-1)||!num(project.masterTrimDb,-24,0)) throw Error('Invalid prepared Studio project');
  const ids = project.tracks.map(t=>t.trackId);
  if (ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length) throw Error('Invalid track identity');
  // Validate the whole automation payload before committing any tracks.
  // A legacy binary must reject the new lanes rather than render static PCM.
  let automationPoints=0;
  const automationLimit=project.editableProject?.bars===undefined?512*4*480:project.editableProject.bars*4*480;
  if(!integer(automationLimit,1,512*4*480))throw Error('Invalid automation project length');
  const automationPlans=project.tracks.map(track=>{
    const lanes=splitPreparedAutomation(track,automationLimit);
    if((automationPoints+=lanes.count)>65536)throw Error('Automation project budget exceeded');
    if(Object.keys(lanes.mixer).length&&typeof e.sy1_web_automation_point!=='function')throw Error('Studio WASM automation ABI unavailable');
    if(Object.keys(lanes.device).length&&typeof e.sy1_web_device_automation_point!=='function')throw Error('Studio WASM device automation ABI unavailable');
    return lanes;
  });
  const installAutomation=(index,track)=>{
    const lanes=automationPlans[index];
    for(const [param,points] of Object.entries(lanes.mixer))
      for(const point of points)check(e.sy1_web_automation_point(index,+(param==='pan'),point.tick,point.value,+(point.curve==='stepped')),'automation point');
    for(const [param,points] of Object.entries(lanes.device)){
      const def=DEVICE_AUTOMATION_TARGETS[param],base=track.nativePatch.patch[def.key];
      for(const point of points)check(e.sy1_web_device_automation_point(index,def.id,base,point.tick,point.value,+(point.curve==='stepped')),'device automation point');
    }
  };
  // Preflight the fixed memory budget before allocating a single track.
  let liveCount=0, cachedBytes=0, cacheTempo=null;
  const pageChannels = new Array(ids.length);
  for(const [index,t] of project.tracks.entries()){
    const f=t.frozen;
    if(!f){if(++liveCount>liveBudget)throw Error('Live DSP exceeds the prepared budget');continue;}
    if(!mixValid(t)||t.midiChannel!==0||f.rate!==rate||!num(f.bpm,20,400)||
      (f.paged?!integer(f.frames,1,Math.floor(2049*60*rate/f.bpm)):
        !(f.left instanceof Float32Array)||!(f.right instanceof Float32Array)||!f.left.length||f.left.length!==f.right.length)||
      (cacheTempo!==null&&cacheTempo!==f.bpm))throw Error('Invalid freeze cache');
    cacheTempo=f.bpm;
    if(f.paged&&f.backing!==undefined){
      const source=project.tracks[f.backing]?.frozen;
      if(!integer(f.backing,0,index-1)||!source?.paged||source.backing!==undefined||
        source.frames!==f.frames||source.bpm!==f.bpm||source.rate!==f.rate)throw Error('Invalid shared freeze page backing');
      continue;
    }
    cachedBytes+=f.paged?FREEZE_PAGE_FRAMES*FREEZE_BANK_SLOTS*PAGE_BANKS*8:f.left.byteLength+f.right.byteLength;
    if(cachedBytes>128*1024*1024)throw Error('Freeze cache exceeds fixed memory budget');
  }
  mark?.('preflight');
  for (const [index,t] of project.tracks.entries()) {
    if(t.frozen){
      const f=t.frozen;
      if(f.paged){
        if(f.backing!==undefined){
          check(e.sy1_web_paged_alias(f.backing,t.volume,t.pan,+t.mute,+t.solo),'shared freeze track');
          installAutomation(index,t);
          continue;
        }
        check(e.sy1_web_paged_begin(f.frames,f.bpm,t.volume,t.pan,+t.mute,+t.solo),'paged allocation');
        check(e.sy1_web_frozen_commit(),'paged track commit');
        pageChannels[index]=getPageChannels(e,memory,index);
        installAutomation(index,t);
        continue;
      }
      check(e.sy1_web_frozen_begin(f.left.length,f.bpm,t.volume,t.pan,+t.mute,+t.solo),'freeze allocation');
      new Float32Array(memory,e.sy1_web_frozen_left(),f.left.length).set(f.left);
      new Float32Array(memory,e.sy1_web_frozen_right(),f.right.length).set(f.right);
      check(e.sy1_web_frozen_commit(),'freeze PCM');installAutomation(index,t);continue;
    }
    const p=t.nativePatch;
    if (!mixValid(t)||!integer(t.midiChannel,0,16)||!p?.patch||Array.isArray(p.patch)||typeof p.patch!=='object'||!Array.isArray(t.events)||t.events.length>100000||!Array.isArray(p.tuning)||p.tuning.length!==128) throw Error('Invalid track payload');
    const program=e.sy1_web_program(text(0,p.machine),text(1,p.preset),text(2,p.drumModel??''));
    mark?.('beforeLiveAllocation:'+index);
    check(e.sy1_web_track(program,t.volume,t.pan,+t.mute,+t.solo,t.midiChannel),'track');
    mark?.('afterLiveAllocation:'+index);
    for (const [key,value] of Object.entries(p.patch)) {
      if (typeof value==='number') check(e.sy1_web_number(text(0,key),value),'numeric patch');
      else if (typeof value==='string') check(e.sy1_web_choice(text(0,key),text(1,value)),'choice patch');
    }
    if (num(p.orbitRateHz,Number.MIN_VALUE,Number.MAX_VALUE)) check(e.sy1_web_number(text(0,'orbitRateHz'),p.orbitRateHz),'orbit rate');
    for (let n=0;n<128;n++) check(e.sy1_web_tuning(n,p.tuning[n]),'tuning');
    const path=p.vectorPath??[];
    if(!Array.isArray(path)||path.length%2||path.length>8192) throw Error('Invalid vector path');
    for(let i=0;i<path.length;i+=2) check(e.sy1_web_vector(path[i],path[i+1]),'vector path');
    for(const event of t.events) check(e.sy1_web_event(...encodeStudioEvent(event)),'timeline event');
    mark?.('beforeLiveCommit:'+index);
    check(e.sy1_web_commit_track(),'commit track');
    installAutomation(index,t);
    mark?.('liveTrack:'+index);
  }
  mark?.('tracksComplete');
  check(e.sy1_web_ready(project.focusedTrackIndex,project.masterTrimDb),'focus/trim');
  if(e.memory.buffer!==memory)throw Error('Unexpected WASM memory growth');
  mark?.('readyNative');
  return createRenderer(e,memory,project,pageChannels);
}

function getPageChannels(e,memory,index) {
  return Array.from({length:FREEZE_BANK_SLOTS*PAGE_BANKS},(_,slot)=>[
    new Float32Array(memory,e.sy1_web_page_channel(index,slot,0),FREEZE_PAGE_FRAMES),
    new Float32Array(memory,e.sy1_web_page_channel(index,slot,1),FREEZE_PAGE_FRAMES)
  ]);
}

function createRenderer(e,memory,project,pageChannels) {
  const mixValid=t=>t && num(t.volume,0,1)&&num(t.pan,-1,1)&&
    typeof t.mute==='boolean'&&typeof t.solo==='boolean';
  const ids=project.tracks.map(t=>t.trackId);
  const l=new Float32Array(memory,e.sy1_web_left(),256), r=new Float32Array(memory,e.sy1_web_right(),256);
  const captureData=new Float64Array(memory,e.sy1_web_capture_data(),4096*8);
  let focus=project.focusedTrackIndex;
  const liveChannels=new Uint8Array(17),liveTracks=new Uint8Array(ids.length);
  for(let i=0;i<ids.length;i++){const t=project.tracks[i];if(!t.frozen){liveTracks[i]=1;liveChannels[t.midiChannel]=1;}}
  return {
    pageMissed(){return !!e.sy1_web_page_missed();},
    pageBeat(){return e.sy1_web_clock_frame();},
    selectPageBank(bank){return !!e.sy1_web_select_page_bank(bank);},
    pageLayout(){return pageChannels;},
    labelPage(slot,page){
      for(let index=0;index<pageChannels.length;index++)
        if(pageChannels[index]&&!e.sy1_web_page_publish(index,slot,page))return false;
      return true;
    },
    publishPages(batch,bank=0){
      const {slot,page,tracks}=batch;
      if(!integer(bank,0,PAGE_BANKS-1)||!integer(slot,0,FREEZE_PAGE_SLOTS-1)||!Number.isSafeInteger(page)||page<0)return false;
      const residentSlot=bank*FREEZE_BANK_SLOTS+slot;
      for(const entry of tracks){
        const {index,left,right}=entry;
        const channels=pageChannels[index]?.[residentSlot];
        const frames=project.tracks[index]?.frozen?.frames;
        const length=Math.min(FREEZE_PAGE_FRAMES,frames-page*FREEZE_PAGE_FRAMES);
        if(!channels||length<=0||left.length!==length||right.length!==length)return false;
        channels[0].set(left);channels[1].set(right);
        if(!e.sy1_web_page_publish(index,residentSlot,page))return false;
      }
      return true;
    },
    dispose(){e.sy1_web_destroy();}, // disconnected control/worker only
    canRouteLive(status,ui,track=-1){
      if(track>=0)return !!liveTracks[track];
      const channel=(status&15)+1;
      if(ui)return !!liveTracks[focus];
      return !!(liveChannels[channel]||liveTracks[focus]);
    },
    replaceScore(tracks) {
      if(!Array.isArray(tracks)||!tracks.length||tracks.length>ids.length)return false;
      e.sy1_web_score_reset();
      let count=0;
      for(const entry of tracks){
        const {track,events}=entry;
        if(!integer(track,0,ids.length-1)||!liveTracks[track]||!(events instanceof Int32Array)||
            events.length%4||(count+=events.length/4)>STUDIO_SCORE_CAPACITY||
            !e.sy1_web_score_track(track))return false;
        for(let i=0;i<events.length;i+=4)
          if(!e.sy1_web_score_event(track,events[i],events[i+1],events[i+2],events[i+3]))return false;
      }
      return !!e.sy1_web_score_commit();
    },
    prepareMixer(m) {
      if(m?.format!=='sy1-native-studio-mixer'||m.version!==1||m.projectId!==project.editableProject?.id||!Array.isArray(m.tracks)||m.tracks.length!==ids.length||!num(m.masterTrimDb,-24,0)||!m.tracks.every((t,i)=>mixValid(t)&&t.trackId===ids[i]))return false;
      const next=m.focusedTrackIndex??focus;if(!integer(next,0,ids.length-1))return false;
      return {tracks:m.tracks,masterTrimDb:m.masterTrimDb,focus:next};
    },
    applyMixer(m) {
      for(let i=0;i<ids.length;i++){const t=m.tracks[i];if(!e.sy1_web_mixer(i,t.volume,t.pan,+t.mute,+t.solo))return false;}
      if(!e.sy1_web_apply_mixer(m.masterTrimDb,m.focus))return false;focus=m.focus;return true;
    },
    prepareParameter(track,key,value) {
      if(!integer(track,0,ids.length-1)||!liveTracks[track]||!Number.isFinite(value)||
          typeof key!=='string'||!/^[A-Za-z0-9_]{1,63}$/.test(key))return false;
      if(Object.hasOwn(project.tracks[track].automation??{},'instrument:'+key)||Object.hasOwn(project.tracks[track].automation??{},'fx:'+key))return false;
      const address=e.sy1_web_text(0);
      const bytes=new Uint8Array(memory,address,key.length+1);
      for(let i=0;i<key.length;i++)bytes[i]=key.charCodeAt(i);
      bytes[key.length]=0;
      const parameter=e.sy1_web_parameter_id(track,address);
      return parameter>=0?{track,parameter,value}:false;
    },
    applyParameter(p){return !!e.sy1_web_set_parameter(p.track,p.parameter,p.value);},
    live(offset,status,a,b,ui,track=-1){return !!e.sy1_web_live_track(offset,status,a,b,+ui,track);},
    setCapture(enabled){return !!e.sy1_web_capture_enable(+enabled);},
    captureCount(){return e.sy1_web_capture_count();},
    captureData,
    retime(bpm){return !!e.sy1_web_retime(bpm);},
    beatAt(offset=0){return e.sy1_web_beat_at(offset);},
    cycleAt(offset=0){return e.sy1_web_cycle_at(offset);},
    playing(){return !!e.sy1_web_playing();},
    transport(beat,bpm,playing,loop=false,first=0,last=0,end=2049){return !!e.sy1_web_transport_end(beat,bpm,+playing,+loop,first,last,end);},
    renderClocked(left,right,start,n,panic,outputMonitor){
      if(!e.sy1_web_render_clocked(n,+panic))return false;
      if(outputMonitor)return outputMonitor.copy(l,r,left,right,start,n);
      for(let i=0;i<n;i++){left[start+i]=l[i];right[start+i]=r[i];}return true;
    },
    renderOutgoing(left,right,start,n,elapsed,monitor){
      if(!e.sy1_web_render_outgoing(n,elapsed))return false;
      if(monitor)return monitor.copy(l,r,left,right,start,n);
      for(let i=0;i<n;i++){left[start+i]=l[i];right[start+i]=r[i];}return true;
    },
    render(left,right,start,n,position,bpm,playing,panic){
      if(!e.sy1_web_render(n,position,bpm,+playing,+panic))return false;
      // No temporary typed-array views inside render.
      for(let i=0;i<n;i++){left[start+i]=l[i];right[start+i]=r[i];}return true;
    }
  };
}
