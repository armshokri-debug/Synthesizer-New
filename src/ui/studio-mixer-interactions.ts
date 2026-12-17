/**
 * Dedicated Studio mixer interactions.
 *
 * Bound once (delegated from document) when the first mixer is rendered, so
 * panel re-renders never need to re-bind anything. Behaves strictly as a
 * complement to the panel's own handlers: it only reacts to targets inside
 * #st-mixer, only when the engine is active and no project mutation is
 * pending, and it calls the same engine APIs the panel uses (setTrackVolume,
 * setTrackPan, setMasterVolume). No studio.css, panel handler or audio code
 * is modified.
 *
 * Features:
 * - Double-tap / double-click resets: fader → 0 dB, pan → center, master → 0 dB.
 * - Exact dB entry: the strip's readout is a text field; Enter commits, Escape cancels.
 * - Keyboard precision: Shift+arrow ±0.5 dB fader / ±5 pan; PageUp/PageDown ±1 dB.
 * - Live aria-valuetext (dB / pan) for screen readers.
 * - Track navigator rail: click scrolls the matching chip + strip into view
 *   after the panel's re-render, and horizontal scroll positions of the rail
 *   and the channel row survive full panel re-renders.
 */
import { getMasterVolume, setMasterVolume } from "../engine/bus";
import { studioEngine } from "../studio/studio-engine";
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
} from "./mixer-format";

let installed = false;
let bodyObserver: MutationObserver | null = null;
let restoreQueued = false;
let pendingRailTrack: string | null = null;
let savedScroll: { channels: number; rail: number } | null = null;
let lastTap: { key: string; t: number } | null = null;

export function ensureMixerInteractions(): void {
  if (installed || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  installed = true;
  document.addEventListener("input", onDocInput, true);
  document.addEventListener("change", onDocChange, true);
  document.addEventListener("keydown", onDocKeydown, false);
  document.addEventListener("dblclick", onDocDblClick, false);
  document.addEventListener("click", onDocClick, true);
  document.addEventListener("scroll", onDocScroll, true);
  document.addEventListener("touchend", onTouchEnd, { passive: true });
  const finishAutomationGesture = () => studioEngine.automationRecordPointerUp();
  document.addEventListener("pointerup", finishAutomationGesture, true);
  document.addEventListener("pointercancel", finishAutomationGesture, true);
  window.addEventListener("blur", finishAutomationGesture);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finishAutomationGesture();
  });
  bodyObserver = new MutationObserver(scheduleRestore);
  bodyObserver.observe(document.body, { childList: true, subtree: true });
}

function mixerRoot(): HTMLElement | null {
  return document.getElementById("st-mixer");
}

/** Same gating the panel applies to project interactions. */
function canEdit(target: EventTarget | null): boolean {
  if (!studioEngine.isActive() || studioEngine.isProjectMutationPending()) return false;
  const root = mixerRoot();
  if (!root || !(target instanceof Node) || !root.contains(target)) return false;
  return true;
}

/* ------------------------------------------------------------ live labels ---- */

function onDocInput(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLInputElement)) return;
  if (!el.isConnected) return;
  const root = mixerRoot();
  if (!root) return;

  const range = el.getAttribute("data-st-range");
  const trackId = el.getAttribute("data-track-id");
  if (range === "volume" && trackId) {
    const vol = Number(el.value);
    if (!Number.isFinite(vol)) return;
    el.setAttribute("aria-valuetext", fmtDb(vol));
    root.querySelectorAll<HTMLInputElement>(`input[data-st-db-edit="${cssEscape(trackId)}"]`).forEach((box) => {
      box.value = fmtDb(vol);
    });
    const mode=studioEngine.getAutomationRecordMode();
    if (studioEngine.isRecording() && (mode==="touch"||mode==="latch")) {
      studioEngine.automationRecordGesture(trackId, "volume", vol);
    }
  } else if (range === "pan" && trackId) {
    const pan = Number(el.value);
    if (!Number.isFinite(pan)) return;
    el.setAttribute("aria-valuetext", fmtPanSpoken(pan));
    const mode=studioEngine.getAutomationRecordMode();
    if (studioEngine.isRecording() && (mode==="touch"||mode==="latch")) {
      studioEngine.automationRecordGesture(trackId, "pan", pan);
    }
  } else if (el.hasAttribute("data-st-master-vol")) {
    const vol = Number(el.value);
    if (!Number.isFinite(vol)) return;
    const db = fmtDb(vol * vol);
    el.setAttribute("aria-valuetext", db);
    const masterBox = document.getElementById("st-master-db");
    if (masterBox instanceof HTMLInputElement) masterBox.value = db;
  }
}

/* ------------------------------------------------------------ dB entry ------- */

function onDocChange(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLInputElement)) return;
  if (!canEdit(el)) return;
  if (el.hasAttribute("data-st-db-edit")) {
    commitTrackDb(el.getAttribute("data-st-db-edit") || "", el);
  } else if (el.hasAttribute("data-st-master-db-edit")) {
    commitMasterDb(el);
  }
}

function onDocKeydown(event: KeyboardEvent): void {
  const el = event.target;
  if (!(el instanceof HTMLElement)) return;
  const root = mixerRoot();
  if (!root || !root.contains(el)) return;
  if (!studioEngine.isActive() || studioEngine.isProjectMutationPending()) return;

  if (el instanceof HTMLInputElement && el.hasAttribute("data-st-db-edit")) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitTrackDb(el.getAttribute("data-st-db-edit") || "", el);
      el.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      restoreTrackDb(el.getAttribute("data-st-db-edit") || "", el);
      el.blur();
    }
    return;
  }
  if (el instanceof HTMLInputElement && el.hasAttribute("data-st-master-db-edit")) {
    if (event.key === "Enter") {
      event.preventDefault();
      commitMasterDb(el);
      el.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      restoreMasterDb(el);
      el.blur();
    }
    return;
  }

  if (!(el instanceof HTMLInputElement)) return;
  const range = el.getAttribute("data-st-range");
  if (range !== "volume" && range !== "pan") return;
  const trackId = el.getAttribute("data-track-id");
  if (!trackId) return;
  const step = faderKeyStep(range as "volume" | "pan", event.key, event.shiftKey);
  if (step == null) return;
  const track = studioEngine.getTrack(trackId);
  if (!track) return;
  event.preventDefault();
  if (range === "volume") {
    commitVolume(trackId, volumeFromDb(dbFromVolume(track.volume) + step));
  } else {
    commitPan(trackId, Math.min(1, Math.max(-1, track.pan + step)));
  }
}

function commitTrackDb(trackId: string, box: HTMLInputElement): void {
  const vol = volumeFromDbText(box.value);
  if (vol == null || !trackId) {
    restoreTrackDb(trackId, box);
    return;
  }
  commitVolume(trackId, vol);
}

function restoreTrackDb(trackId: string, box: HTMLInputElement): void {
  const track = trackId ? studioEngine.getTrack(trackId) : null;
  if (track) box.value = fmtDb(track.volume);
}

function commitMasterDb(box: HTMLInputElement): void {
  const vol = masterVolumeFromDbText(box.value);
  if (vol == null) {
    restoreMasterDb(box);
    return;
  }
  setMasterVolume(vol);
  syncMasterVolume(vol);
}

function restoreMasterDb(box: HTMLInputElement): void {
  const current = getMasterVolume();
  box.value = fmtDb(current * current);
}

/* ------------------------------------------------------------ resets --------- */

function commitVolume(trackId: string, vol: number): void {
  studioEngine.setTrackVolume(trackId, vol);
  const root = mixerRoot();
  if (!root) return;
  root.querySelectorAll<HTMLInputElement>(`input[data-st-range="volume"][data-track-id="${cssEscape(trackId)}"]`).forEach((inp) => {
    inp.value = vol.toFixed(2);
    inp.setAttribute("aria-valuetext", fmtDb(vol));
  });
  root.querySelectorAll<HTMLInputElement>(`input[data-st-db-edit="${cssEscape(trackId)}"]`).forEach((box) => {
    box.value = fmtDb(vol);
  });
}

function commitPan(trackId: string, pan: number): void {
  studioEngine.setTrackPan(trackId, pan);
  const root = mixerRoot();
  if (!root) return;
  const label = fmtPan(pan);
  root.querySelectorAll<HTMLInputElement>(`input[data-st-range="pan"][data-track-id="${cssEscape(trackId)}"]`).forEach((inp) => {
    inp.value = pan.toFixed(2);
    inp.setAttribute("aria-valuetext", fmtPanSpoken(pan));
  });
  root.querySelectorAll<HTMLElement>(`span[data-st-pan-lbl="${cssEscape(trackId)}"]`).forEach((el) => {
    el.textContent = label;
  });
}

function syncMasterVolume(vol: number): void {
  const db = fmtDb(vol * vol);
  document.querySelectorAll<HTMLInputElement>("[data-st-master-vol]").forEach((inp) => {
    inp.value = vol.toFixed(2);
    inp.setAttribute("aria-valuetext", db);
  });
  const masterBox = document.getElementById("st-master-db");
  if (masterBox instanceof HTMLInputElement) masterBox.value = db;
}

function resetTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const root = mixerRoot();
  if (!root || !root.contains(target)) return false;
  if (!studioEngine.isActive() || studioEngine.isProjectMutationPending()) return false;

  const volInput = target.closest<HTMLInputElement>('input[data-st-range="volume"][data-track-id]');
  if (volInput) {
    commitVolume(volInput.getAttribute("data-track-id") || "", 1);
    return true;
  }
  const panInput = target.closest<HTMLInputElement>('input[data-st-range="pan"][data-track-id]');
  if (panInput) {
    commitPan(panInput.getAttribute("data-track-id") || "", 0);
    return true;
  }
  const dbBox = target.closest<HTMLInputElement>("input[data-st-db-edit]");
  if (dbBox) {
    commitVolume(dbBox.getAttribute("data-st-db-edit") || "", 1);
    return true;
  }
  if (target.closest("#st-master-db") || target.closest("input[data-st-master-vol]")) {
    setMasterVolume(1);
    syncMasterVolume(1);
    return true;
  }
  const panLabel = target.closest<HTMLElement>("span[data-st-pan-lbl]");
  if (panLabel) {
    commitPan(panLabel.getAttribute("data-st-pan-lbl") || "", 0);
    return true;
  }
  return false;
}

function onDocDblClick(event: MouseEvent): void {
  if (resetTarget(event.target)) event.preventDefault();
}

function onTouchEnd(event: TouchEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) {
    lastTap = null;
    return;
  }
  const key = tapKeyFor(target);
  if (!key) {
    lastTap = null;
    return;
  }
  const now = performance.now();
  if (isDoubleTap(lastTap, key, now)) {
    lastTap = null;
    resetTarget(target);
  } else {
    lastTap = { key, t: now };
  }
}

function tapKeyFor(target: Element): string | null {
  const root = mixerRoot();
  if (!root || !root.contains(target)) return null;
  const volInput = target.closest<HTMLInputElement>('input[data-st-range="volume"][data-track-id]');
  if (volInput) return `vol:${volInput.getAttribute("data-track-id")}`;
  const panInput = target.closest<HTMLInputElement>('input[data-st-range="pan"][data-track-id]');
  if (panInput) return `pan:${panInput.getAttribute("data-track-id")}`;
  const dbBox = target.closest<HTMLInputElement>("input[data-st-db-edit]");
  if (dbBox) return `db:${dbBox.getAttribute("data-st-db-edit")}`;
  if (target.closest("#st-master-db")) return "master-db";
  if (target.closest("input[data-st-master-vol]")) return "master";
  const panLabel = target.closest<HTMLElement>("span[data-st-pan-lbl]");
  if (panLabel) return `panlbl:${panLabel.getAttribute("data-st-pan-lbl")}`;
  return null;
}

/* ------------------------------------------------------------ rail nav ------- */

function onDocClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const chip = target.closest("[data-rail-track]");
  if (!chip) return;
  if (!chip.closest("#st-mixer")) return;
  const trackId = chip.getAttribute("data-rail-track");
  if (trackId) pendingRailTrack = trackId;
  // The panel's own focus-track handler re-renders; the mutation observer then
  // scrolls the new rail chip and strip into view.
}

function onDocScroll(event: Event): void {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const root = mixerRoot();
  if (!root) return;
  if (target.classList.contains("st-mix-channels")) {
    savedScroll = { channels: target.scrollLeft, rail: savedScroll?.rail ?? 0 };
  } else if (target.classList.contains("st-mix-rail-chips")) {
    savedScroll = { channels: savedScroll?.channels ?? 0, rail: target.scrollLeft };
  }
}

function scheduleRestore(): void {
  if (restoreQueued) return;
  restoreQueued = true;
  requestAnimationFrame(() => {
    restoreQueued = false;
    restoreMixerLayout();
  });
}

function restoreMixerLayout(): void {
  const root = mixerRoot();
  if (!root) return;
  const channels = root.querySelector<HTMLElement>(".st-mix-channels");
  const rail = root.querySelector<HTMLElement>(".st-mix-rail-chips");
  if (pendingRailTrack) {
    const chip = rail?.querySelector(`[data-rail-track="${cssEscape(pendingRailTrack)}"]`);
    chip?.scrollIntoView({ inline: "center", block: "nearest" });
    const strip = root.querySelector(`.st-mix-strip[data-mix-track="${cssEscape(pendingRailTrack)}"]`);
    strip?.scrollIntoView({ inline: "start", block: "nearest" });
    pendingRailTrack = null;
  } else if (savedScroll) {
    if (channels && Math.abs(channels.scrollLeft - savedScroll.channels) > 1) channels.scrollLeft = savedScroll.channels;
    if (rail && Math.abs(rail.scrollLeft - savedScroll.rail) > 1) rail.scrollLeft = savedScroll.rail;
  }
}

function cssEscape(value: string): string {
  return (value || "").replace(/([^a-zA-Z0-9_-])/g, "\\$1");
}
