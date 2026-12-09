class SY1Recorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.on = true; this.n = 0; this.first = true;
    this.nextFrame = null; this.chunkFrame = 0; this.stopFrame = null;
    this.previousTime = null;
    this.scheduled = options?.processorOptions?.scheduled === true;
    this.readySent = false; this.startFrame = null;
    this.sequence = options?.processorOptions?.sequence === true;
    this.sequenceNext = null; this.sequenceRawEnd = null; this.sequenceClockGaps = 0;
    this.pooled = options?.processorOptions?.pooled === true;
    // External devices can change render timing while their graph is opening.
    // Establish a continuous input clock BEFORE declaring the take started.
    this.external = options?.processorOptions?.external === true;
    this.warmFrames = 0;
    this.warmNext = null;
    this.warmGaps = 0;
    this.pool = this.pooled ? Array.from({length: 8}, () => [new Float32Array(8192), new Float32Array(8192)]) : [];
    this.l = new Float32Array(8192); this.r = new Float32Array(8192);
    this.port.onmessage = (e) => {
      if (e.data === "stop") {
        this.flush(true);this.on=false;
        this.port.postMessage(this.sequence?{error:"Sequence capture cancelled without renderer stop receipt"}:{done:true});
      }
      else if (this.on && e.data?.type === "startAt") {
        const frame = e.data.frame;
        if (!this.scheduled || this.startFrame !== null || !Number.isSafeInteger(frame) || frame < 0) {
          this.on = false; this.port.postMessage({error:"Invalid WAV start frame"});
        } else this.startFrame = frame;
      }
      else if (this.on && e.data?.type === "stopAt") {
        const frame = e.data.frame;
        if (!Number.isSafeInteger(frame) || frame < 0) {
          this.on = false; this.port.postMessage({error:"Invalid WAV stop frame"});
        } else if (this.nextFrame !== null && frame <= this.nextFrame) {
          this.flush(true); this.on = false; this.port.postMessage({done:true});
        } else this.stopFrame = frame;
      }
      else if(this.pooled && this.on && e.data?.type === "buffer" &&
          e.data.left?.length === 8192 && e.data.right?.length === 8192 && this.pool.length < 8)
        this.pool.push([e.data.left,e.data.right]);
    };
  }
  flush(final = false) {
    if (!this.n) return;
    if(this.pooled){
      const l=this.l, r=this.r, count=this.n;
      this.n=0;
      this.port.postMessage({l,r,count,frame:this.chunkFrame,pooled:true},[l.buffer,r.buffer]);
      if(final)return;
      const next=this.pool.pop();
      if(!next){
        this.on=false;
        this.port.postMessage({error:"Live WAV capture buffer exhausted; recording stopped safely"});
        return;
      }
      this.l=next[0];this.r=next[1];
    }else{
      const l = this.l.slice(0, this.n), r = this.r.slice(0, this.n);
      this.port.postMessage({ l, r, frame:this.chunkFrame }, [l.buffer, r.buffer]);
      this.n = 0;
    }
  }
  processSequence(inputs,outputs) {
    if(!this.on)return false;
    const [L,R]=inputs[0]??[],[lo,hi]=inputs[1]??[];
    const n=outputs?.[0]?.[0]?.length??0;
    const raw=typeof currentFrame==="number"?currentFrame:Math.round(currentTime*sampleRate);
    const fail=(error)=>{
      this.flush(true);this.on=false;
      this.port.postMessage({error,sequence:true,clockGaps:this.sequenceClockGaps});return false;
    };
    if(!this.readySent&&(!lo||!hi||!lo[0]||!hi[0]))return true;
    if(!n||!L||!R||!lo||!hi||L.length!==n||R.length!==n||lo.length!==n||hi.length!==n)
      return fail("Missing or malformed Studio sequence input");
    if(this.sequenceRawEnd!==null&&raw!==this.sequenceRawEnd)this.sequenceClockGaps++;
    this.sequenceRawEnd=raw+n;
    for(let i=0;i<n;i++){
      const low=lo[i]*65536-1,high=Math.abs(hi[i])*65536-1;
      if(!Number.isInteger(low)||!Number.isInteger(high)||low<0||high<0||low>=65536||high>=65536)
        return fail("Invalid Studio sample identity");
      const frame=high*65536+low,active=hi[i]<0;
      if(this.sequenceNext!==null&&frame!==this.sequenceNext)
        return fail("Studio sample sequence discontinuity; recording stopped safely");
      this.sequenceNext=frame+1;
      if(!this.readySent){
        if(active)return fail("Studio capture began before receiver readiness");
        this.readySent=true;this.port.postMessage({ready:true});
      }
      if(!active){
        if(!this.first){
          this.flush(true);this.on=false;
          this.port.postMessage({done:true,endOrdinal:frame,clockGaps:this.sequenceClockGaps});return false;
        }
        continue;
      }
      if(!Number.isFinite(L[i])||!Number.isFinite(R[i]))return fail("Non-finite Studio capture PCM");
      if(this.first){this.first=false;this.port.postMessage({start:frame/sampleRate,frame,sequence:true});}
      if(!this.n)this.chunkFrame=frame;
      this.l[this.n]=L[i];this.r[this.n]=R[i];this.n++;
      if(this.n===this.l.length){this.flush();if(!this.on)return false;}
    }
    if(this.n>=8064)this.flush();
    return this.on;
  }
  process(inputs, outputs) {
    if(this.sequence)return this.processSequence(inputs,outputs);
    if (!this.on) return false;
    const inp = inputs[0];
    const L = inp && inp[0], R = inp && (inp[1] || inp[0]);
    const len = outputs?.[0]?.[0]?.length ?? L?.length ?? 128;
    const frame = typeof currentFrame === "number" ? currentFrame : Math.round(currentTime * sampleRate);
    // The shared renderer owns the take boundary. Before it is scheduled,
    // readiness is a callback receipt, not PCM capture. Count-in and graph
    // startup quanta are outside the take; never splice a gap inside a take.
    let offset = 0;
    if (this.scheduled && this.first) {
      if (!this.readySent) { this.readySent = true; this.port.postMessage({ready:true}); }
      if (this.startFrame === null || frame + len <= this.startFrame) {
        if (this.stopFrame !== null && frame + len >= this.stopFrame) {
          this.on = false; this.port.postMessage({done:true}); return false;
        }
        return true;
      }
      if (frame > this.startFrame) {
        this.on = false;
        this.port.postMessage({error:"WAV recorder missed scheduled start frame",expectedFrame:this.startFrame,actualFrame:frame,quantum:len});
        return false;
      }
      offset = this.startFrame - frame;
    }
    if (this.external && this.first) {
      if (!L || !R || L.length !== len || R.length !== len || !len) {
        this.warmFrames = 0; this.warmNext = null; return true;
      }
      if (this.warmNext !== null && frame !== this.warmNext) {
        this.warmFrames = 0; this.warmGaps++;
      }
      this.warmNext = frame + len;
      // 4096 contiguous input frames, not a wall-clock timeout or padded PCM.
      if (this.warmFrames < 4096) { this.warmFrames += len; return true; }
    }
    if (this.external && (!L || !R || !len)) {
      this.flush(true); this.on = false;
      this.port.postMessage({error:"External WAV input disappeared",expectedFrame:this.nextFrame,actualFrame:frame,quantum:len});
      return false;
    }
    if (this.nextFrame !== null && frame !== this.nextFrame) {
      this.flush(true); this.on = false;
      this.port.postMessage({error:"Live WAV capture frame discontinuity; recording stopped safely",expectedFrame:this.nextFrame,actualFrame:frame,quantum:len,previousTime:this.previousTime,actualTime:currentTime});
      return false;
    }
    if ((L && L.length !== len) || (R && R.length !== len)) {
      this.flush(true); this.on = false;
      this.port.postMessage({error:"Live WAV capture quantum mismatch",quantum:len,left:L?.length,right:R?.length});
      return false;
    }
    const captureLen = this.stopFrame === null ? len : Math.max(0, Math.min(len, this.stopFrame - frame));
    const reachedStop = this.stopFrame !== null && frame + captureLen >= this.stopFrame;
    if (captureLen <= offset && this.scheduled) {
      if (reachedStop) { this.on = false; this.port.postMessage({done:true}); return false; }
      return true;
    }
    this.nextFrame = frame + captureLen; this.previousTime = currentTime;
    if (this.first) { this.first = false; this.port.postMessage({ start: (frame+offset)/sampleRate, frame:frame+offset, warmGaps:this.warmGaps }); }
    for (let i = offset; i < captureLen; i++) {
      if (!this.n) this.chunkFrame = frame + i;
      this.l[this.n] = L ? L[i] : 0; this.r[this.n] = R ? R[i] : 0; this.n++;
      if (this.n === this.l.length) { this.flush(reachedStop && i === captureLen - 1); if (!this.on) return false; }
    }
    if (reachedStop) { this.flush(true); this.on = false; this.port.postMessage({done:true}); return false; }
    if (this.n >= 8064) this.flush();
    return this.on;
  }
}
registerProcessor("sy1-recorder", SY1Recorder);
