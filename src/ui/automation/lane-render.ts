/**
 * MOWJ Studio — Automation lane rendering.
 *
 * Deterministic HTML for one automation lane. The curve is an SVG polyline
 * built from the sorted points; point handles are absolutely positioned
 * buttons so the browser keeps stable element identity across re-renders and
 * the interaction module can update only what changed.
 *
 * Pure functions only; the visual language follows the Studio design tokens
 * (dark chassis, --st-accent highlights) via ./automation.css.
 */
import { escapeHtml } from "../../engine/params";
import {
  clampValue, evaluateLane, snapAutoTick,
  type AutomationParamDef, type AutomationPoint
} from "../../studio/automation/model";

export interface AutoLaneSpec {
  trackId: string;
  paramId: string;
  param: AutomationParamDef;
  points: readonly AutomationPoint[];
  totalTicks: number;
  color: string;
  selectedTicks: readonly number[];
  grid: number;
}

const LANE_HEIGHT = 96;

export function pointPercent(spec: AutoLaneSpec, point: AutomationPoint): { left: number; top: number } {
  const total = Math.max(1, spec.totalTicks);
  const left = Math.max(0, Math.min(100, point.tick / total * 100));
  const min = spec.param.min;
  const max = spec.param.max;
  const span = max > min ? max - min : 1;
  const norm = (point.value - min) / span;
  return { left, top: (1 - Math.max(0, Math.min(1, norm))) * 100 };
}

/** SVG polyline path across the lane, honoring linear vs stepped segments. */
export function laneCurvePath(spec: AutoLaneSpec): string {
  if (!spec.points.length) return "";
  const total = Math.max(1, spec.totalTicks);
  const path: string[] = [];
  let previous: AutomationPoint | null = null;
  for (const point of spec.points) {
    const position = pointPercent(spec, point);
    const x = (position.left / 100) * 1000; // viewBox 0 0 1000 100, scaled by CSS
    const y = point.value === point.value ? position.top : 50;
    if (!previous) {
      path.push(`M ${x.toFixed(2)} ${y.toFixed(2)}`);
    } else if (previous.curve === "stepped") {
      path.push(`L ${x.toFixed(2)} ${(pointPercent(spec, previous).top).toFixed(2)}`);
      path.push(`L ${x.toFixed(2)} ${y.toFixed(2)}`);
    } else {
      path.push(`L ${x.toFixed(2)} ${y.toFixed(2)}`);
    }
    previous = point;
  }
  // Hold the last value to the arrangement end.
  const last = spec.points[spec.points.length - 1];
  if (last.tick < spec.totalTicks) {
    const lastTop = pointPercent(spec, last).top;
    path.push(`L 1000.00 ${lastTop.toFixed(2)}`);
  }
  return path.join(" ");
}

export function renderAutomationLaneHtml(spec: AutoLaneSpec): string {
  const def = spec.param;
  const selected = new Set(spec.selectedTicks.map(tick => Math.round(tick)));
  const path = laneCurvePath(spec);
  const handles = spec.points.map(point => {
    const position = pointPercent(spec, point);
    const isSelected = selected.has(point.tick);
    return `<button type="button" class="st-auto-point${isSelected ? " is-selected" : ""}${point.curve === "stepped" ? " is-stepped" : ""}" data-auto-point="${point.tick}" data-auto-param="${escapeHtml(spec.paramId)}" data-auto-track="${escapeHtml(spec.trackId)}" aria-pressed="${isSelected}" aria-label="${escapeHtml(def.label)} automation point at tick ${point.tick}, value ${formatAutoValue(def, point.value)}" title="${escapeHtml(formatAutoValue(def, point.value))} · ${point.curve}" style="left:${position.left.toFixed(3)}%;top:${position.top.toFixed(3)}%"></button>`;
  }).join("");
  const valueNow = evaluateLane(spec.points, def, 0).value;
  return `<div class="st-auto-lane" data-auto-lane="${escapeHtml(spec.trackId)}:${escapeHtml(def.id)}" role="group" aria-label="${escapeHtml(def.label)} automation lane" style="--clip-color:${spec.color}">
    <div class="st-auto-head">
      <span class="st-auto-name" title="${escapeHtml(def.label)}">${escapeHtml(def.label)}</span>
      <span class="st-auto-value" data-auto-value="${escapeHtml(def.id)}">${escapeHtml(formatAutoValue(def, valueNow))}</span>
      <span class="st-auto-count">${spec.points.length}</span>
    </div>
    <div class="st-auto-body" data-auto-body="${escapeHtml(spec.trackId)}:${escapeHtml(def.id)}" tabindex="0" role="application" aria-label="${escapeHtml(def.label)} automation editor" title="Double-tap to add a point · drag points to edit · Delete removes selection">
      <svg class="st-auto-curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><path d="${path}"/></svg>
      ${handles}
    </div>
  </div>`;
}

/** Value text with the parameter's natural unit, matching the Studio labels. */
export function formatAutoValue(def: AutomationParamDef, value: number): string {
  const clamped = clampValue(def, value);
  if (def.id === "pan") {
    if (Math.abs(clamped) < 0.04) return "C";
    return clamped < 0 ? `L${Math.round(-clamped * 100)}` : `R${Math.round(clamped * 100)}`;
  }
  if(def.id==="instrument:cutoff")return `${Math.round(clamped)} Hz`;
  if(def.id==="fx:delayMix"||def.id==="fx:revMix")return `${Math.round(clamped*100)}%`;
  return `${clamped.toFixed(2)}${def.unit ? ` ${def.unit}` : ""}`;
}

/** Pure mapping from a lane-body click to tick/value, used by the interactions module. */
export function lanePositionFromEvent(
  body: HTMLElement,
  spec: { totalTicks: number; param: AutomationParamDef; grid: number },
  clientX: number,
  clientY: number
): { tick: number; value: number } {
  const rect = body.getBoundingClientRect();
  const ratioX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  const ratioY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  const tick = snapAutoTick(
    Math.max(0, Math.min(1, ratioX)) * spec.totalTicks,
    spec.grid
  );
  const clampedRatio = Math.max(0, Math.min(1, ratioY));
  const span = spec.param.max - spec.param.min;
  const value = clampValue(spec.param, spec.param.max - clampedRatio * (span > 0 ? span : 1));
  return { tick: Math.max(0,Math.min(spec.totalTicks,Math.round(tick))), value };
}

export function autoLaneHeightPx(): number {
  return LANE_HEIGHT;
}
