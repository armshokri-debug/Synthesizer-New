import { cloneRegion, flattenRegions, MAX_REGIONS_PER_TRACK, MAX_REGION_EVENTS, regionFromEvents, regionId, type MidiRegion } from './midi-regions';
import { STUDIO_PPQ, STUDIO_TICKS_PER_BAR, type StudioMidiEvent, type StudioProjectData } from './types';

export interface NativeCaptureFrame {
  completedTake: number; overflowTake: number; completedBeat: number; completedCycle?: number;
  events: unknown[];
}
type CapturedEvent = StudioMidiEvent & {patternHit?:boolean;arpGenerated?:boolean; source?:number; frame?:number; reset?:boolean};

/** Input and actual sequencer capture, segmented by native sample-clock cycle. */
export class NativeStudioTake {
  private byTrack = new Map<number, Map<number, CapturedEvent[]>>();
  private generation: number | undefined;
  private size=0;
  private failed=false;
  private finished=false;
  private lastTick=-1;
  private lastCycle=0;
  private readonly first:number;
  private readonly limit:number;
  constructor(readonly id:number, readonly project:StudioProjectData, readonly startBeat:number, private readonly newRegionId=regionId) {
    this.first=project.loopEnabled?(project.loopStartBar-1)*STUDIO_TICKS_PER_BAR:0;
    this.limit=(project.loopEnabled?project.loopEndBar:project.bars)*STUDIO_TICKS_PER_BAR;
    if(!Number.isFinite(startBeat)||startBeat*STUDIO_PPQ<this.first||startBeat*STUDIO_PPQ>=this.limit)throw Error('Invalid native take start');
  }
  accept(raw:unknown): Map<string,MidiRegion[]> | null {
    if(this.finished) throw Error('Native take already completed');
    if(!raw || typeof raw!=='object') throw Error('Invalid native capture frame');
    const frame=raw as NativeCaptureFrame;
    if(!Array.isArray(frame.events)||!Number.isSafeInteger(frame.completedTake)||!Number.isSafeInteger(frame.overflowTake)) throw Error('Invalid native capture frame');
    if(frame.overflowTake===this.id) this.failed=true;
    const total=this.project.bars*STUDIO_TICKS_PER_BAR;
    for(const rawEvent of frame.events) {
      const e=rawEvent as {take:number;generation:number;track:number;tick:number;cycle?:number;midi:number[];patternHit?:boolean;arpGenerated?:boolean;fromUi?:boolean;frame?:number;origin?:number};
      if(e?.take!==this.id) continue;
      if(this.failed) continue;
      const track=this.project.tracks[e.track];
      const cycle=e.cycle??(this.project.loopEnabled?-1:0);
      const minimum=cycle===0?this.startBeat*STUDIO_PPQ:this.first;
      if(!Number.isSafeInteger(e.generation)||e.generation<=0||!Number.isInteger(e.track)||!track?.armed||
        !Number.isSafeInteger(cycle)||cycle<0||cycle<this.lastCycle||(!this.project.loopEnabled&&cycle!==0)||
        !Number.isFinite(e.tick)||e.tick<minimum-0.00001||e.tick>this.limit+0.00001||
        !Array.isArray(e.midi)||e.midi.length!==3||!e.midi.every((n,i)=>Number.isInteger(n)&&n>=0&&n<=(i===0?255:127))||
        ++this.size>100000) {this.failed=true;continue;}
      if(this.generation!==undefined&&e.generation!==this.generation){this.failed=true;continue;}
      this.generation=e.generation;this.lastTick=cycle===this.lastCycle?Math.max(this.lastTick,e.tick):e.tick;this.lastCycle=cycle;
      const tick=Math.min(this.limit-1,Math.round(e.tick)), [status,a,b]=e.midi;
      if(e.patternHit!==undefined&&typeof e.patternHit!=="boolean"){this.failed=true;continue;}
      if(e.patternHit&&((status&0xf0)!==0x90||b===0)){this.failed=true;continue;}
      if(e.arpGenerated!==undefined&&typeof e.arpGenerated!=="boolean"){this.failed=true;continue;}
      if(e.fromUi!==undefined&&typeof e.fromUi!=="boolean"){this.failed=true;continue;}
      if(e.arpGenerated&&(e.patternHit||!((status&0xf0)===0x90&&b>0)&&!((status&0xf0)===0x80))){this.failed=true;continue;}
      let event:CapturedEvent;
      switch(status&0xf0){
        case 0x90: event=b?{type:'noteOn',tick,midi:a,velocity:b/127}:{type:'noteOff',tick,midi:a};break;
        case 0x80: event={type:'noteOff',tick,midi:a};break;
        case 0xb0: event={type:'cc',tick,cc:a,value:b};break;
        case 0xe0: event={type:'pitchBend',tick,value:Math.max(-1,Math.min(1,((b<<7|a)-8192)/8192))};break;
        default: this.failed=true;continue;
      }
      if(e.patternHit)event.patternHit=true;
      if(e.arpGenerated)event.arpGenerated=true;
      if(e.frame!==undefined&&(!Number.isSafeInteger(e.frame)||e.frame<0)){this.failed=true;continue;}
      event.frame=e.frame;
      event.reset=e.origin===5;
      event.source=e.fromUi?16:status&15;
      const passes=this.byTrack.get(e.track)??new Map<number,CapturedEvent[]>();
      const list=passes.get(cycle)??[];list.push(event);passes.set(cycle,list);this.byTrack.set(e.track,passes);
    }
    if(frame.completedTake!==this.id) return null;
    this.finished=true;
    if(this.failed) throw Error('Native take invalidated or overflowed; no regions changed');
    const finalCycle=frame.completedCycle??(this.project.loopEnabled?-1:0);
    const finalMinimum=finalCycle===0?this.startBeat*STUDIO_PPQ:this.first;
    const finalTick=frame.completedBeat*STUDIO_PPQ;
    if(!Number.isSafeInteger(finalCycle)||finalCycle<this.lastCycle||(!this.project.loopEnabled&&finalCycle!==0)||
      !Number.isFinite(finalTick)||finalTick<finalMinimum-0.00001||finalTick>this.limit+0.00001||(finalCycle===this.lastCycle&&finalTick+0.00001<this.lastTick))
      throw Error('Invalid native take end position; no regions changed');
    const result=new Map<string,MidiRegion[]>();
    for(const [index,passes] of this.byTrack) {
      const track=this.project.tracks[index], events:StudioMidiEvent[]=[];
      for(const [cycle,rawEvents] of passes){
        const end=cycle===finalCycle?Math.min(this.limit,Math.ceil(finalTick)):this.limit;
        const open=new Map<number,{tick:number; owners:number; arpDepth:number}>();
        let sustainOwners=0;
        // Tracks render independently, so input and sequencer timestamps can arrive out of order.
        for(const rawEvent of rawEvents.sort((a,b)=>a.tick-b.tick||(a.frame??0)-(b.frame??0))){
          const {patternHit,arpGenerated,source=0,frame,reset,...event}=rawEvent;
          if(reset) {
            for(const [midi,held] of open)events.push({type:'noteOff',tick:Math.min(end,Math.max(held.tick+1,event.tick)),midi});
            open.clear();
            if(sustainOwners)events.push({type:'cc',tick:Math.min(end,event.tick),cc:64,value:0});
            sustainOwners=0;
            continue;
          }
          if(patternHit&&event.type==='noteOn'){
            if(event.tick<end){events.push(event,{type:'noteOff',tick:Math.min(end,event.tick+1),midi:event.midi});}
            continue;
          }
          if(event.type==='noteOn'){
            if(event.tick>=end) continue;
            const held=open.get(event.midi), owner=1<<source;
            // The editable MIDI contract represents one sounding gate per
            // pitch. Concurrent Euclidean voices extend that gate until the
            // last generated Note Off instead of invalidating the entire take.
            if(arpGenerated&&held){++held.arpDepth;continue;}
            if(held&&held.owners!==owner){held.owners|=owner;continue;}
            if(held)events.push({type:'noteOff',tick:event.tick,midi:event.midi});
            open.set(event.midi,{tick:event.tick,owners:owner,arpDepth:arpGenerated?1:0});
          }else if(event.type==='noteOff'){
            const held=open.get(event.midi), owner=1<<source;
            if(!held||!(held.owners&owner))continue;
            if(arpGenerated&&held.arpDepth>1){--held.arpDepth;continue;}
            held.owners&=~owner;
            if(held.owners)continue;
            event.tick=Math.min(end,Math.max(held.tick+1,event.tick));open.delete(event.midi);
          }else if(event.type==='cc'&&event.cc===64) {
            if(event.tick>=end)continue;
            const wasOn=sustainOwners!==0, owner=1<<source;
            if(event.value>=64)sustainOwners|=owner;
            else sustainOwners&=~owner;
            if(wasOn===(sustainOwners!==0))continue;
          }
          if(event.type!=='noteOff'&&event.tick>=end)continue;
          events.push(event);
        }
        for(const midi of open.keys())events.push({type:'noteOff',tick:end,midi});
        if(sustainOwners)events.push({type:'cc',tick:Math.max(this.first,end-1),cc:64,value:0});
      }
      if(!events.length)continue;
      const recorded=regionFromEvents(track.id,this.newRegionId(),events,total);
      const prior=(track.regions??(track.events.length?[regionFromEvents(track.id,`${track.id}-legacy`,track.events,total)]:[])).map(cloneRegion);
      const mode=this.project.recordingSettings?.mode??'overdub';
      const target=mode==='overdub'?prior.find(r=>!r.loop&&r.offset===0&&r.length===r.sourceLength&&recorded.startTick>=r.startTick&&recorded.startTick+recorded.length<=r.startTick+r.length):undefined;
      if(target){const delta=recorded.startTick-target.startTick;target.events.push(...recorded.events.map(e=>({...e,tick:e.tick+delta})));}
      result.set(track.id,mode==='replace'?[recorded]:target?prior:[...prior,recorded]);
    }
    return result;
  }
}

// Pure V12 document transformation for the processor's offline control model.
// The processor owns capture, stop, validation, publication and acknowledgement.
export function projectRecordedStudioTake(session: {
  editableProject: StudioProjectData;
  tracks: {trackId: string; events: StudioMidiEvent[]; livePattern?: boolean; patternOverdub?: boolean}[];
}, startBeat:number, frame:NativeCaptureFrame, nonce:string) {
  try {
    let count=0;
    const project=session.editableProject;
    const take=new NativeStudioTake(frame.completedTake,project,startBeat,()=>nonce+"-"+(++count));
    const regions=take.accept(frame);
    if(!regions) throw Error("Native recording did not complete");
    for (const [id, recorded] of regions) {
      if(recorded.length>MAX_REGIONS_PER_TRACK||recorded.reduce((n,r)=>n+r.events.length,0)>MAX_REGION_EVENTS)
        throw Error("Recorded MIDI exceeds the track capacity");
      const editable=project.tracks.find(track=>track.id===id);
      const render=session.tracks.find(track=>track.trackId===id);
      if(!editable||!render)throw Error("Recorded track is absent from the prepared project");
      editable.regions=recorded;
      editable.events=flattenRegions(recorded);
      render.events=editable.events;
      if(render.events.length)render.livePattern=false;
    }
    for(const track of session.tracks)delete track.patternOverdub;
    return {session, changed:[...regions.keys()]};
  } catch (error) {
    return {error:error instanceof Error?error.message:String(error)};
  }
}
