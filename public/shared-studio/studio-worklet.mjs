import { StudioOutputMonitor } from './studio-output.mjs';
import { createStudioWasm } from './studio-wasm.mjs';
import { FREEZE_PAGE_SLOTS, FREEZE_BANK_SLOTS } from './studio-freeze-plan.mjs';

const queueSize = 1024;
// The DSP delay can be as long as 1.5 seconds. Require a longer continuous
// quiet interval before suspending a retained renderer, not one quiet block.
// Match the existing first-PCM amplitude threshold (-100 dBFS).
const parkQuietSeconds=2,parkQuietAmplitude=1e-5;
const midiStatus = new Set([128, 144, 176, 224]);
const midiByte = value => Number.isInteger(value) && value >= 0 && value <= 127;

class SharedStudioProcessor extends AudioWorkletProcessor {
  constructor({processorOptions: options}) {
    super();
    const setup = options.profileStartup ? [] : null;
    const mark = setup ? label=>setup.push({label,epochMs:Date.now(),frame:currentFrame}) : undefined;
    mark?.('constructor');
    if(options.sharedMemory&&Atomics.compareExchange(options.sharedOwner,0,1,2)!==1)
      throw Error('Shared Studio graph has no render ownership');
    this.engine = createStudioWasm(options.module,sampleRate,options.project,mark,options.tables,
      options.liveBudget,options.sharedMemory,!!options.sharedMemory);
    this.monitor = options.monitor ? new StudioOutputMonitor(sampleRate,options.profileMixer===true) : null;
    this.lastMixerFrame=-1;this.lastMixerId=-1;
    this.renderFrames = options.renderFrames ?? 0;
    this.remaining = this.renderFrames;
    this.sequenceEnabled=options.sequenceCapture===true;
    this.sequenceOrdinal=0;this.sequenceState=0;this.sequenceImmediate=false;
    this.frames = new Float64Array(queueSize);
    this.ids = new Float64Array(queueSize).fill(-1);
    this.beats = new Float64Array(queueSize);
    this.cycles = new Float64Array(queueSize);
    this.midi = new Uint8Array(queueSize * 4);
    this.targets = new Int16Array(queueSize);
    this.head = this.tail = 0;
    this.renderedEnd = null;
    this.parked=options.parked===true;
    this.parkDraining=false;this.parkTailFrames=0;this.parkQuietFrames=0;this.parkTailPeak=0;
    // Keep stopped-tail protection and measurements separate from the
    // playback window, so residual PCM cannot pollute the next start gate.
    this.parkMonitor=this.monitor?new StudioOutputMonitor(sampleRate):null;
    this.firstPcmId=null;
    this.retiredSamples=null;
    this.transportQueue = new Array(64);
    this.transportHead = this.transportTail = 0;
    this.mixerQueue = new Array(64);
    this.mixerHead = this.mixerTail = 0;
    this.panic = this.failed = this.disposed = false;
    this.pageBank = 0;
    this.sharedOwner=options.sharedOwner;
    this.pagePort=null;
    this.pageJob=null;
    this.pageJobs=[];
    this.pageTicket=0;
    this.pageSlots=[0,1].map(bank=>Array.from({length:FREEZE_BANK_SLOTS},(_,i)=>bank*FREEZE_BANK_SLOTS+i));
    this.sharedPageCommits=0;
    this.stagedSeek = null;
    this.pageEpoch = options.pageEpoch ?? -1;
    this.lastPage = -1;
    mark?.('beforePages');
    if (options.freezePages && !this.publishInitialPages(options.freezePages, this.pageEpoch))
      throw Error('Invalid initial freeze pages');
    if (options.initialTransport && !this.applyTransport(options.initialTransport)) throw Error('Invalid initial transport');
    this.port.onmessage = ({data}) => this.receive(data);
    mark?.('ready');
    this.port.postMessage(setup ? {type:'ready',setup} : {type:'ready'});
  }

  publishInitialPages(pages, epoch) {
    if (!this.stagePages(pages, this.pageBank)) return false;
    this.pageEpoch = epoch;
    this.lastPage = -1;
    return true;
  }

  stagePages(pages,bank) {
    for (const batch of pages) if (!this.engine.publishPages(batch,bank)) return false;
    return true;
  }

  applyTransport({beat, bpm, playing, loop = false, loopStart = 0, loopEnd = 0, endBeat = 2049,
    useCurrentBeat = false}) {
    if (useCurrentBeat) beat = this.engine.beatAt();
    return typeof playing === 'boolean' && typeof loop === 'boolean' &&
      this.engine.transport(beat, bpm, playing, loop, loopStart, loopEnd, endBeat);
  }

  error(reason) {
    this.failed = true;
    this.pagePort?.close();
    this.port.postMessage({type:'error', reason});
  }

  receive(message) {
    if (message?.type==='dispose') {
      if(!this.disposed){
        this.disposed=true;
        this.pagePort?.close();
        this.pagePort=null;
        this.pageJobs.length=0;
        this.engine=null;
        this.port.postMessage({type:'disposed'});
      }
      return;
    }
    if (this.failed||this.disposed) return;
    if(message?.type==='sharedPagePort'&&this.sharedOwner&&!this.pagePort){
      this.pagePort=message.port;
      this.pagePort.onmessage=({data})=>this.completePageJob(data);
      this.pagePort.onmessageerror=()=>this.error('Invalid shared PCM reply');
    } else if(message?.type==='pageWake'){
      this.dispatchPageJob();
    } else if (message?.type === 'clock') {
      this.port.postMessage({type:'clock', id:message.id, frame:this.renderedEnd??currentFrame, beat:this.engine.beatAt(),
        playing:this.engine.playing(), cycle:this.engine.cycleAt()});
    } else if(message?.type==='retime'){
      // Port messages are handled between callbacks; the native clock owns
      // the exact position and keeps the same cursor and loop cycle.
      const accepted=this.transportHead===this.transportTail&&this.engine.retime(message.bpm);
      this.port.postMessage({type:'retimed',id:message.id,accepted,
        reason:accepted?undefined:'Tempo change requires an active transport with no queued count-in or frozen stem',
        frame:this.renderedEnd??currentFrame,beat:this.engine.beatAt(),
        cycle:this.engine.cycleAt(),playing:this.engine.playing()});
    } else if (message?.type === 'diagnostics') {
      if (this.monitor) this.port.postMessage({...this.monitor.snapshot(),sharedPageCommits:this.sharedPageCommits,
        parkDraining:this.parkDraining,parkTailFrames:this.parkTailFrames,
        parkQuietFrames:this.parkQuietFrames,parkTailPeak:this.parkTailPeak});
    } else if (message?.type === 'freezePage') {
      if(message.pageEpoch===this.pageEpoch){
        if(this.pagePort)this.requestPageJob(message);
        else if(!this.engine.publishPages(message,this.pageBank))this.error('Invalid freeze prefetch page');
      }
    } else if (message?.type === 'transport'||message?.type==='retire') {
      if(this.pagePort&&message.freezePages)this.requestPageJob(message);
      else this.queueTransport(message);
    } else if(message?.type==='park'){
      const accepted=!this.engine.playing()&&this.transportHead===this.transportTail&&this.retiredSamples===null;
      if(accepted){
        if(!this.parked){
          // Stop has already been applied by the render owner. Drain the
          // retained native graph with its stopped clock, not a second arena
          // or an artificial reverb reset. A repeated park is idempotent.
          this.parkDraining=true;this.parkTailFrames=0;this.parkQuietFrames=0;this.parkTailPeak=0;
        }
        this.parked=true;this.head=this.tail;this.mixerHead=this.mixerTail;
        this.panic=true;this.firstPcmId=null;this.monitor?.snapshot();
      }
      this.port.postMessage({type:'parked',id:message.id,accepted,frame:this.renderedEnd??currentFrame,
        beat:this.engine.beatAt(),cycle:this.engine.cycleAt(),playing:this.engine.playing()});
    } else if(message?.type==='sequenceArm'){
      const accepted=this.sequenceEnabled&&this.sequenceState===0&&this.retiredSamples===null&&typeof message.immediate==='boolean';
      if(accepted){this.sequenceState=1;this.sequenceImmediate=message.immediate;}
      this.port.postMessage({type:'sequenceArmed',id:message.id,accepted});
    } else if (message?.type === 'capture') {
      if(!this.engine.setCapture(message.enabled===true))return this.error('Invalid Studio capture state');
    } else if (message?.type === 'panic') {
      this.head = this.tail;
      this.panic = true;
    } else this.receiveControl(message);
  }

  queueTransport(message,preparedBank=-1) {
      const relative=message.relativeFrames!==undefined;
      const relativeValid=!relative||(message.type==='transport'&&message.frame===undefined&&
        Number.isSafeInteger(message.relativeFrames)&&message.relativeFrames>=128&&
        message.relativeFrames<=sampleRate*16&&
        ((message.playing===true&&message.confirmQueue===true)||
         (message.playing===false&&message.useCurrentBeat===true&&message.id===0))&&
        (message.notBeforeFrame===undefined||(Number.isSafeInteger(message.notBeforeFrame)&&message.notBeforeFrame>=0)));
      let frame = message.frame ?? currentFrame;
      const next = (this.transportTail + 1) % this.transportQueue.length;
      const previousSlot = (this.transportTail + this.transportQueue.length - 1) % this.transportQueue.length;
      const previous = this.transportQueue[previousSlot];
      if(relative&&relativeValid){
        const floor=Math.max(currentFrame,this.renderedEnd??currentFrame,message.notBeforeFrame??0,
          this.transportHead!==this.transportTail?previous.frame:0);
        const lastMidi=this.head!==this.tail?this.frames[(this.tail+queueSize-1)%queueSize]+1:0;
        frame=Math.max(floor+message.relativeFrames,lastMidi);
      }
      const replace = message.freezePages && this.stagedSeek && this.stagedSeek === previous &&
        previous.frame === frame && message.frame === undefined && !previous.message.confirmQueue;
      if (!relativeValid || !Number.isSafeInteger(frame) || frame < currentFrame || next === this.transportHead ||
          (this.transportHead !== this.transportTail && frame < previous.frame) ||
          (message.freezePages && this.stagedSeek && !replace)) {
        if (message.confirmQueue) {
          this.port.postMessage({type:'transportQueued',id:message.id,frame,accepted:false});
          return;
        }
        this.error('Late, out-of-order or overflowing transport command: '+JSON.stringify({
          frame,currentFrame,previous:previous?.frame,relative,playing:message.playing,id:message.id}));
        return;
      }
      const {freezePages,relativeFrames,notBeforeFrame,...command} = message;
      const entry = {message:command, frame, bank:-1};
      if (freezePages) {
        entry.bank = 1 - this.pageBank;
        if(preparedBank!==entry.bank&&!this.stagePages(freezePages,entry.bank))
          return this.error('Invalid staged freeze pages');
        this.stagedSeek = entry;
      }
      this.transportQueue[replace ? previousSlot : this.transportTail] = entry;
      if (!replace) this.transportTail = next;
      if (message.confirmQueue) this.port.postMessage({type:'transportQueued',id:message.id,frame,queuedAtFrame:Math.max(currentFrame,this.renderedEnd??currentFrame),accepted:true});
  }

  requestPageJob(message) {
    if(this.pageJobs.length>=12)return this.error('Shared page writer queue exhausted');
    this.pageJobs.push(message);
    this.dispatchPageJob();
  }

  dispatchPageJob() {
    if(this.failed||this.pageJob)return;
    while(this.pageJobs.length){
      const message=this.pageJobs[0],seek=message.type==='transport';
      if(seek&&this.stagedSeek)return;
      this.pageJobs.shift();
      if(!seek&&message.pageEpoch!==this.pageEpoch)continue;
      const bank=seek?1-this.pageBank:this.pageBank;
      const descriptions=seek?message.freezePages:[message];
      if(descriptions.length>FREEZE_PAGE_SLOTS||descriptions.some(({slot,page},i)=>
        !Number.isInteger(slot)||slot<0||slot>=FREEZE_PAGE_SLOTS||
        !Number.isSafeInteger(page)||page<0||(seek&&slot!==i)))
        return this.error('Invalid shared PCM request');
      const pages=descriptions.map(({page,slot})=>({
        page,physical:seek?bank*FREEZE_BANK_SLOTS+slot:this.pageSlots[bank][FREEZE_PAGE_SLOTS]
      }));
      const ticket=this.pageTicket=this.pageTicket===2147483647?1:this.pageTicket+1;
      this.pageJob={message,seek,bank,pages,ticket};
      this.pagePort.postMessage({ticket,pages});
      return;
    }
  }

  completePageJob({ticket,error}) {
    const job=this.pageJob;
    if(this.failed)return;
    if(!job||ticket!==job.ticket||error||Atomics.load(this.sharedOwner,1)!==ticket)
      return this.error(error??'Invalid shared PCM publication');
    this.pageJob=null;
    const {message,seek,bank,pages}=job;
    if(seek){
      const slots=this.pageSlots[bank];
      for(let i=0;i<FREEZE_BANK_SLOTS;i++){
        slots[i]=bank*FREEZE_BANK_SLOTS+i;
        if(!this.engine.labelPage(slots[i],-1))return this.error('Invalid shared PCM bank');
      }
      for(const entry of pages)
        if(!this.engine.labelPage(entry.physical,entry.page))return this.error('Invalid shared PCM seek');
      this.queueTransport(message,bank);
      this.sharedPageCommits+=pages.length;
    }else if(message.pageEpoch===this.pageEpoch&&bank===this.pageBank){
      const slots=this.pageSlots[bank], old=slots[message.slot];
      const {physical,page}=pages[0];
      if(!this.engine.labelPage(physical,page)||!this.engine.labelPage(old,-1))
        return this.error('Invalid shared PCM refill');
      slots[message.slot]=physical;
      slots[FREEZE_PAGE_SLOTS]=old;
      this.sharedPageCommits++;
    }
    this.dispatchPageJob();
  }

  receiveControl(message) {
    if(message?.type==='mixer'||message?.type==='parameter'){
      const frame = message.frame ?? currentFrame;
      const next = (this.mixerTail + 1) % this.mixerQueue.length;
      const previous = this.mixerQueue[(this.mixerTail + this.mixerQueue.length - 1) % this.mixerQueue.length];
      const isParameter=message.type==='parameter';
      const change=isParameter?this.engine.prepareParameter(message.track,message.key,message.value):this.engine.prepareMixer(message.payload);
      if (!change || !Number.isSafeInteger(frame) || frame < currentFrame || next === this.mixerHead ||
          (this.mixerTail !== this.mixerHead && previous.frame > frame))
        return this.error('Invalid or late Studio automation');
      this.mixerQueue[this.mixerTail] = {frame, change, isParameter, id:message.id};
      this.mixerTail = next;
    } else if(message?.type==='score'){
      // Keep timelines and control values on the same renderer. Validate the
      // complete edit before writing state, then publish between render quanta.
      const updates=message.parameters??[];
      const prepared=[];
      let accepted=this.retiredSamples===null&&this.transportHead===this.transportTail&&
        Array.isArray(updates)&&updates.length<=256&&Array.isArray(message.tracks);
      if(accepted)for(const {track,key,value} of updates){
        const parameter=this.engine.prepareParameter(track,key,value);
        if(!parameter){accepted=false;break;}
        prepared.push(parameter);
      }
      if(accepted&&message.tracks.length)accepted=this.engine.replaceScore(message.tracks);
      if(accepted)for(const parameter of prepared)
        if(!this.engine.applyParameter(parameter))return this.error('Studio edit parameter failed after validation');
      this.port.postMessage({type:'scoreApplied',id:message.id,accepted});
    } else if (message?.type === 'midi') {
      const {id = -1, status, a, b, ui, track = -1} = message;
      const frame = message.frame ?? currentFrame;
      const next = (this.tail + 1) % queueSize;
      const previous = (this.tail + queueSize - 1) % queueSize;
      if (!Number.isSafeInteger(frame) || frame < currentFrame || next === this.head ||
          (this.head !== this.tail && frame < this.frames[previous]) ||
          !Number.isSafeInteger(id) || id < -1 ||
          !Number.isInteger(status) || status < 0 || status > 255 || !midiStatus.has(status & 240) ||
          !midiByte(a) || !midiByte(b) || typeof ui !== 'boolean' ||
          !Number.isInteger(track) || track < -1 || track >= 100 ||
          !this.engine.canRouteLive(status, ui, track)) {
        this.error('Invalid, late, overflowing or frozen-target MIDI');
        return;
      }
      const index = this.tail;
      this.frames[index] = frame;
      this.ids[index] = id;
      this.targets[index] = track;
      this.midi[index * 4] = status;
      this.midi[index * 4 + 1] = a;
      this.midi[index * 4 + 2] = b;
      this.midi[index * 4 + 3] = +ui;
      this.tail = next;
    }
  }

  render(left, right, start, count, firstFrame) {
    const startEvent = this.head;
    while (this.head !== this.tail && this.frames[this.head] < firstFrame + count) {
      const index = this.head, offset = this.frames[index] - firstFrame, i = index * 4;
      if (offset < 0 || !this.engine.live(offset, this.midi[i], this.midi[i + 1],
          this.midi[i + 2], !!this.midi[i + 3], this.targets[index])) return false;
      if (this.ids[index] >= 0) {
        this.beats[index] = this.engine.beatAt(offset);
        this.cycles[index] = this.engine.cycleAt(offset);
      }
      this.head = (index + 1) % queueSize;
    }
    if (!this.engine.renderClocked(left, right, start, count, this.panic, this.monitor)) return false;
    this.panic = false;
    const captured=this.engine.captureCount();
    if(captured){
      // Send only nonempty, bounded batches; timestamps are relative to this
      // actual audio span, not a main-thread timer or a guessed note grid.
      const data=this.engine.captureData.slice(0,captured*8);
      this.port.postMessage({type:'performanceCaptured',firstFrame,data},[data.buffer]);
    }
    for (let i = startEvent; i !== this.head; i = (i + 1) % queueSize) {
      if (this.ids[i] >= 0) this.port.postMessage({type:'midiApplied', id:this.ids[i],
        frame:this.frames[i], beat:this.beats[i], cycle:this.cycles[i]});
    }
    return true;
  }

  renderParked(left,right) {
    if(!this.parkDraining){
      left.fill(0);right.fill(0);return true;
    }
    // Never dispatch queued MIDI or advance the song clock during a park
    // drain. The native stopped renderer advances releases, delay, reverb,
    // smoothing and internal histories at the real sample rate.
    if(this.engine.playing())return false;
    for(let start=0;start<left.length;){
      const count=Math.min(256,left.length-start);
      if(!this.engine.renderClocked(left,right,start,count,this.panic,this.parkMonitor))return false;
      this.panic=false;
      for(let i=start;i<start+count;i++){
        const magnitude=Math.max(Math.abs(left[i]),Math.abs(right[i]));
        if(!Number.isFinite(magnitude))return false;
        this.parkTailPeak=Math.max(this.parkTailPeak,magnitude);
        this.parkQuietFrames=magnitude<parkQuietAmplitude?this.parkQuietFrames+1:0;
      }
      this.parkTailFrames+=count;
      start+=count;
    }
    // Audible tails are not hard-cut at a fixed duration. Only a quiet
    // graph becomes DSP-idle. An early Play leaves this drain immediately.
    if(this.parkQuietFrames>=Math.ceil(sampleRate*parkQuietSeconds))this.parkDraining=false;
    return true;
  }

  sequenceBoundary(active,offset){
    this.sequenceState=active?2:3;
    this.port.postMessage({type:active?'sequenceStarted':'sequenceStopped',
      ordinal:this.sequenceOrdinal+offset,frame:currentFrame+offset});
  }

  sequenceMark(outputs,from,to){
    if(!this.sequenceEnabled)return true;
    const [lo,hi]=outputs[1]??[];
    if(!lo||!hi||to>lo.length||to>hi.length||this.sequenceOrdinal+to>4294967296)return false;
    const sign=this.sequenceState===2?-1:1;
    for(let i=from;i<to;i++){
      const n=this.sequenceOrdinal+i;
      lo[i]=(n%65536+1)/65536;hi[i]=sign*(Math.floor(n/65536)+1)/65536;
    }
    return true;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length !== 2) return true;
    const left = out[0], right = out[1];
    if (this.failed||this.disposed) { left.fill(0); right.fill(0); return false; }
    // Initial standby and settled post-Stop standby are DSP-idle. A stopped
    // graph with an audible release keeps rendering until its tail is quiet.
    if(this.parked&&this.transportHead===this.transportTail){
      if(!this.renderParked(left,right)){
        this.error('Stopped Studio tail render failed');left.fill(0);right.fill(0);return false;
      }
      if(!this.sequenceMark(outputs,0,left.length)){this.error('Invalid Studio capture sideband');return false;}
      this.sequenceOrdinal+=left.length;
      this.renderedEnd=currentFrame+left.length;return true;
    }
    if(this.parked&&this.monitor)this.monitor.previousEnd=null;
    this.parked=false;this.parkDraining=false;
    const startTime = this.monitor?.clock();
    const length = this.renderFrames ? Math.min(left.length, this.remaining) : left.length;
    if(this.sequenceState===1&&this.sequenceImmediate)this.sequenceBoundary(true,0);
    for (let start = 0; start < length;) {
      const frame = currentFrame + start;
      let alignedId=null;
      while (this.transportHead !== this.transportTail && this.transportQueue[this.transportHead].frame <= frame) {
        const {message: command,bank} = this.transportQueue[this.transportHead];
        this.transportQueue[this.transportHead] = undefined;
        this.transportHead = (this.transportHead + 1) % this.transportQueue.length;
        if(command.type==='retire'){
          this.retiredSamples=0;this.head=this.tail;this.mixerHead=this.mixerTail;
          this.pageEpoch=-1;this.pageJobs.length=0;
          this.port.postMessage({type:'retiredAt',frame});
          continue;
        }
        const previousCycle=command.useCurrentBeat?this.engine.cycleAt():0;
        if (!this.applyTransport(command)) { this.error('Invalid transport'); break; }
        if(this.sequenceState===1&&command.playing&&command.confirmQueue)this.sequenceBoundary(true,start);
        if((this.sequenceState===1||this.sequenceState===2)&&!command.playing&&command.id===0)this.sequenceBoundary(false,start);
        if (bank>=0) {
          if (!this.engine.selectPageBank(bank)) { this.error('Invalid freeze bank'); break; }
          this.pageBank=bank;this.pageEpoch=command.pageEpoch;this.lastPage=-1;this.stagedSeek=null;
        }
        if(command.confirmQueue&&command.playing&&Number.isSafeInteger(command.id)&&command.id>0){
          this.firstPcmId=command.id;alignedId=command.id;
        }
        else if(!command.playing)this.firstPcmId=null;
        if (command.id !== undefined) this.port.postMessage({type:'transportApplied', id:command.id,
          frame, beat:this.engine.beatAt(), cycle:command.useCurrentBeat?previousCycle:this.engine.cycleAt(), playing:this.engine.playing()});
      }
      while (!this.failed && this.mixerHead !== this.mixerTail && this.mixerQueue[this.mixerHead].frame <= frame) {
        const {change,isParameter,id} = this.mixerQueue[this.mixerHead];
        this.mixerQueue[this.mixerHead] = undefined;
        this.mixerHead = (this.mixerHead + 1) % this.mixerQueue.length;
        if (!(isParameter?this.engine.applyParameter(change):this.engine.applyMixer(change))) {
          this.error('Invalid Studio automation state');break;
        }
        if(!isParameter){this.lastMixerFrame=frame;this.lastMixerId=id??-1;}
        if (id !== undefined) this.port.postMessage({type:isParameter?'parameterApplied':'mixerApplied',id,frame});
      }
      if (this.failed) break;
      if(alignedId!==null)this.monitor?.beginAligned(frame,alignedId,this.lastMixerFrame,this.lastMixerId);
      let count = Math.min(256, length - start);
      if (this.transportHead !== this.transportTail) count = Math.min(count, this.transportQueue[this.transportHead].frame - frame);
      if (this.mixerHead !== this.mixerTail) count = Math.min(count,this.mixerQueue[this.mixerHead].frame-frame);
      const ok=this.retiredSamples===null?this.render(left,right,start,count,frame):
        this.engine.renderOutgoing(left,right,start,count,this.retiredSamples,this.monitor);
      if(this.retiredSamples!==null)this.retiredSamples=Math.min(this.retiredSamples+count,Math.floor(sampleRate*3));
      if (!ok) {
        this.error(this.engine.pageMissed()?'Frozen stem prefetch underrun':'Studio render or MIDI failed');
        break;
      }
      if(this.firstPcmId!==null){
        // First actual rendered stereo sample above -100 dBFS, not a clock ACK.
        for(let i=start;i<start+count;i++){
          if(Math.max(Math.abs(left[i]),Math.abs(right[i]))>1e-5){
            this.port.postMessage({type:'firstPlaybackPCM',id:this.firstPcmId,frame:currentFrame+i,epochMs:Date.now()});
            this.firstPcmId=null;break;
          }
        }
      }
      if(!this.sequenceMark(outputs,start,start+count)){this.error('Invalid Studio capture sideband');break;}
      start += count;
    }
    this.sequenceOrdinal+=length;
    if (this.failed) { left.fill(0); right.fill(0); return false; }
    this.renderedEnd = currentFrame + length;
    this.monitor?.finish(startTime, left.length, currentFrame);
    if (this.pageEpoch >= 0) {
      const frame = this.engine.pageBeat();
      const page = frame >> 14;
      if (page !== this.lastPage) {
        this.lastPage = page;
        this.port.postMessage({type:'pagePosition', frame, pageEpoch:this.pageEpoch});
      }
    }
    if (this.renderFrames) {
      this.remaining -= length;
      if (!this.remaining) {
        left.fill(0, length); right.fill(0, length);
        this.port.postMessage({type:'rendered', frames:this.renderFrames});
        return false;
      }
    }
    return true;
  }
}
registerProcessor('sy1-shared-studio-experimental', SharedStudioProcessor);
