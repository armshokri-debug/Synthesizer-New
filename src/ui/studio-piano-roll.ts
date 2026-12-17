/**
 * SY-1 Studio — Integrated MIDI Piano Roll & Drum Grid Editor
 *
 * Clean, edge-to-edge DAW piano roll rendered directly inside the resizable
 * bottom dock (no decorative card wrapper):
 * - Synth tracks: sticky audition piano keyboard (C6 down to C2, auto-expands
 *   to fit notes, crisp C + F pitch orientation labels)
 * - Drum Machine tracks: authentic 8-lane Drum Grid mapped to GM DRUM_NOTES
 *   (KICK..BELL or machine/kit custom labels like DOHOL..SENJ)
 * - Explicit Pointer/Pencil tools, selection (click / Shift+click), drag-move
 *   (pitch/lane + snapped tick), drag-resize (right handle), explicit delete
 *   (Delete/Backspace, toolbar, or long-press/right-click menu)
 * - Copy, cut and paste of note groups with relative pitch, timing and velocity
 * - Quantization with strength, snap grid, swing and deterministic humanization
 * - Logic Pro iPad-style Velocity Editing Mode (vertical drag directly on notes
 *   or touch-friendly Velocity Lane, full 1–127 MIDI range, precise numeric input,
 *   relative multi-note velocity preservation)
 * - Snap selector (Off, 1/4, 1/8, 1/16, 1/32), Quantize button, Horizontal zoom
 * - A long stationary press on a note opens the note menu on touch, so a
 *   single accidental tap can never delete or destroy a note.
 */

import { DRUM_NOTES, DrumVoice, drumVoiceForNote } from "../engine/drums";
import { escapeHtml } from "../engine/params";
import { studioEngine } from "../studio/studio-engine";
import { getDrumLabelsForTrack, getStudioMachineDef } from "../studio/track-engine";
import {
  STUDIO_PPQ,
  STUDIO_QUANTIZE_OPTIONS,
  STUDIO_SNAP_OPTIONS,
  STUDIO_TICKS_PER_BAR,
  StudioNoteSpan
} from "../studio/types";

import { DEFAULT_MIDI_VELOCITY, MIN_MIDI_VELOCITY, MAX_MIDI_VELOCITY, clampMidiVelocity, velocityToMidi, midiToVelocity, applyRelativeVelocityDelta, applyNumericVelocity } from "./studio-note-velocity";
export { MIN_MIDI_VELOCITY, MAX_MIDI_VELOCITY, clampMidiVelocity, velocityToMidi, midiToVelocity, applyRelativeVelocityDelta, applyNumericVelocity } from "./studio-note-velocity";

import { noteClipboardPaste, noteSelectionCopy, noteSelectionCut, type NoteClipboard } from "../studio/midi-note-clipboard";
import { humanizeNoteSpans, quantizeNoteSpans, swingNoteSpans } from "../studio/midi-groove";
import { ensureStudioAutomationDock,renderStudioAutomationHtml } from "./automation/studio-automation-dock";

import { boundedNoteMove, findNotesInMarquee, midiNoteLabel, remapEditedSelection, snapTickValue, type MarqueeBox } from "./studio-note-edit";
export { boundedNoteMove, computeQuantizedSelectionRemap, findNotesInMarquee, midiNoteLabel, remapEditedSelection, snapTickValue, type MarqueeBox } from "./studio-note-edit";

const BLACK_KEY_PC = new Set([1, 3, 6, 8, 10]);

/** Top-to-bottom drum voice ordering in the Drum Grid (high percussion top, kick bottom). */
const DRUM_GRID_ORDER: readonly DrumVoice[] = ["bell", "oh", "tom", "ch", "clap", "snare", "rim", "kick"];

let editWholeTrack=true;
let editorLane="velocity";
const trackWide=(trackId:string)=>editorLane!=="velocity"||editWholeTrack||!studioEngine.regions.current(trackId);
const editorNotes = (trackId: string) => trackWide(trackId)?studioEngine.regions.wholeTrackNotes(trackId):studioEngine.regions.editorNotes(trackId);
const editorLength=(trackId:string)=>trackWide(trackId)?studioEngine.getTotalTicks():studioEngine.regions.editorLength(trackId);

export const PR_ROW_HEIGHT = 20;
const PR_DRUM_ROW_HEIGHT = 26;
const BASE_BAR_PX = 160;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;

function velocitySummary(
  spans: readonly StudioNoteSpan[],
  selectedIndices: ReadonlySet<number>
): { count: number; avg: number; min: number; max: number; text: string } {
  let sum = 0;
  let count = 0;
  let minV = MAX_MIDI_VELOCITY;
  let maxV = MIN_MIDI_VELOCITY;
  selectedIndices.forEach((idx) => {
    const s = spans[idx];
    if (!s) return;
    const m = velocityToMidi(s.velocity);
    sum += m;
    count++;
    if (m < minV) minV = m;
    if (m > maxV) maxV = m;
  });
  if (count === 0) {
    return { count: 0, avg: state.defaultVelocityMidi, min: state.defaultVelocityMidi, max: state.defaultVelocityMidi, text: "—" };
  }
  const avg = clampMidiVelocity(sum / count);
  const text = minV === maxV ? String(avg) : `${minV}–${maxV}`;
  return { count, avg, min: minV, max: maxV, text };
}

function velMidiToLanePct(midiVel: number): number {
  return (clampMidiVelocity(midiVel) / MAX_MIDI_VELOCITY) * 100;
}

function velMidiToOpacity(midiVel: number): string {
  const norm = clampMidiVelocity(midiVel) / MAX_MIDI_VELOCITY;
  return (0.28 + 0.72 * norm).toFixed(3);
}

function clientYToMidiVelocity(clientY: number, rect: DOMRect): number {
  const pad = 2;
  const usable = Math.max(1, rect.height - pad * 2);
  const norm = Math.max(0, Math.min(1, 1 - (clientY - (rect.top + pad)) / usable));
  return clampMidiVelocity(MIN_MIDI_VELOCITY + norm * (MAX_MIDI_VELOCITY - MIN_MIDI_VELOCITY));
}

export interface PianoRollState {
  snapTicks: number;
  quantizeTicks: number;
  quantizeStrength: number;
  swingPercent: number;
  humanizeTiming: number;
  humanizeVelocity: number;
  humanizeSeed: number;
  clipboard: NoteClipboard | null;
  zoom: number;
  pitchZoom: number;
  selectedIndices: Set<number>;
  multiSelectMode: boolean;
  drawMode: boolean;
  audition: boolean;
  velMode: boolean;
  defaultVelocityMidi: number;
  scrollLeft: number;
  scrollTop: number;
  hasInitialScroll: boolean;
}

const state: PianoRollState = {
  snapTicks: 120, // default 1/16
  quantizeTicks: 120, // default 1/16 (independent from snapTicks)
  quantizeStrength: 100,
  swingPercent: 0,
  humanizeTiming: 0,
  humanizeVelocity: 0,
  humanizeSeed: 1,
  clipboard: null,
  zoom: 1,
  pitchZoom: 1,
  selectedIndices: new Set<number>(),
  multiSelectMode: false,
  drawMode: false,
  audition: true,
  velMode: false,
  defaultVelocityMidi: DEFAULT_MIDI_VELOCITY,
  scrollLeft: 0,
  scrollTop: 0,
  hasInitialScroll: false
};

let lastTrackId = "";
let lastProjectGeneration=-1;
let lastWasDrum = false;

export function getPianoRollState(): Readonly<PianoRollState> {
  return state;
}

export function setPianoRollSnap(snapTicks: number): void {
  state.snapTicks = Math.max(0, Math.round(snapTicks));
}

export function setPianoRollQuantize(quantizeTicks: number): void {
  state.quantizeTicks = Math.max(1, Math.round(quantizeTicks));
}

export function setPianoRollZoom(zoom: number): void {
  state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(zoom * 100) / 100));
}

export function setPianoRollVelocityMode(enabled: boolean): void {
  state.velMode = !!enabled;
}

export function setPianoRollMultiSelectMode(enabled: boolean): void {
  state.multiSelectMode = !!enabled;
}

export function clearPianoRollSelection(): void {
  state.selectedIndices.clear();
}

export function selectAllPianoRollNotes(trackId = studioEngine.getFocusedTrack().id): number {
  const spans = editorNotes(trackId);
  state.selectedIndices.clear();
  for (let i = 0; i < spans.length; i++) state.selectedIndices.add(i);
  return spans.length;
}

function computePitchRange(spans: StudioNoteSpan[]): { minMidi: number; maxMidi: number } {
  let minMidi = 36; // C2
  let maxMidi = 84; // C6
  for (const s of spans) {
    if (s.midi - 2 < minMidi) minMidi = Math.max(12, s.midi - 2);
    if (s.midi + 2 > maxMidi) maxMidi = Math.min(108, s.midi + 2);
  }
  return { minMidi, maxMidi };
}

function barWidthPx(): number {
  return Math.round(BASE_BAR_PX * state.zoom);
}

interface RowSpec {
  midi: number;
  label: string;
  subHint: boolean;
  isBlack: boolean;
  isAccentLine: boolean;
}

function buildRowsForTrack(spans: StudioNoteSpan[]): {
  isDrum: boolean;
  rowHeight: number;
  keyColWidth: number;
  rows: RowSpec[];
  midiToRowIndex: Map<number, number>;
} {
  const track = studioEngine.getFocusedTrack();
  const isDrum = track.isDrumTrack();

  if (isDrum) {
    const labels = getDrumLabelsForTrack(track.machineId, track.patch, track.presetId);
    const rows: RowSpec[] = [];
    const seen = new Set<number>();
    for (const v of DRUM_GRID_ORDER) {
      const midi = DRUM_NOTES[v];
      seen.add(midi);
      rows.push({
        midi,
        label: labels[v],
        subHint: false,
        isBlack: v === "ch" || v === "rim" || v === "clap",
        isAccentLine: v === "kick" || v === "snare"
      });
    }
    // Include any additional MIDI pitches present in recorded spans so nothing is ever invisible
    const extras: number[] = [];
    for (const s of spans) {
      if (!seen.has(s.midi)) {
        seen.add(s.midi);
        extras.push(s.midi);
      }
    }
    extras.sort((a, b) => b - a);
    for (const midi of extras) {
      const dv = drumVoiceForNote(midi);
      rows.push({
        midi,
        label: dv ? `${labels[dv]} (${midi})` : midiNoteLabel(midi),
        subHint: true,
        isBlack: false,
        isAccentLine: false
      });
    }
    const midiToRowIndex = new Map<number, number>();
    rows.forEach((r, idx) => midiToRowIndex.set(r.midi, idx));
    return { isDrum: true, rowHeight: PR_DRUM_ROW_HEIGHT, keyColWidth: 76, rows, midiToRowIndex };
  }

  const { minMidi, maxMidi } = computePitchRange(spans);
  const rows: RowSpec[] = [];
  const midiToRowIndex = new Map<number, number>();
  for (let midi = maxMidi; midi >= minMidi; midi--) {
    const pc = ((midi % 12) + 12) % 12;
    const isBlack = BLACK_KEY_PC.has(pc);
    const isC = pc === 0;
    const isF = pc === 5;
    midiToRowIndex.set(midi, rows.length);
    rows.push({
      midi,
      label: isC || isF ? midiNoteLabel(midi) : "",
      subHint: isF,
      isBlack,
      isAccentLine: isC
    });
  }
  return { isDrum: false, rowHeight: PR_ROW_HEIGHT, keyColWidth: 56, rows, midiToRowIndex };
}

function formatNoteDisplayLabel(noteName: string, velMidi: number, widthPx: number, velMode: boolean): string {
  if (velMode) {
    if (widthPx >= 48) return `${noteName} · ${velMidi}`;
    return String(velMidi);
  }
  return widthPx >= 28 ? noteName : "";
}

export function renderPianoRollHtml(dockHeadHtml = "", editorWidth = 0): string {
  ensureStudioAutomationDock();
  const tr = studioEngine.getTransportSnapshot();
  const track = studioEngine.getFocusedTrack();
  const automationDefs=studioEngine.getAutomationParamDefs(track.id);
  if(editorLane!=="velocity"&&!automationDefs.some(def=>def.id===editorLane))editorLane="velocity";
  const mDef = getStudioMachineDef(track.machineId);
  const isDrum = track.isDrumTrack();
  const selectedRegion=studioEngine.regions.current(track.id);
  const whole=trackWide(track.id);
  const region = whole?undefined:selectedRegion;
  const editorId = region?.id ?? track.id+':'+track.machineId;
  const generation=studioEngine.projectSession.getGeneration();
  if (editorId !== lastTrackId || isDrum !== lastWasDrum || generation!==lastProjectGeneration) {
    if(generation!==lastProjectGeneration){state.drawMode=false;state.multiSelectMode=false;state.velMode=false;}
    lastProjectGeneration=generation;
    lastTrackId = editorId;
    lastWasDrum = isDrum;
    state.selectedIndices.clear();
    state.hasInitialScroll = false;
    state.scrollLeft=0;
  }

  const totalTicks = editorLength(track.id);
  const spans = editorNotes(track.id);
  state.selectedIndices.forEach((idx) => {
    if (idx < 0 || idx >= spans.length) state.selectedIndices.delete(idx);
  });

  const { rowHeight: baseRowHeight, keyColWidth, rows, midiToRowIndex } = buildRowsForTrack(spans);
  const rowHeight = Math.max(12, Math.round(baseRowHeight * state.pitchZoom));
  const rowCount = rows.length;
  const gridHeight = rowCount * rowHeight;
  const gridWidth = Math.max(480, (editorWidth - keyColWidth) * state.zoom, (totalTicks / STUDIO_TICKS_PER_BAR) * barWidthPx());
  const bpx = (gridWidth / totalTicks) * STUDIO_TICKS_PER_BAR;
  const playheadPct = Math.max(0, Math.min(100, ((tr.currentTick - (region?.startTick ?? 0)) / totalTicks) * 100));

  const velSum = velocitySummary(spans, state.selectedIndices);
  const velInputTitle =
    velSum.count > 1 && velSum.min !== velSum.max
      ? `Selected velocity range ${velSum.min}–${velSum.max} (average ${velSum.avg}; editing shifts notes relatively)`
      : velSum.count > 0
        ? `Selected note velocity (1–127)`
        : `New note velocity (1–127)`;

  // Ruler bar labels
  let rulerMarks = "";
  let vLines = "";
  const subStepTicks = state.snapTicks > 0 ? Math.max(120, state.snapTicks) : STUDIO_PPQ;
  for (let bar = 0; bar * STUDIO_TICKS_PER_BAR < totalTicks; bar++) {
    const x = bar * bpx;
    if(bar%Math.max(1,Math.ceil(36/bpx))===0)rulerMarks += `<span class="st-pr-bar-lbl" style="left:${x}px">${bar + 1}</span>`;
    vLines += `<span class="st-pr-vline is-bar" style="left:${x}px"></span>`;
    const beatsPerBar = STUDIO_TICKS_PER_BAR / STUDIO_PPQ;
    for (let beat = 1; beat < beatsPerBar; beat++) {
      const bx = x + (beat / beatsPerBar) * bpx;
      if (bx >= gridWidth) break;
      vLines += `<span class="st-pr-vline is-beat" style="left:${bx.toFixed(1)}px"></span>`;
    }
    if (bpx >= 140 && subStepTicks < STUDIO_PPQ) {
      for (let t = subStepTicks; t < STUDIO_TICKS_PER_BAR; t += subStepTicks) {
        if (t % STUDIO_PPQ === 0) continue;
        const sx = x + (t / STUDIO_TICKS_PER_BAR) * bpx;
        if (sx >= gridWidth) break;
        vLines += `<span class="st-pr-vline is-sub" style="left:${sx.toFixed(1)}px"></span>`;
      }
    }
  }

  const loopLeftPx = (tr.loopStartBar - 1) * bpx;
  const loopWidthPx = (tr.loopEndBar - tr.loopStartBar + 1) * bpx;

  let keysHtml = "";
  let rowsHtml = "";
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const keyCls = `st-pr-key${isDrum ? " is-drum" : ""}${r.isBlack ? " is-black" : ""}${r.isAccentLine ? " is-c" : ""}${r.subHint ? " is-hint" : ""}`;
    keysHtml += `<button type="button" class="${keyCls}" data-pr-key="${r.midi}" style="height:${rowHeight}px" aria-label="${escapeHtml(r.label || midiNoteLabel(r.midi))}"><span>${escapeHtml(r.label)}</span></button>`;
    rowsHtml += `<div class="st-pr-row${r.isBlack ? " is-black" : ""}${r.isAccentLine ? " is-c" : ""}" style="height:${rowHeight}px"></div>`;
  }

  let notesHtml = "";
  let velBarsHtml = "";
  const drumLabels = isDrum ? getDrumLabelsForTrack(track.machineId, track.patch, track.presetId) : null;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    const rowIdx = midiToRowIndex.get(s.midi);
    if (rowIdx === undefined) continue;
    const leftPx = (s.startTick / totalTicks) * gridWidth;
    const widthPx = Math.max(2, ((s.endTick - s.startTick) / totalTicks) * gridWidth);
    const topPx = rowIdx * rowHeight + 2;
    const sel = state.selectedIndices.has(i);
    const velMidi = velocityToMidi(s.velocity);
    const velPct = velMidiToLanePct(velMidi).toFixed(2);
    const velOpacity = velMidiToOpacity(velMidi);
    const noteName = isDrum
      ? (() => {
          const dv = drumVoiceForNote(s.midi);
          return dv && drumLabels ? drumLabels[dv] : midiNoteLabel(s.midi);
        })()
      : midiNoteLabel(s.midi);
    const lbl = formatNoteDisplayLabel(noteName, velMidi, widthPx, state.velMode);
    const noteTitle = state.velMode
      ? `${noteName} · Vel ${velMidi} (drag up/down to adjust velocity)`
      : `${noteName} · Vel ${velMidi} (drag to move, right edge to resize, Delete to remove)`;

    notesHtml += `<div class="st-pr-note${sel ? " is-selected" : ""}${isDrum ? " is-drum" : ""}" data-pr-note-idx="${i}" data-pr-midi="${s.midi}" data-pr-name="${escapeHtml(noteName)}" data-pr-vel-midi="${velMidi}" data-pr-row="${rowIdx}" style="left:${leftPx.toFixed(1)}px;width:${widthPx.toFixed(1)}px;top:${topPx}px;height:${rowHeight - 4}px;--vel-op:${velOpacity};--vel-pct:${velPct}%" title="${escapeHtml(noteTitle)}">
      <span class="st-pr-note-lbl${!lbl && !isDrum ? " is-short-label" : ""}">${escapeHtml(lbl || (!isDrum ? noteName : ""))}</span>
      <span class="st-pr-note-resize" data-pr-resize="${i}" title="Resize note duration"></span>
    </div>`;

    velBarsHtml += `<div class="st-pr-vel-stem${sel ? " is-selected" : ""}" data-pr-vel-idx="${i}" data-pr-vel-midi="${velMidi}" style="left:${leftPx.toFixed(1)}px;height:${velPct}%" title="Velocity ${velMidi} (drag up/down)">
      <span class="st-pr-vel-head"></span>
    </div>`;
  }

  const snapOptionsHtml = STUDIO_SNAP_OPTIONS.map(
    (opt) => `<option value="${opt.ticks}"${state.snapTicks === opt.ticks ? " selected" : ""}>${escapeHtml(opt.label)}</option>`
  ).join("");
  const quantizeOptionsHtml = STUDIO_QUANTIZE_OPTIONS.map(
    (opt) => `<option value="${opt.ticks}"${state.quantizeTicks === opt.ticks ? " selected" : ""}>${escapeHtml(opt.label)}</option>`
  ).join("");
  const rowMidiAttr = rows.map((r) => r.midi).join(",");
  const markers=whole?studioEngine.regions.regions(track.id).filter(r=>r.startTick<totalTicks):[];
  const bands=markers.map(r=>`<span class="${r.id===selectedRegion?.id?'is-active':''}" style="left:${100*r.startTick/totalTicks}%;width:${100*Math.min(r.length,totalTicks-r.startTick)/totalTicks}%"></span>`).join('');
  const markerButtons=markers.map(r=>`<button type="button" class="st-pr-region-marker${r.id===selectedRegion?.id?' is-active':''}" data-pr-action="choose-region" data-pr-region-id="${escapeHtml(r.id)}" aria-pressed="${r.id===selectedRegion?.id}" title="Bars ${Math.floor(r.startTick/STUDIO_TICKS_PER_BAR)+1}–${Math.ceil((r.startTick+r.length)/STUDIO_TICKS_PER_BAR)}" style="left:${100*r.startTick/totalTicks}%;width:${100*Math.min(r.length,totalTicks-r.startTick)/totalTicks}%">${escapeHtml(track.presetName||'MIDI')}</button>`).join('');

  return `
    <div class="st-pr${isDrum ? " is-drum-mode" : ""}${state.velMode ? " is-vel-mode" : ""}${state.multiSelectMode ? " is-select-mode" : ""}" id="st-piano-roll" data-pr-mode="${isDrum ? "drums" : "synth"}" data-pr-vel-mode="${state.velMode ? "1" : "0"}" data-pr-select-mode="${state.multiSelectMode ? "1" : "0"}" data-pr-tool="${state.velMode?'velocity':state.drawMode?'pencil':'pointer'}" data-pr-rows="${rowMidiAttr}" data-pr-row-h="${rowHeight}" data-pr-width="${gridWidth}" data-pr-total-ticks="${totalTicks}"${region ? ` data-pr-origin="${region.startTick}"` : ""}>
      <div class="st-pr-toolbar${dockHeadHtml ? " has-dock-controls" : ""}">
        <div class="st-pr-tb-group">
          <div class="st-pr-tool-grp" role="group" aria-label="MIDI editing tool">
            <button type="button" class="st-btn st-pr-btn${!state.drawMode&&!state.velMode?' is-active':''}" id="st-pr-pointer" data-pr-action="pointer-tool" aria-pressed="${!state.drawMode&&!state.velMode}" title="Select, move and resize notes; empty grid never adds notes"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 2l10 8-5 1-2 4z" fill="currentColor"/></svg>Pointer</button>
            <button type="button" class="st-btn st-pr-btn${state.drawMode?' is-active':''}" id="st-pr-pencil" data-pr-action="pencil-tool" aria-pressed="${state.drawMode}" title="Pencil (B): add notes by clicking or tapping the grid"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 11L11 3l2 2-8 8-3 1z" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>Pencil</button>
            <button type="button" class="st-btn st-pr-btn${state.multiSelectMode ? " is-active" : ""}" id="st-pr-select-mode" data-pr-action="toggle-select-mode" aria-pressed="${state.multiSelectMode}" title="Multi-select touch mode: tap notes to add/remove, or long-press and drag on grid for marquee selection">Multi</button>
          </div>
          <details class="st-toolbar-menu st-pr-edit-options" data-st-toolbar-menu="edit">
            <summary id="st-pr-options">Edit</summary>
            <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-pr-options">
              <div class="st-toolbar-menu-row"><button type="button" class="st-btn st-pr-btn" id="st-pr-select-all" data-pr-action="select-all"${spans.length === 0 ? " disabled" : ""} title="Select all notes in the current editor (Cmd/Ctrl+A)">Select All</button>
                <button type="button" class="st-btn st-pr-btn" id="st-pr-deselect-all" data-pr-action="deselect-all"${state.selectedIndices.size === 0 ? " disabled" : ""} title="Clear note selection (Esc)">Deselect</button>
                <button type="button" class="st-btn st-pr-btn" id="st-pr-delete" data-pr-action="delete-selected"${state.selectedIndices.size === 0 ? " disabled" : ""} title="Delete selected notes (Delete / Backspace)">Delete</button></div>
              <div class="st-toolbar-menu-row"><button type="button" class="st-btn st-pr-btn" id="st-pr-copy-notes" data-pr-action="copy-notes"${state.selectedIndices.size === 0 ? " disabled" : ""} title="Copy selected notes (Cmd/Ctrl+C)">Copy</button>
          <button type="button" class="st-btn st-pr-btn" id="st-pr-cut-notes" data-pr-action="cut-notes"${state.selectedIndices.size === 0 ? " disabled" : ""} title="Cut selected notes in one undoable edit (Cmd/Ctrl+X)">Cut</button>
          <button type="button" class="st-btn st-pr-btn" id="st-pr-duplicate-notes" data-pr-action="duplicate-notes"${state.selectedIndices.size === 0 ? " disabled" : ""} title="Duplicate selected notes (Cmd/Ctrl+D)">Duplicate</button>
          <button type="button" class="st-btn st-pr-btn" id="st-pr-paste-notes" data-pr-action="paste-notes"${state.clipboard ? "" : " disabled"} title="Paste notes at the playhead on the snap grid (Cmd/Ctrl+V)">Paste</button></div>
            </div>
          </details>
          <details class="st-toolbar-menu " data-st-toolbar-menu="timing">
            <summary id="st-pr-timing-menu">Timing</summary>
            <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-pr-timing-menu">
              <div class="st-toolbar-menu-row"><div class="st-pr-quantize-grp" role="group" aria-label="Quantize settings">
            <select class="st-select st-pr-select" id="st-pr-quantize-div" aria-label="Quantize grid subdivision (independent from Snap)">
              ${quantizeOptionsHtml}
            </select>
            <select class="st-select st-pr-select" id="st-pr-quantize-strength" aria-label="Quantize strength (partial quantization keeps some original feel)" title="Quantize strength: 100% snaps fully; lower values keep part of the original timing">
              ${[100, 75, 50, 25].map((v) => `<option value="${v}"${state.quantizeStrength === v ? " selected" : ""}>${v}%</option>`).join("")}
            </select>
            <button type="button" class="st-btn st-pr-btn" id="st-pr-quantize" data-pr-action="quantize"${spans.length === 0 ? " disabled" : ""} title="Quantize selected notes (or all notes when none selected) to the Quantize subdivision at the chosen strength">Quantize</button>
            </div>
                <button type="button" class="st-btn st-pr-btn" id="st-pr-quantize-all" data-pr-action="quantize-all"${spans.length === 0 ? " disabled" : ""} title="Explicitly quantize all notes in the current editor">Q All</button></div>
              <div class="st-toolbar-menu-row"><div class="st-pr-quantize-grp" role="group" aria-label="Groove">
            <select class="st-select st-pr-select" id="st-pr-swing" aria-label="Swing amount" title="Delay off-beat subdivisions to add swing; note lengths are kept">
              ${[0, 8, 16, 25, 33, 50, 66].map((v) => `<option value="${v}"${state.swingPercent === v ? " selected" : ""}>Swing ${v}%</option>`).join("")}
            </select>
            <button type="button" class="st-btn st-pr-btn" data-pr-action="apply-swing"${spans.length === 0 ? " disabled" : ""} title="Apply the swing amount to selected notes (or all notes when none selected)">Swing</button>
            <button type="button" class="st-btn st-pr-btn" data-pr-action="humanize"${spans.length === 0 ? " disabled" : ""} title="Humanize timing and velocity of selected notes (or all notes) deterministically">Humanize</button>
          </div></div>
              <div class="st-toolbar-menu-row"><label class="st-pr-field" title="Humanize timing scatter in ticks">
            <span>Humanize timing</span>
            <select class="st-select st-pr-select" id="st-pr-humanize-timing" aria-label="Humanize timing range">
              ${[0, 2, 4, 8].map((v) => `<option value="${v}"${state.humanizeTiming === v ? " selected" : ""}>±${v} ticks</option>`).join("")}
            </select>
          </label>
          <label class="st-pr-field" title="Humanize velocity scatter in MIDI steps">
            <span>Humanize velocity</span>
            <select class="st-select st-pr-select" id="st-pr-humanize-velocity" aria-label="Humanize velocity range">
              ${[0, 4, 8, 16].map((v) => `<option value="${v}"${state.humanizeVelocity === v ? " selected" : ""}>±${v}</option>`).join("")}
            </select>
          </label></div>
            </div>
          </details>
          <details class="st-toolbar-menu " data-st-toolbar-menu="expression">
            <summary id="st-pr-expression-menu">Expression</summary>
            <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-pr-expression-menu">
              <div class="st-toolbar-menu-row"><button type="button" class="st-btn st-pr-btn${state.audition ? " is-active" : ""}" id="st-pr-audition" data-pr-action="toggle-audition" aria-pressed="${state.audition}" title="Audition notes while editing">Audition</button>
                <button type="button" class="st-btn st-pr-btn st-pr-vel-mode-btn${state.velMode ? " is-active" : ""}" id="st-pr-vel-mode" data-pr-action="toggle-vel-mode" aria-pressed="${state.velMode}" title="Velocity mode — drag up/down directly on notes to adjust velocity (1–127) without changing pitch or timing">Velocity</button></div>
              <div class="st-toolbar-menu-row"><div class="st-pr-vel-ctrl" role="group" aria-label="Note velocity">
            <label class="st-pr-vel-tag" for="st-pr-vel-input">Vel</label>
            <button type="button" class="st-btn st-pr-btn st-pr-vel-step" id="st-pr-vel-dec" data-pr-action="vel-dec" aria-label="Decrease velocity" title="Decrease velocity (−1, Shift −5)">−</button>
            <input type="number" class="st-pr-vel-input" id="st-pr-vel-input" min="${MIN_MIDI_VELOCITY}" max="${MAX_MIDI_VELOCITY}" step="1" inputmode="numeric" value="${velSum.avg}" aria-label="Note velocity (1 to 127)" title="${escapeHtml(velInputTitle)}" />
            <button type="button" class="st-btn st-pr-btn st-pr-vel-step" id="st-pr-vel-inc" data-pr-action="vel-inc" aria-label="Increase velocity" title="Increase velocity (+1, Shift +5)">+</button>
            <div class="st-pr-vel-slider-wrap" id="st-pr-vel-slider-wrap"${velSum.count === 0 ? " hidden" : ""}>
              <input type="range" class="st-range st-pr-vel-slider" id="st-pr-vel-slider" min="${MIN_MIDI_VELOCITY}" max="${MAX_MIDI_VELOCITY}" step="1" value="${velSum.avg}"${velSum.count === 0 ? " disabled" : ""} aria-label="Selected notes velocity slider" title="Drag to shift velocity of selected notes while keeping relative dynamics" />
            </div>
            <span class="st-pr-meta st-pr-vel-readout" id="st-pr-vel-readout">${velSum.count > 0 ? escapeHtml(velSum.text) : "—"}</span>
          </div></div>
            </div>
          </details>
          <details class="st-toolbar-menu " data-st-toolbar-menu="view">
            <summary id="st-pr-view-menu">View</summary>
            <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-pr-view-menu">
              <div class="st-toolbar-menu-row"><button type="button" class="st-btn st-pr-btn" data-pr-action="toggle-editor-scope"${!selectedRegion||editorLane!=="velocity"?" disabled":""} title="Switch between continuous arrangement and original region source editing">${editorLane!=="velocity"?"Track timeline":whole?"Region source":"Whole track"}</button></div>
              <div class="st-toolbar-menu-row"><label class="st-pr-field"><span>Lane</span><select class="st-select st-pr-select" id="st-pr-lane" aria-label="Piano roll expression and track automation lane">
            <option value="velocity"${editorLane==="velocity"?" selected":""}>Velocity</option>
            ${automationDefs.map(def=>`<option value="${escapeHtml(def.id)}"${editorLane===def.id?" selected":""}>Automation · ${escapeHtml(def.label)}</option>`).join("")}
          </select></label></div>
              <div class="st-toolbar-menu-row"><label class="st-pr-field" title="Piano Roll note creation & move snap grid (independent from Arrangement Snap and Quantize)">
            <span>Snap</span>
            <select class="st-select st-pr-select" id="st-pr-snap" aria-label="Piano roll snap grid">
              ${snapOptionsHtml}
            </select>
          </label></div>
            </div>
          </details>
          <div class="st-axis-zoom" role="group" aria-label="Piano Roll time zoom">
            <span aria-hidden="true">↔</span>
            <button type="button" class="st-btn st-pr-btn" id="st-pr-time-out" data-pr-action="zoom-out" aria-label="Zoom out piano roll time">−</button>
            <button type="button" class="st-btn st-pr-btn" id="st-pr-time-in" data-pr-action="zoom-in" aria-label="Zoom in piano roll time">+</button>
          </div>
          <div class="st-axis-zoom" role="group" aria-label="Piano Roll pitch zoom">
            <span aria-hidden="true">↕</span>
            <button type="button" class="st-btn st-pr-btn" id="st-pr-pitch-out" data-pr-action="zoom-pitch-out" aria-label="Zoom out piano roll pitch">−</button>
            <button type="button" class="st-btn st-pr-btn" id="st-pr-pitch-in" data-pr-action="zoom-pitch-in" aria-label="Zoom in piano roll pitch">+</button>
          </div>
        </div>
        ${dockHeadHtml}
        <div class="st-pr-toolbar-context">
          <span class="st-pr-track-badge">${region ? (region.loop ? "Loop source" : "Region source") : "Track MIDI"}</span>
          <span class="st-pr-meta">${spans.length} ${isDrum ? (spans.length === 1 ? "hit" : "hits") : spans.length === 1 ? "note" : "notes"}${state.selectedIndices.size > 0 ? ` · ${state.selectedIndices.size} sel` : ""}</span>
        </div>
      </div>

      <div class="st-pr-main">
        <div class="st-pr-body-scroll" id="st-pr-scroll">
          <div class="st-pr-canvas" style="width:${gridWidth + keyColWidth}px">
            <div class="st-pr-ruler-row">
              <div class="st-pr-corner">${isDrum ? "Drums" : "Keys"}</div>
              <div class="st-pr-ruler" data-st-ruler="1" style="width:${gridWidth}px" title="Click to seek playhead">
                ${tr.loopEnabled && !region ? `<div class="st-pr-loop" style="left:${loopLeftPx}px;width:${loopWidthPx}px"></div>` : ""}
                ${rulerMarks}
                <div class="st-playhead" data-st-playhead="1" style="left:${playheadPct.toFixed(3)}%"></div>
              </div>
            </div>
            ${whole?`<div class="st-pr-region-row"><div class="st-pr-region-key" style="width:${keyColWidth}px">MIDI</div><div class="st-pr-region-strip" style="width:${gridWidth}px">${markerButtons}</div></div>`:''}
            <div class="st-pr-grid-row">
              <div class="st-pr-keys" style="height:${gridHeight}px">${keysHtml}</div>
              <div class="st-pr-grid" id="st-pr-grid" tabindex="0" aria-label="MIDI note grid" style="width:${gridWidth}px;height:${gridHeight}px">
                <div class="st-pr-rows">${rowsHtml}</div>
                ${whole?`<div class="st-pr-region-bands" aria-hidden="true">${bands}</div>`:''}
                <div class="st-pr-vlines">${vLines}</div>
                <div class="st-pr-notes" id="st-pr-notes">${notesHtml}</div>
                <div class="st-playhead" data-st-playhead="1" style="left:${playheadPct.toFixed(3)}%"></div>
              </div>
            </div>
          </div>
        </div>

        ${editorLane!=="velocity"?`<div class="st-pr-vel-bar st-pr-automation-bar">
          <div class="st-pr-vel-lbl" style="width:${keyColWidth}px;flex-basis:${keyColWidth}px">AUTO</div>
          <div class="st-pr-vel-scroll" id="st-pr-vel-scroll">${renderStudioAutomationHtml(track.id,"#f0a233",{paramId:editorLane,grid:state.snapTicks,width:gridWidth})}</div>
        </div>`:`<div class="st-pr-vel-bar${state.velMode ? " is-vel-mode" : ""}">
          <div class="st-pr-vel-lbl">VEL<span class="st-pr-vel-scale">127<br>1</span></div>
          <div class="st-pr-vel-scroll" id="st-pr-vel-scroll">
            <div class="st-pr-vel-lane" id="st-pr-vel-lane" style="width:${gridWidth}px" aria-label="Velocity lane (1 to 127)">
              <div class="st-pr-vel-midline"></div>
              ${velBarsHtml}
            </div>
          </div>
        </div>`}
      </div>
    </div>`;
}

function parseRowMidis(prRoot: HTMLElement): number[] {
  const raw = prRoot.dataset.prRows || "";
  if (!raw) return [];
  return raw.split(",").map((v) => Number(v)).filter((n) => Number.isFinite(n));
}

/** Restore scroll positions after DOM re-render (or center on C4 / top of drum grid on first open). */
export function syncPianoRollScroll(container: HTMLElement): void {
  const scrollEl = container.querySelector<HTMLElement>("#st-pr-scroll");
  const velScrollEl = container.querySelector<HTMLElement>("#st-pr-vel-scroll");
  const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
  if (!scrollEl || !prRoot) return;

  if (!state.hasInitialScroll) {
    if (prRoot.dataset.prMode === "drums") {
      state.scrollTop = 0;
    } else {
      const rows = parseRowMidis(prRoot);
      const rowH = Number(prRoot.dataset.prRowH || PR_ROW_HEIGHT);
      const rulerH = prRoot.querySelector<HTMLElement>(".st-pr-ruler-row")?.offsetHeight || 22;
      const visibleGridH = Math.max(rowH, scrollEl.clientHeight - rulerH);
      const track = studioEngine.getFocusedTrack();
      const spans = editorNotes(track.id);
      let midRow = Math.floor(rows.length / 2);
      if (spans.length > 0) {
        let minRow = Infinity;
        let maxRow = -Infinity;
        for (const s of spans) {
          const rIdx = rows.indexOf(s.midi);
          if (rIdx >= 0) {
            if (rIdx < minRow) minRow = rIdx;
            if (rIdx > maxRow) maxRow = rIdx;
          }
        }
        if (Number.isFinite(minRow) && Number.isFinite(maxRow)) {
          midRow = (minRow + maxRow) * 0.5;
        }
      } else {
        const c4Idx = rows.indexOf(60);
        if (c4Idx >= 0) midRow = c4Idx;
      }
      state.scrollTop = Math.max(0, (midRow + 0.5) * rowH - visibleGridH * 0.5);
    }
    state.hasInitialScroll = true;
  }

  scrollEl.scrollLeft = state.scrollLeft;
  scrollEl.scrollTop = state.scrollTop;
  if (velScrollEl) velScrollEl.scrollLeft = state.scrollLeft;
}

function previewNote(midi: number, velocity = 0.82, durationMs = 220): void {
  if (!state.audition) return;
  const track = studioEngine.getFocusedTrack();
  studioEngine.prepareAudioSync(track);
  track.auditionNote(midi, velocity, durationMs);
}

/** Attach Piano Roll delegated events once on the Studio root container. */
import { studioMenuPositioner, dragGhost } from "./studio-edit-feedback";

let noteGestureActive=false;
export function isPianoRollNoteGestureActive():boolean{return noteGestureActive;}

export function bindPianoRollEvents(container: HTMLElement, requestRender: () => void, onError: (message: string) => void): void {
  let heldAuditionKey: { midi: number; pointerId: number; el: HTMLElement } | null = null;
  let noteDrag: {
    mode: "move" | "resize" | "velocity";
    index: number;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    origSpans: StudioNoteSpan[];
    workingSpans: StudioNoteSpan[];
    selectedList: number[];
    selectedSet: Set<number>;
    origMidis: Map<number, number>;
    gridWidth: number;
    totalTicks: number;
    rowMidis: number[];
    rowLabels: Map<number, string>;
    rowHeight: number;
    origRowIndices: Map<number, number>;
    moved: boolean;
    toggleOffOnTapUp: number | null;
    collapseToIndexOnTapUp: number | null;
    lastAuditionMidi: number;
    lastDeltaMidi: number;
    el: HTMLElement;
    ghosts:Map<number,HTMLElement>;
    validDrop:boolean;
  } | null = null;
  let velDrag: {
    index: number;
    pointerId: number;
    laneEl: HTMLElement;
    origSpans: StudioNoteSpan[];
    workingSpans: StudioNoteSpan[];
    selectedSet: Set<number>;
    origMidis: Map<number, number>;
    anchorOrigMidi: number;
    changed: boolean;
  } | null = null;
  let sliderDrag: {
    origSpans: StudioNoteSpan[];
    workingSpans: StudioNoteSpan[];
    selectedSet: Set<number>;
    origMidis: Map<number, number>;
    startAvg: number;
  } | null = null;
  let longPressPending: {
    pointerId: number;
    pointerType: string;
    startClientX: number;
    startClientY: number;
    gridEl: HTMLElement;
    prRoot: HTMLElement;
    addMode: boolean;
    timer: number;
  } | null = null;
  let noteMenuTimer: number | null = null;
  let marqueeDrag: {
    pointerId: number;
    gridEl: HTMLElement;
    marqueeEl: HTMLElement;
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    addMode: boolean;
    baseSelection: Set<number>;
    spans: StudioNoteSpan[];
    midiToRowIndex: Map<number, number>;
    gridWidth: number;
    totalTicks: number;
    rowHeight: number;
    moved: boolean;
  } | null = null;
  const activeTouchPointers = new Map<number, { x: number; y: number }>();
  let touchPan: {
    pointerId: number;
    scrollEl: HTMLElement;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    scrolling: boolean;
  } | null = null;
  let pinchZoom: {
    scrollEl: HTMLElement;
    startDist: number;
    startZoom: number;
    lastRenderedZoom: number;
    anchorContentX: number;
    localMidX: number;
  } | null = null;
  let suppressGridClickUntil = 0;

  const commitSpans = (spans: StudioNoteSpan[], remap = false) => {
    const track = studioEngine.getFocusedTrack();
    try {
      const selected = new Set(state.selectedIndices);
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});
      studioEngine.replaceTrackNotes(track.id, spans,trackWide(track.id));
      if (remap) {
        state.selectedIndices = remapEditedSelection(spans, selected, editorNotes(track.id));
        requestRender();
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
      requestRender();
    }
  };

  const duplicateSelectedNotes=()=>{
    const track=studioEngine.getFocusedTrack(),spans=editorNotes(track.id);
    const selected=spans.filter((_,i)=>state.selectedIndices.has(i));
    if(!selected.length)return;
    const first=Math.min(...selected.map(n=>n.startTick)),end=Math.max(...selected.map(n=>n.endTick));
    const shift=end-first;
    if(end+shift>editorLength(track.id)){onError("Extend the MIDI region or arrangement before duplicating these notes.");return;}
    state.selectedIndices=new Set(selected.map((_,i)=>spans.length+i));
    commitSpans([...spans,...selected.map(n=>({...n,startTick:n.startTick+shift,endTick:n.endTick+shift}))],true);
  };

  const editorPlayheadTick = (trackId: string): number => {
    const region = trackWide(trackId)?undefined:studioEngine.regions.current(trackId);
    const tick = studioEngine.getCurrentTick() - (region?.startTick ?? 0);
    return Math.max(0, Math.min(Math.max(0, editorLength(trackId) - 1), tick));
  };

  const copySelectedNotes = () => {
    const track = studioEngine.getFocusedTrack();
    const clipboard = noteSelectionCopy(editorNotes(track.id), state.selectedIndices);
    if (!clipboard) return;
    state.clipboard = clipboard;
    requestRender();
  };

  const cutSelectedNotes = () => {
    const track = studioEngine.getFocusedTrack();
    const cut = noteSelectionCut(editorNotes(track.id), state.selectedIndices);
    if (!cut) return;
    state.clipboard = cut.clipboard;
    state.selectedIndices.clear();
    commitSpans(cut.remaining);
    requestRender();
  };

  const pasteSelectedNotes = () => {
    if (!state.clipboard) return;
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    try {
      const pasted = noteClipboardPaste(
        spans,
        state.clipboard,
        editorPlayheadTick(track.id),
        editorLength(track.id),
        state.snapTicks
      );
      state.selectedIndices = new Set(pasted.selected);
      commitSpans(pasted.spans, true);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
      requestRender();
    }
  };

  const applySwing = () => {
    const track = studioEngine.getFocusedTrack();
    const result = swingNoteSpans(
      editorNotes(track.id),
      state.selectedIndices.size > 0 ? state.selectedIndices : null,
      state.quantizeTicks,
      state.swingPercent,
      editorLength(track.id)
    );
    if (result.changed > 0) commitSpans(result.spans, true);
    requestRender();
  };

  const applyHumanize = () => {
    const track = studioEngine.getFocusedTrack();
    const result = humanizeNoteSpans(
      editorNotes(track.id),
      state.selectedIndices.size > 0 ? state.selectedIndices : null,
      state.humanizeTiming,
      state.humanizeVelocity,
      state.humanizeSeed++,
      editorLength(track.id)
    );
    if (result.changed > 0) commitSpans(result.spans, true);
    requestRender();
  };

  /** Keyboard nudge: arrows move the whole selection by the snap grid or one row. */
  const nudgeSelectedNotes = (tickDirection: number, rowDirection: number) => {
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    if (state.selectedIndices.size === 0) return;
    const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
    if (!prRoot) return;
    const rowMidis = parseRowMidis(prRoot);
    const selectedList = [...state.selectedIndices].filter((idx) => spans[idx]).sort((a, b) => a - b);
    if (!selectedList.length) return;
    const rowIndices = new Map<number, number>();
    for (const idx of selectedList) {
      const row = rowMidis.indexOf(spans[idx].midi);
      if (row >= 0) rowIndices.set(idx, row);
    }
    const snap = Math.max(1, state.snapTicks || 1);
    const { tickShift, rowShift } = boundedNoteMove(
      spans,
      selectedList,
      selectedList[0],
      rowIndices,
      rowMidis.length,
      tickDirection === 0 ? 0 : tickDirection * snap,
      rowDirection,
      snap,
      editorLength(track.id)
    );
    if (tickShift === 0 && rowShift === 0) return;
    const next = spans.map((span, idx) => {
      if (!state.selectedIndices.has(idx)) return { ...span };
      const row = rowIndices.get(idx);
      const nextRow = row === undefined ? undefined : Math.max(0, Math.min(rowMidis.length - 1, row + rowShift));
      return {
        ...span,
        startTick: span.startTick + tickShift,
        endTick: span.endTick + tickShift,
        midi: nextRow === undefined ? span.midi : rowMidis[nextRow]
      };
    });
    commitSpans(next, true);
    const moved = next[selectedList[0]];
    if (moved) previewNote(moved.midi, moved.velocity, 120);
  };
  const clearNoteGhosts=(d:NonNullable<typeof noteDrag>)=>{
    for(const g of d.ghosts.values())g.remove();
    d.ghosts.clear();
    const root=container.querySelector("#st-pr-notes");
    for(const i of d.selectedList)root?.querySelector(`[data-pr-note-idx="${i}"]`)?.classList.remove("st-edit-source-dim");
    root?.classList.remove("st-invalid-drop");
  };

  const runQuantize = (allNotes: boolean) => {
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    if (spans.length === 0) return;
    const selection = !allNotes && state.selectedIndices.size > 0
      ? new Set(state.selectedIndices)
      : null;
    const result = quantizeNoteSpans(
      spans,
      selection,
      state.quantizeTicks,
      state.quantizeStrength,
      editorLength(track.id)
    );
    if (result.changed > 0) commitSpans(result.spans, true);
    requestRender();
  };

  const deleteSelectedNotes = () => {
    if (state.selectedIndices.size === 0) return;
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    const remaining = spans.filter((_, idx) => !state.selectedIndices.has(idx));
    state.selectedIndices.clear();
    commitSpans(remaining);
  };

  const syncVelocityDOM = (spans: readonly StudioNoteSpan[], selectedSet: ReadonlySet<number>) => {
    const laneEl = container.querySelector<HTMLElement>("#st-pr-vel-lane");
    const notesRoot = container.querySelector<HTMLElement>("#st-pr-notes");
    selectedSet.forEach((i) => {
      const span = spans[i];
      if (!span) return;
      const velMidi = velocityToMidi(span.velocity);
      const pct = `${velMidiToLanePct(velMidi).toFixed(2)}%`;
      const op = velMidiToOpacity(velMidi);
      if (laneEl) {
        const stem = laneEl.querySelector<HTMLElement>(`[data-pr-vel-idx="${i}"]`);
        if (stem) {
          stem.style.height = pct;
          stem.dataset.prVelMidi = String(velMidi);
          stem.title = `Velocity ${velMidi} (drag up/down)`;
        }
      }
      if (notesRoot) {
        const noteEl = notesRoot.querySelector<HTMLElement>(`[data-pr-note-idx="${i}"]`);
        if (noteEl) {
          noteEl.style.setProperty("--vel-op", op);
          noteEl.style.setProperty("--vel-pct", pct);
          noteEl.dataset.prVelMidi = String(velMidi);
          const name = noteEl.dataset.prName || midiNoteLabel(span.midi);
          noteEl.title = state.velMode
            ? `${name} · Vel ${velMidi} (drag up/down to adjust velocity)`
            : `${name} · Vel ${velMidi} (drag to move, right edge to resize, Delete to remove)`;
          if (state.velMode) {
            const lblEl = noteEl.querySelector<HTMLElement>(".st-pr-note-lbl");
            if (lblEl) {
              const w = noteEl.offsetWidth || parseFloat(noteEl.style.width) || 0;
              lblEl.textContent = formatNoteDisplayLabel(name, velMidi, w, true);
            }
          }
        }
      }
    });
    const summary = velocitySummary(spans, selectedSet);
    const inputEl = container.querySelector<HTMLInputElement>("#st-pr-vel-input");
    if (inputEl && document.activeElement !== inputEl) {
      inputEl.value = String(summary.avg);
    }
    const sliderEl = container.querySelector<HTMLInputElement>("#st-pr-vel-slider");
    if (sliderEl && document.activeElement !== sliderEl && !sliderDrag) {
      sliderEl.value = String(summary.avg);
    }
    const readout = container.querySelector<HTMLElement>("#st-pr-vel-readout");
    if (readout) {
      readout.textContent = summary.count > 0 ? summary.text : "—";
    }
  };

  const syncSelectionDOM = (spans: readonly StudioNoteSpan[]) => {
    const notesRoot = container.querySelector<HTMLElement>("#st-pr-notes");
    const laneEl = container.querySelector<HTMLElement>("#st-pr-vel-lane");
    if (notesRoot) {
      notesRoot.querySelectorAll<HTMLElement>("[data-pr-note-idx]").forEach((el) => {
        const idx = Number(el.getAttribute("data-pr-note-idx"));
        el.classList.toggle("is-selected", state.selectedIndices.has(idx));
      });
    }
    if (laneEl) {
      laneEl.querySelectorAll<HTMLElement>("[data-pr-vel-idx]").forEach((el) => {
        const idx = Number(el.getAttribute("data-pr-vel-idx"));
        el.classList.toggle("is-selected", state.selectedIndices.has(idx));
      });
    }
    const summary = velocitySummary(spans, state.selectedIndices);
    const metaEl = container.querySelector<HTMLElement>(".st-pr-toolbar .st-pr-meta");
    if (metaEl) {
      const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
      const isDrum = prRoot?.dataset.prMode === "drums";
      const unit = isDrum ? (spans.length === 1 ? "hit" : "hits") : spans.length === 1 ? "note" : "notes";
      metaEl.textContent = `${spans.length} ${unit}${state.selectedIndices.size > 0 ? ` · ${state.selectedIndices.size} sel` : ""}`;
    }
    const delBtn = container.querySelector<HTMLButtonElement>("#st-pr-delete");
    if (delBtn) delBtn.disabled = state.selectedIndices.size === 0;
    const copyBtn = container.querySelector<HTMLButtonElement>("#st-pr-copy-notes");
    if (copyBtn) copyBtn.disabled = state.selectedIndices.size === 0;
    const cutBtn = container.querySelector<HTMLButtonElement>("#st-pr-cut-notes");
    if (cutBtn) cutBtn.disabled = state.selectedIndices.size === 0;
    const pasteBtn = container.querySelector<HTMLButtonElement>("#st-pr-paste-notes");
    if (pasteBtn) pasteBtn.disabled = !state.clipboard;
    const noneBtn = container.querySelector<HTMLButtonElement>("#st-pr-deselect-all");
    if (noneBtn) noneBtn.disabled = state.selectedIndices.size === 0;
    const sliderWrap = container.querySelector<HTMLElement>("#st-pr-vel-slider-wrap");
    if (sliderWrap) sliderWrap.hidden = summary.count === 0;
    const sliderEl = container.querySelector<HTMLInputElement>("#st-pr-vel-slider");
    if (sliderEl) {
      sliderEl.disabled = summary.count === 0;
      sliderEl.value = String(summary.avg);
    }
    const inputEl = container.querySelector<HTMLInputElement>("#st-pr-vel-input");
    if (inputEl && document.activeElement !== inputEl) inputEl.value = String(summary.avg);
    const readout = container.querySelector<HTMLElement>("#st-pr-vel-readout");
    if (readout) readout.textContent = summary.count > 0 ? summary.text : "—";
  };

  const clearLongPress = () => {
    if (!longPressPending) return;
    clearTimeout(longPressPending.timer);
    longPressPending = null;
  };

  const abortMarquee = () => {
    if (!marqueeDrag) return;
    marqueeDrag.marqueeEl.remove();
    marqueeDrag.gridEl.classList.remove("is-marquee-active");
    marqueeDrag = null;
  };

  const commitNumericVelocityInput = (rawValue: string) => {
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) {
      requestRender();
      return;
    }
    const clamped = clampMidiVelocity(parsed);
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    if (state.selectedIndices.size === 0) {
      state.defaultVelocityMidi = clamped;
      requestRender();
      return;
    }
    const next = applyNumericVelocity(spans, state.selectedIndices, clamped);
    const firstSel = Array.from(state.selectedIndices)[0];
    if (firstSel !== undefined && next[firstSel]) {
      previewNote(next[firstSel].midi, next[firstSel].velocity, 160);
    }
    commitSpans(next);
  };

  const nudgeSelectedVelocity = (deltaMidi: number) => {
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    if (state.selectedIndices.size === 0) {
      state.defaultVelocityMidi = clampMidiVelocity(state.defaultVelocityMidi + deltaMidi);
      requestRender();
      return;
    }
    const origMidis = new Map<number, number>();
    state.selectedIndices.forEach((idx) => {
      if (spans[idx]) origMidis.set(idx, velocityToMidi(spans[idx].velocity));
    });
    if (origMidis.size === 0) return;
    const next = applyRelativeVelocityDelta(spans, state.selectedIndices, origMidis, deltaMidi);
    const firstSel = Array.from(state.selectedIndices)[0];
    if (firstSel !== undefined && next[firstSel]) {
      previewNote(next[firstSel].midi, next[firstSel].velocity, 160);
    }
    commitSpans(next);
  };

  const findNearestVelocityStemIndex = (laneEl: HTMLElement, clientX: number, maxDistPx = 24): number => {
    const stems = laneEl.querySelectorAll<HTMLElement>("[data-pr-vel-idx]");
    let bestIdx = -1;
    let bestDist = maxDistPx;
    let bestSelected = false;
    stems.forEach((stem) => {
      const idx = Number(stem.getAttribute("data-pr-vel-idx"));
      if (!Number.isFinite(idx)) return;
      const r = stem.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const dist = Math.abs(clientX - cx);
      const isSel = state.selectedIndices.has(idx);
      if (dist <= bestDist) {
        if (dist < bestDist - 1.5 || (Math.abs(dist - bestDist) <= 1.5 && isSel && !bestSelected)) {
          bestDist = dist;
          bestIdx = idx;
          bestSelected = isSel;
        }
      }
    });
    return bestIdx;
  };

  // Sync horizontal scroll between Piano Roll grid and Velocity lane
  container.addEventListener(
    "scroll",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.id === "st-pr-scroll") {
        state.scrollLeft = target.scrollLeft;
        state.scrollTop = target.scrollTop;
        const velScroll = container.querySelector<HTMLElement>("#st-pr-vel-scroll");
        if (velScroll && Math.abs(velScroll.scrollLeft - target.scrollLeft) > 1) {
          velScroll.scrollLeft = target.scrollLeft;
        }
      } else if (target.id === "st-pr-vel-scroll") {
        state.scrollLeft = target.scrollLeft;
        const gridScroll = container.querySelector<HTMLElement>("#st-pr-scroll");
        if (gridScroll && Math.abs(gridScroll.scrollLeft - target.scrollLeft) > 1) {
          gridScroll.scrollLeft = target.scrollLeft;
        }
      }
    },
    true
  );

  const beginSliderSession = (): NonNullable<typeof sliderDrag> | null => {
    if (state.selectedIndices.size === 0) return null;
    const track = studioEngine.getFocusedTrack();
    const origSpans = editorNotes(track.id);
    const selectedSet = new Set<number>(state.selectedIndices);
    const origMidis = new Map<number, number>();
    selectedSet.forEach((idx) => {
      if (origSpans[idx]) origMidis.set(idx, velocityToMidi(origSpans[idx].velocity));
    });
    if (origMidis.size === 0) return null;
    const summary = velocitySummary(origSpans, selectedSet);
    sliderDrag = {
      origSpans,
      workingSpans: origSpans.map((s) => ({ ...s })),
      selectedSet,
      origMidis,
      startAvg: summary.avg
    };
    return sliderDrag;
  };

  container.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement | null;
    if (!el || el.id !== "st-pr-vel-slider") return;
    if (state.selectedIndices.size === 0) return;
    const session = sliderDrag ?? beginSliderSession();
    if (!session) return;
    const targetVal = clampMidiVelocity(Number(el.value));
    const delta = targetVal - session.startAvg;
    session.workingSpans = applyRelativeVelocityDelta(
      session.origSpans,
      session.selectedSet,
      session.origMidis,
      delta
    );
    syncVelocityDOM(session.workingSpans, session.selectedSet);
  });

  container.addEventListener("change", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return;
    if(el.id==="st-pr-lane"&&(el.value==="velocity"||studioEngine.getAutomationParamDefs(studioEngine.getFocusedTrack().id).some(def=>def.id===el.value))){
      editorLane=el.value as typeof editorLane;
      state.selectedIndices.clear();state.hasInitialScroll=false;
      requestRender();return;
    }
    if (el.id === "st-pr-snap") {
      setPianoRollSnap(Number(el.value));
      requestRender();
      return;
    }
    if (el.id === "st-pr-quantize-div") {
      setPianoRollQuantize(Number(el.value));
      requestRender();
      return;
    }
    if (el.id === "st-pr-quantize-strength") {
      state.quantizeStrength = Math.max(0, Math.min(100, Math.round(Number(el.value))));
      requestRender();
      return;
    }
    if (el.id === "st-pr-swing") {
      state.swingPercent = Math.max(0, Math.min(100, Math.round(Number(el.value))));
      requestRender();
      return;
    }
    if (el.id === "st-pr-humanize-timing") {
      state.humanizeTiming = Math.max(0, Math.round(Number(el.value)));
      requestRender();
      return;
    }
    if (el.id === "st-pr-humanize-velocity") {
      state.humanizeVelocity = Math.max(0, Math.round(Number(el.value)));
      requestRender();
      return;
    }
    if (el.id === "st-pr-vel-slider") {
      const session = sliderDrag ?? beginSliderSession();
      sliderDrag = null;
      if (!session) return;
      const targetVal = clampMidiVelocity(Number(el.value));
      const delta = targetVal - session.startAvg;
      const updated = applyRelativeVelocityDelta(
        session.origSpans,
        session.selectedSet,
        session.origMidis,
        delta
      );
      const firstSel = Array.from(session.selectedSet)[0];
      if (firstSel !== undefined && updated[firstSel]) {
        previewNote(updated[firstSel].midi, updated[firstSel].velocity, 160);
      }
      commitSpans(updated);
      return;
    }
    if (el.id === "st-pr-vel-input") {
      commitNumericVelocityInput(el.value);
    }
  });

  container.addEventListener("keydown", (e) => {
    const target = e.target as HTMLInputElement | null;
    if (!target || target.id !== "st-pr-vel-input") return;
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopImmediatePropagation();
      commitNumericVelocityInput(target.value);
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
      requestRender();
    }
  });

  container.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const btn = target.closest<HTMLElement>("[data-pr-action]");
    if (btn) {
      const action = btn.getAttribute("data-pr-action");
      const prRoot = btn.closest<HTMLElement>("#st-piano-roll");
      if (!prRoot) return;
      if (!btn.closest(".st-axis-zoom")) prRoot.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
      switch (action) {
        case "pointer-tool":
          state.drawMode=false;state.velMode=false;state.multiSelectMode=false;requestRender();break;
        case "pencil-tool":
          state.drawMode=true;state.velMode=false;state.multiSelectMode=false;requestRender();break;
        case "duplicate-notes":
          duplicateSelectedNotes();break;
        case "toggle-editor-scope":
          editWholeTrack=!trackWide(studioEngine.getFocusedTrack().id);
          state.selectedIndices.clear();state.scrollLeft=0;state.hasInitialScroll=false;
          requestRender();break;
        case "choose-region": {
          const id=btn.dataset.prRegionId;
          if(id){studioEngine.regions.select(id);state.selectedIndices.clear();requestRender();}
          break;
        }
        case "toggle-select-mode":
          state.multiSelectMode = !state.multiSelectMode;
          if(state.multiSelectMode){state.drawMode=false;state.velMode=false;}
          requestRender();
          break;
        case "select-all":
          selectAllPianoRollNotes();
          requestRender();
          break;
        case "deselect-all":
          state.selectedIndices.clear();
          requestRender();
          break;
        case "toggle-vel-mode":
          state.velMode = !state.velMode;
          if(state.velMode){state.drawMode=false;state.multiSelectMode=false;}
          requestRender();
          break;
        case "vel-dec":
          nudgeSelectedVelocity(e.shiftKey ? -5 : -1);
          break;
        case "vel-inc":
          nudgeSelectedVelocity(e.shiftKey ? 5 : 1);
          break;
        case "quantize":
          runQuantize(false);
          break;
        case "quantize-all":
          runQuantize(true);
          break;
        case "copy-notes":
          copySelectedNotes();
          break;
        case "cut-notes":
          cutSelectedNotes();
          break;
        case "paste-notes":
          pasteSelectedNotes();
          break;
        case "apply-swing":
          applySwing();
          break;
        case "humanize":
          applyHumanize();
          break;
        case "delete-selected":
          deleteSelectedNotes();
          break;
        case "toggle-audition":
          state.audition = !state.audition;
          requestRender();
          break;
        case "zoom-in":
        case "zoom-out": {
          const previousZoom = state.zoom;
          setPianoRollZoom(previousZoom + (action === "zoom-in" ? 0.25 : -0.25));
          const scroll = prRoot.querySelector<HTMLElement>("#st-pr-scroll");
          if (scroll) state.scrollLeft = scroll.scrollLeft * state.zoom / previousZoom;
          requestRender();
          break;
        }
        case "zoom-pitch-in":
        case "zoom-pitch-out": {
          const previousHeight = Number(prRoot.dataset.prRowH) || PR_ROW_HEIGHT;
          const baseHeight = prRoot.dataset.prMode === "drums" ? PR_DRUM_ROW_HEIGHT : PR_ROW_HEIGHT;
          state.pitchZoom = Math.max(0.75, Math.min(2.5, state.pitchZoom + (action === "zoom-pitch-in" ? 0.25 : -0.25)));
          const nextHeight = Math.max(12, Math.round(baseHeight * state.pitchZoom));
          const scroll = prRoot.querySelector<HTMLElement>("#st-pr-scroll");
          if (scroll) {
            const center = scroll.clientHeight / 2;
            state.scrollTop = Math.max(0, (scroll.scrollTop + center) * nextHeight / previousHeight - center);
          }
          requestRender();
          break;
        }
      }
      return;
    }

    // Empty grid creates notes only when Pencil is explicitly selected.
    const grid = target.closest<HTMLElement>("#st-pr-grid");
    if (grid && !target.closest(".st-pr-note")) {
      if (performance.now() < suppressGridClickUntil) return;
      grid.focus({ preventScroll: true });
      if (!state.drawMode || state.velMode || state.multiSelectMode) {
        if (state.selectedIndices.size > 0) {
          state.selectedIndices.clear();
          requestRender();
        }
        return;
      }
      const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
      if (!prRoot) return;
      const rect = grid.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const totalTicks = Number(prRoot.dataset.prTotalTicks || studioEngine.getTotalTicks());
      const rowMidis = parseRowMidis(prRoot);
      const rowHeight = Number(prRoot.dataset.prRowH || PR_ROW_HEIGHT);
      if (rowMidis.length === 0) return;

      const x = Math.max(0, Math.min(rect.width - 1, e.clientX - rect.left));
      const y = Math.max(0, Math.min(rect.height - 1, e.clientY - rect.top));

      const rawTick = (x / rect.width) * totalTicks;
      const startTick = Math.min(totalTicks - 1, snapTickValue(rawTick, state.snapTicks, "floor"));
      const dur = state.snapTicks > 0 ? state.snapTicks : STUDIO_PPQ;
      const rowIdx = Math.max(0, Math.min(rowMidis.length - 1, Math.floor(y / rowHeight)));
      const midi = rowMidis[rowIdx];

      const track = studioEngine.getFocusedTrack();
      const spans = editorNotes(track.id);
      const endTick = Math.min(totalTicks, Math.max(startTick + 30, startTick + dur));
      const vel = midiToVelocity(state.defaultVelocityMidi);
      if(spans.some(s=>s.midi===midi&&s.startTick===startTick&&s.endTick===endTick))return;
      spans.push({ midi, startTick, endTick, velocity: vel });
      spans.sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);
      const newIdx = spans.findIndex((s) => s.midi === midi && s.startTick === startTick && s.endTick === endTick);
      state.selectedIndices.clear();
      if (newIdx >= 0) state.selectedIndices.add(newIdx);

      previewNote(midi, vel, 220);
      commitSpans(spans);
    }
  });

  // Notes are never deleted by an accidental double-tap. Deletion is explicit:
  // Delete/Backspace, the toolbar button, or the contextual note menu.
  const noteMenu=document.createElement("div");
  noteMenu.className="st-region-menu st-note-context";noteMenu.hidden=true;document.body.append(noteMenu);
  const noteMenuPosition=studioMenuPositioner(noteMenu);
  const closeNoteMenu=()=>{
    const wasOpen=!noteMenu.hidden;
    const active=document.activeElement;
    const shouldFocusGrid=wasOpen&&(noteMenu.contains(active)||!active||active===document.body);
    noteMenuPosition.close();
    if(shouldFocusGrid)container.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});
  };
  document.addEventListener("pointerdown",e=>{if(!noteMenu.contains(e.target as Node))closeNoteMenu();});
  document.addEventListener("keydown",e=>{if(e.key==="Escape"&&!noteMenu.hidden){e.preventDefault();e.stopImmediatePropagation();closeNoteMenu();}},true);
  document.addEventListener("sy1-view-change",closeNoteMenu);
  const openNoteMenu=(clientX:number,clientY:number)=>{
    noteMenu.replaceChildren();
    const actions:[string,()=>void,boolean][]=[
      ["Select All",()=>{selectAllPianoRollNotes();requestRender();},true],
      ["Copy notes",copySelectedNotes,state.selectedIndices.size>0],
      ["Cut notes",cutSelectedNotes,state.selectedIndices.size>0],
      ["Paste at playhead",pasteSelectedNotes,!!state.clipboard],
      ["Duplicate (⌘ D)",duplicateSelectedNotes,state.selectedIndices.size>0],
      ["Quantize",()=>runQuantize(false),true],
      ["Apply swing",applySwing,true],
      ["Humanize",applyHumanize,true],
      ["Deselect",()=>{state.selectedIndices.clear();requestRender();},state.selectedIndices.size>0],
      ["Delete selected notes",deleteSelectedNotes,state.selectedIndices.size>0]
    ];
    for(const [label,action,enabled] of actions){
      const button=document.createElement("button");button.type="button";button.textContent=label;button.disabled=!enabled;
      button.addEventListener("click",()=>{closeNoteMenu();container.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});action();});noteMenu.append(button);
    }
    noteMenuPosition.open(clientX,clientY);
  };
  container.addEventListener("contextmenu",e=>{
    const target=e.target as HTMLElement;
    if(!target.closest("#st-pr-grid"))return;
    e.preventDefault();
    const note=target.closest<HTMLElement>(".st-pr-note");
    if(note){
      const idx=Number(note.dataset.prNoteIdx);
      if(!state.selectedIndices.has(idx)){state.selectedIndices.clear();state.selectedIndices.add(idx);}
      syncSelectionDOM(editorNotes(studioEngine.getFocusedTrack().id));
    }
    openNoteMenu(e.clientX,e.clientY);
  });

  const activateMarquee = (
    pointerId: number,
    gridEl: HTMLElement,
    prRoot: HTMLElement,
    clientX: number,
    clientY: number,
    addMode: boolean
  ) => {
    const rect = gridEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
    const track = studioEngine.getFocusedTrack();
    const spans = editorNotes(track.id);
    const rowMidis = parseRowMidis(prRoot);
    const midiToRowIndex = new Map<number, number>();
    rowMidis.forEach((m, i) => midiToRowIndex.set(m, i));
    const marqueeEl = document.createElement("div");
    marqueeEl.className = "st-pr-marquee";
    marqueeEl.id = "st-pr-marquee";
    marqueeEl.style.left = `${x.toFixed(1)}px`;
    marqueeEl.style.top = `${y.toFixed(1)}px`;
    marqueeEl.style.width = "10px";
    marqueeEl.style.height = "10px";
    gridEl.focus({preventScroll:true});
    gridEl.append(marqueeEl);
    gridEl.classList.add("is-marquee-active");
    try { gridEl.setPointerCapture(pointerId); } catch {}
    marqueeDrag = {
      pointerId,
      gridEl,
      marqueeEl,
      startX: x,
      startY: y,
      curX: x,
      curY: y,
      addMode,
      baseSelection: addMode ? new Set(state.selectedIndices) : new Set<number>(),
      spans,
      midiToRowIndex,
      gridWidth: Number(prRoot.dataset.prWidth || rect.width),
      totalTicks: Number(prRoot.dataset.prTotalTicks || studioEngine.getTotalTicks()),
      rowHeight: Number(prRoot.dataset.prRowH || PR_ROW_HEIGHT),
      moved: false
    };
  };

  const updateMarquee = (clientX: number, clientY: number) => {
    if (!marqueeDrag) return;
    const rect = marqueeDrag.gridEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
    marqueeDrag.curX = x;
    marqueeDrag.curY = y;
    const left = Math.min(marqueeDrag.startX, x);
    const top = Math.min(marqueeDrag.startY, y);
    const width = Math.max(2, Math.abs(x - marqueeDrag.startX));
    const height = Math.max(2, Math.abs(y - marqueeDrag.startY));
    if (width > 4 || height > 4) marqueeDrag.moved = true;
    marqueeDrag.marqueeEl.style.left = `${left.toFixed(1)}px`;
    marqueeDrag.marqueeEl.style.top = `${top.toFixed(1)}px`;
    marqueeDrag.marqueeEl.style.width = `${width.toFixed(1)}px`;
    marqueeDrag.marqueeEl.style.height = `${height.toFixed(1)}px`;

    const hits = findNotesInMarquee(
      marqueeDrag.spans,
      marqueeDrag.midiToRowIndex,
      marqueeDrag.totalTicks,
      marqueeDrag.gridWidth,
      marqueeDrag.rowHeight,
      { left, top, right: left + width, bottom: top + height }
    );
    const nextSel = new Set(marqueeDrag.baseSelection);
    hits.forEach((idx) => nextSel.add(idx));
    state.selectedIndices = nextSel;
    syncSelectionDOM(marqueeDrag.spans);
  };

  // Pointerdown: piano/drum key audition, contextual slider, velocity lane drag, note move/resize/velocity drag, long-press marquee & pinch guard
  container.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;

    if (target.id === "st-pr-vel-slider") {
      beginSliderSession();
      return;
    }

    if (e.pointerType === "touch" && target.closest("#st-pr-scroll")) {
      activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouchPointers.size >= 2) {
        clearLongPress();
        abortMarquee();
        touchPan = null;
        if (noteDrag) {
          noteDrag.el.classList.remove("is-dragging");
          clearNoteGhosts(noteDrag);
          noteDrag = null;noteGestureActive=false;
        }
        const pts = Array.from(activeTouchPointers.values());
        const scrollEl = container.querySelector<HTMLElement>("#st-pr-scroll");
        const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
        if (scrollEl && prRoot) {
          const rect = scrollEl.getBoundingClientRect();
          const midClientX = (pts[0].x + pts[1].x) * 0.5;
          const localMidX = Math.max(0, midClientX - rect.left);
          pinchZoom = {
            scrollEl,
            startDist: Math.max(20, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
            startZoom: state.zoom,
            lastRenderedZoom: state.zoom,
            anchorContentX: scrollEl.scrollLeft + localMidX,
            localMidX
          };
          suppressGridClickUntil = performance.now() + 450;
        }
        return;
      }
    }

    const keyBtn = target.closest<HTMLElement>("[data-pr-key]");
    if (keyBtn) {
      e.preventDefault();
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
      const midi = Number(keyBtn.getAttribute("data-pr-key"));
      if (!Number.isFinite(midi)) return;
      studioEngine.prepareAudioSync();
      if (heldAuditionKey) heldAuditionKey.el.classList.remove("is-pressed");
      studioEngine.getFocusedTrack().auditionNote(midi, 0.88, 350);
      keyBtn.classList.add("is-pressed");
      heldAuditionKey = { midi, pointerId: e.pointerId, el: keyBtn };
      try { keyBtn.setPointerCapture(e.pointerId); } catch (err) {}
      return;
    }

    if (target.closest(".st-pr-note, [data-pr-vel-idx], #st-pr-vel-lane")) {
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
    }

    const velStem = target.closest<HTMLElement>("[data-pr-vel-idx]");
    const velLaneHit = velStem ? container.querySelector<HTMLElement>("#st-pr-vel-lane") : target.closest<HTMLElement>("#st-pr-vel-lane");
    if (velLaneHit) {
      const idx = velStem
        ? Number(velStem.getAttribute("data-pr-vel-idx"))
        : findNearestVelocityStemIndex(velLaneHit, e.clientX, 24);
      if (!Number.isFinite(idx) || idx < 0) return;
      e.preventDefault();
      const track = studioEngine.getFocusedTrack();
      const origSpans = editorNotes(track.id);
      if (idx >= origSpans.length) return;

      if (e.shiftKey || state.multiSelectMode) {
        if (!state.selectedIndices.has(idx)) state.selectedIndices.add(idx);
      } else if (!state.selectedIndices.has(idx)) {
        state.selectedIndices.clear();
        state.selectedIndices.add(idx);
      }

      const selectedSet = new Set<number>(state.selectedIndices.size > 0 ? state.selectedIndices : [idx]);
      selectedSet.add(idx);
      const origMidis = new Map<number, number>();
      selectedSet.forEach((si) => {
        if (origSpans[si]) origMidis.set(si, velocityToMidi(origSpans[si].velocity));
      });
      const anchorOrigMidi = origMidis.get(idx) ?? velocityToMidi(origSpans[idx].velocity);

      velDrag = {
        index: idx,
        pointerId: e.pointerId,
        laneEl: velLaneHit,
        origSpans,
        workingSpans: origSpans.map((s) => ({ ...s })),
        selectedSet,
        origMidis,
        anchorOrigMidi,
        changed: false
      };
      const captureTarget = velStem || velLaneHit;
      try { captureTarget.setPointerCapture(e.pointerId); } catch (err) {}
      updateVelocityFromLanePointer(e.clientY);
      return;
    }

    // Option takes precedence over the tiny resize hit area, particularly on
    // short drum hits and narrow notes at low zoom.
    const resizeEl = state.velMode || e.altKey ? null : target.closest<HTMLElement>("[data-pr-resize]");
    const noteEl = target.closest<HTMLElement>(".st-pr-note");
    if (noteEl) {
      e.preventDefault();
      e.stopPropagation();
      container.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});
      const idx = Number(noteEl.getAttribute("data-pr-note-idx"));
      const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
      if (!prRoot || !Number.isFinite(idx)) return;
      const track = studioEngine.getFocusedTrack();
      const totalTicks = Number(prRoot.dataset.prTotalTicks || studioEngine.getTotalTicks());
      const rowMidis = parseRowMidis(prRoot);
      const rowHeight = Number(prRoot.dataset.prRowH || PR_ROW_HEIGHT);
      const origSpans = editorNotes(track.id);
      if (idx < 0 || idx >= origSpans.length || rowMidis.length === 0) return;

      const origSelectedSize = state.selectedIndices.size;
      const wasSelected = state.selectedIndices.has(idx);
      const additive = e.shiftKey || state.multiSelectMode;
      let toggleOffOnTapUp: number | null = null;
      let collapseToIndexOnTapUp: number | null = null;

      if (additive) {
        if (wasSelected) {
          toggleOffOnTapUp = idx;
        } else {
          state.selectedIndices.add(idx);
        }
      } else if (!wasSelected) {
        state.selectedIndices.clear();
        state.selectedIndices.add(idx);
      } else if (origSelectedSize > 1 && !resizeEl && !state.velMode) {
        collapseToIndexOnTapUp = idx;
      }

      const selectedList = state.selectedIndices.size > 0 ? Array.from(state.selectedIndices) : [idx];
      const selectedSet = new Set<number>(selectedList);
      const origRowIndices = new Map<number, number>();
      const origMidis = new Map<number, number>();
      for (const si of selectedList) {
        const s = origSpans[si];
        if (!s) continue;
        const rIdx = rowMidis.indexOf(s.midi);
        if (rIdx >= 0) origRowIndices.set(si, rIdx);
        origMidis.set(si, velocityToMidi(s.velocity));
      }

      const dragTrack = studioEngine.getFocusedTrack();
      const drumLabels = dragTrack.isDrumTrack()
        ? getDrumLabelsForTrack(dragTrack.machineId, dragTrack.patch, dragTrack.presetId) : null;
      const rowLabels = new Map<number, string>(rowMidis.map(midi => {
        const voice = drumLabels ? drumVoiceForNote(midi) : null;
        return [midi, (voice && drumLabels ? drumLabels[voice] : null) ?? midiNoteLabel(midi)];
      }));
      noteDrag = {
        mode: e.altKey ? "move" : state.velMode ? "velocity" : resizeEl ? "resize" : "move",
        index: idx,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origSpans,
        workingSpans: origSpans.map((s) => ({ ...s })),
        selectedList,
        selectedSet,
        origMidis,
        gridWidth: Number(prRoot.dataset.prWidth || 640),
        totalTicks,
        rowMidis,
        rowLabels,
        rowHeight,
        origRowIndices,
        moved: false,
        toggleOffOnTapUp,
        collapseToIndexOnTapUp,
        lastAuditionMidi: origSpans[idx].midi,
        lastDeltaMidi: 0,
        el: noteEl,
        ghosts:new Map(),validDrop:true
      };
      // A stationary touch/pen press opens the explicit note menu; moving starts a drag.
      if(!resizeEl&&!e.altKey&&!state.velMode){
        if(noteMenuTimer!==null)clearTimeout(noteMenuTimer);
        const menuX=e.clientX,menuY=e.clientY,menuIndex=idx;
        noteMenuTimer=window.setTimeout(()=>{
          noteMenuTimer=null;
          if(!noteDrag||noteDrag.moved||noteDrag.index!==menuIndex)return;
          const pending=noteDrag;
          noteDrag=null;noteGestureActive=false;
          pending.el.classList.remove("is-dragging");
          clearNoteGhosts(pending);
          if(!state.selectedIndices.has(menuIndex)){state.selectedIndices.clear();state.selectedIndices.add(menuIndex);}
          syncSelectionDOM(editorNotes(studioEngine.getFocusedTrack().id));
          suppressGridClickUntil=performance.now()+450;
          openNoteMenu(menuX,menuY);
        },550);
      }
      noteGestureActive=true;
      noteEl.classList.add("is-dragging");
      syncSelectionDOM(origSpans);
      // Mouse/pen editing is owned by the window-level pointer session.
      // Do not capture on the shell: WebKit/Chromium may release it during
      // focus or layout transitions even while the button remains down.
      // Touch keeps its browser-provided implicit capture.
      noteEl.draggable=false;
      // Option-copy is an edit preview, not a second live performance.
      // Defer audition until movement changes pitch; avoid mounting an audio
      // engine on the very first pointerdown of a copy gesture.
      if (!resizeEl&&!e.altKey) previewNote(origSpans[idx].midi, origSpans[idx].velocity, 160);
      return;
    }

    // Empty grid press: long-press (touch/pen/mouse) or Shift/Select-mode drag starts rectangular marquee selection
    const gridEl = target.closest<HTMLElement>("#st-pr-grid");
    const prRoot = container.querySelector<HTMLElement>("#st-piano-roll");
    if (gridEl && prRoot) {
      if (e.pointerType === "touch" && !state.multiSelectMode) {
        const scrollEl = container.querySelector<HTMLElement>("#st-pr-scroll");
        if (scrollEl) {
          touchPan = {
            pointerId: e.pointerId,
            scrollEl,
            startX: e.clientX,
            startY: e.clientY,
            startScrollLeft: scrollEl.scrollLeft,
            startScrollTop: scrollEl.scrollTop,
            scrolling: false
          };
        }
      }
      if (!state.velMode && !state.drawMode) {
        const addMode = e.shiftKey || state.multiSelectMode;
        if (e.pointerType !== "touch" && (e.shiftKey || state.multiSelectMode)) {
          e.preventDefault();
          longPressPending = {
            pointerId: e.pointerId,
            pointerType: e.pointerType,
            startClientX: e.clientX,
            startClientY: e.clientY,
            gridEl,
            prRoot,
            addMode,
            timer: window.setTimeout(() => {
              if (!longPressPending || longPressPending.pointerId !== e.pointerId) return;
              const pending = longPressPending;
              longPressPending = null;
              touchPan = null;
              activateMarquee(pending.pointerId, pending.gridEl, pending.prRoot, pending.startClientX, pending.startClientY, pending.addMode);
            }, 160)
          };
        } else if (e.pointerType === "touch" && state.multiSelectMode) {
          e.preventDefault();
          activateMarquee(e.pointerId, gridEl, prRoot, e.clientX, e.clientY, true);
          suppressGridClickUntil = performance.now() + 450;
        } else {
          // Stationary long-press (~300ms) allows 1-finger touch scroll if finger moves > 7px before threshold
          longPressPending = {
            pointerId: e.pointerId,
            pointerType: e.pointerType,
            startClientX: e.clientX,
            startClientY: e.clientY,
            gridEl,
            prRoot,
            addMode,
            timer: window.setTimeout(() => {
              if (!longPressPending || longPressPending.pointerId !== e.pointerId) return;
              const pending = longPressPending;
              longPressPending = null;
              touchPan = null;
              activateMarquee(pending.pointerId, pending.gridEl, pending.prRoot, pending.startClientX, pending.startClientY, pending.addMode);
              suppressGridClickUntil = performance.now() + 600;
            }, 300)
          };
        }
      }
    }
  },true);

  const updateVelocityFromLanePointer = (clientY: number) => {
    if (!velDrag) return;
    const rect = velDrag.laneEl.getBoundingClientRect();
    if (rect.height <= 0) return;
    const targetMidi = clientYToMidiVelocity(clientY, rect);
    const deltaMidi = targetMidi - velDrag.anchorOrigMidi;
    velDrag.workingSpans = applyRelativeVelocityDelta(
      velDrag.origSpans,
      velDrag.selectedSet,
      velDrag.origMidis,
      deltaMidi
    );
    velDrag.changed = true;
    syncVelocityDOM(velDrag.workingSpans, velDrag.selectedSet);
  };

  window.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch" && activeTouchPointers.has(e.pointerId)) {
      activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinchZoom && activeTouchPointers.size >= 2) {
        e.preventDefault();
        const pts = Array.from(activeTouchPointers.values());
        const dist = Math.max(20, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
        const ratio = dist / pinchZoom.startDist;
        const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(pinchZoom.startZoom * ratio * 100) / 100));
        if (Math.abs(nextZoom - pinchZoom.lastRenderedZoom) >= 0.06) {
          const prevZoom = pinchZoom.lastRenderedZoom;
          state.zoom = nextZoom;
          pinchZoom.lastRenderedZoom = nextZoom;
          state.scrollLeft = Math.max(0, pinchZoom.anchorContentX * (nextZoom / prevZoom) - pinchZoom.localMidX);
          pinchZoom.anchorContentX = state.scrollLeft + pinchZoom.localMidX;
          requestRender();
        }
        return;
      }
    }

    if (longPressPending && e.pointerId === longPressPending.pointerId) {
      const dist = Math.hypot(e.clientX - longPressPending.startClientX, e.clientY - longPressPending.startClientY);
      if (longPressPending.pointerType !== "touch" && dist > 4) {
        const pending = longPressPending;
        clearLongPress();
        activateMarquee(pending.pointerId, pending.gridEl, pending.prRoot, pending.startClientX, pending.startClientY, pending.addMode);
        suppressGridClickUntil = performance.now() + 600;
        updateMarquee(e.clientX, e.clientY);
        return;
      }
      if (dist > 7) {
        clearLongPress();
      }
    }

    if (touchPan && e.pointerId === touchPan.pointerId && !marqueeDrag) {
      const dx = e.clientX - touchPan.startX;
      const dy = e.clientY - touchPan.startY;
      if (!touchPan.scrolling && Math.hypot(dx, dy) > 7) {
        touchPan.scrolling = true;
        suppressGridClickUntil = performance.now() + 350;
      }
      if (touchPan.scrolling) {
        e.preventDefault();
        touchPan.scrollEl.scrollLeft = Math.max(0, touchPan.startScrollLeft - dx);
        touchPan.scrollEl.scrollTop = Math.max(0, touchPan.startScrollTop - dy);
        return;
      }
    }

    if (marqueeDrag && e.pointerId === marqueeDrag.pointerId) {
      e.preventDefault();
      updateMarquee(e.clientX, e.clientY);
      return;
    }

    if (velDrag && e.pointerId === velDrag.pointerId) {
      e.preventDefault();
      updateVelocityFromLanePointer(e.clientY);
      return;
    }
    if (!noteDrag || e.pointerId !== noteDrag.pointerId) return;
    if(e.pointerType==="mouse"&&e.isTrusted&&!(e.buttons&1)){
      endPointerOps();return;
    }
    e.preventDefault();

    const dx = e.clientX - noteDrag.startClientX;
    const dy = e.clientY - noteDrag.startClientY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      noteDrag.moved = true;
      if (noteMenuTimer !== null) {
        clearTimeout(noteMenuTimer);
        noteMenuTimer = null;
      }
    }
    if (!noteDrag.moved) return;

    if (noteDrag.mode === "velocity") {
      const pxPerStep = e.shiftKey ? 4 : 1.5;
      const deltaMidi = Math.round(-dy / pxPerStep);
      if (deltaMidi !== noteDrag.lastDeltaMidi) {
        noteDrag.lastDeltaMidi = deltaMidi;
        noteDrag.workingSpans = applyRelativeVelocityDelta(
          noteDrag.origSpans,
          noteDrag.selectedSet,
          noteDrag.origMidis,
          deltaMidi
        );
        syncVelocityDOM(noteDrag.workingSpans, noteDrag.selectedSet);
      }
      return;
    }

    const deltaTicksRaw = (dx / noteDrag.gridWidth) * noteDrag.totalTicks;
    const snap = state.snapTicks;
    const notesRoot = container.querySelector<HTMLElement>("#st-pr-notes");
    if (noteDrag.mode === "resize") {
      const minDur = Math.max(1, snap);
      for (const si of noteDrag.selectedList) {
        const s = noteDrag.origSpans[si];
        if (!s) continue;
        const snappedEnd = Math.max(
          Math.min(noteDrag.totalTicks, s.startTick + minDur),
          Math.min(noteDrag.totalTicks, snapTickValue(s.endTick + deltaTicksRaw, snap, "round"))
        );
        const widthPx = Math.max(10, ((snappedEnd - s.startTick) / noteDrag.totalTicks) * noteDrag.gridWidth);
        const el = si === noteDrag.index ? noteDrag.el : notesRoot?.querySelector<HTMLElement>(`[data-pr-note-idx="${si}"]`);
        if (el) el.style.width = `${widthPx.toFixed(1)}px`;
      }
    } else {
      const grid=container.querySelector("#st-pr-grid"),scroll=container.querySelector("#st-pr-scroll");
      const b=grid?.getBoundingClientRect(),v=scroll?.getBoundingClientRect();
      noteDrag.validDrop=!!b&&!!v&&e.clientX>=Math.max(b.left,v.left)&&e.clientX<Math.min(b.right,v.right)&&
        e.clientY>=Math.max(b.top,v.top)&&e.clientY<Math.min(b.bottom,v.bottom);
      if(!noteDrag.validDrop){clearNoteGhosts(noteDrag);notesRoot?.classList.add("st-invalid-drop");return;}
      notesRoot?.classList.remove("st-invalid-drop");
      const { tickShift, rowShift: deltaRows } = boundedNoteMove(
        noteDrag.origSpans, noteDrag.selectedList, noteDrag.index, noteDrag.origRowIndices,
        noteDrag.rowMidis.length, deltaTicksRaw, Math.round(dy / noteDrag.rowHeight), snap, noteDrag.totalTicks
      );

      for (const si of noteDrag.selectedList) {
        const s = noteDrag.origSpans[si];
        if (!s) continue;
        const nextStart = s.startTick + tickShift;
        const origRow = noteDrag.origRowIndices.get(si) ?? 0;
        const nextRow = Math.max(0, Math.min(noteDrag.rowMidis.length - 1, origRow + deltaRows));
        const nextMidi = noteDrag.rowMidis[nextRow];
        const leftPx = (nextStart / noteDrag.totalTicks) * noteDrag.gridWidth;
        const topPx = nextRow * noteDrag.rowHeight + 2;
        const el = si === noteDrag.index ? noteDrag.el : notesRoot?.querySelector<HTMLElement>(`[data-pr-note-idx="${si}"]`);
        if (el&&notesRoot) {
          let ghost=noteDrag.ghosts.get(si);
          if(!ghost||!ghost.isConnected){ghost=dragGhost(el,notesRoot);noteDrag.ghosts.set(si,ghost);}
          ghost.style.left=leftPx.toFixed(1)+"px";ghost.style.top=topPx+"px";
          ghost.style.width=Math.max(2,(s.endTick-s.startTick)/noteDrag.totalTicks*noteDrag.gridWidth)+"px";
          ghost.style.height=(noteDrag.rowHeight-4)+"px";
          ghost.classList.toggle("is-copy",e.altKey);
          const label = ghost.querySelector<HTMLElement>(".st-pr-note-lbl");
          if (label) {
            const pitch = noteDrag.rowLabels.get(nextMidi) ?? midiNoteLabel(nextMidi);
            if (label.textContent !== pitch) label.textContent = pitch;
          }
          el.classList.toggle("st-edit-source-dim",!e.altKey);
        }
        if (si === noteDrag.index) {
          if (nextMidi !== noteDrag.lastAuditionMidi) {
            noteDrag.lastAuditionMidi = nextMidi;
            previewNote(nextMidi, s.velocity, 120);
          }
        }
      }
    }
  },{capture:true,passive:false});

  const endPointerOps = (e?: PointerEvent) => {
    if (noteMenuTimer !== null) {
      clearTimeout(noteMenuTimer);
      noteMenuTimer = null;
    }
    if (e && e.pointerType === "touch") {
      activeTouchPointers.delete(e.pointerId);
      if (activeTouchPointers.size < 2 && pinchZoom) {
        pinchZoom = null;
        suppressGridClickUntil = performance.now() + 350;
      }
    } else if (!e) {
      activeTouchPointers.clear();
      pinchZoom = null;
    }

    if (longPressPending && (!e || e.pointerId === longPressPending.pointerId)) {
      clearLongPress();
    }

    if (touchPan && (!e || e.pointerId === touchPan.pointerId)) {
      if (touchPan.scrolling) suppressGridClickUntil = performance.now() + 260;
      touchPan = null;
    }

    if (marqueeDrag && (!e || e.pointerId === marqueeDrag.pointerId)) {
      const m = marqueeDrag;
      abortMarquee();
      suppressGridClickUntil = performance.now() + 380;
      if (e && e.type !== "pointercancel") {
        updateMarqueeStateAfterDrop(m);
      } else {
        state.selectedIndices = new Set(m.baseSelection);
      }
      requestRender();
      return;
    }

    if (heldAuditionKey && (!e || e.pointerId === heldAuditionKey.pointerId)) {
      heldAuditionKey.el.classList.remove("is-pressed");
      heldAuditionKey = null;
    }

    if (velDrag && (!e || e.pointerId === velDrag.pointerId)) {
      const drag = velDrag;
      velDrag = null;
      if (!e || e.type === "pointercancel") { requestRender(); return; }
      if (drag.changed) suppressGridClickUntil = performance.now() + 350;
      const updated = drag.workingSpans.map((s) => ({ ...s }));
      const anchor = updated[drag.index];
      if (anchor) previewNote(anchor.midi, anchor.velocity, 160);
      commitSpans(updated);
    }

    if (noteDrag && (!e || e.pointerId === noteDrag.pointerId)) {
      const drag = noteDrag;
      noteDrag = null;noteGestureActive=false;
      drag.el.classList.remove("is-dragging");
      clearNoteGhosts(drag);
      if (!e || e.type !== "pointerup") { requestRender(); return; }
      if (drag.moved || drag.toggleOffOnTapUp !== null || drag.collapseToIndexOnTapUp !== null) {
        suppressGridClickUntil = performance.now() + 350;
      }

      if (drag.mode === "velocity") {
        if (!drag.moved || drag.lastDeltaMidi === 0) {
          if (drag.toggleOffOnTapUp !== null) {
            state.selectedIndices.delete(drag.toggleOffOnTapUp);
          }
          requestRender();
          return;
        }
        const updated = drag.workingSpans.map((s) => ({ ...s }));
        const anchor = updated[drag.index];
        if (anchor) previewNote(anchor.midi, anchor.velocity, 160);
        commitSpans(updated);
        return;
      }

      if (!drag.moved) {
        if (drag.toggleOffOnTapUp !== null) {
          state.selectedIndices.delete(drag.toggleOffOnTapUp);
        } else if (drag.collapseToIndexOnTapUp !== null) {
          state.selectedIndices.clear();
          state.selectedIndices.add(drag.collapseToIndexOnTapUp);
        }
        requestRender();
        return;
      }

      const dx = (e ? e.clientX : drag.startClientX) - drag.startClientX;
      const dy = (e ? e.clientY : drag.startClientY) - drag.startClientY;
      const deltaTicksRaw = (dx / drag.gridWidth) * drag.totalTicks;
      const snap = state.snapTicks;
      const nextSpans = drag.origSpans.map((s) => ({ ...s }));

      if(drag.mode==="move"){
        const b=container.querySelector("#st-pr-grid")?.getBoundingClientRect();
        const v=container.querySelector("#st-pr-scroll")?.getBoundingClientRect();
        if(!b||!v||e.clientX<Math.max(b.left,v.left)||e.clientX>=Math.min(b.right,v.right)||
          e.clientY<Math.max(b.top,v.top)||e.clientY>=Math.min(b.bottom,v.bottom)){requestRender();return;}
      }
      if (drag.mode === "resize") {
        const minDur = Math.max(1, snap);
        for (const i of drag.selectedList) {
          const s = nextSpans[i];
          if (!s) continue;
          const nextEnd = Math.max(
            Math.min(drag.totalTicks, s.startTick + minDur),
            Math.min(drag.totalTicks, snapTickValue(s.endTick + deltaTicksRaw, snap, "round"))
          );
          s.endTick = nextEnd;
        }
      } else {
        const { tickShift, rowShift: deltaRows } = boundedNoteMove(
          drag.origSpans, drag.selectedList, drag.index, drag.origRowIndices,
          drag.rowMidis.length, deltaTicksRaw, Math.round(dy / drag.rowHeight), snap, drag.totalTicks
        );

        for (const i of drag.selectedList) {
          const s = nextSpans[i];
          if (!s) continue;
          s.startTick += tickShift;
          s.endTick += tickShift;
          const origRow = drag.origRowIndices.get(i);
          if (origRow !== undefined) {
            const nextRow = Math.max(0, Math.min(drag.rowMidis.length - 1, origRow + deltaRows));
            s.midi = drag.rowMidis[nextRow];
          }
        }
      }

      if(drag.mode==="move"&&e.altKey){
        const copies=drag.selectedList.flatMap(i=>nextSpans[i]?[nextSpans[i]]:[]);
        if(copies.every((n,i)=>n.startTick===drag.origSpans[drag.selectedList[i]].startTick&&n.midi===drag.origSpans[drag.selectedList[i]].midi)){requestRender();return;}
        const originals=drag.origSpans.map(s=>({...s}));
        state.selectedIndices=new Set(copies.map((_,i)=>originals.length+i));
        commitSpans([...originals,...copies],true);
      }else commitSpans(nextSpans, true);
    }
  };

  const updateMarqueeStateAfterDrop = (m: NonNullable<typeof marqueeDrag>) => {
    const left = Math.min(m.startX, m.curX);
    const top = Math.min(m.startY, m.curY);
    const right = Math.max(m.startX, m.curX);
    const bottom = Math.max(m.startY, m.curY);
    const hits = findNotesInMarquee(
      m.spans,
      m.midiToRowIndex,
      m.totalTicks,
      m.gridWidth,
      m.rowHeight,
      { left, top, right, bottom }
    );
    const nextSel = new Set(m.baseSelection);
    hits.forEach((idx) => nextSel.add(idx));
    state.selectedIndices = nextSel;
  };

  container.addEventListener(
    "touchmove",
    (e) => {
      if (marqueeDrag || pinchZoom || activeTouchPointers.size >= 2 || noteDrag || velDrag) {
        if (e.cancelable) e.preventDefault();
      }
    },
    { passive: false }
  );

  window.addEventListener("pointerup", endPointerOps,true);
  window.addEventListener("pointercancel", endPointerOps,true);
  // Capture may be lost when a render replaces the key; no live note is owned
  // by this gesture, but always clear its temporary pressed appearance.
  container.addEventListener("lostpointercapture", (e) => {
    if (heldAuditionKey?.pointerId === e.pointerId) {
      heldAuditionKey.el.classList.remove("is-pressed");
      heldAuditionKey = null;
    }
  });
  window.addEventListener("blur", () => endPointerOps());
  const updateCopyModifier=(e:KeyboardEvent)=>{
    if(e.key!=="Alt"||!noteDrag?.moved||noteDrag.mode!=="move")return;
    const copy=e.type==="keydown";
    for(const ghost of noteDrag.ghosts.values())ghost.classList.toggle("is-copy",copy);
    const root=container.querySelector("#st-pr-notes");
    for(const i of noteDrag.selectedList)root?.querySelector(`[data-pr-note-idx="${i}"]`)?.classList.toggle("st-edit-source-dim",!copy&&noteDrag.validDrop);
  };
  document.addEventListener("keydown",updateCopyModifier,true);
  document.addEventListener("keyup",updateCopyModifier,true);
  // Capture loss is not an up/cancel. Continue the window-owned gesture
  // until the actual pointerup, pointercancel, Escape or window blur.
  // Suppress browser-native HTML dragging only for an active MIDI edit.
  window.addEventListener("dragstart",event=>{
    if(noteDrag)event.preventDefault();
  },true);

  const undoRedoPianoRoll = (redo: boolean) => {
    if (redo ? !studioEngine.regions.canRedo() : !studioEngine.regions.canUndo()) return;
    try {
      if (redo) studioEngine.regions.redo();
      else studioEngine.regions.undo();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
    const len = editorNotes(studioEngine.getFocusedTrack().id).length;
    state.selectedIndices = new Set([...state.selectedIndices].filter((idx) => idx >= 0 && idx < len));
    container.querySelector<HTMLElement>("#st-pr-grid")?.focus({ preventScroll: true });
    requestRender();
  };

  const activePianoRollRoot = (): HTMLElement | null => {
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest("[contenteditable], [data-auto-dock-track]")) return null;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT")) return null;
    const direct = active?.closest<HTMLElement>("#st-piano-roll");
    if (direct && direct.getClientRects().length) return direct;
    if (!active || active === document.body) {
      const exclusive = document.querySelector<HTMLElement>(".st-daw.is-dock-expanded #st-piano-roll, #sy1-panel[data-studio-instrument] #st-piano-roll");
      if (exclusive && exclusive.getClientRects().length) return exclusive;
    }
    return null;
  };

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || !studioEngine.isActive() || container.hidden || !container.querySelector("#st-piano-roll")) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const root = activePianoRollRoot();
    if (!root) return;
    if (mod && !e.altKey && ((key === "z") || (key === "y" && !e.shiftKey))) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) undoRedoPianoRoll(e.shiftKey || key === "y");
      return;
    }
    if (!mod && !e.altKey && !e.shiftKey && key === "b") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) { state.drawMode = !state.drawMode; state.velMode = false; state.multiSelectMode = false; requestRender(); }
      return;
    }
    if (mod && key === "a") {
      e.preventDefault();
      e.stopPropagation();
      selectAllPianoRollNotes();
      requestRender();
      return;
    }
    if (e.key === "Escape" && (noteDrag || marqueeDrag || longPressPending)) {
      endPointerOps();
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === "Escape" && (state.selectedIndices.size > 0 || state.multiSelectMode)) {
      e.preventDefault();
      e.stopPropagation();
      state.selectedIndices.clear();
      state.multiSelectMode = false;
      requestRender();
      return;
    }
    if (mod && key === "v" && state.clipboard) {
      e.preventDefault();
      e.stopPropagation();
      pasteSelectedNotes();
      return;
    }
    if (state.selectedIndices.size === 0) return;
    if (mod && key === "c") { e.preventDefault(); e.stopPropagation(); copySelectedNotes(); return; }
    if (mod && key === "x") { e.preventDefault(); e.stopPropagation(); cutSelectedNotes(); return; }
    if (!mod && !e.altKey && !e.shiftKey) {
      if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); nudgeSelectedNotes(-1, 0); return; }
      if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); nudgeSelectedNotes(1, 0); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); nudgeSelectedNotes(0, -1); return; }
      if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); nudgeSelectedNotes(0, 1); return; }
    }
    if (mod && key === "d") { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) duplicateSelectedNotes(); return; }
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    e.preventDefault();
    e.stopPropagation();
    deleteSelectedNotes();
  }, true);
}
