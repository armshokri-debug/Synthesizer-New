// Control-thread preparation only. Never mutate the editable project or swap
// an active audio graph. The caller must suspend/disconnect before publishing.
export const FREEZE_PAGE_FRAMES = 16384;
export const FREEZE_PAGE_SLOTS = 4;
export const FREEZE_BANK_SLOTS = FREEZE_PAGE_SLOTS + 1;
export const FREEZE_BYTES = 128 * 1024 * 1024;
// Resource ceiling for the fixed 256 MiB WASM arena, independent of CPU policy.
export const MAX_WEB_LIVE = 16;
const fail = reason => { throw Error(reason); };
// Prepared-only capability gate. Editable project serialization cannot
// enable device lanes until its renderer, UI and migration are qualified.
// IDs/ranges mirror studioDeviceAutomationDefs in studio_automation.hpp.
export const DEVICE_AUTOMATION_TARGETS=Object.freeze({
  "instrument:cutoff":Object.freeze({id:0,key:"cutoff",min:40,max:18000}),
  "fx:delayMix":Object.freeze({id:1,key:"delayMix",min:0,max:1}),
  "fx:revMix":Object.freeze({id:2,key:"revMix",min:0,max:1})
});
export function splitPreparedAutomation(track,totalTicks=512*4*480){
  const mixer=Object.create(null),device=Object.create(null);
  let count=0;
  if(!Number.isSafeInteger(totalTicks)||totalTicks<1||totalTicks>512*4*480)fail("Invalid automation project length");
  if(track.automation===undefined)return {mixer,device,count};
  const lanes=track.automation;
  if(!lanes||typeof lanes!=="object"||Array.isArray(lanes)||!Object.keys(lanes).length)fail("Invalid prepared automation");
  for(const [param,points] of Object.entries(lanes)){
    const mix=param==="volume"||param==="pan";
    const def=mix?{min:param==="pan"?-1:0,max:1}:Object.hasOwn(DEVICE_AUTOMATION_TARGETS,param)?DEVICE_AUTOMATION_TARGETS[param]:null;
    if(!def||(!mix&&(track.deviceAutomationVersion!==1||track.frozen))||
       !Array.isArray(points)||!points.length||points.length>4096||(count+=points.length)>65536)
      fail("Invalid or unsupported prepared automation lane");
    if(!mix){
      const patch=track.nativePatch?.patch,base=patch?.[def.key];
      if(!Number.isFinite(base)||base<def.min||base>def.max||
        (def.key==="cutoff"&&(track.nativePatch?.drumModel||["kashan","shiraz"].includes(track.nativePatch?.machine))))
        fail("Unsupported device automation target or base");
    }
    let previous=-1;
    for(const point of points){
      if(!point||!Number.isSafeInteger(point.tick)||point.tick<=previous||point.tick>totalTicks||
        !Number.isFinite(point.value)||point.value<def.min||point.value>def.max||
        (point.curve!=="linear"&&point.curve!=="stepped"))fail("Invalid prepared automation point");
      previous=point.tick;
    }
    (mix?mixer:device)[param]=points;
  }
  return {mixer,device,count};
}
function laneMapOrUndefined(lanes){return Object.keys(lanes).length?lanes:undefined;}

export function planStudioFreeze(project, rate, bpm, frames, {liveIds=[], freezeIds=[], maxLive=4, maxBytes=FREEZE_BYTES,paged=false}={}) {
  if(project?.format!=='sy1-native-studio-playback'||project.version!==1||!Array.isArray(project.tracks)||project.tracks.length<1||project.tracks.length>100||!Number.isInteger(project.focusedTrackIndex)||!project.tracks[project.focusedTrackIndex])fail('Invalid Studio project');
  if(!Number.isFinite(rate)||rate<8000||rate>192000||!Number.isFinite(bpm)||bpm<20||bpm>400||!Number.isSafeInteger(frames)||frames<1||frames>Math.floor(2049*60*rate/bpm)||!Number.isInteger(maxLive)||maxLive<1||maxLive>MAX_WEB_LIVE||!Number.isSafeInteger(maxBytes)||maxBytes<0||maxBytes>FREEZE_BYTES||!Array.isArray(liveIds)||!Array.isArray(freezeIds))fail('Invalid freeze budget');
  // Copy before asynchronous work so edits cannot race the renderer.
  const snapshot=structuredClone(project), tracks=snapshot.tracks;
  const ids=new Set(tracks.map(t=>t.trackId));
  if(ids.size!==tracks.length||tracks.some(t=>typeof t.trackId!=='string'||!t.trackId||t.frozen||!t.nativePatch||!Array.isArray(t.events)||!Number.isInteger(t.midiChannel)||t.midiChannel<0||t.midiChannel>16)||liveIds.some(id=>!ids.has(id))||freezeIds.some(id=>!ids.has(id)))fail('Invalid editable tracks or live selection');
  // Preserve all explicit MIDI routes, focus and armed tracks. If they exceed
  // the budget, reject instead of silently losing live MIDI/recording.
  const armed=new Set((snapshot.editableProject?.tracks??[]).filter(t=>t.armed).map(t=>t.id));
  const frozen=new Set(freezeIds);
  const focus=tracks[snapshot.focusedTrackIndex].trackId;
  const live=new Set([...liveIds,...tracks.filter(t=>t.midiChannel!==0||armed.has(t.trackId)).map(t=>t.trackId)]);
  if(!frozen.has(focus))live.add(focus);
  for(const id of live)if(frozen.has(id))fail('Unfreeze the track before routing or recording MIDI');
  if(live.size>maxLive)fail('Live/armed MIDI tracks exceed the live DSP budget');
  const automationLimit=snapshot.editableProject?.bars===undefined?512*4*480:snapshot.editableProject.bars*4*480;
  let points=0;
  const automationById=new Map(tracks.map(track=>{
    const lanes=splitPreparedAutomation(track,automationLimit);
    if((points+=lanes.count)>65536)fail("Automation project budget exceeded");
    return [track.trackId,lanes];
  }));
  const requiredLive=live.size;
  for(const t of tracks)if(live.size<maxLive&&!frozen.has(t.trackId))live.add(t.trackId);
  const bytes=(tracks.length-live.size)*frames*8;
  if(!Number.isSafeInteger(bytes)||(!paged&&bytes>maxBytes))fail('Project exceeds in-memory freeze budget; paged cache required');
  // Include all rendered sound data in the key. Mixer fields, identity and
  // focus do not affect pre-fader audio. Preserve patch insertion order.
  const jobs=tracks.filter(t=>!live.has(t.trackId)).map(t=>{
    const {device}=automationById.get(t.trackId);
    // Canonical lane ordering prevents spurious misses on property reordering.
    // Device automation changes sound before the fader; mixer lanes do not.
    const soundLanes=Object.keys(device).sort().map(key=>[key,device[key]]);
    return {track:t,key:JSON.stringify([rate,bpm,frames,t.nativePatch,t.events,soundLanes])};
  });
  // A full-project cache may not silently cut off later arrangement events.
  const bars=snapshot.editableProject?.bars;
  if(jobs.length&&bars!==undefined&&(!Number.isInteger(bars)||bars<1||bars>512||frames<Math.ceil(bars*4*60*rate/bpm)))fail('Freeze duration must cover the full arrangement');
  for(const {track} of jobs)for(const e of track.events)if(!Number.isInteger(e.tick)||e.tick<0||Math.round(e.tick*rate*60/(480*bpm))>=frames)fail('Freeze duration must cover every timeline event');
  return {snapshot,live,requiredLive,jobs,bytes,rate,bpm,frames,paged:paged&&bytes>maxBytes};
}
function validClip(clip,plan){
  if(plan.paged){
    if(!clip?.paged||clip.rate!==plan.rate||clip.bpm!==plan.bpm||clip.frames!==plan.frames||
       !(clip.file instanceof Blob)||clip.file.size!==plan.frames*8)fail('Invalid disk freeze asset');
    return;
  }
  if(!clip||clip.rate!==plan.rate||clip.bpm!==plan.bpm||!(clip.left instanceof Float32Array)||!(clip.right instanceof Float32Array)||clip.left.length!==plan.frames||clip.right.length!==plan.frames)fail('Invalid rendered freeze asset');
  for(const channel of [clip.left,clip.right])for(const sample of channel)if(!Number.isFinite(sample)||Math.abs(sample)>1)fail('Invalid freeze PCM');
}
// A single in-flight generation. A new request invalidates old work, even
// if its Worker responds late. No cached audio is returned for edited notes.
export class StudioFreezeCoordinator {
  #generation=0; #cache=new Map(); #busy=false;
  cancel(){++this.#generation;this.#cache.clear();}
  retainedFiles(){return [...this.#cache.values()].flatMap(clip=>clip.name?[clip.name]:[]);}
  async prepare(project,rate,bpm,frames,render,options={}){
    if(this.#busy)fail('Freeze preparation in progress');
    const plan=planStudioFreeze(project,rate,bpm,frames,options);
    const generation=++this.#generation;this.#busy=true;
    const next=new Map();const byId=new Map();let rendered=0,reused=0;
    try{
      // Release stale cache references before generating new PCM.
      const wanted=new Set(plan.jobs.map(j=>j.key));
      for(const key of this.#cache.keys())if(!wanted.has(key))this.#cache.delete(key);
      for(const {track,key} of plan.jobs){
        let clip=next.get(key)??this.#cache.get(key);
        if(clip&&Boolean(clip.paged)===plan.paged)++reused;
        else{clip=await render({rate,bpm,frames,track,paged:plan.paged});if(generation!==this.#generation)fail('Freeze preparation cancelled');validClip(clip,plan);++rendered;}
        next.set(key,clip);byId.set(track.trackId,clip);
      }
      if(generation!==this.#generation)fail('Freeze preparation cancelled');
      this.#cache=next;
      const tracks=plan.snapshot.tracks.map(t=>{
        if(!byId.has(t.trackId))return t;
        const {mixer}=splitPreparedAutomation(t);
        const {deviceAutomationVersion:qualifiedDeviceVersion,...frozenTrack}=t;
        return {...frozenTrack,automation:laneMapOrUndefined(mixer),midiChannel:0,frozen:byId.get(t.trackId)};
      });
      return {project:{...plan.snapshot,tracks},report:{live:plan.live.size,frozen:plan.jobs.length,rendered,reused,bytes:plan.bytes,paged:plan.paged}};
    }finally{this.#busy=false;}
  }
}
// Serial dedicated Worker; the UI and audio callback never render freeze PCM.
export function createFreezeWorkerClient(module,workerURL){
  const worker=new Worker(workerURL,{type:'module'});let pending=null,id=0,closed=false;
  const files=new Set();
  const name='mowj-freeze-'+crypto.randomUUID();
  let directory;
  const getDirectory=()=>directory??=(async()=>{
    if(!navigator.storage?.getDirectory)throw Error('Disk freeze needs browser origin-private storage');
    const root=await navigator.storage.getDirectory();
    return {root,folder:await root.getDirectoryHandle(name,{create:true})};
  })();
  const reject=reason=>{if(pending){const p=pending;pending=null;p.reject(Error(reason));}};
  worker.onmessage=({data:m})=>{
    if(!pending||m?.id!==pending.id)return;
    const p=pending;pending=null;
    if(m.type==='frozen'){
      if(m.frozen.name)files.add(m.frozen.name);
      p.resolve(m.frozen);
    }else if(m.type==='stem')p.resolve(m.stem);
    else if(m.type==='tables')p.resolve(m.tables);
    else if(m.type==='graph')p.resolve({memory:m.memory,owner:m.owner});
    else if(m.type==='qualified')p.resolve({budget:m.budget,timings:m.timings});
    else p.reject(Error(m.reason??'Freeze Worker failure'));
  };
  worker.onerror=e=>{closed=true;worker.terminate();reject(e.message||'Freeze Worker error');};
  worker.onmessageerror=()=>{closed=true;worker.terminate();reject('Freeze Worker message error');};
  const request = (message,transfer) => new Promise((resolve,reject)=>{
    pending={id:++id,resolve,reject};
    try{worker.postMessage({...message,id,module},transfer??[]);}
    catch(error){pending=null;reject(error);}
  });
  return {
    get available(){return !closed&&!pending;},
    prepareGraph(initializer,project,rate,budget,initialPages,sources,pagePort){
      if(closed||pending)throw Error('Freeze Worker unavailable');
      return request({type:'graph',initializer,project,rate,budget,initialPages,sources,pagePort},pagePort?[pagePort]:[]);
    },
    tables(){
      if(closed||pending)throw Error('Freeze Worker unavailable');
      return request({type:'tables'});
    },
    qualify(project,rate,budget,tables,profile){
      if(closed||pending)throw Error('Freeze Worker unavailable');
      return request({type:'qualify',project,rate,budget,tables,profile});
    },
    renderStem(rate,bpm,frames,track){
      if(closed||pending)throw Error('Stem Worker unavailable');
      return request({type:'stem',rate,bpm,frames,track});
    },
    async render(renderRequest){
      if(closed||pending)throw Error('Freeze Worker unavailable');
      const folder=renderRequest.paged?(await getDirectory()).folder:undefined;
      if(closed||pending)throw Error('Freeze Worker unavailable');
      return request({...renderRequest,directory:folder});
    },
    prune(retained){
      if(!directory||closed)return;
      const unused=[...files].filter(file=>!retained.has(file));
      for(const file of unused)files.delete(file);
      if(unused.length)void directory.then(({folder})=>Promise.all(unused.map(file=>folder.removeEntry(file))))
        .catch(error=>{if(!closed)console.warn('Studio freeze stem cleanup:',error);});
    },
    dispose(){
      closed=true;worker.terminate();reject('Freeze Worker disposed');
      void directory?.then(({root})=>root.removeEntry(name,{recursive:true})).catch(error=>console.warn('Studio freeze cache cleanup:',error));
    }
  };
}
