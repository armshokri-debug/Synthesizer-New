/**
 * MOWJ Studio — Automation lane interactions.
 *
 * Bound once (delegated from document) at first lane render, exactly like the
 * mixer's interaction module. It reacts only to targets inside a
 * `.st-auto-body` / `[data-auto-point]`, never intercepts other Studio
 * handlers, and performs every edit through the AutomationEditor so all
 * gestures are atomic and undoable.
 *
 * Gestures:
 * - Tap/point on the body: create a point (snapped to the editor grid).
 * - Tap a point: select (Shift/⌘ adds); double-tap a point: toggle
 *   linear/stepped curve.
 * - Drag a point or the whole selection: move with live preview; commit on
 *   release as one undoable edit.
 * - Delete/Backspace: remove selection. ⌘C/⌘X/⌘V: point clipboard.
 * - Arrow keys: nudge selection (Shift = value, plain = time).
 * - Escape: cancel an in-flight drag.
 */
import type { AutomationEditor } from "../../studio/automation/lane-editor";
import type { AutomationParamDef } from "../../studio/automation/model";
import { formatAutoValue, lanePositionFromEvent, type AutoLaneSpec } from "./lane-render";

export interface AutoInteractionHost {
  editor: AutomationEditor;
  /** Resolve the lane spec for a body element (integration supplies the lane). */
  specFor(body: HTMLElement): AutoLaneSpec | null;
  /** Called after any committed edit so the host can persist/refresh. */
  onChange(): void;
  /** Notify (status line) — mirrors the Studio error display contract. */
  onError(message: string): void;
  /**
   * Optional project generation token: captured when a gesture starts and
   * re-checked on commit, so a gesture that outlives a project switch or
   * restore can never edit the new project. Equal values mean same project.
   */
  generation?: () => number;
}

interface PendingDrag {
  body: HTMLElement;
  spec: AutoLaneSpec;
  originTick: number;
  originValue: number;
  movedTicks: number[];
  startClientX: number;
  startClientY: number;
  active: boolean;
  pointer: number;
  timer: number;
  touch: boolean;
  generation: number;
}

/** A gesture started in one project must not commit into another. */
export function gestureAborted(startGeneration: number, endGeneration: number): boolean {
  return startGeneration !== endGeneration;
}

/** Pure: which points a drag commit should move and by how much. */
export function dragDeltas(
  movingTicks: readonly number[],
  fallbackTick: number,
  deltaTick: number,
  deltaValue: number
): { tick: number; deltaTick: number; deltaValue: number }[] {
  const ticks = movingTicks.length ? [...movingTicks] : fallbackTick >= 0 ? [fallbackTick] : [];
  return ticks.map(tick => ({ tick, deltaTick, deltaValue }));
}

const pending: { drag: PendingDrag | null; lastTap: { key: string; t: number } | null } = {
  drag: null,
  lastTap: null
};

let installed = false;
let host: AutoInteractionHost | null = null;

export function bindAutomationLanes(nextHost: AutoInteractionHost): void {
  if (installed) {
    // One interaction set per page; the newest host wins (host swap support).
    host = nextHost;
    return;
  }
  installed = true;
  host = nextHost;
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("dblclick", onDblClick, true);
}

function editor(): AutomationEditor | null {
  return host?.editor ?? null;
}

function laneOf(target: EventTarget | null): { body: HTMLElement; spec: AutoLaneSpec } | null {
  if (!(target instanceof Element) || !host) return null;
  const body = target.closest<HTMLElement>("[data-auto-body]");
  if (!body) return null;
  const spec = host.specFor(body);
  if (!spec) return null;
  return { body, spec };
}

function onPointerDown(event: PointerEvent): void {
  const lane = laneOf(event.target);
  if (!lane) return;
  const ed = editor();
  if (!ed) return;
  const target = event.target as HTMLElement;
  const pointEl = target.closest<HTMLElement>("[data-auto-point]");

  if (pointEl) {
    const tick = Math.round(Number(pointEl.dataset.autoPoint));
    const spec = lane.spec;
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    ed.selectPoint(spec.trackId, spec.paramId, tick, additive);
    host?.onChange();
    pending.drag = {
      body: lane.body,
      spec,
      originTick: tick,
      originValue: pointValue(spec, tick),
      movedTicks: ed.selectedTicks(spec.trackId, spec.paramId).map(t => Math.round(t)),
      startClientX: event.clientX,
      startClientY: event.clientY,
      active: false,
      pointer: event.pointerId,
      timer: 0,
      touch: event.pointerType === "touch",
      generation: host?.generation?.() ?? 0
    };
    event.preventDefault();
    return;
  }

  // Empty body: a single tap creates a point at the release position; a drag
  // creates the point where the gesture ends. Nothing commits until pointerup.
  pending.drag = {
    body: lane.body,
    spec: lane.spec,
    originTick: -1,
    originValue: 0,
    movedTicks: [],
    startClientX: event.clientX,
    startClientY: event.clientY,
    active: false,
    pointer: event.pointerId,
    timer: 0,
    touch: event.pointerType === "touch",
    generation: host?.generation?.() ?? 0
  };
}

function pointValue(spec: AutoLaneSpec, tick: number): number {
  const point = spec.points.find(item => item.tick === tick);
  return point ? point.value : 0;
}

function onPointerMove(event: PointerEvent): void {
  const drag = pending.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  const dist = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
  if (!drag.active && dist > 4) drag.active = true;
  if (!drag.active) return;
  const ed = editor();
  if (!ed) return;
  const position = lanePositionFromEvent(drag.body, drag.spec, event.clientX, event.clientY);
  if (drag.originTick >= 0) {
    // Preview is only visual; the commit applies a relative delta once.
    const deltaTick = Math.round(position.tick) - drag.originTick;
    const deltaValue = position.value - drag.originValue;
    drag.body.dataset.autoPreview = `${deltaTick}:${deltaValue.toFixed(3)}`;
    drag.body.classList.add("is-editing");
  } else {
    drag.body.dataset.autoPreview = `create:${Math.round(position.tick)}:${position.value.toFixed(3)}`;
  }
  event.preventDefault();
}

function onPointerUp(event: PointerEvent): void {
  const drag = pending.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  pending.drag = null;
  const ed = editor();
  if (!ed) return;
  drag.body.classList.remove("is-editing");
  const preview = drag.body.dataset.autoPreview;
  delete drag.body.dataset.autoPreview;

  // A gesture that started in another project must never edit this one.
  if (gestureAborted(drag.generation, host?.generation?.() ?? drag.generation)) {
    host?.onError("Editing cancelled — the project changed during the gesture.");
    host?.onChange();
    return;
  }

  try {
    if (drag.originTick >= 0) {
      // Point drag: commit the relative delta for the pressed selection, then
      // re-select the moved points at their new ticks so the next gesture works.
      const deltaTick = preview ? Math.round(Number(preview.split(":")[0])) : 0;
      const deltaValue = preview ? Number(preview.split(":")[1]) : 0;
      if (!Number.isFinite(deltaTick) || !Number.isFinite(deltaValue)) return;
      if (deltaTick === 0 && deltaValue === 0) return;
      const deltas = dragDeltas(drag.movedTicks, drag.originTick, deltaTick, deltaValue);
      ed.movePoints(drag.spec.trackId, drag.spec.paramId, deltas);
      ed.selectPoints(drag.spec.trackId, drag.spec.paramId,
        deltas.map(delta => Math.max(0, Math.min(drag.spec.totalTicks, delta.tick + delta.deltaTick))));
    } else {
      // Single tap (or tap-drag) on the body: create the point where the
      // gesture ended, even when the pointer never moved.
      const position = lanePositionFromEvent(drag.body, drag.spec, event.clientX, event.clientY);
      ed.addPoint(drag.spec.trackId, drag.spec.paramId, position.tick, position.value);
    }
    host?.onChange();
  } catch (error) {
    host?.onError(error instanceof Error ? error.message : String(error));
    host?.onChange();
  }
}

function onPointerCancel(event: PointerEvent): void {
  const drag = pending.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  pending.drag = null;
  drag.body.classList.remove("is-editing");
  delete drag.body.dataset.autoPreview;
  // Restore the published selection/visuals after a cancelled gesture.
  host?.onChange();
}

function onDblClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const pointEl = target.closest?.("[data-auto-point]");
  const lane = laneOf(event.target);
  if (!lane || !pointEl) return;
  const ed = editor();
  if (!ed) return;
  event.preventDefault();
  const tick = Math.round(Number((pointEl as HTMLElement).dataset.autoPoint));
  const point = lane.spec.points.find(item => item.tick === tick);
  if (!point) return;
  ed.setCurve(lane.spec.trackId, lane.spec.paramId, tick, point.curve === "stepped" ? "linear" : "stepped");
  host?.onChange();
}

function onKeyDown(event: KeyboardEvent): void {
  const lane = laneOf(event.target);
  if (!lane) return;
  const ed = editor();
  if (!ed) return;
  const spec = lane.spec;
  const selected = ed.selectedTicks(spec.trackId, spec.paramId);
  const modifier = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();

  if (modifier && key === "c" && selected.length) { ed.copyPoints(spec.trackId, spec.paramId, selected); host?.onChange(); event.preventDefault(); event.stopImmediatePropagation(); return; }
  if (modifier && key === "x" && selected.length) { ed.cutPoints(spec.trackId, spec.paramId, selected); host?.onChange(); event.preventDefault(); event.stopImmediatePropagation(); return; }
  if (modifier && key === "v" && ed.canPaste()) {
    const position = lanePositionFromEvent(lane.body, spec, lastClientX, lastClientY);
    ed.pastePoints(spec.trackId, spec.paramId, position.tick);
    host?.onChange();
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if ((key === "delete" || key === "backspace") && selected.length) {
    ed.deletePoints(spec.trackId, spec.paramId, selected);
    host?.onChange();
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (key === "escape") {
    ed.clearSelection();
    host?.onChange();
    return;
  }
  if (selected.length && (key === "arrowleft" || key === "arrowright" || key === "arrowup" || key === "arrowdown")) {
    const deltaTick = key === "arrowleft" ? -Math.max(1, ed.grid) : key === "arrowright" ? Math.max(1, ed.grid) : 0;
    const deltaValue = key === "arrowup" ? 0.05 : key === "arrowdown" ? -0.05 : 0;
    if (!deltaTick && !deltaValue) return;
    ed.movePoints(spec.trackId, spec.paramId, selected.map(tick => ({ tick, deltaTick, deltaValue })));
    host?.onChange();
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

let lastClientX = 0;
let lastClientY = 0;
if (typeof document !== "undefined") {
  document.addEventListener("pointermove", event => {
    lastClientX = event.clientX;
    lastClientY = event.clientY;
  }, { passive: true, capture: true });
}

/** Pure helper for tests: the value label a live lane badge should show. */
export function valueLabelFor(def: AutomationParamDef, value: number): string {
  return formatAutoValue(def, value);
}
