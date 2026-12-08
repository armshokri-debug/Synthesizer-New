/**
 * MOWJ Studio — automation lanes inside the Studio mixer dock.
 *
 * Integration layer between the mixer view and the engine's generation-safe
 * automation editing: renders the focused track's volume/pan lanes, then binds
 * delegated pointer/keyboard gestures that commit through
 * `studioEngine.applyAutomationEdit` (one atomic, validated, undoable lane
 * edit per gesture; the commit refuses during playback by design).
 *
 * No new `data-st-action` handlers are introduced, so the 93-handler Studio
 * control inventory is unchanged; Undo/Redo use dedicated data-auto-* buttons.
 */
import "./automation.css";
import { studioEngine } from "../../studio/studio-engine";
import {
  formatAutoValue, lanePositionFromEvent, renderAutomationLaneHtml, type AutoLaneSpec
} from "./lane-render";
import { mixerParamDefs, type AutomationParamDef, type AutomationPoint } from "../../studio/automation/model";
import { escapeHtml } from "../../engine/params";

export function renderStudioAutomationHtml(trackId: string, color: string): string {
  const automation = studioEngine.getProjectAutomation();
  const totalTicks = studioEngine.getTotalTicks();
  const generation = studioEngine.projectSession.getGeneration();
  const [volumeDef, panDef] = mixerParamDefs();
  const lanes: string[] = [];
  for (const def of [volumeDef, panDef]) {
    const points = automation?.[trackId]?.[def.id] ?? [];
    const spec: AutoLaneSpec = {
      trackId,
      paramId: def.id,
      param: def,
      points,
      totalTicks,
      color,
      selectedTicks: selectedScope?.generation===generation && selectedScope.trackId===trackId && selectedScope.paramId===def.id && selectedTick!==null ? [selectedTick] : [],
      grid: 120
    };
    lanes.push(renderAutomationLaneHtml(spec));
  }
  return `<div class="st-auto-dock" id="st-auto-dock" data-auto-dock-track="${escapeHtml(trackId)}" data-auto-generation="${generation}">
    <div class="st-auto-dock-head">
      <span class="st-auto-dock-title">Automation</span>
      <button type="button" class="st-btn st-mini-btn" data-auto-undo="1"${studioEngine.canAutomationUndo() ? "" : " disabled"} aria-label="Undo automation edit" title="Undo automation edit">↶</button>
      <button type="button" class="st-btn st-mini-btn" data-auto-redo="1"${studioEngine.canAutomationRedo() ? "" : " disabled"} aria-label="Redo automation edit" title="Redo automation edit">↷</button>
      <span class="st-auto-dock-hint" title="Tap the lane to add a point · drag points to edit · double-tap a point toggles step/linear · Delete removes it">Tap to add · drag to edit</span>
    </div>
    ${lanes.join("")}
  </div>`;
}

let installed = false;

export function ensureStudioAutomationDock(): void {
  if (installed || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  installed = true;
  document.addEventListener("click", onDockClick, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("dblclick", onDblClick, true);
}

interface DockDrag {
  body: HTMLElement;
  trackId: string;
  paramId: string;
  originTick: number;
  startClientX: number;
  startClientY: number;
  active: boolean;
  pointer: number;
  generation: number;
  totalTicks: number;
  def: AutomationParamDef;
}

let drag: DockDrag | null = null;
let selectedTick: number | null = null;
let selectedScope: {trackId:string;paramId:string;generation:number} | null = null;

function dockLaneOf(target: EventTarget | null): { body: HTMLElement; trackId: string; paramId: string; totalTicks: number; def: AutomationParamDef } | null {
  if (!(target instanceof Element)) return null;
  const body = target.closest<HTMLElement>("[data-auto-body]");
  if (!body || !body.closest("#st-auto-dock")) return null;
  const key = body.dataset.autoBody ?? "";
  const sep = key.indexOf(":");
  if (sep <= 0) return null;
  const trackId = key.slice(0, sep);
  const paramId = key.slice(sep + 1);
  const def = mixerParamDefs().find(item => item.id === paramId);
  if (!def) return null;
  return { body, trackId, paramId, totalTicks: studioEngine.getTotalTicks(), def };
}

function currentGeneration(): number {
  return studioEngine.projectSession.getGeneration();
}

function commitLane(trackId: string, paramId: string, points: readonly AutomationPoint[]): void {
  studioEngine.applyAutomationEdit(trackId, paramId, points, currentGeneration());
}

function lanePoints(trackId: string, paramId: string): AutomationPoint[] {
  const points = studioEngine.getProjectAutomation()?.[trackId]?.[paramId];
  return points ? points.map(point => ({ ...point })) : [];
}

function onDockClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const undo = target.closest?.("[data-auto-undo]");
  const redo = target.closest?.("[data-auto-redo]");
  if (!undo && !redo) return;
  const dock = (undo ?? redo) as HTMLElement;
  if (!dock.closest("#st-auto-dock")) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    if (undo) studioEngine.automationUndo(currentGeneration());
    else studioEngine.automationRedo(currentGeneration());
  } catch (error) {
    // Superseded generations surface as a no-op; the disabled state already
    // guards the common case.
    void error;
  }
  rerenderDock();
}

function onPointerDown(event: PointerEvent): void {
  const lane = dockLaneOf(event.target);
  if (!lane || event.button !== 0) return;
  const target = event.target as HTMLElement;
  const pointEl = target.closest<HTMLElement>("[data-auto-point]");
  const tick = pointEl ? Math.round(Number(pointEl.dataset.autoPoint)) : -1;
  selectedTick = tick >= 0 ? tick : null;
  selectedScope = tick >= 0 ? {trackId:lane.trackId,paramId:lane.paramId,generation:currentGeneration()} : null;
  if(pointEl)pointEl.focus({preventScroll:true});
  drag = {
    body: lane.body,
    trackId: lane.trackId,
    paramId: lane.paramId,
    originTick: tick,
    startClientX: event.clientX,
    startClientY: event.clientY,
    active: false,
    pointer: event.pointerId,
    generation: currentGeneration(),
    totalTicks: lane.totalTicks,
    def: lane.def
  };
  if (pointEl) event.preventDefault();
  try { lane.body.setPointerCapture(event.pointerId); } catch {}
}

function onPointerMove(event: PointerEvent): void {
  if (!drag || drag.pointer !== event.pointerId) return;
  const dist = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
  if (!drag.active && dist > 4) drag.active = true;
  if (!drag.active) return;
  const position = lanePositionFromEvent(drag.body,
    { totalTicks: drag.totalTicks, param: drag.def, grid: 120 }, event.clientX, event.clientY);
  drag.body.dataset.autoPreview = `${position.tick}:${position.value.toFixed(4)}`;
  drag.body.classList.add("is-editing");
  event.preventDefault();
}

function onPointerUp(event: PointerEvent): void {
  if (!drag || drag.pointer !== event.pointerId) return;
  const current = drag;
  drag = null;
  current.body.classList.remove("is-editing");
  const preview = current.body.dataset.autoPreview;
  delete current.body.dataset.autoPreview;
  // A gesture started under another project generation never commits.
  if (current.generation !== currentGeneration()) return;
  try {
    if (current.originTick >= 0) {
      if (!current.active || !preview) return;
      const position=lanePositionFromEvent(current.body,{totalTicks:current.totalTicks,param:current.def,grid:120},event.clientX,event.clientY);
      const points=lanePoints(current.trackId,current.paramId);
      const original=points.find(point=>point.tick===current.originTick);
      if(!original)return;
      const tick=Math.max(0,Math.min(current.totalTicks,position.tick));
      const moved=points.filter(point=>point.tick!==current.originTick&&point.tick!==tick);
      moved.push({...original,tick,value:position.value});
      moved.sort((a,b)=>a.tick-b.tick);
      commitLane(current.trackId,current.paramId,moved);
      selectedTick=tick;
    } else {
      // Single tap on the lane body: create the point where the gesture ended.
      const position = lanePositionFromEvent(current.body,
        { totalTicks: current.totalTicks, param: current.def, grid: 120 }, event.clientX, event.clientY);
      const points = lanePoints(current.trackId, current.paramId).filter(point => point.tick !== position.tick);
      points.push({ tick: position.tick, value: position.value, curve: "linear" });
      points.sort((a, b) => a.tick - b.tick);
      commitLane(current.trackId, current.paramId, points);
    }
    rerenderDock();
  } catch (error) {
    rerenderDock();
    reportError(error);
  }
}

function onPointerCancel(event:PointerEvent):void {
  if(!drag||drag.pointer!==event.pointerId)return;
  drag.body.classList.remove("is-editing");
  delete drag.body.dataset.autoPreview;
  drag=null;
}

function onKeyDown(event: KeyboardEvent): void {
  if(event.key==="Escape"&&drag){onPointerCancel({pointerId:drag.pointer} as PointerEvent);return;}
  const lane = dockLaneOf(event.target);
  if (!lane || selectedTick === null || !selectedScope ||
      selectedScope.generation!==currentGeneration() ||
      lane.trackId!==selectedScope.trackId || lane.paramId!==selectedScope.paramId) return;
  const key = event.key;
  if (key !== "Delete" && key !== "Backspace") return;
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    const points = lanePoints(lane.trackId, lane.paramId).filter(point => point.tick !== selectedTick);
    commitLane(lane.trackId, lane.paramId, points);
    selectedTick = null;
    rerenderDock();
  } catch (error) {
    reportError(error);
  }
}

function onDblClick(event: MouseEvent): void {
  const lane = dockLaneOf(event.target);
  if (!lane) return;
  const pointEl = (event.target as HTMLElement).closest?.("[data-auto-point]");
  if (!pointEl) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const tick = Math.round(Number((pointEl as HTMLElement).dataset.autoPoint));
  try {
    const points = lanePoints(lane.trackId, lane.paramId).map(point =>
      point.tick === tick ? { ...point, curve: point.curve === "stepped" ? "linear" as const : "stepped" as const } : point);
    commitLane(lane.trackId, lane.paramId, points);
    rerenderDock();
  } catch (error) {
    reportError(error);
  }
}

function rerenderDock(): void {
  if (typeof document === "undefined") return;
  const dock = document.getElementById("st-auto-dock");
  if (!dock) return;
  const trackId = dock.dataset.autoDockTrack ?? "";
  if (!trackId) return;
  const color = getComputedStyle(dock).getPropertyValue("--clip-color").trim() || "#f0a233";
  const scrollLeft = document.querySelector<HTMLElement>(".st-auto-dock .st-auto-body")?.scrollLeft ?? 0;
  dock.outerHTML = renderStudioAutomationHtml(trackId, color);
  if (scrollLeft) {
    document.querySelector<HTMLElement>("#st-auto-dock .st-auto-body")?.scrollTo({ left: scrollLeft });
  }
}

function reportError(error: unknown): void {
  // Mirror the Studio status contract through the shared event the panel listens to.
  window.dispatchEvent(new CustomEvent("sy1-studio-take-error", {
    detail: error instanceof Error ? error.message : String(error)
  }));
}

/** Value label helper re-exported for the mixer tests. */
export { formatAutoValue };
