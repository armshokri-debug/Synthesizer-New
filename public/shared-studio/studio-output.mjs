// Final stereo output only. Frozen stems and offline DSP reference buffers stay
// linear so that many quiet stems can still cancel or sum naturally when mixed.
const knee = 0.98;
const ceiling = 0.99999;
function protect(sample) {
  const magnitude = Math.abs(sample);
  return magnitude <= knee ? sample : Math.sign(sample) * (knee + (ceiling - knee) * Math.tanh((magnitude - knee) / (ceiling - knee)));
}

export class StudioOutputMonitor {
  constructor(rate) {
    this.rate = rate;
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
    this.prePeak = this.outputPeak = 0;
    this.windowStartFrame = null;
    this.outputPeakFrame = null;
    return data;
  }
}
