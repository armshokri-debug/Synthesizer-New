import { createStudioWasm } from './studio-wasm.mjs';
// Isolated, opt-in experimental node. Construct only when context is suspended
// and the node is disconnected. Never rebuild a graph while audio is running.
class SharedStudioProcessor extends AudioWorkletProcessor {
  constructor(options){
    super();const {module,project,initialTransport}=options.processorOptions;
    this.engine=createStudioWasm(module,sampleRate,project);
    this.renderFrames=options.processorOptions.renderFrames??0;
    this.remaining=this.renderFrames;
    this.panic=false;
    if(initialTransport){const {beat,bpm,playing,loop=false,loopStart=0,loopEnd=0}=initialTransport;if(!this.engine.transport(beat,bpm,playing,loop,loopStart,loopEnd))throw Error('Invalid initial transport');}
    this.frames=new Float64Array(1024);this.data=new Uint8Array(4096);this.head=0;this.tail=0;this.last=-1;this.failed=false;
    this.port.onmessage=({data:m})=>{
      if(m?.type==='transport'&&typeof m.playing==='boolean'&&Number.isFinite(m.beat)&&m.beat>=0&&m.beat<=2049&&Number.isFinite(m.bpm)&&m.bpm>=20&&m.bpm<=400){
        const loop=m.loop??false;
        if(typeof loop!=='boolean'||(loop&&(!Number.isFinite(m.loopStart)||!Number.isFinite(m.loopEnd)))||!this.engine.transport(m.beat,m.bpm,m.playing,loop,m.loopStart??0,m.loopEnd??0)){this.port.postMessage({type:'error',reason:'invalid transport'});return;}
        this.head=this.tail=0;this.last=-1;this.panic=true;
      }else if(m?.type==='mixer'){
        if(!this.engine.mixer(m.payload))this.port.postMessage({type:'error',reason:'invalid mixer'});
      }else if(m?.type==='midi'){
        const {frame,status,a,b,ui}=m;const next=(this.tail+1)%1024;
        if(!Number.isSafeInteger(frame)||frame<currentFrame||frame<this.last||next===this.head||!Number.isInteger(status)||status<0||status>255||![128,144,176,224].includes(status&240)||!Number.isInteger(a)||a<0||a>127||!Number.isInteger(b)||b<0||b>127||typeof ui!=='boolean'){
          this.head=this.tail=0;this.last=-1;this.panic=true;this.port.postMessage({type:'error',reason:'invalid, late or overflowing MIDI'});return;
        }
        // A frozen track must be thawed before live input. Reject on the
        // control message path rather than poisoning the active audio block.
        if(!this.engine.canRouteLive(status,ui)){this.port.postMessage({type:'error',reason:'thaw frozen track before live MIDI'});return;}
        const i=this.tail;this.frames[i]=frame;this.data[i*4]=status;this.data[i*4+1]=a;this.data[i*4+2]=b;this.data[i*4+3]=+ui;this.tail=next;this.last=frame;
      }
    };
    this.port.postMessage({type:'ready'});
  }
  process(_inputs,outputs){
    const out=outputs[0];if(!out||out.length!==2)return true;
    const l=out[0],r=out[1];
    if(this.failed){l.fill(0);r.fill(0);return true;}
    const count=this.renderFrames?Math.min(l.length,this.remaining):l.length;
    for(let start=0;start<count;start+=256){
      const n=Math.min(256,count-start),first=currentFrame+start,end=first+n;
      while(this.head!==this.tail&&this.frames[this.head]<end){
        const i=this.head,offset=this.frames[i]-first;this.head=(i+1)%1024;
        if(!this.engine.canRouteLive(this.data[i*4],!!this.data[i*4+3])){this.port.postMessage({type:'error',reason:'queued MIDI target is frozen'});continue;}
        if(offset<0||!this.engine.live(offset,this.data[i*4],this.data[i*4+1],this.data[i*4+2],this.data[i*4+3])){this.panic=true;this.failed=true;break;}
      }
      if(this.failed||!this.engine.renderClocked(l,r,start,n,this.panic)){
        l.fill(0);r.fill(0);this.failed=true;this.port.postMessage({type:'error',reason:'native render/MIDI failure'});return true;
      }
      this.panic=false;
    }
    if(this.renderFrames){
      this.remaining-=count;
      if(!this.remaining){
        if(count<l.length){l.fill(0,count);r.fill(0,count);}
        this.port.postMessage({type:'rendered',frames:this.renderFrames});
        return false;
      }
    }
    return true;
  }
}
registerProcessor('sy1-shared-studio-experimental',SharedStudioProcessor);
