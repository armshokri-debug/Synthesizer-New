import { StudioOutputMonitor } from './studio-output.mjs';
import { createStudioWasm } from './studio-wasm.mjs';

const queueSize = 1024;
const midiStatus = new Set([128, 144, 176, 224]);
const midiByte = value => Number.isInteger(value) && value >= 0 && value <= 127;

class SharedStudioProcessor extends AudioWorkletProcessor {
  constructor({processorOptions: options}) {
    super();
    const setup = options.profileStartup ? [] : null;
    const mark = setup ? label=>setup.push({label,epochMs:Date.now(),frame:currentFrame}) : undefined;
    mark?.('constructor');
    this.engine = createStudioWasm(options.module, sampleRate, options.project, mark, options.tables, options.liveBudget);
    this.monitor = options.monitor ? new StudioOutputMonitor(sampleRate) : null;
    this.renderFrames = options.renderFrames ?? 0;
    this.remaining = this.renderFrames;
    this.frames = new Float64Array(queueSize);
    this.ids = new Float64Array(queueSize).fill(-1);
    this.beats = new Float64Array(queueSize);
    this.cycles = new Float64Array(queueSize);
    this.midi = new Uint8Array(queueSize * 4);
    this.targets = new Int16Array(queueSize);
    this.head = this.tail = 0;
    this.renderedEnd = null;
    this.transportQueue = new Array(64);
    this.transportHead = this.transportTail = 0;
    this.panic = this.failed = false;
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
    for (const batch of pages) if (!this.engine.publishPages(batch)) return false;
    this.pageEpoch = epoch;
    this.lastPage = -1;
    return true;
  }

  applyTransport({beat, bpm, playing, loop = false, loopStart = 0, loopEnd = 0, endBeat = 2049,
    freezePages, pageEpoch, useCurrentBeat = false}) {
    if (useCurrentBeat) beat = this.engine.beatAt();
    if (freezePages && !this.publishInitialPages(freezePages,pageEpoch)) return false;
    return typeof playing === 'boolean' && typeof loop === 'boolean' &&
      this.engine.transport(beat, bpm, playing, loop, loopStart, loopEnd, endBeat);
  }

  error(reason) {
    this.failed = true;
    this.port.postMessage({type:'error', reason});
  }

  receive(message) {
    if (this.failed) return;
    if (message?.type === 'clock') {
      this.port.postMessage({type:'clock', frame:this.renderedEnd??currentFrame, beat:this.engine.beatAt(),
        playing:this.engine.playing(), cycle:this.engine.cycleAt()});
    } else if (message?.type === 'diagnostics') {
      if (this.monitor) this.port.postMessage(this.monitor.snapshot());
    } else if (message?.type === 'freezePage') {
      if (message.pageEpoch === this.pageEpoch && !this.engine.publishPages(message))
        this.error('Invalid freeze prefetch page');
    } else if (message?.type === 'transport') {
      const frame = message.frame ?? currentFrame;
      const next = (this.transportTail + 1) % this.transportQueue.length;
      const previous = this.transportQueue[(this.transportTail + this.transportQueue.length - 1) % this.transportQueue.length];
      if (!Number.isSafeInteger(frame) || frame < currentFrame || next === this.transportHead ||
          (this.transportHead !== this.transportTail && frame < previous.frame)) {
        if (message.confirmQueue) {
          this.port.postMessage({type:'transportQueued', frame, accepted:false});
          return;
        }
        this.error('Late, out-of-order or overflowing transport command');
        return;
      }
      this.transportQueue[this.transportTail] = {message, frame};
      this.transportTail = next;
      if (message.confirmQueue) this.port.postMessage({type:'transportQueued', frame, accepted:true});
    } else if (message?.type === 'panic') {
      this.head = this.tail;
      this.panic = true;
    } else if (message?.type === 'mixer') {
      if (!this.engine.mixer(message.payload)) this.error('Invalid mixer');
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
    for (let i = startEvent; i !== this.head; i = (i + 1) % queueSize) {
      if (this.ids[i] >= 0) this.port.postMessage({type:'midiApplied', id:this.ids[i],
        frame:this.frames[i], beat:this.beats[i], cycle:this.cycles[i]});
    }
    return true;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length !== 2) return true;
    const left = out[0], right = out[1];
    if (this.failed) { left.fill(0); right.fill(0); return false; }
    const startTime = this.monitor?.clock();
    const length = this.renderFrames ? Math.min(left.length, this.remaining) : left.length;
    for (let start = 0; start < length;) {
      const frame = currentFrame + start;
      while (this.transportHead !== this.transportTail && this.transportQueue[this.transportHead].frame <= frame) {
        const {message: command} = this.transportQueue[this.transportHead];
        this.transportHead = (this.transportHead + 1) % this.transportQueue.length;
        if (!this.applyTransport(command)) { this.error('Invalid transport'); break; }
        if (command.id !== undefined) this.port.postMessage({type:'transportApplied', id:command.id,
          frame, beat:this.engine.beatAt(), cycle:this.engine.cycleAt(), playing:this.engine.playing()});
      }
      if (this.failed) break;
      let count = Math.min(256, length - start);
      if (this.transportHead !== this.transportTail) count = Math.min(count, this.transportQueue[this.transportHead].frame - frame);
      if (!this.render(left, right, start, count, frame)) {
        this.error(this.engine.pageMissed()?'Frozen stem prefetch underrun':'Studio render or MIDI failed');
        break;
      }
      start += count;
    }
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
