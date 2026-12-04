import { drumPatternMidi } from "./track-drum-patterns";
import { STUDIO_PPQ, type StudioMidiEvent } from "./types";
import type { DrumPattern } from "../engine/drums";
import type { SynthPatch } from "../engine/params";

export interface SharedDrumHit { tick: number; end: number; midi: number; velocity: number }
export interface SharedDrumSource { trackId: string; hits: readonly SharedDrumHit[] }
export interface SharedDrumPosition { beat: number; frame: number; cycle: number; playing: boolean }

/** One deterministic score, used for both actual native playback and capture.
 * No second sequencer or independent wall-clock timer. Existing MIDI wins
 * collisions, and the generated note-off is dropped along with its note-on. */
export function compileSharedDrumScore(pattern: DrumPattern, patch: SynthPatch, bpm: number,
    existing: readonly StudioMidiEvent[], origin: number, first: number, limit: number) {
  const events = [...existing];
  const hits: SharedDrumHit[] = [];
  const occupied = new Set(existing.filter(e=>e.type==="noteOn").map(e=>e.tick+":"+("midi" in e?e.midi:0)));
  const length = pattern.len * STUDIO_PPQ / 4;
  let seed = 0x32efa553;
  const random = () => {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/0x100000000;
  };
  const begin = origin + Math.floor((first-origin)/length)*length;
  for(let cursor=begin;cursor<limit;cursor+=length){
    const {events:patternEvents}=drumPatternMidi(pattern,patch,bpm,random);
    const open=new Map<number,SharedDrumHit>();
    for(const ev of patternEvents){
      const tick=cursor+ev.tick;
      if(ev.type==="noteOn"){
        if(tick<first||tick>=limit||occupied.has(tick+":"+ev.midi))continue;
        const hit={tick,end:Math.min(limit,tick+1),midi:ev.midi,
          velocity:Math.max(1,Math.round(ev.velocity*127))/127};
        open.set(ev.midi,hit);
        hits.push(hit);
        events.push({type:"noteOn",tick,midi:hit.midi,velocity:hit.velocity});
      }else if(ev.type==="noteOff"){
        const hit=open.get(ev.midi);
        if(!hit)continue;
        hit.end=Math.min(limit,Math.max(hit.tick+1,tick));
        if(hit.end<limit)events.push({type:"noteOff",tick:hit.end,midi:hit.midi});
        open.delete(ev.midi);
      }
    }
  }
  const priority=(e:StudioMidiEvent)=>e.type==="noteOff"?0:1;
  events.sort((a,b)=>a.tick-b.tick||priority(a)-priority(b));
  hits.sort((a,b)=>a.tick-b.tick||a.midi-b.midi);
  return {events,hits};
}

/** Capture only positions confirmed by the renderer. Note-on times come from
 * the actual rendered score, including swing, chance, roll and flam.
 * A repeated loop records each musical hit once, not once per UI poll. */
export class SharedDrumTake {
  private cursor: number;
  private cycle=0;
  private frame=-1;
  private readonly seen=new Set<string>();
  constructor(private readonly sources: readonly SharedDrumSource[],
      startTick:number,private readonly startFrame:number,
      private readonly loopStart:number,private readonly endTick:number,
      private readonly loop:boolean,private tickPerSample:number,startCycle=0){
    this.cursor=startTick;
    this.cycle=startCycle;
  }
  setTickPerSample(value:number):void {this.tickPerSample=value;}
  advance(position:SharedDrumPosition,emit:(trackId:string,hit:SharedDrumHit)=>void):void {
    if(position.frame<=this.startFrame||position.frame<=this.frame)return;
    if(position.cycle<this.cycle)return;
    const tick=Math.max(0,Math.min(this.endTick,position.beat*STUDIO_PPQ-this.tickPerSample*.5));
    const visit=(from:number,to:number)=>{
      if(to<=from)return;
      for(const {trackId,hits} of this.sources){
        let lo=0,hi=hits.length;
        while(lo<hi){const mid=(lo+hi)>>>1;if(hits[mid].tick<from)lo=mid+1;else hi=mid;}
        for(let i=lo;i<hits.length&&hits[i].tick<to;i++){
          const h=hits[i],key=trackId+":"+h.tick+":"+h.midi;
          if(this.seen.has(key))continue;
          this.seen.add(key);
          emit(trackId,{...h,end:Math.min(h.end,this.endTick)});
        }
      }
    };
    if(this.loop&&position.cycle>this.cycle){
      visit(this.cursor,this.endTick);
      if(position.cycle>this.cycle+1)visit(this.loopStart,this.endTick);
      this.cursor=this.loopStart;
    }else if(tick<this.cursor)return;
    visit(this.cursor,tick);
    this.cursor=tick;
    this.cycle=position.cycle;
    this.frame=position.frame;
  }
}
