// Strict persisted automation contract. No renderer or editor side effects.
import { SYNTH_PARAMS } from "../engine/params";
import { MAX_POINTS_PER_LANE, type AutomationPoint } from "./automation/model";
import { MAX_TOTAL_POINTS } from "./automation/lane-editor";

export type ProjectAutomation = Readonly<Record<string, Readonly<Record<string, readonly Readonly<AutomationPoint>[]>>>>;
export const MAX_AUTOMATION_LANES = 4096;
function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function safeKey(key: string): boolean {
  return key.length > 0 && key.length <= 128 && !key.includes("\u0000") &&
    key !== "__proto__" && key !== "constructor" && key !== "prototype";
}
function bounds(param: string): [number, number] | null {
  if (param === "volume") return [0,1];
  if (param === "pan") return [-1,1];
  const match = /^(instrument|fx):([A-Za-z0-9_]+)$/.exec(param);
  if (!match || !Object.prototype.hasOwnProperty.call(SYNTH_PARAMS,match[2])) return null;
  const def = SYNTH_PARAMS[match[2]];
  return !def.type && typeof def.min === "number" && typeof def.max === "number" &&
    Number.isFinite(def.min) && Number.isFinite(def.max) && def.max >= def.min
    ? [def.min,def.max] : null;
}
/** Reject rather than clamp, sort, truncate or discard imported automation. */
export function validateProjectAutomation(raw: unknown, tracks: readonly {id:string}[], totalTicks: number): ProjectAutomation {
  if (!record(raw) || !Number.isSafeInteger(totalTicks) || totalTicks < 1) throw Error("Invalid automation map");
  const ids = new Set(tracks.map(track=>track.id));
  const result: Record<string,Record<string,readonly Readonly<AutomationPoint>[]>> = Object.create(null);
  let count=0, lanes=0;
  for (const [trackId, rawLanes] of Object.entries(raw)) {
    if (!safeKey(trackId) || !ids.has(trackId) || !record(rawLanes)) throw Error("Invalid automation track");
    const output: Record<string,readonly Readonly<AutomationPoint>[]> = Object.create(null);
    const targets = new Set<string>();
    for (const [param, rawPoints] of Object.entries(rawLanes)) {
      const range = safeKey(param) ? bounds(param) : null;
      const target = param.replace(/^(instrument|fx):/,"");
      if (!range || targets.has(target) || !Array.isArray(rawPoints) ||
          rawPoints.length < 1 || rawPoints.length > MAX_POINTS_PER_LANE) throw Error("Invalid automation lane");
      targets.add(target);
      count += rawPoints.length;
      if (++lanes > MAX_AUTOMATION_LANES || count > MAX_TOTAL_POINTS) throw Error("Automation project budget exceeded");
      const points: Readonly<AutomationPoint>[] = [];
      let previous=-1;
      for (const point of rawPoints) {
        if (!record(point) || typeof point.tick !== "number" || !Number.isSafeInteger(point.tick) ||
            point.tick <= previous || point.tick > totalTicks ||
            typeof point.value !== "number" || !Number.isFinite(point.value) ||
            point.value < range[0] || point.value > range[1] ||
            (point.curve !== "linear" && point.curve !== "stepped")) throw Error("Invalid automation point");
        previous=point.tick;
        points.push(Object.freeze({tick:point.tick,value:point.value,curve:point.curve}));
      }
      output[param]=Object.freeze(points);
    }
    if (!Object.keys(output).length) throw Error("Empty automation track");
    result[trackId]=Object.freeze(output);
  }
  return Object.freeze(result);
}
export function hasProjectAutomation(value: ProjectAutomation | undefined): boolean {
  return !!value && Object.keys(value).length > 0;
}
export function requireAutomationRenderer(value: ProjectAutomation | undefined, enabled=false): void {
  if (!hasProjectAutomation(value)) return;
  if (!enabled) throw Error("Automation renderer is not enabled in this validation candidate.");
  for (const lanes of Object.values(value ?? {})) {
    for (const param of Object.keys(lanes)) {
      if (param !== "volume" && param !== "pan")
        throw Error("This renderer supports only volume and pan automation.");
    }
  }
}
