import { describe, expect, test } from "bun:test";
import {
  dbFromVolume,
  fmtDb,
  fmtPan,
  fmtPanSpoken,
  faderKeyStep,
  isDoubleTap,
  volumeFromDb,
  volumeFromDbText,
  masterVolumeFromDbText
} from "../src/ui/mixer-format";
import { renderMixerHtml } from "../src/ui/studio-mixer-view";
import "../src/ui/studio-mixer-interactions";
import type { SY1TrackEngine } from "../src/studio/track-engine";

function fakeTrack(overrides: Record<string, unknown> = {}): SY1TrackEngine {
  return {
    id: "track-1",
    name: "Lead",
    machineId: "sy1",
    presetName: "Init",
    volume: 0.8,
    pan: -0.5,
    mute: false,
    solo: false,
    armed: true,
    midiChannel: 0,
    isDrumTrack: () => false,
    getNoteCount: () => 3,
    ...overrides
  } as unknown as SY1TrackEngine;
}

const colors = ["#e24c44", "#47b87a", "#f0a233"];
const colorOf = (i: number) => colors[i % colors.length];

describe("mixer formatting helpers", () => {
  test("dB labels keep the existing amplitude law", () => {
    expect(fmtDb(1)).toBe("+0.0 dB");
    expect(fmtDb(0.5)).toBe("-6.0 dB");
    expect(fmtDb(2)).toBe("+6.0 dB");
    expect(fmtDb(0.001)).toBe("-∞ dB");
    expect(fmtDb(0)).toBe("-∞ dB");
  });

  test("pan labels keep the existing L/R format", () => {
    expect(fmtPan(0)).toBe("C");
    expect(fmtPan(0.03)).toBe("C");
    expect(fmtPan(-0.5)).toBe("L50");
    expect(fmtPan(1)).toBe("R100");
    expect(fmtPanSpoken(0)).toBe("center");
    expect(fmtPanSpoken(-0.5)).toBe("left 50");
    expect(fmtPanSpoken(0.26)).toBe("right 26");
  });

  test("typed dB values convert through the same law and clamp to the fader", () => {
    expect(volumeFromDbText("-6")).toBeCloseTo(0.501, 3);
    expect(volumeFromDbText("-6.0 dB")).toBeCloseTo(0.501, 3);
    expect(volumeFromDbText("+0.0")).toBe(1);
    expect(volumeFromDbText("-∞")).toBe(0);
    expect(volumeFromDbText("-inf")).toBe(0);
    expect(volumeFromDbText("+3.5dB")).toBe(1);
    expect(volumeFromDbText("-70")).toBe(0.001);
    expect(volumeFromDbText("abc")).toBeNull();
    expect(volumeFromDbText("")).toBeNull();
    expect(volumeFromDb(-60)).toBe(0.001);
    expect(volumeFromDb(0)).toBe(1);
    expect(volumeFromDb(10)).toBe(1);
  });

  test("dB round-trips through the fader range", () => {
    for (const vol of [1, 0.794, 0.251, 0.0631]) {
      expect(volumeFromDb(dbFromVolume(vol))).toBeCloseTo(vol, 2);
    }
    expect(dbFromVolume(0)).toBe(-60);
    expect(dbFromVolume(1)).toBe(0);
  });

  test("keyboard steps: dB on volume, slider units on pan, unhandled keys pass through", () => {
    expect(faderKeyStep("volume", "ArrowUp", true)).toBe(0.5);
    expect(faderKeyStep("volume", "ArrowDown", true)).toBe(-0.5);
    expect(faderKeyStep("volume", "PageUp", false)).toBe(1);
    expect(faderKeyStep("volume", "PageDown", false)).toBe(-1);
    expect(faderKeyStep("volume", "ArrowUp", false)).toBeNull();
    expect(faderKeyStep("pan", "ArrowLeft", true)).toBe(-0.05);
    expect(faderKeyStep("pan", "ArrowRight", true)).toBe(0.05);
    expect(faderKeyStep("pan", "ArrowLeft", false)).toBeNull();
    expect(faderKeyStep("pan", "PageUp", false)).toBeNull();
  });

  test("double-tap detection needs the same target within the gap", () => {
    const t0 = { key: "vol:track-1", t: 1000 };
    expect(isDoubleTap(t0, "vol:track-1", 1200)).toBe(true);
    expect(isDoubleTap(t0, "vol:track-1", 1350)).toBe(true);
    expect(isDoubleTap(t0, "vol:track-1", 1351)).toBe(false);
    expect(isDoubleTap(t0, "vol:track-2", 1200)).toBe(false);
    expect(isDoubleTap(null, "vol:track-1", 1100)).toBe(false);
  });
});

describe("mixer view contract", () => {
  const t1 = fakeTrack();
  const t2 = fakeTrack({
    id: "track-2",
    name: "Drums",
    machineId: "kerman",
    presetName: "Studio Kit",
    volume: 0.64,
    pan: 0.26,
    mute: true,
    solo: true,
    armed: false,
    midiChannel: 3,
    isDrumTrack: () => true,
    getNoteCount: () => 12
  });

  const html = renderMixerHtml([t1, t2], t1, 0.5, -6, colorOf);

  test("renders exactly one strip per track plus a master strip", () => {
    expect((html.match(/class="st-mix-strip/g) || []).length).toBe(3);
    expect((html.match(/st-mix-strip is-master/g) || []).length).toBe(1);
    expect((html.match(/data-mix-track="track-1"/g) || []).length).toBe(1);
    expect((html.match(/data-mix-track="track-2"/g) || []).length).toBe(1);
  });

  test("keeps exactly one live meter per strip (panel meter cache contract)", () => {
    expect((html.match(/data-st-meter=/g) || []).length).toBe(3);
    expect(html).toContain('data-st-meter="track-1"');
    expect(html).toContain('data-st-meter="track-2"');
    expect(html).toContain('data-st-meter="master"');
  });

  test("keeps every panel action and range contract per strip", () => {
    for (const id of ["track-1", "track-2"]) {
      expect(html).toContain(`data-st-action="focus-track" data-track-id="${id}"`);
      for (const action of ["toggle-mute", "toggle-solo", "toggle-arm"]) {
        expect(html).toContain(`data-st-action="${action}" data-track-id="${id}"`);
      }
      expect((html.match(new RegExp(`data-st-range="volume" data-track-id="${id}"`, "g")) || []).length).toBe(1);
      expect((html.match(new RegExp(`data-st-range="pan" data-track-id="${id}"`, "g")) || []).length).toBe(1);
      expect(html).toContain(`data-st-db-lbl="${id}"`);
      expect(html).toContain(`data-st-pan-lbl="${id}"`);
      expect(html).toContain(`data-st-select="channel" data-track-id="${id}"`);
    }
  });

  test("reports mute/solo/arm state through aria-pressed", () => {
    // Track 1 is armed; track 2 is both muted and soloed.
    expect((html.match(/aria-pressed="true"/g) || []).length).toBe(3);
    expect(html).toContain('data-st-action="toggle-mute" data-track-id="track-2" aria-pressed="true"');
    expect(html).toContain('data-st-action="toggle-solo" data-track-id="track-2" aria-pressed="true"');
    expect(html).toContain('data-st-action="toggle-arm" data-track-id="track-1" aria-pressed="true"');
    expect(html).toContain('data-st-action="toggle-arm" data-track-id="track-2" aria-pressed="false"');
    expect(html).toContain('data-st-action="toggle-mute" data-track-id="track-1" aria-pressed="false"');
    expect(html).toContain('data-st-action="toggle-solo" data-track-id="track-1" aria-pressed="false"');
  });

  test("fader and dB readout follow the existing gain law", () => {
    expect(html).toContain('data-st-range="volume" data-track-id="track-1" aria-label="Lead mixer fader" aria-valuetext="-1.9 dB"');
    expect(html).toContain('value="0.80" data-st-range="volume" data-track-id="track-1"');
    expect(html).toContain('data-st-db-edit="track-1" value="-1.9 dB"');
    expect(html).toContain('data-st-db-edit="track-2" value="-3.9 dB"');
    expect(html).toContain('value="-0.50" data-st-range="pan" data-track-id="track-1"');
    expect(html).toContain('data-st-pan-lbl="track-1">L50</span>');
    expect(html).toContain('data-st-pan-lbl="track-2">R26</span>');
  });

  test("master strip keeps its identifiers and power-law dB", () => {
    expect(html).toContain('data-st-master-vol="1"');
    expect(html).toContain('id="st-master-db"');
    expect(html).toContain('id="st-master-preclip"');
    expect(html).toContain('id="st-master-trim"');
    expect(html).toContain('data-st-master-db-edit="1" value="-12.0 dB"');
    expect(html).toContain(">Trim -6 dB</option>");
    expect(html).toContain('<option value="-6" selected>Trim -6 dB</option>');
  });

  test("adds a navigator rail with one focus chip per track", () => {
    expect((html.match(/data-rail-track=/g) || []).length).toBe(2);
    expect(html).toContain('data-rail-track="track-1" data-st-action="focus-track" data-track-id="track-1" style="--trk-color:#e24c44" aria-label="Show track 1: Tehran" aria-current="true"');
    expect(html).toContain('data-rail-track="track-2" data-st-action="focus-track" data-track-id="track-2" style="--trk-color:#47b87a" aria-label="Show track 2: Kerman"');
    expect(html).toContain('aria-current="true"');
  });

  test("marks the focused strip and dims non-solo strips under solo", () => {
    expect(html).toContain('class="st-mix-strip is-focused is-solo-dimmed" data-mix-track="track-1"');
    expect(html).toContain('class="st-mix-strip" data-mix-track="track-2"');
  });

  test("channel selects preserve the existing All/1..16 options", () => {
    expect(html).toContain('<option value="0">Ch All</option>');
    expect(html).toContain('<option value="3" selected>Ch 3</option>');
  });

  test("strips carry group semantics and note metadata for identification", () => {
    expect(html).toContain('aria-label="Tehran channel strip"');
    expect(html).toContain('aria-label="Kerman channel strip"');
    expect(html).toContain('title="Lead · Init · 3 notes"');
    expect(html).toContain('title="Drums · Studio Kit · 12 hits"');
  });
});

test("master numeric entry inverts its squared gain law", () => {
  const vol = masterVolumeFromDbText("-12");
  expect(vol).toBeCloseTo(.501, 3);
  expect(fmtDb(vol! * vol!)).toBe("-12.0 dB");
  expect(masterVolumeFromDbText("-∞")).toBe(0);
  expect(masterVolumeFromDbText("invalid")).toBeNull();
});
