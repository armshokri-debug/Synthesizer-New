import {encodeWav} from '../engine/daw';
import type {StudioTake} from './types';

// Message-thread collector; PCM packets are ordered and take-tagged. Never
// silently export a truncated file when an editor event or ring packet is lost.
export class NativeAudioTake {
  frames=0;
  rate=0;
  private chunks:Float32Array[][]=[[],[]];
  constructor(readonly take:number,readonly bpm:number,private readonly maxBytes:number){}
  accept(raw:unknown):StudioTake|null {
    if(!raw||typeof raw!=='object')throw Error('Invalid native audio capture frame');
    const f=raw as {audio?:{take:number;frames:number;offset:number;pcm:string}[];audioRate?:number;audioOverflowTake?:number;audioCompletedFrames?:number;completedTake?:number};
    if(f.audioOverflowTake===this.take)throw Error('Native audio capture overflow; WAV discarded');
    if(!Array.isArray(f.audio))throw Error('Native audio capture data missing');
    const rate=f.audioRate??0;
    if(!Number.isInteger(rate)||rate<8000||rate>384000||(this.rate&&this.rate!==rate))throw Error('Native audio sample rate changed');
    this.rate=rate;
    for(const p of f.audio){
      if(p.take!==this.take)continue;
      if(!Number.isInteger(p.frames)||p.frames<1||p.frames>256||p.offset!==this.frames||typeof p.pcm!=='string'||p.pcm.length>2732)throw Error('Missing or invalid native audio packet');
      if((this.frames+p.frames)*14>this.maxBytes||(this.frames+p.frames)>rate*1800)throw Error('Native audio recording limit reached; WAV discarded, MIDI preserved');
      const bytes=atob(p.pcm);if(bytes.length!==p.frames*8)throw Error('Invalid native PCM size');
      const raw=new Uint8Array(bytes.length);for(let i=0;i<bytes.length;++i)raw[i]=bytes.charCodeAt(i);
      const dv=new DataView(raw.buffer),l=new Float32Array(p.frames),r=new Float32Array(p.frames);
      for(let i=0;i<p.frames;++i){l[i]=dv.getFloat32(i*8,true);r[i]=dv.getFloat32(i*8+4,true);if(!Number.isFinite(l[i])||!Number.isFinite(r[i]))throw Error('Non-finite native PCM');}
      this.chunks[0].push(l);this.chunks[1].push(r);this.frames+=p.frames;
    }
    if(f.completedTake!==this.take)return null;
    if(f.audioCompletedFrames!==this.frames||!this.frames)throw Error('Native WAV incomplete or empty');
    const wav=encodeWav(this.chunks,this.frames,this.rate);
    return {wav,frames:this.frames,sampleRate:this.rate,durationSec:this.frames/this.rate,bpm:this.bpm,kind:'live',createdAt:Date.now()};
  }
}
