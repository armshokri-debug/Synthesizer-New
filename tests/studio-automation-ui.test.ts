import { describe, expect, test } from "bun:test";
import {
  formatAutoValue, laneCurvePath, lanePositionFromEvent, pointPercent,
  renderAutomationLaneHtml, type AutoLaneSpec
} from "../src/ui/automation/lane-render";
import { valueLabelFor } from "../src/ui/automation/lane-interactions";
import { customParamDef, mixerParamDefs, type AutomationPoint } from "../src/studio/automation/model";

const volume = mixerParamDefs()[0];
const pan = mixerParamDefs()[1];

function spec(points: AutomationPoint[], totalTicks = 1920, def = volume): AutoLaneSpec {
  return {
    trackId: "track-1",
    paramId: def.id,
    param: def,
    points,
    totalTicks,
    color: "#e24c44",
    selectedTicks: [],
    grid: 120
  };
}

describe("automation lane rendering", () => {
  test("empty lanes render the chassis without a curve or handles", () => {
    const html = renderAutomationLaneHtml(spec([]));
    expect(html).toContain('data-auto-lane="track-1:volume"');
    expect(html).toContain('data-auto-body="track-1:volume"');
    expect(html).toContain('aria-label="Volume automation lane"');
    expect(laneCurvePath(spec([]))).toBe("");
    expect((html.match(/data-auto-point=/g) ?? []).length).toBe(0);
  });

  test("points render as accessible handles with position and selection state", () => {
    const points: AutomationPoint[] = [
      { tick: 0, value: 0.2, curve: "linear" },
      { tick: 960, value: 0.8, curve: "stepped" }
    ];
    const selected = spec(points, 1920, volume);
    selected.selectedTicks = [0];
    const html = renderAutomationLaneHtml(selected);
    expect((html.match(/data-auto-point=/g) ?? []).length).toBe(2);
    expect(html).toContain('data-auto-point="0"');
    expect(html).toContain('data-auto-param="volume"');
    expect(html).toContain('data-auto-track="track-1"');
    expect(html).toContain('class="st-auto-point is-selected"');
    expect(html).toContain('class="st-auto-point is-stepped"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Volume automation point at tick 960, value 0.80 lin"');
    expect(html).toContain("left:0.000%;top:80.000%");
    expect(html).toContain("left:50.000%;top:20.000%");
  });

  test("the curve path is linear between points and holds the last value to the end", () => {
    const path = laneCurvePath(spec([
      { tick: 0, value: 0.2, curve: "linear" },
      { tick: 960, value: 0.8, curve: "linear" }
    ]));
    expect(path).toBe("M 0.00 80.00 L 500.00 20.00 L 1000.00 20.00");
  });

  test("stepped segments draw a horizontal hold then a vertical jump", () => {
    const path = laneCurvePath(spec([
      { tick: 0, value: 0.2, curve: "linear" },
      { tick: 960, value: 0.8, curve: "stepped" }
    ]));
    expect(path).toBe("M 0.00 80.00 L 500.00 80.00 L 500.00 20.00 L 1000.00 20.00");
  });

  test("point positions map ticks and values into the lane box", () => {
    expect(pointPercent(spec([{ tick: 480, value: 0.5, curve: "linear" }]), { tick: 480, value: 0.5, curve: "linear" }))
      .toEqual({ left: 25, top: 50 });
  });

  test("value labels follow the existing Studio formats", () => {
    expect(formatAutoValue(volume, 0.8)).toBe("0.80 lin");
    expect(formatAutoValue(pan, 0)).toBe("C");
    expect(formatAutoValue(pan, -0.5)).toBe("L50");
    expect(formatAutoValue(pan, 1)).toBe("R100");
    expect(formatAutoValue(customParamDef("fx:reverbOut", "Reverb", "fx", 0, 1, 0, "%"), 0.25)).toBe("0.25 %");
    expect(valueLabelFor(volume, 0.5)).toBe("0.50 lin");
  });

  test("pointer positions map deterministically to snapped ticks and clamped values", () => {
    const body = {
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 100, width: 1000, height: 100, x: 0, y: 0 })
    } as unknown as HTMLElement;
    const position = lanePositionFromEvent(body, { totalTicks: 1920, param: volume, grid: 120 }, 500, 25);
    expect(position.tick).toBe(960);
    expect(position.value).toBeCloseTo(0.75, 10);
    const panCenter = lanePositionFromEvent(body, { totalTicks: 1920, param: pan, grid: 120 }, 250, 50);
    expect(panCenter.value).toBe(0);
    expect(formatAutoValue(pan, panCenter.value)).toBe("C");
    const outOfRange = lanePositionFromEvent(body, { totalTicks: 1920, param: volume, grid: 120 }, -50, 200);
    expect(outOfRange.tick).toBe(0);
    expect(outOfRange.value).toBe(0);
  });
});
