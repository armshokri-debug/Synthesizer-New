/** Owns pending fade completions; the session owns early graph disposal. */
export class StudioGraphRetirement<Graph extends { dispose(): void }> {
  private readonly pending = new Map<Graph, { gain: GainNode; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly context: Pick<AudioContext, "state" | "currentTime">) {}

  get size(): number {
    return this.pending.size;
  }

  schedule(graph: Graph, gain: GainNode, end: number): void {
    const check = () => {
      const entry = this.pending.get(graph);
      if (!entry) return;
      if (this.context.state !== "closed" && this.context.currentTime < end) {
        entry.timer = setTimeout(check, 20);
        return;
      }
      this.pending.delete(graph);
      graph.dispose();
      gain.disconnect();
    };
    this.pending.set(graph, { gain, timer: setTimeout(check, 20) });
  }

  clear(): void {
    for (const { gain, timer } of this.pending.values()) {
      clearTimeout(timer);
      gain.disconnect();
    }
    this.pending.clear();
  }
}
