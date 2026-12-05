// Deterministic Web Audio graph for the golden-PCM drum runner.
//
// The drum engines build their sound from Web Audio nodes (see
// src/engine/drums.ts and src/engine/drum-models.ts), so a golden-PCM run
// needs a graph to build into. This is that graph: the subset the drum
// engines use, with their envelopes and oscillator sweeps evaluated per
// sample, rendered block by block without a browser.
//
// It is a model, not a browser. Its samples are this repository's own
// reading of the graph, so a run through it proves that the graph and its
// parameters are unchanged between two revisions — not that Chrome renders
// bit-identical samples. A browser measurement belongs to a browser gate.
//
// Every node is deterministic: no random values, no clock but the frame
// being rendered, and compressed dynamics measured by a fixed formula, so
// the same scene renders to the same numbers on every run.

const BLOCK = 128;

export interface Capture {
  left: Float32Array;
  right: Float32Array;
}

type NodeKind = "gain" | "biquad" | "shaper" | "compressor" | "oscillator" | "buffer" | "panner" | "sink";

interface ParamEvent {
  time: number;
  type: number; // 0 setValueAtTime, 1 linearRamp, 2 exponentialRamp, 3 setTarget
  value: number;
  constant: number;
}

interface ParamAnchor {
  time: number;
  value: number;
  ramp: number; // 0 hold, 1 linear ramp end, 2 exponential ramp end
  target: { from: number; to: number; constant: number } | null;
}

/**
 * An AudioParam: its value curve, evaluated at any time. The drum scene is
 * scheduled once and then rendered, so the curve is computed on first use and
 * rebuilt only when an event is added or cancelled.
 */
class Param {
  private baseValue: number;
  private events: ParamEvent[] = [];
  private anchors: ParamAnchor[] | null = null;

  // Web Audio starts a parameter at its own default, not at zero: a gain is 1,
  // a frequency 350 Hz. Starting at zero would silence every gain the engines
  // leave alone, and the run would compare silence with silence.
  constructor(value: number) {
    this.baseValue = value;
  }

  get value(): number {
    return this.baseValue;
  }
  set value(value: number) {
    this.baseValue = Number(value);
    this.anchors = null;
  }

  setValueAtTime(value: number, time: number): this { return this.add(0, value, time, 0); }
  linearRampToValueAtTime(value: number, time: number): this { return this.add(1, value, time, 0); }
  exponentialRampToValueAtTime(value: number, time: number): this { return this.add(2, Math.max(1e-9, value), time, 0); }
  setTargetAtTime(value: number, time: number, constant: number): this { return this.add(3, value, time, constant); }
  cancelScheduledValues(time: number): this {
    this.events = this.events.filter((event) => event.time < time);
    this.anchors = null;
    return this;
  }

  /** The curve's value at `time` (seconds), following the Web Audio rules for each event kind. */
  at(time: number): number {
    const anchors = this.curve();
    let index = -1;
    for (let i = 0; i < anchors.length; i++) {
      if (anchors[i].time <= time) index = i;
      else break;
    }
    const anchor = anchors[index];
    const next = anchors[index + 1];
    if (next && next.ramp !== 0 && next.time > anchor.time) {
      const fraction = (time - anchor.time) / (next.time - anchor.time);
      if (next.ramp === 1) return anchor.value + (next.value - anchor.value) * fraction;
      return anchor.value * Math.pow(next.value / (anchor.value || 1e-9), fraction);
    }
    if (anchor.target) {
      const { from, to, constant } = anchor.target;
      return to + (from - to) * Math.exp(-Math.max(0, time - anchor.time) / constant);
    }
    return anchor.value;
  }

  private add(type: number, value: number, time: number, constant: number): this {
    if (!Number.isFinite(value) || !Number.isFinite(time)) return this;
    const event: ParamEvent = { type, value: Number(value), time: Math.max(0, Number(time)), constant: Math.max(1e-4, constant) };
    let index = this.events.length;
    while (index > 0 && this.events[index - 1].time > event.time) index--;
    this.events.splice(index, 0, event);
    this.anchors = null;
    return this;
  }

  private curve(): ParamAnchor[] {
    if (this.anchors) return this.anchors;
    const anchors: ParamAnchor[] = [{ time: 0, value: this.baseValue, ramp: 0, target: null }];
    let value = this.baseValue;
    for (const event of this.events) {
      const previous = value;
      if (event.type === 0 || event.type === 1 || event.type === 2) value = event.value;
      const anchor: ParamAnchor = {
        time: event.time,
        value: event.type === 3 ? previous : value,
        ramp: event.type === 1 ? 1 : event.type === 2 ? 2 : 0,
        target: null
      };
      if (event.type === 3) anchor.target = { from: previous, to: event.value, constant: event.constant };
      anchors.push(anchor);
    }
    this.anchors = anchors;
    return anchors;
  }
}

/** An AudioBuffer: one mono table of samples (the drum voices read channel 0). */
export class AudioBufferData {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  private readonly channels: Float32Array[];

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = Math.max(1, channels);
    this.length = Math.max(1, Math.floor(length));
    this.sampleRate = sampleRate;
    this.duration = this.length / sampleRate;
    this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length));
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel] || this.channels[0];
  }
}

function waveform(type: string, phase: number): number {
  if (type === "square") return phase < 0.5 ? 1 : -1;
  if (type === "sawtooth") return 2 * phase - 1;
  if (type === "triangle") return 1 - 4 * Math.abs(phase - 0.5);
  return Math.sin(2 * Math.PI * phase);
}

class GraphNode {
  // graph
  readonly inputs: GraphNode[] = [];
  readonly outputs = new Set<GraphNode>();
  // scheduling and shape
  startTime = 0;
  stopTime = Infinity;
  startOffset = 0;
  loop = false;
  buffer: AudioBufferData | null = null;
  type = "sine";
  curve: Float32Array | null = null;
  oversample = "none";
  // filter state (per channel, direct form I)
  private coefficients = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  private filterDirty = true;
  private readonly x1 = [0, 0];
  private readonly x2 = [0, 0];
  private readonly y1 = [0, 0];
  private readonly y2 = [0, 0];
  // oscillator phase and buffer read position
  private phase = 0;
  // compressor reduction (dB) and capture target
  private reduction = 0;
  captureLeft: Float32Array | null = null;
  captureRight: Float32Array | null = null;
  // scratch buffers, one block each
  private readonly inputLeft = new Float32Array(BLOCK);
  private readonly inputRight = new Float32Array(BLOCK);
  private readonly outputLeft = new Float32Array(BLOCK);
  private readonly outputRight = new Float32Array(BLOCK);
  private readonly params = new Map<string, Param>();

  constructor(readonly renderer: OfflineRenderer, readonly id: number, readonly kind: NodeKind) {}

  // --- AudioParam fields, named as the Web Audio properties the engines set ---
  get gain(): Param { return this.param("gain"); }
  get frequency(): Param { return this.param("frequency"); }
  get detune(): Param { return this.param("detune"); }
  get Q(): Param { return this.param("Q"); }
  get pan(): Param { return this.param("pan"); }
  get playbackRate(): Param { return this.param("playbackRate"); }
  get threshold(): Param { return this.param("threshold"); }
  get knee(): Param { return this.param("knee"); }
  get ratio(): Param { return this.param("ratio"); }
  get attack(): Param { return this.param("attack"); }
  get release(): Param { return this.param("release"); }

  param(name: string): Param {
    let value = this.params.get(name);
    if (!value) {
      value = new Param(this.defaultValue(name));
      this.params.set(name, value);
    }
    return value;
  }

  /** The parameter's Web Audio default, which differs by node and by name. */
  private defaultValue(name: string): number {
    if (name === "gain") return this.kind === "biquad" ? 0 : 1;
    if (name === "frequency") return this.kind === "oscillator" ? 440 : 350;
    if (name === "Q") return 1;
    if (name === "playbackRate") return 1;
    if (name === "threshold") return -24;
    if (name === "knee") return 30;
    if (name === "ratio") return 12;
    if (name === "attack") return 0.003;
    if (name === "release") return 0.25;
    return 0;
  }

  connect(destination: GraphNode): GraphNode {
    if (!(destination instanceof GraphNode)) throw new Error("connect() needs a node of this graph");
    if (!this.outputs.has(destination)) {
      this.outputs.add(destination);
      destination.inputs.push(this);
      this.renderer.graphChanged();
    }
    return destination;
  }

  disconnect(): void {
    for (const destination of this.outputs) {
      const index = destination.inputs.indexOf(this);
      if (index >= 0) destination.inputs.splice(index, 1);
    }
    this.outputs.clear();
    this.renderer.graphChanged();
  }

  start(when?: number, offset?: number): void {
    this.startTime = Math.max(0, Number(when) || 0);
    this.startOffset = Math.max(0, Number(offset) || 0);
  }
  stop(when?: number): void {
    this.stopTime = Math.max(this.startTime, Number(when) || 0);
  }

  render(): void {
    const inputLeft = this.inputLeft;
    const inputRight = this.inputRight;
    const outputLeft = this.outputLeft;
    const outputRight = this.outputRight;
    inputLeft.fill(0);
    inputRight.fill(0);
    for (const source of this.inputs) {
      for (let i = 0; i < BLOCK; i++) {
        inputLeft[i] += source.outputLeft[i];
        inputRight[i] += source.outputRight[i];
      }
    }
    const rate = this.renderer.sampleRate;
    const time = (index: number) => (this.renderer.blockStart + index) / rate;
    switch (this.kind) {
      case "gain": {
        const gain = this.gain;
        for (let i = 0; i < BLOCK; i++) {
          const value = gain.at(time(i));
          outputLeft[i] = inputLeft[i] * value;
          outputRight[i] = inputRight[i] * value;
        }
        break;
      }
      case "biquad": {
        this.updateFilter();
        const { b0, b1, b2, a1, a2 } = this.coefficients;
        for (let channel = 0; channel < 2; channel++) {
          const input = channel === 0 ? inputLeft : inputRight;
          const output = channel === 0 ? outputLeft : outputRight;
          let x1 = this.x1[channel];
          let x2 = this.x2[channel];
          let y1 = this.y1[channel];
          let y2 = this.y2[channel];
          for (let i = 0; i < BLOCK; i++) {
            const x = input[i];
            const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1; x1 = x; y2 = y1; y1 = y;
            output[i] = y;
          }
          this.x1[channel] = x1;
          this.x2[channel] = x2;
          this.y1[channel] = y1;
          this.y2[channel] = y2;
        }
        break;
      }
      case "shaper": {
        const curve = this.curve;
        if (!curve || curve.length < 2) {
          outputLeft.set(inputLeft);
          outputRight.set(inputRight);
          break;
        }
        const last = curve.length - 1;
        for (const [input, output] of [[inputLeft, outputLeft], [inputRight, outputRight]] as const) {
          for (let i = 0; i < BLOCK; i++) {
            const x = Math.max(-1, Math.min(1, input[i]));
            const position = ((x + 1) / 2) * last;
            const index = Math.floor(position);
            const fraction = position - index;
            const next = Math.min(last, index + 1);
            output[i] = curve[index] * (1 - fraction) + curve[next] * fraction;
          }
        }
        break;
      }
      case "compressor": {
        const thresholdValue = this.threshold.value;
        const knee = Math.max(0, this.knee.value);
        const ratio = Math.max(1, this.ratio.value);
        const attack = Math.max(1e-4, this.attack.value);
        const release = Math.max(1e-4, this.release.value);
        const slope = 1 - 1 / ratio;
        const attackCoefficient = 1 - Math.exp(-1 / (rate * attack));
        const releaseCoefficient = 1 - Math.exp(-1 / (rate * release));
        for (let i = 0; i < BLOCK; i++) {
          const level = Math.max(Math.abs(inputLeft[i]), Math.abs(inputRight[i]));
          const over = 20 * Math.log10(Math.max(1e-9, level)) - thresholdValue;
          let target = 0;
          if (knee > 0 && over > -knee / 2 && over < knee / 2) {
            const x = over + knee / 2;
            target = (-slope * x * x) / (2 * knee);
          } else if (over >= knee / 2) {
            target = -slope * over;
          }
          const coefficient = target < this.reduction ? attackCoefficient : releaseCoefficient;
          this.reduction += (target - this.reduction) * coefficient;
          const gain = Math.pow(10, this.reduction / 20);
          outputLeft[i] = inputLeft[i] * gain;
          outputRight[i] = inputRight[i] * gain;
        }
        break;
      }
      case "oscillator": {
        const frequency = this.frequency;
        for (let i = 0; i < BLOCK; i++) {
          const t = time(i);
          let value = 0;
          if (t >= this.startTime && t < this.stopTime) {
            this.phase += frequency.at(t) / rate;
            this.phase -= Math.floor(this.phase);
            value = waveform(this.type, this.phase);
          }
          outputLeft[i] = value;
          outputRight[i] = value;
        }
        break;
      }
      case "buffer": {
        const buffer = this.buffer;
        if (!buffer) {
          outputLeft.fill(0);
          outputRight.fill(0);
          break;
        }
        const data = buffer.getChannelData(0);
        for (let i = 0; i < BLOCK; i++) {
          const t = time(i);
          let value = 0;
          if (t >= this.startTime && t < this.stopTime) {
            let position = this.startOffset * rate + (t - this.startTime) * rate;
            if (this.loop) position %= data.length;
            const index = Math.floor(position);
            if (index >= 0 && index < data.length) value = data[index];
          }
          outputLeft[i] = value;
          outputRight[i] = value;
        }
        break;
      }
      case "panner": {
        // Equal power, on the position's own value: the drum voices pan a mono
        // hit before the bus, so their input is one channel heard as both.
        const pan = Math.max(-1, Math.min(1, this.pan.value));
        const angle = ((pan + 1) * Math.PI) / 4;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        for (let i = 0; i < BLOCK; i++) {
          const mono = (inputLeft[i] + inputRight[i]) / 2;
          outputLeft[i] = mono * cos;
          outputRight[i] = mono * sin;
        }
        break;
      }
      case "sink": {
        const left = this.captureLeft;
        const right = this.captureRight;
        if (!left || !right) break;
        for (let i = 0; i < BLOCK; i++) {
          const frame = this.renderer.blockStart + i;
          if (frame >= left.length) break;
          left[frame] = inputLeft[i];
          right[frame] = inputRight[i];
        }
        break;
      }
    }
  }

  private updateFilter(): void {
    if (!this.filterDirty) return;
    this.filterDirty = false;
    const rate = this.renderer.sampleRate;
    const frequency = Math.max(1, Math.min(this.frequency.value, (rate / 2) * 0.999));
    const q = this.Q.value;
    const gainDb = this.gain.value;
    const type = this.type;
    const w = (2 * Math.PI * frequency) / rate;
    const cos = Math.cos(w);
    const sin = Math.sin(w);
    // Web Audio reads Q in dB for low-pass and high-pass, and linear for the rest
    const qValue = type === "lowpass" || type === "highpass" ? Math.pow(10, q / 20) : q;
    const alpha = sin / (2 * Math.max(1e-4, qValue));
    let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
    if (type === "highpass") {
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    } else if (type === "bandpass") {
      b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    } else if (type === "peaking") {
      const amplitude = Math.pow(10, gainDb / 40);
      b0 = 1 + alpha * amplitude; b1 = -2 * cos; b2 = 1 - alpha * amplitude;
      a0 = 1 + alpha / amplitude; a1 = -2 * cos; a2 = 1 - alpha / amplitude;
    } else {
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    }
    this.coefficients = { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }
}

/**
 * An OfflineAudioContext for the drum engines: the factories they call, the
 * clock their envelopes are scheduled on, and a render that returns the frames
 * of the sink node. It is named `OfflineAudioContext` in the runner so the
 * engines take their offline path (no warm-up shift, no cleanup timers).
 */
export class OfflineRenderer {
  readonly sampleRate: number;
  readonly frames: number;
  readonly sink: GraphNode;
  destination: GraphNode;
  blockStart = 0;
  currentTime = 0;
  state = "running";
  private nextId = 1;
  private readonly nodes: GraphNode[] = [];
  private readonly sinks: GraphNode[] = [];
  private order: GraphNode[] | null = null;

  constructor(sampleRate: number, frames: number) {
    this.sampleRate = sampleRate;
    this.frames = frames;
    this.sink = this.create("sink");
    this.destination = this.sink;
  }

  /** Another place to measure: the runner takes the dry path here and the sends here. */
  createTap(): GraphNode {
    return this.create("sink");
  }

  // --- the factories the drum engines use ---
  createGain(): GraphNode { return this.create("gain"); }
  createBiquadFilter(): GraphNode { return this.create("biquad"); }
  createWaveShaper(): GraphNode { return this.create("shaper"); }
  createDynamicsCompressor(): GraphNode { return this.create("compressor"); }
  createOscillator(): GraphNode { return this.create("oscillator"); }
  createBufferSource(): GraphNode { return this.create("buffer"); }
  createStereoPanner(): GraphNode { return this.create("panner"); }
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferData {
    return new AudioBufferData(channels, length, sampleRate);
  }
  createDelay(): GraphNode {
    throw new Error("the drum path builds no delay node; add one before rendering it");
  }
  createIIRFilter(): GraphNode {
    throw new Error("the drum path builds no IIR filter; add one before rendering it");
  }
  createChannelMerger(): GraphNode {
    throw new Error("the drum path builds no channel merger; add one before rendering it");
  }
  createAnalyser(): GraphNode {
    throw new Error("the drum path builds no analyser; add one before rendering it");
  }

  graphChanged(): void {
    this.order = null;
  }

  /** Render `frames` frames and return the two channels of every measure point, in creation order. */
  render(): Capture[] {
    const captures: Capture[] = this.sinks.map(() => ({
      left: new Float32Array(this.frames),
      right: new Float32Array(this.frames)
    }));
    this.sinks.forEach((sink, index) => {
      sink.captureLeft = captures[index].left;
      sink.captureRight = captures[index].right;
    });
    const order = this.order || (this.order = this.sort());
    for (let start = 0; start < this.frames; start += BLOCK) {
      this.blockStart = start;
      this.currentTime = start / this.sampleRate;
      for (const node of order) node.render();
    }
    return captures;
  }

  private create(kind: NodeKind): GraphNode {
    const node = new GraphNode(this, this.nextId++, kind);
    this.nodes.push(node);
    if (kind === "sink") this.sinks.push(node);
    this.order = null;
    return node;
  }

  /** Sources before the nodes they feed, and a cycle is an error (the drum graph has none). */
  private sort(): GraphNode[] {
    const order: GraphNode[] = [];
    const state = new Map<GraphNode, number>();
    const visit = (node: GraphNode): void => {
      const seen = state.get(node);
      if (seen === 2) return;
      if (seen === 1) throw new Error("the drum graph has a cycle");
      state.set(node, 1);
      for (const source of node.inputs) visit(source);
      state.set(node, 2);
      order.push(node);
    };
    for (const node of this.nodes) visit(node);
    return order;
  }
}

/**
 * A fixed Math.random for the scene: the shared noise buffer is filled with
 * random samples, and a seeded sequence keeps a run's bytes the same in every
 * run (both revisions read the one buffer, so the comparison is unaffected).
 */
export function seedRandom(seed: number): void {
  let state = seed >>> 0;
  Math.random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
