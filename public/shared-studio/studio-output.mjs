// Final stereo output only. Frozen stems and offline DSP reference buffers stay
// linear so that many quiet stems can still cancel or sum naturally when mixed.
const knee = 0.98;
const ceiling = 0.99999;
function protect(sample) {
  const magnitude = Math.abs(sample);
  return magnitude <= knee ? sample : Math.sign(sample) * (knee + (ceiling - knee) * Math.tanh((magnitude - knee) / (ceiling - knee)));
}

export class StudioOutputMonitor {
  constructor(rate, profileMixer=false) {
    this.rate = rate;
    // Opt-in diagnostic only. Allocate bounded storage once, never per block.
    this.alignedLeft=profileMixer?new Float32Array(8192):null;
    this.alignedRight=profileMixer?new Float32Array(8192):null;
    this.alignedFrame=-1;this.alignedCount=0;this.alignedId=-1;
    this.alignedMixerFrame=-1;this.alignedMixerId=-1;this.alignedGap=false;this.alignedSent=false;
    this.prePeak = 0;
    this.outputPeak = 0;
    this.overFrames = 0;
    this.quantum = 0;
    this.elapsed = 0;
    this.frames = 0;
    this.load = null;
    this.previousEnd = null;
    this.windowStartFrame = null;
    this.outputPeakFrame = null;
    this.frameGaps = 0;
    this.firstGapExpected = null;
    this.firstGapActual = null;
    this.firstGapTime = null;
    this.clock = typeof globalThis.performance?.now === 'function'
      ? () => globalThis.performance.now() : Date.now;
  }

  beginAligned(frame,id,mixerFrame,mixerId) {
    if(!this.alignedLeft)return;
    this.alignedFrame=frame;this.alignedCount=0;this.alignedId=id;
    this.alignedMixerFrame=mixerFrame;this.alignedMixerId=mixerId;
    this.alignedGap=false;this.alignedSent=false;
  }

  copy(sourceL, sourceR, left, right, start, count) {
    let peak = this.prePeak, post = this.outputPeak, over = 0;
    for (let i = 0; i < count; i++) {
      const l = sourceL[i], r = sourceR[i];
      const magnitude = Math.max(Math.abs(l), Math.abs(r));
      if (!Number.isFinite(magnitude)) return false;
      peak = Math.max(peak, magnitude);
      if (magnitude > 1) over++;
      if (magnitude > knee) {
        left[start + i] = protect(l);
        right[start + i] = protect(r);
      } else {
        left[start + i] = l;
        right[start + i] = r;
      }
      const outputMagnitude = Math.max(Math.abs(left[start + i]), Math.abs(right[start + i]));
      if (outputMagnitude > post) {
        post = outputMagnitude;
        if (typeof currentFrame === 'number') this.outputPeakFrame = currentFrame + start + i;
      }
    }
    // Copy the post-protection PCM against the actual transport frame, not
    // wall time, first nonzero sample, or the main-thread polling window.
    if(this.alignedLeft&&this.alignedFrame>=0&&this.alignedCount<this.alignedLeft.length&&typeof currentFrame==='number'){
      const at=currentFrame+start-this.alignedFrame;
      const from=Math.max(0,-at),to=Math.min(count,this.alignedLeft.length-at);
      if(to>from){
        if(at+from!==this.alignedCount)this.alignedGap=true;
        for(let i=from;i<to;i++){
          this.alignedLeft[at+i]=left[start+i];
          this.alignedRight[at+i]=right[start+i];
        }
        this.alignedCount=Math.max(this.alignedCount,at+to);
      }
    }
    this.prePeak = peak;
    this.outputPeak = post;
    this.overFrames += over;
    return true;
  }

  finish(startMs, frames, firstFrame) {
    if (this.previousEnd !== null && firstFrame !== this.previousEnd) {
      if (!this.frameGaps) {
        this.firstGapExpected = this.previousEnd;
        this.firstGapActual = firstFrame;
        this.firstGapTime = Date.now();
      }
      this.frameGaps++;
    }
    this.windowStartFrame ??= firstFrame;
    this.previousEnd = firstFrame + frames;
    this.quantum = frames;
    const elapsed = this.clock() - startMs;
    // Wall clocks may be coarsened or adjusted by the OS. Discard discontinuities.
    if (elapsed < 0) { this.elapsed = this.frames = 0; this.load = null; return; }
    this.elapsed += elapsed;
    this.frames += frames;
    if (this.frames >= this.rate) {
      this.load = 100 * this.elapsed * this.rate / (1000 * this.frames);
      this.frames = this.elapsed = 0;
    }
  }

  snapshot() {
    const data = {type:'diagnostics', prePeak:this.prePeak, outputPeak:this.outputPeak,
      overFrames:this.overFrames, renderLoad:this.load, quantum:this.quantum, frameGaps:this.frameGaps,
      outputPeakFrame:this.outputPeakFrame,windowStartFrame:this.windowStartFrame,windowEndFrame:this.windowStartFrame===null?null:this.previousEnd,
      firstGapExpected:this.firstGapExpected, firstGapActual:this.firstGapActual, firstGapTime:this.firstGapTime};
    if(this.alignedLeft&&!this.alignedSent&&this.alignedCount===this.alignedLeft.length){
      // Snapshot runs on the control-message path, not in the render loop.
      data.aligned={id:this.alignedId,frame:this.alignedFrame,rate:this.rate,
        mixerFrame:this.alignedMixerFrame,mixerId:this.alignedMixerId,gap:this.alignedGap,
        left:this.alignedLeft.slice(),right:this.alignedRight.slice()};
      this.alignedSent=true;
    }
    this.prePeak = this.outputPeak = 0;
    this.windowStartFrame = null;
    this.outputPeakFrame = null;
    return data;
  }
}
