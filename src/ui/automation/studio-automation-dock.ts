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

interface PianoAutomationView {paramId:string;grid:number;width:number;surface?:"arrangement"}
export function renderAutomationModeHtml():string{
  // The non-candidate renderers must not advertise unqualified write modes.
  if(import.meta.env?.VITE_MOWJ_SHARED_AUTOMATION!=="1"&&import.meta.env?.VITE_SY1_NATIVE_STUDIO_CANDIDATE!=="1")return "";
  const mode=studioEngine.getAutomationRecordMode();
  return `<label class="st-auto-mode-field" title="Track automation write mode. Touch and Latch write only during Record; Read/Off do not disable existing playback."><span>Auto</span><select class="st-select" data-auto-record-mode="1" aria-label="Automation recording mode">${[["off","Off"],["read","Read"],["touch","Touch"],["latch","Latch"]].map(([id,label])=>`<option value="${id}"${mode===id?" selected":""}>${label}</option>`).join("")}</select></label>`;
}
export function renderStudioAutomationHtml(trackId: string, color: string, piano?:PianoAutomationView): string {
  const automation = studioEngine.getProjectAutomation();
  const totalTicks = studioEngine.getTotalTicks();
  const generation = studioEngine.projectSession.getGeneration();
  const defs=piano?studioEngine.getAutomationParamDefs(trackId):mixerParamDefs();
  const lanes: string[] = [];
  for (const def of defs.filter(def=>!piano||def.id===piano.paramId)) {
    const points = automation?.[trackId]?.[def.id] ?? [];
    const spec: AutoLaneSpec = {
      trackId,
      paramId: def.id,
      param: def,
      points,
      totalTicks,
      color,
      selectedTicks: selectedScope?.generation===generation && selectedScope.trackId===trackId && selectedScope.paramId===def.id && selectedTick!==null ? [selectedTick] : [],
      grid: piano?.grid??120
    };
    lanes.push(renderAutomationLaneHtml(spec));
  }
  return `<div class="st-auto-dock${piano?" st-pr-auto-dock":""}${piano?.surface==="arrangement"?" st-arr-auto-dock":""}" id="${piano?.surface==="arrangement"?"st-arr-auto-dock":piano?"st-pr-auto-dock":"st-auto-dock"}" data-auto-dock-track="${escapeHtml(trackId)}" data-auto-generation="${generation}" data-auto-grid="${piano?.grid??120}"${piano?` data-auto-param-filter="${escapeHtml(piano.paramId)}" data-auto-width="${piano.width}"${piano.surface?` data-auto-surface="${piano.surface}"`:""} style="width:${piano.width>0?piano.width+"px":"100%"};--clip-color:${color}"`:""}>
    <div class="st-auto-dock-head">
      <span class="st-auto-dock-title">${piano?"Track automation":"Automation"}</span>
      ${piano&&(piano.paramId==="volume"||piano.paramId==="pan")?renderAutomationModeHtml():piano?`<span class="st-auto-dock-hint" title="Edit points when stopped. Live device knob writing is not enabled.">${escapeHtml(defs.find(def=>def.id===piano.paramId)?.label??"Device")} · points</span>`:""}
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
  document.addEventListener("change",onModeChange,true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", onPointerCancel, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("dblclick", onDblClick, true);
  window.addEventListener("blur",()=>{if(drag)onPointerCancel({pointerId:drag.pointer} as PointerEvent);});
  document.addEventListener("visibilitychange",()=>{if(document.hidden&&drag)onPointerCancel({pointerId:drag.pointer} as PointerEvent);});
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
  grid: number;
  def: AutomationParamDef;
}

let drag: DockDrag | null = null;
export function isStudioAutomationGestureActive():boolean{return drag!==null;}
let selectedTick: number | null = null;
let selectedScope: {trackId:string;paramId:string;generation:number} | null = null;

function dockLaneOf(target: EventTarget | null): { body: HTMLElement; trackId: string; paramId: string; totalTicks: number; grid:number; def: AutomationParamDef } | null {
  if (!(target instanceof Element)) return null;
  const body = target.closest<HTMLElement>("[data-auto-body]");
  const dock=body?.closest<HTMLElement>("[data-auto-dock-track]");
  if(!body||!dock||Number(dock.dataset.autoGeneration)!==currentGeneration())return null;
  const key = body.dataset.autoBody ?? "";
  const trackId=dock.dataset.autoDockTrack??"";
  if(!trackId||!key.startsWith(trackId+":"))return null;
  const paramId=key.slice(trackId.length+1);
  const def=studioEngine.getAutomationParamDefs(trackId).find(item=>item.id===paramId);
  if (!def) return null;
  return { body, trackId, paramId, totalTicks: studioEngine.getTotalTicks(), grid:Math.max(0,Number(dock.dataset.autoGrid??120)), def };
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

function onModeChange(event:Event):void{
  const target=event.target;
  if(!(target instanceof HTMLSelectElement)||!target.matches("[data-auto-record-mode]"))return;
  if(!target.closest("#st-mixer,#st-pr-auto-dock,#st-arr-auto-dock"))return;
  const value=target.value;
  if(!["off","read","touch","latch"].includes(value))return;
  try{
    if(!studioEngine.isActive()||studioEngine.isProjectMutationPending())throw Error("Wait for the project to finish loading");
    studioEngine.setAutomationRecordMode(value as ReturnType<typeof studioEngine.getAutomationRecordMode>);
  }catch(error){reportError(error);}
  for(const select of document.querySelectorAll<HTMLSelectElement>("[data-auto-record-mode]"))
    select.value=studioEngine.getAutomationRecordMode();
}
function onDockClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const undo = target.closest?.("[data-auto-undo]");
  const redo = target.closest?.("[data-auto-redo]");
  if (!undo && !redo) return;
  const dock = (undo ?? redo) as HTMLElement;
  if (!dock.closest("[data-auto-dock-track]")) return;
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
  if (!lane || event.button !== 0 || drag || !studioEngine.isActive() || studioEngine.isProjectMutationPending()) return;
  const target = event.target as HTMLElement;
  const pointEl = target.closest<HTMLElement>("[data-auto-point]");
  const tick = pointEl ? Math.round(Number(pointEl.dataset.autoPoint)) : -1;
  selectedTick = tick >= 0 ? tick : null;
  selectedScope = tick >= 0 ? {trackId:lane.trackId,paramId:lane.paramId,generation:currentGeneration()} : null;
  const scopeKey = `${lane.trackId}:${lane.paramId}`;
  for (const el of document.querySelectorAll<HTMLElement>("[data-auto-point]")) {
    const match = tick >= 0 && el.closest("[data-auto-body]")?.getAttribute("data-auto-body") === scopeKey && Math.round(Number(el.dataset.autoPoint)) === tick;
    el.classList.toggle("is-selected", el === pointEl || match);
  }
  (pointEl??lane.body).focus({preventScroll:true});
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
    grid:lane.grid,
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
    { totalTicks: drag.totalTicks, param: drag.def, grid: drag.grid }, event.clientX, event.clientY);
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
  if (current.generation !== currentGeneration()||!current.body.isConnected||current.totalTicks!==studioEngine.getTotalTicks()||current.trackId!==studioEngine.getFocusedTrack().id) return;
  try {
    if (current.originTick >= 0) {
      if (!current.active || !preview) return;
      const position=lanePositionFromEvent(current.body,{totalTicks:current.totalTicks,param:current.def,grid:current.grid},event.clientX,event.clientY);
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
        { totalTicks: current.totalTicks, param: current.def, grid: current.grid }, event.clientX, event.clientY);
      const points = lanePoints(current.trackId, current.paramId).filter(point => point.tick !== position.tick);
      points.push({ tick: position.tick, value: position.value, curve: "linear" });
      points.sort((a, b) => a.tick - b.tick);
      commitLane(current.trackId, current.paramId, points);
      selectedTick = position.tick;
      selectedScope = { trackId: current.trackId, paramId: current.paramId, generation: current.generation };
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
  if(event.key==="Escape"&&drag){onPointerCancel({pointerId:drag.pointer} as PointerEvent);event.preventDefault();event.stopImmediatePropagation();return;}
  const lane = dockLaneOf(event.target);
  if(lane&&(event.metaKey||event.ctrlKey)&&["z","y"].includes(event.key.toLowerCase())){
    event.preventDefault();event.stopImmediatePropagation();
    try{if(event.shiftKey||event.key.toLowerCase()==="y")studioEngine.automationRedo(currentGeneration());
      else studioEngine.automationUndo(currentGeneration());rerenderDock();}
    catch(error){reportError(error);}
    return;
  }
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

export interface AutomationFocusSnapshot {
  trackId: string;
  paramFilter: string;
  surface: string;
  kind: "undo" | "redo" | "mode" | "body" | "point";
  bodyKey?: string;
  pointTick?: string;
}

export function captureAutomationFocus(active: Element | null = typeof document !== "undefined" ? document.activeElement : null): AutomationFocusSnapshot | null {
  if (!(active instanceof HTMLElement)) return null;
  const dock = active.closest<HTMLElement>("[data-auto-dock-track]");
  const trackId = dock?.dataset.autoDockTrack;
  if (!dock || !trackId) return null;
  let kind: AutomationFocusSnapshot["kind"] | null = null;
  let bodyKey: string | undefined;
  let pointTick: string | undefined;
  if (active.matches("[data-auto-undo]")) kind = "undo";
  else if (active.matches("[data-auto-redo]")) kind = "redo";
  else if (active.matches("[data-auto-record-mode]")) kind = "mode";
  else if (active.matches("[data-auto-point]")) {
    kind = "point";
    bodyKey = active.closest<HTMLElement>("[data-auto-body]")?.dataset.autoBody;
    pointTick = active.dataset.autoPoint;
  } else if (active.matches("[data-auto-body]")) {
    kind = "body";
    bodyKey = active.dataset.autoBody;
  }
  if (!kind) return null;
  return {
    trackId,
    paramFilter: dock.dataset.autoParamFilter ?? "",
    surface: dock.dataset.autoSurface ?? "",
    kind,
    bodyKey,
    pointTick
  };
}

export function restoreAutomationFocus(snapshot: AutomationFocusSnapshot | null, scope: ParentNode = document): void {
  if (!snapshot) return;
  const docks = Array.from(scope.querySelectorAll<HTMLElement>("[data-auto-dock-track]"));
  const nextDock = docks.find(d =>
    d.dataset.autoDockTrack === snapshot.trackId &&
    (d.dataset.autoParamFilter ?? "") === snapshot.paramFilter &&
    (d.dataset.autoSurface ?? "") === snapshot.surface
  ) ?? docks.find(d => d.dataset.autoDockTrack === snapshot.trackId);
  if (!nextDock) return;
  let target: HTMLElement | null = null;
  if (snapshot.kind === "undo") {
    target = nextDock.querySelector<HTMLElement>("[data-auto-undo]:not(:disabled)") ?? nextDock.querySelector<HTMLElement>("[data-auto-redo]:not(:disabled)") ?? nextDock.querySelector<HTMLElement>("[data-auto-body]");
  } else if (snapshot.kind === "redo") {
    target = nextDock.querySelector<HTMLElement>("[data-auto-redo]:not(:disabled)") ?? nextDock.querySelector<HTMLElement>("[data-auto-undo]:not(:disabled)") ?? nextDock.querySelector<HTMLElement>("[data-auto-body]");
  } else if (snapshot.kind === "mode") {
    target = nextDock.querySelector<HTMLElement>("[data-auto-record-mode]");
  } else if (snapshot.kind === "point" && snapshot.bodyKey) {
    const b = nextDock.querySelector<HTMLElement>(`[data-auto-body="${CSS.escape(snapshot.bodyKey)}"]`);
    target = (snapshot.pointTick ? b?.querySelector<HTMLElement>(`[data-auto-point="${CSS.escape(snapshot.pointTick)}"]`) : null) ?? b ?? nextDock.querySelector<HTMLElement>("[data-auto-body]");
  } else if (snapshot.kind === "body" && snapshot.bodyKey) {
    target = nextDock.querySelector<HTMLElement>(`[data-auto-body="${CSS.escape(snapshot.bodyKey)}"]`);
  }
  target?.focus({ preventScroll: true });
}

function rerenderDock(): void {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  for(const dock of document.querySelectorAll<HTMLElement>("[data-auto-dock-track]")){
    const trackId=dock.dataset.autoDockTrack;
    if(!trackId||Number(dock.dataset.autoGeneration)!==currentGeneration()||trackId!==studioEngine.getFocusedTrack().id)continue;
    const snapshot = active && dock.contains(active) ? captureAutomationFocus(active) : null;
    const color=getComputedStyle(dock).getPropertyValue("--clip-color").trim()||"#f0a233";
    const piano=dock.dataset.autoParamFilter?{paramId:dock.dataset.autoParamFilter,grid:Number(dock.dataset.autoGrid),width:Number(dock.dataset.autoWidth),surface:dock.dataset.autoSurface==="arrangement"?"arrangement" as const:undefined}:undefined;
    const parent=dock.parentElement,scrollLeft=parent?.scrollLeft??0;
    const markerParent=parent;
    dock.outerHTML=renderStudioAutomationHtml(trackId,color,piano);
    if(parent)parent.scrollLeft=scrollLeft;
    if (snapshot && markerParent) restoreAutomationFocus(snapshot, markerParent);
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
