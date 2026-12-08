/**
 * MOWJ Studio — Automation lane editor.
 *
 * Owns all writes to automation lanes: point creation, movement, deletion,
 * curve changes, clipboard and atomic undo/redo with a real memory budget.
 * Read-only model helpers live in ./model; the recorder in ./recording
 * commits through this editor so recorded automation joins the same history.
 *
 * Pure control domain: callers supply the total arrangement length; no DOM,
 * no audio, no engine imports.
 */
import {
  clampTick, clampValue, MAX_POINTS_PER_LANE, normalizePoints,
  paramKey, snapAutoTick,
  type AutomationCurve, type AutomationParamDef, type AutomationPoint
} from "./model";

type LaneMap = Map<string, AutomationPoint[]>;
interface HistoryEntry {
  before: LaneMap;
  after: LaneMap;
  beforeSelection: string[];
  afterSelection: string[];
}

export const MAX_HISTORY_ENTRIES = 64;
export const MAX_HISTORY_BYTES = 1024 * 1024;
/** Aggregate cap across every lane of the project (bounded total memory). */
export const MAX_TOTAL_POINTS = 65536;
const POINT_BYTES = 64; // conservative estimate: three numbers + object overhead

function laneBytes(points: AutomationPoint[]): number {
  return points.length * POINT_BYTES + 64;
}

export interface AutomationEditorHost {
  totalTicks(): number;
  def(paramId: string): AutomationParamDef;
}

export class AutomationEditor {
  private lanes: LaneMap = new Map();
  private history: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private historyBytes = 0;
  private selected = new Set<string>(); // `${paramKey}|${tick}`
  private clipboard: { paramId: string; points: AutomationPoint[] }[] = [];
  grid = 120;

  constructor(private host: AutomationEditorHost) {}

  /* ------------------------------------------------------------- reads ---- */

  lanePoints(trackId: string, paramId: string): AutomationPoint[] {
    return this.lanes.get(paramKey(trackId, paramId)) ?? [];
  }

  hasLane(trackId: string, paramId: string): boolean {
    return this.lanes.has(paramKey(trackId, paramId));
  }

  allLaneKeys(): string[] {
    return [...this.lanes.keys()];
  }

  totalPoints(): number {
    let total = 0;
    for (const points of this.lanes.values()) total += points.length;
    return total;
  }

  selection(): string[] {
    return [...this.selected];
  }

  isSelected(trackId: string, paramId: string, tick: number): boolean {
    return this.selected.has(`${paramKey(trackId, paramId)}|${tick}`);
  }

  canUndo(): boolean { return this.history.length > 0; }
  canRedo(): boolean { return this.future.length > 0; }
  canPaste(): boolean { return this.clipboard.length > 0; }

  retainedBytes(): number {
    let bytes = 0;
    for (const entry of this.history) {
      for (const points of entry.before.values()) bytes += laneBytes(points);
      for (const points of entry.after.values()) bytes += laneBytes(points);
    }
    return bytes;
  }

  historySize(): number {
    return this.history.length;
  }

  /* ------------------------------------------------------------ undo ------ */

  reset(): void {
    this.lanes = new Map();
    this.history = [];
    this.future = [];
    this.historyBytes = 0;
    this.selected.clear();
  }

  private remember(before: LaneMap, after: LaneMap, beforeSelection: string[], afterSelection: string[]): void {
    let bytes = 0;
    for (const points of before.values()) bytes += laneBytes(points);
    for (const points of after.values()) bytes += laneBytes(points);
    this.history.push({ before, after, beforeSelection, afterSelection });
    this.historyBytes += bytes;
    this.future = [];
    // Enforce the budget by entries first, then by retained bytes.
    while (this.history.length > MAX_HISTORY_ENTRIES || this.historyBytes > MAX_HISTORY_BYTES) {
      const dropped = this.history.shift();
      if (!dropped) break;
      let droppedBytes = 0;
      for (const points of dropped.before.values()) droppedBytes += laneBytes(points);
      for (const points of dropped.after.values()) droppedBytes += laneBytes(points);
      this.historyBytes -= droppedBytes;
    }
  }

  undo(): void {
    const entry = this.history.at(-1);
    if (!entry) return;
    this.lanes = entry.before;
    this.selected = new Set(entry.beforeSelection);
    this.history.pop();
    this.historyBytes = Math.max(0, this.historyBytes - this.entryBytes(entry));
    this.future.push(entry);
  }

  redo(): void {
    const entry = this.future.at(-1);
    if (!entry) return;
    this.lanes = entry.after;
    this.selected = new Set(entry.afterSelection);
    this.future.pop();
    this.historyBytes += this.entryBytes(entry);
    this.history.push(entry);
  }

  private entryBytes(entry: HistoryEntry): number {
    let bytes = 0;
    for (const points of entry.before.values()) bytes += laneBytes(points);
    for (const points of entry.after.values()) bytes += laneBytes(points);
    return bytes;
  }

  /* ------------------------------------------------------------ writes ---- */

  private normalize(trackId: string, paramId: string, points: AutomationPoint[]): AutomationPoint[] {
    return normalizePoints(this.host.def(paramId), points, this.host.totalTicks());
  }

  private commit(trackId: string, paramId: string, nextPoints: AutomationPoint[], selection?: string[]): boolean {
    const key = paramKey(trackId, paramId);
    const normalized = this.normalize(trackId, paramId, nextPoints);
    // Freeze the published lane so no reader can mutate shared state; every
    // write path already builds fresh arrays before committing.
    const frozen = Object.freeze(normalized.map(point => Object.freeze({ ...point }))) as AutomationPoint[];
    const existing = this.lanes.get(key) ?? [];
    if (samePoints(existing, frozen)) return true;
    const totalAfter = this.totalPoints() - existing.length + frozen.length;
    if (totalAfter > MAX_TOTAL_POINTS) {
      // Aggregate project budget: refuse the edit, keep the previous state.
      return false;
    }
    const before = new Map(this.lanes);
    const next = new Map(before);
    next.set(key, frozen);
    this.lanes = next;
    this.remember(before, next, this.selection(), selection ?? this.selection());
    return true;
  }

  setLane(trackId: string, paramId: string, points: readonly AutomationPoint[]): boolean {
    return this.commit(trackId, paramId, points.map(point => ({ ...point })));
  }

  clearLane(trackId: string, paramId: string): boolean {
    return this.commit(trackId, paramId, []);
  }

  /**
   * Overlay recorded points onto a lane in one atomic edit: automation outside
   * the recorded span is preserved verbatim; existing points inside the
   * recorded window are replaced by the recorded values (last write wins).
   */
  mergePoints(trackId: string, paramId: string, recorded: readonly AutomationPoint[]): boolean {
    if (!recorded.length) return false;
    const existing = this.lanePoints(trackId, paramId);
    const first = recorded[0].tick;
    const last = recorded[recorded.length - 1].tick;
    const outside = existing.filter(point => point.tick < first || point.tick > last);
    return this.commit(trackId, paramId, [...outside, ...recorded.map(point => ({ ...point }))]);
  }

  /** Create a point; an exact same-tick point is replaced (last write wins). */
  addPoint(trackId: string, paramId: string, tick: number, value: number, curve: AutomationCurve = "linear"): boolean {
    const def = this.host.def(paramId);
    const at = clampTick(snapAutoTick(tick, this.grid), this.host.totalTicks());
    const points = this.lanePoints(trackId, paramId).filter(point => point.tick !== at);
    points.push({ tick: at, value: clampValue(def, value), curve });
    this.commit(trackId, paramId, points, [`${paramKey(trackId, paramId)}|${at}`]);
    return true;
  }

  /** Move selected (or one) points by whole ticks; same-tick targets replace. */
  movePoints(trackId: string, paramId: string, deltas: { tick: number; deltaTick: number; deltaValue: number }[]): void {
    const def = this.host.def(paramId);
    const moving = new Set(deltas.map(delta => delta.tick));
    const points = this.lanePoints(trackId, paramId);
    const moved: AutomationPoint[] = [];
    for (const point of points) {
      if (!moving.has(point.tick)) { moved.push(point); continue; }
      const delta = deltas.find(item => item.tick === point.tick)!;
      moved.push({
        tick: clampTick(point.tick + delta.deltaTick, this.host.totalTicks()),
        value: clampValue(def, point.value + delta.deltaValue),
        curve: point.curve
      });
    }
    this.commit(trackId, paramId, moved);
  }

  setCurve(trackId: string, paramId: string, tick: number, curve: AutomationCurve): void {
    const points = this.lanePoints(trackId, paramId).map(point =>
      point.tick === tick ? { ...point, curve } : point);
    this.commit(trackId, paramId, points);
  }

  deletePoints(trackId: string, paramId: string, ticks: readonly number[]): void {
    const removed = new Set(ticks.map(tick => Math.round(tick)));
    const points = this.lanePoints(trackId, paramId).filter(point => !removed.has(point.tick));
    const surviving = this.selection().filter(id => {
      const tick = Number(id.slice(id.lastIndexOf("|") + 1));
      return !(id.startsWith(`${paramKey(trackId, paramId)}|`) && removed.has(tick));
    });
    this.commit(trackId, paramId, points, surviving);
  }

  /* --------------------------------------------------------- clipboard ---- */

  copyPoints(trackId: string, paramId: string, ticks: readonly number[]): void {
    const removed = new Set(ticks.map(tick => Math.round(tick)));
    const points = this.lanePoints(trackId, paramId).filter(point => removed.has(point.tick));
    if (!points.length) return;
    const first = points[0].tick;
    this.clipboard = [{ paramId, points: points.map(point => ({ ...point, tick: point.tick - first })) }];
  }

  cutPoints(trackId: string, paramId: string, ticks: readonly number[]): void {
    this.copyPoints(trackId, paramId, ticks);
    this.deletePoints(trackId, paramId, ticks);
  }

  /** Paste relative offsets at the target tick; optionally to another parameter. */
  pastePoints(trackId: string, paramId: string, tick: number): boolean {
    const entry = this.clipboard[0];
    if (!entry) return false;
    const base = clampTick(snapAutoTick(tick, this.grid), this.host.totalTicks());
    const points = this.lanePoints(trackId, paramId).map(point => ({ ...point }));
    for (const point of entry.points) {
      const at = clampTick(point.tick + base, this.host.totalTicks());
      const clash = points.findIndex(item => item.tick === at);
      const clone = { tick: at, value: point.value, curve: point.curve };
      if (clash >= 0) points[clash] = clone; else points.push(clone);
    }
    this.commit(trackId, paramId, points);
    return true;
  }

  /* --------------------------------------------------------- selection ---- */

  selectPoint(trackId: string, paramId: string, tick: number, additive = false): void {
    const id = `${paramKey(trackId, paramId)}|${Math.round(tick)}`;
    if (!additive) this.selected.clear();
    if (additive && this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
  }

  /** Replace the selection with exactly these points of one lane. */
  selectPoints(trackId: string, paramId: string, ticks: readonly number[]): void {
    this.selected.clear();
    for (const tick of ticks) this.selected.add(`${paramKey(trackId, paramId)}|${Math.round(tick)}`);
  }

  selectLane(trackId: string, paramId: string): void {
    for (const point of this.lanePoints(trackId, paramId)) this.selected.add(`${paramKey(trackId, paramId)}|${point.tick}`);
  }

  clearSelection(): void {
    this.selected.clear();
  }

  selectedTicks(trackId: string, paramId: string): number[] {
    const prefix = `${paramKey(trackId, paramId)}|`;
    return this.lanePoints(trackId, paramId)
      .filter(point => this.selected.has(`${prefix}${point.tick}`))
      .map(point => point.tick);
  }
}

function samePoints(a: readonly AutomationPoint[], b: readonly AutomationPoint[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].tick !== b[i].tick || a[i].value !== b[i].value || a[i].curve !== b[i].curve) return false;
  }
  return true;
}

export { MAX_POINTS_PER_LANE };
