import { fmtDb, fmtPan, renderMixerHtml } from "./studio-mixer-view";
import { stIcon } from "./studio-icons";
import {cityView,cityMidiVisible,webCityUI,setCityNotice} from "./city-performance";
import {readBushehrLevel,syncBushehrLevel} from "./drum-steps-view";
import { setInstrumentSessionReader } from "./instrument-session";
import { applySkin } from "./skins";
import { editTrackDrumStep } from "../studio/track-drum-patterns";
import { renderArpPanelHtml } from "./arp-view";
import { renderInstrumentControl } from "./instrument-controls";
import { renderOrientalPanelHtml } from "./oriental-view";
import { getScale } from "../engine/scales";
import { snapRegionTick } from "../studio/midi-regions";
import { bindRegionControls, renderRegions } from "./studio-regions";
/**
 * SY-1 Studio UI — Phase 4 Professional DAW Workspace
 *
 * Strictly web-only (never initialized when window.__SY1_PLUGIN__ is present).
 * Every control binds exclusively to SY1StudioEngine / SY1TrackEngine without
 * touching standalone synth.ts state or standalone localStorage keys.
 *
 * Architecture:
 * - Fixed Top Transport Bar (Play, Stop, Rec, Loop, Clock, BPM, Bars, Save, Open, Export, Keys)
 * - Collapsible Left Instrument Browser (7 HQEngine Iranian city synths, categories, favorites, search)
 * - Full-Width Arrangement Timeline (zoom, horizontal scroll, aligned sticky track headers, draggable loop)
 * - Resizable Bottom Dock switching between Piano Roll, Mixer, and unchanged Original Synth Instrument View
 */

import { browserLatencyPreference, setBrowserLatencyPreference, getAudioCtxIfAny, getMasterVolume, setMasterVolume } from "../engine/bus";
import { DRUM_NOTES, DrumVoice, STEP_EDITS, emptyPattern } from "../engine/drums";
import { escapeHtml, SYNTH_PARAMS, synthDenorm, synthNorm, parseScalaScl } from "../engine/params";
import { fmtBpm } from "../engine/tempo";
import type { MachineDef } from "../machines/types";
import { createProjectId, parseStudioProjectJson, projectFilename, sanitizeProjectName } from "../studio/project-io";
import { studioStorage } from "../studio/storage";
import { studioEngine } from "../studio/studio-engine";
import {
  getStudioMachineDef,
  STUDIO_DRUM_MACHINES,
  STUDIO_MACHINES,
  STUDIO_SYNTH_MACHINES,
  SY1TrackEngine
} from "../studio/track-engine";
import {
  STUDIO_BAR_PRESETS,
  STUDIO_MAX_TRACKS,
  STUDIO_REGION_SNAP_OPTIONS,
  STUDIO_TICKS_PER_BAR,
  StudioRecordingMode,
  StudioSavedProjectMeta
} from "../studio/types";
import { machineArt } from "./machine-browser";
import {
  toggleTrackSequencer, toggleTrackSequencerOptions,
  getStudioSelectedDrumVoice,
  getTrackDrumEdit, setTrackDrumEdit, setTrackDrumLiveView, setTrackDrumPreviewView,
  renderStudioInstrumentHtml,
  setStudioSelectedDrumVoice,
  updateStudioInstrumentKnobDOM,
  updateStudioVectorPadDOM
} from "./studio-instrument";
import { bindStudioToolbarMenus, captureStudioToolbarMenu, restoreStudioToolbarMenu } from "./studio-toolbar-menu";
import { bindPianoRollEvents, renderPianoRollHtml, syncPianoRollScroll, isPianoRollNoteGestureActive } from "./studio-piano-roll";
import { captureAutomationFocus, restoreAutomationFocus, isStudioAutomationGestureActive, ensureStudioAutomationDock, renderStudioAutomationHtml } from "./automation/studio-automation-dock";

export type StudioDockTab = "piano-roll" | "mixer" | "instrument";
type StatusTone = "info" | "ok" | "error";

const STUDIO_FAVS_KEY = "sy1_studio_favs";
const TRACK_COLORS = ["#f0a233", "#4ba3d9", "#55b884", "#cf6e8a"];

let activeDockTab: StudioDockTab = "piano-roll";
let dockExpanded = false;
let dockCollapsed = true;
let dockPinnedOpen = false;
let dockHeightPx = 326;

function dockHeightLimit(): number {
  return Math.max(190, Math.round(window.innerHeight * 0.72));
}
let instrumentFocusMode = false;
// Two sibling views: the original hardware shell owns the instrument.
let standaloneInstrumentContents:DocumentFragment|null=null;
let projectHeader:()=>{output:string;connections:string}=()=>({output:"",connections:""});
let closeInstrumentMenus:()=>void=()=>{};
let exportInstrumentPattern:()=>void=()=>{};
function restoreStandaloneInstrumentHost():void{
  const host=document.getElementById("sy1-panel");
  if(!host||!standaloneInstrumentContents)return;
  host.replaceChildren(standaloneInstrumentContents);
  standaloneInstrumentContents=null;delete host.dataset.studioInstrument;host.hidden=true;
}
export function renderProjectInstrumentHtml():string{
  const track=studioEngine.getFocusedTrack();
  setTrackDrumLiveView(track,studioEngine.isLiveDrumEnabled(track.id));
  setTrackDrumPreviewView(track,studioEngine.isDrumPreviewEnabled(track.id));
  const orient=studioOrientalTrack(),arp=studioArpTrack();
  const overlay=orient?renderOrientalPanelHtml(orient.patch,orient.getTrackCustomTuning(),orientalStatus,orientalError,true)
    :arp?renderArpPanelHtml(arp.patch,studioEngine.getBpm(),c=>renderInstrumentControl({kind:"track",patch:arp.patch},c),true):"";
  const header=projectHeader();
  return renderStudioInstrumentHtml(track,instPageFilter,true,overlay,studioEngine.getBpm(),header.output,header.connections,webCityUI()&&cityView()==="midi"?renderPianoRollHtml():"");
}
function renderProjectInstrumentHost(container:HTMLElement):void{
  const host=document.getElementById("sy1-panel");if(!host)return;
  const first=!standaloneInstrumentContents;
  if(first){
    standaloneInstrumentContents=document.createDocumentFragment();
    while(host.firstChild)standaloneInstrumentContents.appendChild(host.firstChild);
  }
  const oldPanel=host.querySelector<HTMLElement>(".synth-panel");
  const prev=oldPanel?.dataset.page===instPageFilter&&oldPanel?.dataset.trackId===studioEngine.getFocusedTrack().id&&oldPanel?.dataset.machine===studioEngine.getFocusedTrack().machineId?host.querySelector<HTMLElement>(".synth-sections")?.scrollTop||0:0;
  const activeEl=document.activeElement as HTMLElement|null;
  const focusedKnob=activeEl?.closest<HTMLElement>(".st-inst-knob")?.dataset.stParam;
  const focusedPiano=activeEl?.id==="st-pr-grid";
  const restorePianoControl=activeEl?.closest("#st-piano-roll")&&activeEl.id?activeEl.id:null;
  const restoreAutoFocus=captureAutomationFocus(activeEl);
  const library=host.querySelector(".lib-pop");
  host.dataset.studioInstrument="true";container.hidden=true;container.replaceChildren();host.hidden=false;
  document.documentElement.classList.add("is-studio","is-studio-instrument");
  applySkin(getStudioMachineDef(studioEngine.getFocusedTrack().machineId).skin);
  const toolbarMenu = captureStudioToolbarMenu(host);
  host.innerHTML=renderProjectInstrumentHtml();
  restoreStudioToolbarMenu(host, toolbarMenu);
  if(library)host.querySelector(".synth-panel")?.appendChild(library);
  if(webCityUI()){
    cachedPlayheadEls=Array.from(host.querySelectorAll<HTMLElement>("[data-st-playhead]"));
    cachedClockEl=null;lastPlayheadPctStr="";
    if(cityMidiVisible()){
      syncPianoRollScroll(host);
      if(restoreAutoFocus)restoreAutomationFocus(restoreAutoFocus,host);
      else if(restorePianoControl)host.querySelector<HTMLElement>("#"+CSS.escape(restorePianoControl))?.focus({preventScroll:true});
      else if(focusedPiano)host.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});
      updatePlayheadOnly();startPlayheadLoop();
    }
  }
  const sections=host.querySelector<HTMLElement>(".synth-sections");if(sections)sections.scrollTop=prev;
  if(focusedKnob)host.querySelector<HTMLElement>(`.st-inst-knob[data-st-param="${CSS.escape(focusedKnob)}"]`)?.focus({preventScroll:true});
  applyKeyboardVisibility();
  const arpBtn=document.getElementById("kb-arp"),orientBtn=document.getElementById("kb-oriental");
  arpBtn?.classList.toggle("active",studioEngine.getFocusedTrack().patch.arpOn==="on");
  arpBtn?.classList.toggle("is-open",!!studioArpTrack());arpBtn?.setAttribute("aria-expanded",String(!!studioArpTrack()));
  orientBtn?.classList.toggle("is-open",!!studioOrientalTrack());orientBtn?.setAttribute("aria-expanded",String(!!studioOrientalTrack()));
  if(first)document.dispatchEvent(new Event("sy1-view-change"));
}
let arpTrackKey: string | null = null;
function studioArpTrack(): SY1TrackEngine | null {
  if (!instrumentFocusMode || !arpTrackKey) return null;
  const ft = studioEngine.getFocusedTrack();
  return !ft.isDrumTrack() && arpTrackKey === `${ft.id}:${ft.machineId}` ? ft : null;
}
let orientalTrackId: string | null = null;
let orientalMachineId: string | null = null;
let orientalStatus = "";
let orientalError = false;
let orientalSession = 0;
function closeStudioOriental(): void {
  orientalTrackId = null;
  orientalMachineId = null;
  orientalStatus = "";
  orientalError = false;
  orientalSession++;
}
function studioOrientalTrack(): SY1TrackEngine | null {
  if (!instrumentFocusMode || !orientalTrackId) return null;
  const ft = studioEngine.getFocusedTrack();
  return ft.id === orientalTrackId && ft.machineId === orientalMachineId && !ft.isDrumTrack() ? ft : null;
}
let preInstFocusState: {
  dockTab: StudioDockTab;
  dockCollapsed: boolean;
  dockExpanded: boolean;
  browserOpen: boolean;
  keysVisible: boolean;
} | null = null;

let browserOpen = false;
let browserMachineId = "all"; // "all" or specific city synth id
let browserCategory = "All";
let browserSearch = "";
let browserFavsOnly = false;
let studioFavs = new Set<string>();

let arrZoom = 1; // 1..4
let trackRowHeight = 52;
// View-only choice; never persisted as project data.
let arrAutomation="off";
let arrScrollLeft = 0;
let arrScrollTop = 0;
let instPageFilter = "all";
let exportMenuOpen = false;
let studioMenuKind: "settings" | "project" = "project";
let pendingClearTrackId: string | null = null;
let pendingDeleteProject: { id: string; name: string } | null = null;
let pendingProjectNameModal: {
  kind: "new" | "rename-current" | "rename-saved" | "duplicate-current" | "duplicate-saved";
  projectId?: string;
  initialName: string;
} | null = null;
let pendingUnsavedAction: {
  label: string;
  run: () => void | Promise<void>;
} | null = null;
let keysVisible = false;

let projectDirty = false;
let saveState: "saved" | "unsaved" | "saving" | "error" = "saved";
let suppressDirtyTracking = false;

let rafId = 0;
let initialized = false;
let exporting = false;
let exportingStems = false;
let statusMessage = "";
let statusTone: StatusTone = "info";
let openDrawerVisible = false;
let savedProjectsCache: StudioSavedProjectMeta[] = [];
let autosaveMetaCache: { id: string; name: string; updatedAt: number; trackCount: number; bpm: number; bars: number } | null = null;
let corruptAutosave = false;
let inFlightAutosave: Promise<void> | null = null;
let manualSave: { current: () => boolean; operation: Promise<boolean> } | null = null;
let drawerRequest = 0;
let refreshCleanBaseline = () => {};
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
let suppressNextAutosave = false;
let projectTransition:string|null=null;
let transitionPreviousAutosave:{id:string;pending:boolean}|null=null;
let preserveFailedRecovery=false;
// Serialize storage read, project replacement, and post-load persistence.
// Cancel stale scheduled autosaves before starting a replacement.
function beginProjectTransition(label:string):boolean{
  if(projectTransition||studioEngine.isProjectMutationPending())return false;
  projectTransition=label;
  studioEngine.projectSession.invalidate();
  transitionPreviousAutosave={id:studioEngine.getProjectId(),pending:autosaveTimer!==null||inFlightAutosave!==null};
  suppressNextAutosave=true;suppressDirtyTracking=true;
  if(autosaveTimer!==null){clearTimeout(autosaveTimer);autosaveTimer=null;}
  setStatus(label,"info");
  renderStudioPanel();
  return true;
}
function endProjectTransition(){
  const previous=transitionPreviousAutosave;transitionPreviousAutosave=null;
  projectTransition=null;suppressNextAutosave=false;suppressDirtyTracking=false;
  if(previous?.pending&&previous.id===studioEngine.getProjectId()&&projectDirty)scheduleAutosave();
  renderStudioPanel();
  // Refresh the standalone transport strip even when Studio is closed.
  document.dispatchEvent(new Event("sy1-view-change"));
}
export function isStudioProjectTransitionPending():boolean{return projectTransition!==null||studioEngine.isProjectMutationPending();}
let onCloseStudio: (() => void) | null = null;

let cachedPlayheadEls: HTMLElement[] = [];
let cachedClockEl: HTMLElement | null = null;
let cachedMeterEls: { id: string; el: HTMLElement; axis: "x" | "y" }[] = [];
let lastPlayheadPctStr = "";
let lastClockStr = "";

// Load Studio-isolated favorites (never touches standalone sy1.* keys)
try {
  const raw = localStorage.getItem(STUDIO_FAVS_KEY);
  if (raw) {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      arr.forEach((k) => {
        if (typeof k === "string") studioFavs.add(k);
      });
    }
  }
} catch (e) {}

function saveStudioFavs(): void {
  try {
    localStorage.setItem(STUDIO_FAVS_KEY, JSON.stringify(Array.from(studioFavs)));
  } catch (e) {}
}

function favKey(machineId: string, presetId: string): string {
  return `${machineId}:${presetId}`;
}

/** Diagnostics helper: true only while transport playhead animation loop is actively running. */
export function isStudioPlayheadLoopActive(): boolean {
  return rafId !== 0;
}

export function isStudioInstrumentFocusOpen(): boolean {
  return instrumentFocusMode;
}

function exitInstrumentFocusMode(restoreState = true): void {
  studioEngine.stopDrumPreview();
  if (!instrumentFocusMode) return;
  closeInstrumentMenus();
  instrumentFocusMode = false;
  arpTrackKey = null;
  closeStudioOriental();
  const prev = preInstFocusState;
  preInstFocusState = null;
  if (restoreState && prev) {
    activeDockTab = prev.dockTab;
    dockCollapsed = prev.dockCollapsed;
    dockExpanded = prev.dockExpanded;
    browserOpen = prev.browserOpen;
    keysVisible = prev.keysVisible;
    applyKeyboardVisibility();
  }
  const host=document.getElementById("sy1-studio");if(host)host.hidden=false;
  restoreStandaloneInstrumentHost();
  renderStudioPanel();
  if(typeof document.dispatchEvent==="function")document.dispatchEvent(new Event("sy1-view-change"));
}

export function getStudioDockTab(): StudioDockTab {
  return activeDockTab;
}

function preferExpandedNoteEditor(): boolean {
  return window.matchMedia("(max-width: 600px), (max-height: 500px)").matches;
}

function openInstrumentPage(): void {
  if (!instrumentFocusMode) {
    preInstFocusState = {dockTab:activeDockTab,dockCollapsed,dockExpanded,browserOpen,keysVisible};
    instrumentFocusMode = true;
    instPageFilter=studioEngine.getFocusedTrack().isDrumTrack()?"steps":"all";
    browserOpen = false;
    keysVisible = true;
    applyKeyboardVisibility();
  }
  activeDockTab = "instrument";
  dockCollapsed = false;
  renderStudioPanel();
}
export function refreshCityInstrumentView(resetPage=false):void{if(resetPage)instPageFilter="all";renderStudioPanel();}
export function setStudioDockTab(tab: StudioDockTab): void {
  if (tab === "instrument") { openInstrumentPage(); return; }
  studioEngine.stopDrumPreview();
  if (instrumentFocusMode) exitInstrumentFocusMode(true);
  activeDockTab = tab;
  if (tab === "piano-roll" && preferExpandedNoteEditor()) dockExpanded = true;
  dockCollapsed = false;
  dockPinnedOpen = true;
  renderStudioPanel();
}

function setStatus(msg: string, tone: StatusTone = "info"): void {
  statusMessage = msg;
  statusTone = tone;
}

function fmtSavedTime(ts: number): string {
  try {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch (e) {
    return "";
  }
}

function trackColor(idx: number): string {
  return TRACK_COLORS[idx % TRACK_COLORS.length];
}

function markProjectDirty(): void {
  if (suppressDirtyTracking) return;
  projectDirty = true;
  if (saveState !== "saving") saveState = "unsaved";
}

function markProjectSaved(): void {
  refreshCleanBaseline();
  projectDirty = false;
  saveState = "saved";
}

function finishSupersededSave(generation: number): false {
  if (generation === studioEngine.projectSession.getGeneration()) {
    saveState = projectDirty ? "unsaved" : "saved";
    renderStudioPanel();
  }
  return false;
}

export function saveStudioProjectNow(): Promise<boolean> {
  if(isStudioProjectTransitionPending())return Promise.resolve(false);
  if(manualSave) return manualSave.current() ? manualSave.operation : Promise.resolve(false);
  const current = studioEngine.projectSession.capture();
  const entry = { current, operation: Promise.resolve(false) };
  manualSave = entry;
  entry.operation = performStudioSave().then(ok => ok && current()).finally(() => {
    if(manualSave === entry) {
      manualSave = null;
      if(projectDirty) scheduleAutosave();
    }
  });
  return entry.operation;
}

async function performStudioSave(): Promise<boolean> {
  if(isStudioProjectTransitionPending())return false;
  if(studioEngine.isNativeSession()){
    try{studioEngine.saveNativeProject();setStatus("Studio state submitted to host; save your DAW project. Native save acknowledgement pending.","info");renderStudioPanel();return false;}
    catch(error){setStatus(String(error),"error");renderStudioPanel();return false;}
  }
  saveState = "saving";
  renderStudioPanel();
  const generation = studioEngine.projectSession.getGeneration();
  const isCurrent = studioEngine.projectSession.capture();
  const proj = studioEngine.exportProject();
  const res = await studioStorage.saveProject(proj, isCurrent);
  if (!isCurrent()) return finishSupersededSave(generation);
  if (res.ok === false) {
    saveState = "error";
    setStatus(res.message, "error");
    renderStudioPanel();
    return false;
  }
  if (preserveFailedRecovery) {
    markProjectSaved();
    setStatus(`Saved "${proj.name}" locally · Recovery data remains protected.`, "info");
    renderStudioPanel();
    return true;
  }
  const autoRes = await studioStorage.saveAutosave(proj, isCurrent);
  if (!isCurrent()) return finishSupersededSave(generation);
  if (!autoRes.ok) {
    if (autoRes.kind === "conflict" || autoRes.kind === "corrupt") preserveFailedRecovery = true;
    if (autoRes.kind === "corrupt") corruptAutosave = true;
    markProjectSaved();
    setStatus(`Saved "${proj.name}" locally · ${autoRes.message}`, "info");
    renderStudioPanel();
    return true;
  }
  markProjectSaved();
  setStatus(`Saved "${proj.name}" locally`, "ok");
  if (openDrawerVisible) await refreshOpenDrawerData();
  if (!isCurrent()) return false;
  renderStudioPanel();
  return true;
}

export async function importStudioProjectJson(text: string): Promise<{ ok: boolean; error?: string }> {
  if (studioEngine.getTransportSnapshot().recording) {
    const msg = "Stop recording before importing a project.";
    setStatus(msg, "error");
    renderStudioPanel();
    return { ok: false, error: msg };
  }
  const parsed = parseStudioProjectJson(text);
  if (parsed.ok === false) {
    setStatus(parsed.error, "error");
    renderStudioPanel();
    return { ok: false, error: parsed.error };
  }
  if(!beginProjectTransition("Importing project…"))return {ok:false,error:"Another project is loading."};
  try {
    // Prevent an imported .sy1studio file from colliding with & overwriting an existing saved project ID
    const candidate = { ...parsed.project };
    if (studioStorage.isAvailable()) {
      const existing = await studioStorage.loadProject(candidate.id);
      if (existing.ok && existing.data) {
        candidate.id = createProjectId();
      }
    }
    suppressNextAutosave = true;
    suppressDirtyTracking = true;
    await studioEngine.loadProject(candidate);
    pendingClearTrackId = null;
    dockCollapsed = true;
    dockPinnedOpen = false;
    dockExpanded = false;
    const saved=await studioStorage.saveAutosave(studioEngine.exportProject());
    if(saved.ok===false){projectDirty=true;saveState="error";throw Error(saved.message);}
    preserveFailedRecovery=false;
    markProjectSaved();
    openDrawerVisible = false;
    exportMenuOpen = false;
    setStatus(`Imported "${candidate.name}"`, "ok");
    renderStudioPanel();
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to import project.";
    setStatus(msg, "error");
    renderStudioPanel();
    return { ok: false, error: msg };
  } finally {
    endProjectTransition();
  }
}

async function refreshOpenDrawerData(): Promise<void> {
  const request = ++drawerRequest;
  const generation = studioEngine.projectSession.getGeneration();
  const [listRes, autoRes] = await Promise.all([
    studioStorage.listProjects(),
    studioStorage.loadAutosave()
  ]);
  if (request !== drawerRequest || generation !== studioEngine.projectSession.getGeneration()) return;
  if (listRes.ok === true) {
    savedProjectsCache = listRes.data;
  } else {
    savedProjectsCache = [];
    setStatus(listRes.message, "error");
  }
  corruptAutosave = !autoRes.ok && autoRes.kind === "corrupt";
  if (autoRes.ok && autoRes.data) {
    const p = autoRes.data.project;
    autosaveMetaCache = {
      id: p.id,
      name: p.name,
      updatedAt: autoRes.data.updatedAt,
      trackCount: p.tracks.length,
      bpm: p.bpm,
      bars: p.bars
    };
  } else {
    autosaveMetaCache = null;
    if (autoRes.ok === false) setStatus(autoRes.message, "error");
  }
}

let hydrationOperation:Promise<boolean>|null=null;
export function hydrateStudioFromStorage():Promise<boolean>{
  if(hydrationOperation)return hydrationOperation;
  hydrationOperation=(async()=>{
    if(!studioStorage.isAvailable()){preserveFailedRecovery=true;return false;}
    if(!beginProjectTransition("Restoring saved project…"))return false;
    try{
      const res=await studioStorage.loadAutosave();
      if(res.ok===false){preserveFailedRecovery=true;corruptAutosave=res.kind==="corrupt";setStatus(res.message+" · Original recovery data protected.","error");return false;}
      if(!res.data){setStatus("New project","info");return false;}
      await studioEngine.loadProject(res.data.project);
      markProjectSaved();
      setStatus(`Restored "${res.data.project.name}"`,"ok");
      return true;
    }catch(error){
      preserveFailedRecovery=true;
      setStatus("Autosave recovery failed · Original recovery data protected. "+(error instanceof Error?error.message:String(error)),"error");
      return false;
    }finally{endProjectTransition();}
  })();
  return hydrationOperation;
}

export function scheduleAutosave(): void {
  if (studioEngine.isNativeSession()||suppressNextAutosave||isStudioProjectTransitionPending()||preserveFailedRecovery||!studioStorage.isAvailable()) return;
  if (autosaveTimer !== null) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null;
    if (!studioEngine.getTransportSnapshot().recording) void flushAutosave();
  }, 800);
}

function flushAutosave(): Promise<void> | undefined {
  if (inFlightAutosave) return inFlightAutosave;
  if (manualSave) return;
  if (!projectDirty || suppressNextAutosave || isStudioProjectTransitionPending() ||
      preserveFailedRecovery || !studioStorage.isAvailable() ||
      studioEngine.getTransportSnapshot().recording) return;
  const generation = studioEngine.projectSession.getGeneration();
  const isCurrent = studioEngine.projectSession.capture();
  inFlightAutosave = studioStorage.saveAutosave(studioEngine.exportProject(), isCurrent).then(res => {
    if (!isCurrent() || res.ok || res.kind === "stale") return;
    if (res.kind === "conflict" || res.kind === "corrupt") preserveFailedRecovery = true;
    if (res.kind === "corrupt") corruptAutosave = true;
    saveState = "error";
    setStatus(res.message, "error");
    renderStudioPanel();
  }).finally(() => {
    inFlightAutosave = null;
    if (generation === studioEngine.projectSession.getGeneration() && !isCurrent()) scheduleAutosave();
  });
  return inFlightAutosave;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function machineOptionsHtml(selectedMachineId: string): string {
  const synthOpts = STUDIO_SYNTH_MACHINES.map(
    (m) => `<option value="${escapeHtml(m.id)}"${m.id === selectedMachineId ? " selected" : ""}>${escapeHtml(m.name)}</option>`
  ).join("");
  const drumOpts = STUDIO_DRUM_MACHINES.map(
    (m) => `<option value="${escapeHtml(m.id)}"${m.id === selectedMachineId ? " selected" : ""}>${escapeHtml(m.name)} (Drums)</option>`
  ).join("");
  return `<optgroup label="Synthesizers">${synthOpts}</optgroup><optgroup label="Drum Machines">${drumOpts}</optgroup>`;
}

function presetGroupsHtml(machineId: string, selectedId: string): string {
  const m = getStudioMachineDef(machineId);
  let html = selectedId === "custom" ? `<option value="custom" selected>Custom (Edited)</option>` : "";
  if (m.kind === "drums" && m.kits && m.kits.length > 0) {
    html += `<optgroup label="Drum Kits">`;
    for (const k of m.kits) {
      const val = `kit:${k.id}`;
      html += `<option value="${escapeHtml(val)}"${val === selectedId ? " selected" : ""}>${escapeHtml(k.name)}</option>`;
    }
    html += `</optgroup>`;
  }
  const groups = new Map<string, { id: string; name: string }[]>();
  for (const p of m.presets) {
    let list = groups.get(p.group);
    if (!list) {
      list = [];
      groups.set(p.group, list);
    }
    list.push({ id: p.id, name: p.name });
  }
  groups.forEach((items, groupName) => {
    html += `<optgroup label="${escapeHtml(groupName)}">`;
    for (const item of items) {
      html += `<option value="${escapeHtml(item.id)}"${item.id === selectedId ? " selected" : ""}>${escapeHtml(item.name)}</option>`;
    }
    html += `</optgroup>`;
  });
  return html;
}

// ------------------------------------------------------------ Instrument Browser ----

function renderInstrumentBrowserHtml(focused: SY1TrackEngine): string {
  const machines: readonly MachineDef[] = STUDIO_MACHINES;
  const activeMachines =
    browserMachineId === "all"
      ? machines
      : browserMachineId === "synths"
        ? STUDIO_SYNTH_MACHINES
        : browserMachineId === "drums"
          ? STUDIO_DRUM_MACHINES
          : machines.filter((m) => m.id === browserMachineId);

  // Collect categories across active machines
  const catSet = new Set<string>();
  for (const m of activeMachines) {
    for (const p of m.presets) catSet.add(p.group);
  }
  const categories = ["All", ...Array.from(catSet)];
  const effCategory = categories.includes(browserCategory) ? browserCategory : "All";

  const q = browserSearch.trim().toLowerCase();
  const entries: { machine: MachineDef; id: string; name: string; group: string; fav: boolean }[] = [];

  for (const m of activeMachines) {
    for (const p of m.presets) {
      const isFav = studioFavs.has(favKey(m.id, p.id));
      if (browserFavsOnly && !isFav) continue;
      if (effCategory !== "All" && p.group !== effCategory) continue;
      if (
        q &&
        !p.name.toLowerCase().includes(q) &&
        !p.group.toLowerCase().includes(q) &&
        !m.name.toLowerCase().includes(q) &&
        !(m.role || "").toLowerCase().includes(q)
      ) {
        continue;
      }
      entries.push({ machine: m, id: p.id, name: p.name, group: p.group, fav: isFav });
    }
  }

  return `
    <aside class="st-browser${browserOpen ? "" : " is-collapsed"}" id="st-browser" aria-label="Instrument Browser"${browserOpen ? "" : " hidden"}>
      <div class="st-br-head">
        <div class="st-br-title-row">
          <span class="st-br-title">Browser</span>
          <button type="button" class="st-icon-btn" data-st-action="toggle-browser" aria-label="Close instrument browser" title="Hide Browser">✕</button>
        </div>
        <div class="st-br-search-row">
          <input type="search" class="st-br-search" id="st-browser-search" value="${escapeHtml(browserSearch)}" placeholder="Search instruments, presets…" aria-label="Search instruments and presets" />
          <button type="button" class="st-btn st-br-fav-btn${browserFavsOnly ? " is-active" : ""}" id="st-browser-fav-btn" data-st-action="browser-toggle-favs" aria-pressed="${browserFavsOnly}" title="Show favorites only">★</button>
        </div>
      </div>

      <div class="st-br-machines" role="listbox" aria-label="Synthesizers and drum machines">
        <div class="st-br-filter-row">
          <button type="button" class="st-br-fchip${browserMachineId === "all" ? " is-active" : ""}" data-st-action="browser-machine" data-st-machine="all">All</button>
          <button type="button" class="st-br-fchip${browserMachineId === "synths" ? " is-active" : ""}" data-st-action="browser-machine" data-st-machine="synths">Synths</button>
          <button type="button" class="st-br-fchip${browserMachineId === "drums" ? " is-active" : ""}" data-st-action="browser-machine" data-st-machine="drums">Drums</button>
        </div>
        ${machines
          .map((m) => {
            const active = browserMachineId === m.id;
            const loaded = focused.machineId === m.id;
            return `<button type="button" class="st-br-mcard${active ? " is-active" : ""}${loaded ? " is-loaded" : ""}" data-st-action="browser-machine" data-st-machine="${escapeHtml(m.id)}" aria-selected="${active}">
              <span class="st-br-mart">${machineArt(m)}</span>
              <span class="st-br-mname">${escapeHtml(m.name)}</span>
              ${m.kind === "drums" ? `<span class="st-br-mkind">Drums</span>` : ""}
            </button>`;
          })
          .join("")}
      </div>

      <div class="st-br-cats">
        <select id="st-browser-category" aria-label="Preset category">
        ${categories
          .map(
            (cat) =>
              `<option value="${escapeHtml(cat)}"${effCategory === cat ? " selected" : ""}>${cat === "All" ? "All Categories" : escapeHtml(cat)}</option>`
          )
          .join("")}
        </select>
      </div>

      <div class="st-br-list" id="st-browser-list" role="listbox" aria-label="Presets">
        ${
          entries.length > 0
            ? entries
                .map((e) => {
                  const isCurrent = focused.machineId === e.machine.id && focused.presetId === e.id;
                  return `<div class="st-br-item${isCurrent ? " is-current" : ""}">
                    <button type="button" class="st-br-preset-btn" data-st-action="browser-pick-preset" data-st-machine="${escapeHtml(e.machine.id)}" data-st-preset="${escapeHtml(e.id)}" aria-selected="${isCurrent}">
                      <span class="st-br-pname">${escapeHtml(e.name)}</span>
                      <span class="st-br-pmeta">${escapeHtml(e.machine.name)} · ${escapeHtml(e.group)}</span>
                    </button>
                    <button type="button" class="st-br-star${e.fav ? " is-fav" : ""}" data-st-action="browser-star" data-st-machine="${escapeHtml(e.machine.id)}" data-st-preset="${escapeHtml(e.id)}" aria-pressed="${e.fav}" aria-label="${e.fav ? "Remove favorite" : "Add favorite"}">★</button>
                  </div>`;
                })
                .join("")
            : `<div class="st-br-empty">${browserFavsOnly ? "No favorite presets yet." : "No matching presets."}</div>`
        }
      </div>
    </aside>`;
}

// ------------------------------------------------------------ Arrangement Timeline ----

function renderRulerMarks(bars: number, zoom: number): string {
  const effectiveBars = bars / Math.max(1, zoom);
  const step = effectiveBars <= 16 ? 1 : effectiveBars <= 32 ? 2 : effectiveBars <= 64 ? 4 : effectiveBars <= 128 ? 8 : 16;
  let html = "";
  for (let b = 0; b < bars; b += step) {
    const pct = (b / bars) * 100;
    html += `<span class="st-ruler-mark" style="left:${pct.toFixed(4)}%">${b + 1}</span>`;
  }
  return html;
}

function renderLaneGrid(bars: number, zoom: number): string {
  const effectiveBars = bars / Math.max(1, zoom);
  const step = effectiveBars <= 16 ? 1 : effectiveBars <= 64 ? 4 : effectiveBars <= 128 ? 8 : 16;
  let html = "";
  for (let b = 0; b < bars; b += step) {
    const pct = (b / bars) * 100;
    const major = b % (step * 4) === 0;
    html += `<span class="st-lane-barline${major ? " is-major" : ""}" style="left:${pct.toFixed(4)}%"></span>`;
  }
  return html;
}

// ------------------------------------------------------------ Mixer View ----

function renderTrackIconHtml(isDrum: boolean): string {
  if (isDrum) {
    return `<svg class="st-trk-svg" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.9"/><rect x="9" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.55"/><rect x="2" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.55"/><rect x="9" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.9"/></svg>`;
  }
  return `<svg class="st-trk-svg" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M1.5 9.5L4 4.5l3 7 3-6 2.5 4h2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

// ------------------------------------------------------------ Full Studio Shell ----

export function renderStudioHtml(): string {
  const audioContext=getAudioCtxIfAny();
  const latencyMs=(value:number|undefined)=>typeof value==="number"&&Number.isFinite(value)?(value*1000).toFixed(1)+" ms":"unavailable";
  const mowjWeb = typeof document !== "undefined" && !!document.documentElement?.classList && !document.documentElement.classList.contains("is-plugin");
  const tr = studioEngine.getTransportSnapshot();
  const transportPending=studioEngine.getTransportPending();
  const projectPreparation=studioEngine.getProjectPreparationState();
  const loadingProject=isStudioProjectTransitionPending();
  // Only a project replacement is an exclusive barrier. Once the correct
  // project is present, accept a single Play/Record intent immediately;
  // the existing transport owns the in-flight qualified renderer promise.
  const preparationBlocked=loadingProject;
  const preparationLabel=loadingProject?(projectTransition??"Loading project…"):projectPreparation==="preparing"&&!tr.playing&&!tr.recording&&!transportPending?"Preparing audio engine…":projectPreparation==="activation"?"Audio will activate on Play or Record":projectPreparation==="retry"&&!tr.playing&&!transportPending?"Audio preparation deferred · Play or Record to retry":"";
  const tracks = studioEngine.getTracks();
  const focused = studioEngine.getFocusedTrack();
  const focusedMachine = getStudioMachineDef(focused.machineId);

  const loopLeftPct = ((tr.loopStartBar - 1) / tr.bars) * 100;
  const loopWidthPct = ((tr.loopEndBar - tr.loopStartBar + 1) / tr.bars) * 100;
  const playheadPct = tr.totalTicks > 0 ? (tr.currentTick / tr.totalTicks) * 100 : 0;

  const barButtons = STUDIO_BAR_PRESETS.map(
    (b) =>
      `<button type="button" class="st-btn st-tiny-btn st-bar-btn${tr.bars === b ? " is-active" : ""}" data-st-action="set-bars" data-st-bars="${b}">${b}</button>`
  ).join("");

  const laneZoomStyle = arrZoom > 1 ? `min-width:${Math.round(arrZoom * 100)}%` : "";

  const arrangementAutomationDefs=studioEngine.getAutomationParamDefs(focused.id);
  if(arrAutomation!=="off"&&!arrangementAutomationDefs.some(def=>def.id===arrAutomation))arrAutomation="off";
  if(arrAutomation!=="off")ensureStudioAutomationDock();
  const arrGridControls = `<label class="st-arr-snap-field st-arr-auto-choice"><span>Automation</span><select class="st-select" id="st-arr-automation" aria-label="Arrangement automation lane">
                  ${[["off","Hidden"],...arrangementAutomationDefs.map(def=>[def.id,def.label])].map(([value,label])=>`<option value="${escapeHtml(value)}"${arrAutomation===value?" selected":""}>${escapeHtml(label)}</option>`).join("")}
                </select></label>
                ${mowjWeb ? `<label class="mw-snap-field"><span>Snap</span><select id="mw-arr-snap" class="st-select" aria-label="Arrangement snap grid">${STUDIO_REGION_SNAP_OPTIONS.map(opt=>`<option value="${opt.ticks}"${studioEngine.regions.grid===opt.ticks?" selected":""}>${escapeHtml(opt.label)}</option>`).join("")}</select></label>` : ""}`;
  const arrZoomControls = `<button type="button" class="st-btn st-tiny-btn" data-st-action="arr-zoom-out" aria-label="Zoom out timeline">−</button>
                <input type="range" class="st-range st-arr-zoom-range" id="st-arr-zoom" min="1" max="4" step="0.25" value="${arrZoom.toFixed(2)}" aria-label="Arrangement horizontal zoom" />
                <button type="button" class="st-btn st-tiny-btn" data-st-action="arr-zoom-in" aria-label="Zoom in timeline">+</button>
                <button type="button" class="st-btn st-tiny-btn${arrZoom === 1 ? " is-active" : ""}" data-st-action="arr-zoom-fit">Fit</button>`;
  const arrangementZoom = mowjWeb ? `<div class="st-axis-zoom" role="group" aria-label="Arrangement time zoom">
    <span aria-hidden="true">↔</span>
    <button type="button" class="st-btn st-tiny-btn" id="st-arr-time-out" data-st-action="arr-zoom-out" aria-label="Zoom out arrangement time">−</button>
    <button type="button" class="st-btn st-tiny-btn" id="st-arr-time-in" data-st-action="arr-zoom-in" aria-label="Zoom in arrangement time">+</button>
  </div><div class="st-axis-zoom" role="group" aria-label="Track height zoom">
    <span aria-hidden="true">↕</span>
    <button type="button" class="st-btn st-tiny-btn" id="st-arr-height-out" data-st-action="arr-height-out" aria-label="Decrease track height">−</button>
    <button type="button" class="st-btn st-tiny-btn" id="st-arr-height-in" data-st-action="arr-height-in" aria-label="Increase track height">+</button>
  </div>` : "";
  const trackRows = tracks
    .map((t, idx) => {
      const color = trackColor(idx);
      const isFocused = t.id === focused.id;
      const mDef = getStudioMachineDef(t.machineId);

      return `<div class="st-track${isFocused ? " is-focused" : ""}" data-track-id="${escapeHtml(t.id)}" data-track-idx="${idx}" style="--trk-color:${color}">
        <div class="st-track-ctl">
          <div class="st-track-top">
            <button type="button" class="st-track-focus" data-st-action="focus-track" data-track-id="${escapeHtml(t.id)}" aria-label="Select ${escapeHtml(mDef.name)}" title="Focus track · drag all regions · Option-drag to copy · Cmd+D to duplicate">${renderTrackIconHtml(t.isDrumTrack())}</button>
            <select class="st-select st-machine-sel" data-st-select="machine" data-track-id="${escapeHtml(t.id)}" aria-label="${escapeHtml(t.name)} instrument" title="Change instrument">
              ${machineOptionsHtml(t.machineId)}
            </select>

          </div>
          <div class="st-track-mid">
            <div class="st-track-msr">
              <button type="button" class="st-btn st-mini-btn is-mute${t.mute ? " is-active" : ""}" data-st-action="toggle-mute" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.mute}" title="Mute">M</button>
              <button type="button" class="st-btn st-mini-btn is-solo${t.solo ? " is-active" : ""}" data-st-action="toggle-solo" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.solo}" title="Solo">S</button>
              <button type="button" class="st-btn st-mini-btn is-rec${t.armed ? " is-active" : ""}" data-st-action="toggle-arm" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.armed}" title="Record Arm">R</button>
            </div>
            <input type="range" class="st-range st-track-vol" min="0" max="1" step="0.01" value="${t.volume.toFixed(2)}" data-st-range="volume" data-track-id="${escapeHtml(t.id)}" aria-label="${escapeHtml(mDef.name)} volume" title="Volume" />
          </div>
        </div>
        <div class="st-lane" data-st-lane="1" data-track-id="${escapeHtml(t.id)}" style="${laneZoomStyle}" title="Click to select track & seek · Double-click to open Piano Roll">
          <div class="st-lane-grid">${renderLaneGrid(tr.bars, arrZoom)}</div>
          <div class="st-lane-notes">${renderRegions(t, tr.totalTicks, color, isFocused)}</div>
          <div class="st-playhead" data-st-playhead="1" style="left:${playheadPct.toFixed(3)}%"></div>
        </div>
      </div>${isFocused&&arrAutomation!=="off"?`<div class="st-arr-auto-row" style="--trk-color:${color}">
        <div class="st-track-ctl st-arr-auto-label"><strong>Automation</strong><span>${escapeHtml(arrangementAutomationDefs.find(def=>def.id===arrAutomation)?.label??"Automation")} · Track</span></div>
        <div class="st-arr-auto-timeline" style="${laneZoomStyle}">${renderStudioAutomationHtml(t.id,color,{paramId:arrAutomation,grid:studioEngine.regions.grid,width:0,surface:"arrangement"})}</div>
      </div>`:""}`;
    })
    .join("");

  const canUndo = studioEngine.regions.canUndo() && !tr.recording;
  const canRedo = studioEngine.regions.canRedo() && !tr.recording;
  const recSettings = studioEngine.getRecordingSettings();
  const recMode = studioEngine.getRecordingMode();
  const countInBeat = studioEngine.getCountInBeat();
  const clockLabel = countInBeat
    ? `IN : ${countInBeat}`
    : `${String(tr.currentBar).padStart(2, "0")} : ${tr.currentBeat}`;
  const saveStateLabel =
    saveState === "saving"
      ? "Saving…"
      : saveState === "error"
        ? "Save failed"
        : saveState === "unsaved" || projectDirty
          ? "Unsaved"
          : "Saved";
  const saveStateClass =
    saveState === "error"
      ? " is-error"
      : saveState === "unsaved" || projectDirty
        ? " is-dirty"
        : " is-saved";

  const pendingClearTrack = pendingClearTrackId ? studioEngine.getTrack(pendingClearTrackId) : null;
  if (pendingClearTrackId && !pendingClearTrack) pendingClearTrackId = null;

  let activeDialogHtml = "";
  if (pendingClearTrack) {
    const clearMachine = getStudioMachineDef(pendingClearTrack.machineId);
    const clearRegions = studioEngine.regions.regions(pendingClearTrack.id).length;
    const clearNotes = pendingClearTrack.getNoteCount();
    const regionLabel = clearRegions === 1 ? "1 MIDI region" : `${clearRegions} MIDI regions`;
    const noteUnit = pendingClearTrack.isDrumTrack()
      ? clearNotes === 1 ? "hit" : "hits"
      : clearNotes === 1 ? "note" : "notes";
    activeDialogHtml = `<div class="st-dialog-backdrop">
      <div class="st-dialog-scrim" data-st-action="cancel-clear-track" aria-hidden="true"></div>
      <div class="st-dialog" id="st-clear-dialog" role="alertdialog" aria-modal="true" aria-labelledby="st-clear-dialog-title" aria-describedby="st-clear-dialog-desc">
        <h2 class="st-dialog-title" id="st-clear-dialog-title">Clear ${escapeHtml(pendingClearTrack.name)}?</h2>
        <p class="st-dialog-desc" id="st-clear-dialog-desc">Remove ${regionLabel} (${clearNotes} ${noteUnit}) from ${escapeHtml(clearMachine.name)}. You can restore this track immediately with Undo.</p>
        <div class="st-dialog-actions">
          <button type="button" class="st-btn" id="st-clear-cancel-btn" data-st-action="cancel-clear-track">Cancel</button>
          <button type="button" class="st-btn is-danger" id="st-clear-confirm-btn" data-st-action="confirm-clear-track" data-track-id="${escapeHtml(pendingClearTrack.id)}">Clear Track</button>
        </div>
      </div>
    </div>`;
  } else if (pendingUnsavedAction) {
    activeDialogHtml = `<div class="st-dialog-backdrop">
      <div class="st-dialog-scrim" data-st-action="cancel-unsaved-action" aria-hidden="true"></div>
      <div class="st-dialog" id="st-unsaved-dialog" role="alertdialog" aria-modal="true" aria-labelledby="st-unsaved-dialog-title" aria-describedby="st-unsaved-dialog-desc">
        <h2 class="st-dialog-title" id="st-unsaved-dialog-title">Save changes to "${escapeHtml(tr.projectName)}"?</h2>
        <p class="st-dialog-desc" id="st-unsaved-dialog-desc">You have unsaved recordings or edits. Save locally to this browser before ${escapeHtml(pendingUnsavedAction.label)} so nothing is lost.</p>
        <div class="st-dialog-actions">
          <button type="button" class="st-btn" id="st-unsaved-cancel-btn" data-st-action="cancel-unsaved-action">Cancel</button>
          <button type="button" class="st-btn is-danger" id="st-unsaved-discard-btn" data-st-action="discard-unsaved-action">Discard</button>
          <button type="button" class="st-btn is-active" id="st-unsaved-save-btn" data-st-action="save-and-continue-action">Save &amp; Continue</button>
        </div>
      </div>
    </div>`;
  } else if (pendingDeleteProject) {
    activeDialogHtml = `<div class="st-dialog-backdrop">
      <div class="st-dialog-scrim" data-st-action="cancel-delete-project" aria-hidden="true"></div>
      <div class="st-dialog" id="st-delete-project-dialog" role="alertdialog" aria-modal="true" aria-labelledby="st-delete-project-title" aria-describedby="st-delete-project-desc">
        <h2 class="st-dialog-title" id="st-delete-project-title">Delete "${escapeHtml(pendingDeleteProject.name)}"?</h2>
        <p class="st-dialog-desc" id="st-delete-project-desc">This permanently removes the saved project from this browser's local storage. Other projects are unaffected.</p>
        <div class="st-dialog-actions">
          <button type="button" class="st-btn" id="st-delete-project-cancel-btn" data-st-action="cancel-delete-project">Cancel</button>
          <button type="button" class="st-btn is-danger" id="st-delete-project-confirm-btn" data-st-action="confirm-delete-project" data-project-id="${escapeHtml(pendingDeleteProject.id)}">Delete Project</button>
        </div>
      </div>
    </div>`;
  } else if (pendingProjectNameModal) {
    const titleMap = {
      new: "New Project",
      "rename-current": "Rename Project",
      "rename-saved": "Rename Saved Project",
      "duplicate-current": "Save Project As (Duplicate)",
      "duplicate-saved": "Duplicate Saved Project"
    } as const;
    const descMap = {
      new: "Creates an independent local project with a unique ID. Existing projects remain untouched.",
      "rename-current": "Update the display name of the active project.",
      "rename-saved": "Update the display name of this saved local project.",
      "duplicate-current": "Saves an independent copy with a new project ID. The original project will not be overwritten.",
      "duplicate-saved": "Creates an independent copy in local browser storage with a new project ID."
    } as const;
    const confirmMap = {
      new: "Create Project",
      "rename-current": "Rename",
      "rename-saved": "Rename",
      "duplicate-current": "Save Copy",
      "duplicate-saved": "Duplicate"
    } as const;
    const k = pendingProjectNameModal.kind;
    activeDialogHtml = `<div class="st-dialog-backdrop">
      <div class="st-dialog-scrim" data-st-action="cancel-project-name-modal" aria-hidden="true"></div>
      <div class="st-dialog" id="st-project-name-dialog" role="dialog" aria-modal="true" aria-labelledby="st-project-name-title" aria-describedby="st-project-name-desc">
        <h2 class="st-dialog-title" id="st-project-name-title">${titleMap[k]}</h2>
        <p class="st-dialog-desc" id="st-project-name-desc">${descMap[k]}</p>
        <input type="text" class="st-dialog-input" id="st-project-name-modal-input" value="${escapeHtml(pendingProjectNameModal.initialName)}" maxlength="80" aria-label="Project name" placeholder="Project name" />
        <div class="st-dialog-actions">
          <button type="button" class="st-btn" id="st-project-name-cancel-btn" data-st-action="cancel-project-name-modal">Cancel</button>
          <button type="button" class="st-btn is-active" id="st-project-name-confirm-btn" data-st-action="confirm-project-name-modal">${confirmMap[k]}</button>
        </div>
      </div>
    </div>`;
  }

  const dockTabsHtml=`<div class="st-dock-tabs" role="tablist" aria-label="Studio views">
                <button type="button" class="st-dock-tab${activeDockTab === "piano-roll" && !dockCollapsed ? " is-active" : ""}" id="st-tab-pianoroll" role="tab" aria-selected="${activeDockTab === "piano-roll" && !dockCollapsed}" data-st-action="dock-tab" data-st-dock-tab="piano-roll" aria-label="Piano Roll">${stIcon("notes")}<span class="st-dock-label">Piano Roll</span></button>
                <button type="button" class="st-dock-tab${activeDockTab === "mixer" && !dockCollapsed ? " is-active" : ""}" id="st-tab-mixer" role="tab" aria-selected="${activeDockTab === "mixer" && !dockCollapsed}" data-st-action="dock-tab" data-st-dock-tab="mixer" aria-label="Mixer">${stIcon("mixer")}<span class="st-dock-label">Mixer</span></button>

              </div>`;
  const dockHeadHtml = `<div class="st-dock-head">
    ${dockTabsHtml}
    <div class="st-dock-focused">
      <span class="st-dock-track-name">${escapeHtml(focusedMachine.name)}</span>
      <select class="st-select st-dock-preset-sel" data-st-select="preset" data-track-id="${escapeHtml(focused.id)}" aria-label="${escapeHtml(focusedMachine.name)} preset">
        ${presetGroupsHtml(focused.machineId, focused.presetId)}
      </select>
    </div>
    <div class="st-dock-actions">
      <div class="st-seg st-dock-history" role="group" aria-label="Edit history">
        <button type="button" class="st-btn st-tiny-btn st-hist-btn" data-st-action="undo" aria-label="Undo" title="Undo (Cmd/Ctrl+Z)"${canUndo ? "" : " disabled"}>${stIcon("undo")}</button>
        <button type="button" class="st-btn st-tiny-btn st-hist-btn" data-st-action="redo" aria-label="Redo" title="Redo (Shift+Cmd/Ctrl+Z)"${canRedo ? "" : " disabled"}>${stIcon("redo")}</button>
      </div>
      ${
        !dockCollapsed
          ? `<button type="button" class="st-btn st-tiny-btn${dockExpanded ? " is-active" : ""}" id="st-dock-expand" data-st-action="dock-expand" aria-pressed="${dockExpanded}" title="Toggle full-height focused view">${dockExpanded ? "Split" : "Expand"}</button>`
          : ""
      }
      <button type="button" class="st-btn st-tiny-btn" id="st-dock-collapse" data-st-action="dock-collapse" aria-pressed="${dockCollapsed}" title="Collapse or expand bottom panel">${dockCollapsed ? "Open" : "Close"}</button>
    </div>
  </div>`;
  const inlineDock = mowjWeb && !dockCollapsed && activeDockTab === "piano-roll";
  const studioWidth = mowjWeb ? document.getElementById("sy1-studio")?.clientWidth ?? 0 : 0;
  const editorWidth = Math.max(0, studioWidth - 16 - (browserOpen && studioWidth > 768 ? (studioWidth <= 1120 ? 186 : 228) : 0));
  let dockContent="";
  if(!dockCollapsed){
    if(activeDockTab==="piano-roll")dockContent=renderPianoRollHtml(inlineDock ? dockHeadHtml : "", editorWidth);
    else if(activeDockTab==="mixer")dockContent=renderMixerHtml(tracks, focused, getMasterVolume(), studioEngine.getMasterTrimDb(), trackColor);
  }

  const instrumentNav=`<button type="button" class="st-btn st-ghost-btn" id="st-tab-instrument" data-st-action="open-track-instrument" title="Return to Instrument" aria-label="Instrument">${stIcon("instrument")}<span>Instrument</span></button>`;
  const topbarLeftHtml=`${mowjWeb ? "" : instrumentNav}<input type="text" class="st-name-input" id="st-project-name" value="${escapeHtml(tr.projectName)}" maxlength="80" aria-label="Project name" placeholder="Untitled Project"/>`;

  return `
    <div class="st-daw${dockExpanded ? " is-dock-expanded" : ""}${dockCollapsed && !instrumentFocusMode ? " is-dock-collapsed" : ""}" dir="ltr" style="--st-dock-h:${dockHeightPx}px;--st-track-row-h:${trackRowHeight}px">
      ${mowjWeb ? `<div class="mw-brandbar" aria-label="MOWJ Studio navigation"><div class="mw-logo" aria-label="MOWJ Studio"><svg viewBox="0 0 120 29" aria-hidden="true"><defs><linearGradient id="mw-logo-g"><stop stop-color="#a97a40"/><stop offset=".46" stop-color="#fff0ca"/><stop offset="1" stop-color="#a97a40"/></linearGradient></defs><path d="M2 25C24 19 29 0 46 3S69 31 90 18 105 13 118 19C94 12 85 34 61 19S33 9 2 25Z" fill="url(#mw-logo-g)"/><path d="M5 24C30 10 39 5 54 14S75 27 95 19 108 17 118 19" fill="none" stroke="#fff1d2" stroke-width=".8"/></svg><strong>MOWJ</strong><small>STUDIO</small></div><nav class="mw-nav">${instrumentNav}<button type="button" class="st-btn mw-nav-current" aria-current="page" data-st-action="mowj-arrange">Studio</button><button type="button" class="st-btn mw-nav-browser" data-st-action="toggle-browser" aria-pressed="${browserOpen}">Browser</button></nav><svg class="mw-wave" viewBox="0 0 1000 80" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><defs><linearGradient id="mw-wave-color"><stop stop-color="#b48349" stop-opacity=".08"/><stop offset=".37" stop-color="#f6ce8c"/><stop offset=".72" stop-color="#2b9ba8"/><stop offset="1" stop-color="#2b9ba8" stop-opacity=".04"/></linearGradient></defs><g fill="none" stroke="url(#mw-wave-color)" stroke-width=".8"><path opacity="0.24" d="M0 50 C125 68, 190 3, 340 15 S520 78, 680 35 S850 3,1000 44"/><path opacity="0.28" d="M0 51.1 C125 68.35, 190 5, 340 17.7 S520 76.7, 680 35.4 S850 5,1000 44.7"/><path opacity="0.33" d="M0 52.2 C125 68.7, 190 7, 340 20.4 S520 75.4, 680 35.8 S850 7,1000 45.4"/><path opacity="0.38" d="M0 53.3 C125 69.05, 190 9, 340 23.1 S520 74.1, 680 36.2 S850 9,1000 46.1"/><path opacity="0.42" d="M0 54.4 C125 69.4, 190 11, 340 25.8 S520 72.8, 680 36.6 S850 11,1000 46.8"/><path opacity="0.46" d="M0 55.5 C125 69.75, 190 13, 340 28.5 S520 71.5, 680 37 S850 13,1000 47.5"/><path opacity="0.51" d="M0 56.6 C125 70.1, 190 15, 340 31.200000000000003 S520 70.2, 680 37.4 S850 15,1000 48.2"/><path opacity="0.55" d="M0 57.7 C125 70.45, 190 17, 340 33.900000000000006 S520 68.9, 680 37.8 S850 17,1000 48.9"/><path opacity="0.60" d="M0 58.8 C125 70.8, 190 19, 340 36.6 S520 67.6, 680 38.2 S850 19,1000 49.6"/><path opacity="0.65" d="M0 59.9 C125 71.15, 190 21, 340 39.3 S520 66.3, 680 38.6 S850 21,1000 50.3"/><path opacity="0.69" d="M0 61 C125 71.5, 190 23, 340 42 S520 65, 680 39 S850 23,1000 51"/><path opacity="0.73" d="M0 62.1 C125 71.85, 190 25, 340 44.7 S520 63.7, 680 39.4 S850 25,1000 51.7"/><path opacity="0.78" d="M0 63.2 C125 72.2, 190 27, 340 47.400000000000006 S520 62.4, 680 39.8 S850 27,1000 52.4"/></g></svg></div>` : ""}
      <header class="st-topbar">
        <div class="st-tb-left">
          ${topbarLeftHtml}
        </div>

        <div class="st-tb-center" role="group" aria-label="Master Transport">
          <div class="st-seg st-transport-seg">
            <button type="button" class="st-btn st-tool" id="st-rewind-btn" data-st-action="rewind"${tr.recording ? " disabled" : ""} title="Go to beginning" aria-label="Go to beginning">${stIcon("rewind")}</button>
            <button type="button" class="st-btn st-tool" id="st-stop-btn" data-st-action="stop" aria-busy="${transportPending==="stop"}" title="Stop" aria-label="Stop">${stIcon("stop")}</button>
            <button type="button" class="st-btn st-tool is-play${tr.playing ? " is-active" : ""}" id="st-play-btn" data-st-action="play"${preparationBlocked?" disabled":""} aria-busy="${transportPending==="play"}" aria-pressed="${tr.playing}" title="Play / Pause" aria-label="${tr.playing ? "Pause" : "Play"}">${stIcon(tr.playing ? "pause" : "play")}</button>
            <button type="button" class="st-btn st-tool is-rec${tr.recording && transportPending!=="record" ? " is-active" : ""}" id="st-rec-btn" data-st-action="record"${preparationBlocked?" disabled":""} aria-busy="${transportPending==="record"}" aria-pressed="${tr.recording && transportPending!=="record"}" title="Record" aria-label="Record">${stIcon("record")}</button>
          </div>
          <div class="st-lcd" aria-label="Position and tempo">
            <div class="st-clock${countInBeat ? " is-countin" : ""}" id="st-clock" aria-label="Transport position">${clockLabel}</div>
            <button type="button" class="st-btn st-bpm-val" id="st-bpm-val" data-st-action="bpm-tap" title="Tap tempo · precise BPM in Settings" aria-label="Tap tempo">${fmtBpm(tr.bpm)} <small>BPM</small></button>
          </div>
          <div class="st-seg st-performance-seg">
            <button type="button" class="st-btn st-tool${tr.loopEnabled ? " is-active" : ""}" id="st-loop-btn" data-st-action="toggle-loop" aria-pressed="${tr.loopEnabled}" title="Loop" aria-label="Loop">${stIcon("loop")}</button>
            <button type="button" class="st-btn st-tool${recSettings.metronome ? " is-active" : ""}" id="st-click-btn" data-st-action="metronome" aria-pressed="${recSettings.metronome}" title="Metronome (monitor only)" aria-label="Metronome">${stIcon("metronome")}</button>
          </div>
        </div>

        ${mowjWeb ? `<div class="mw-output"><div class="mw-meter" aria-label="Master output meter"><span data-st-hdr-meter="master" style="transform:scaleX(0)"></span></div><label class="mw-volume"><span>VOL</span><input type="range" class="st-range" min="0" max="1" step="0.01" value="${getMasterVolume().toFixed(2)}" data-st-master-vol="1" aria-label="Master output volume"></label></div>` : ""}
        <div class="st-tb-right">
          ${mowjWeb ? `<div class="mw-mode-shortcuts" role="group" aria-label="Instrument and MIDI editors"><button type="button" class="st-btn mw-sound" data-st-action="open-track-instrument">${stIcon("instrument")}<span>Sound</span></button><button type="button" class="st-btn mw-midi" data-st-action="mowj-edit-midi">${stIcon("notes")}<span>MIDI</span></button></div>` : ""}
          <span class="st-save-state${saveStateClass}" id="st-save-state" title="Stored locally in this browser">${saveStateLabel}</span>
          <button type="button" class="st-btn st-tool${projectDirty ? " is-dirty" : ""}" id="st-save-btn" data-st-action="save-project" title="Save project locally" aria-label="Save project">${stIcon("save")}</button>
          <button type="button" class="st-btn st-tool${openDrawerVisible ? " is-active" : ""}" id="st-open-btn" data-st-action="toggle-open-drawer" title="Projects" aria-label="Projects">${stIcon("folder")}</button>

          <div class="st-export-wrap st-menu-anchor">
            <button type="button" class="st-btn st-tool${exportMenuOpen && studioMenuKind === "settings" ? " is-active" : ""}" id="st-settings-btn" data-st-action="toggle-settings-menu" aria-haspopup="menu" aria-expanded="${exportMenuOpen && studioMenuKind === "settings"}" aria-label="Studio settings" title="Studio settings">${stIcon("settings")}</button>
            <button type="button" class="st-btn st-tool${exportMenuOpen && studioMenuKind === "project" ? " is-active" : ""}" id="st-export-menu-btn" data-st-action="toggle-export-menu" aria-haspopup="menu" aria-expanded="${exportMenuOpen && studioMenuKind === "project"}" aria-label="Project actions" title="Project actions">${exporting || exportingStems ? "…" : stIcon("more")}</button>
            <div class="st-export-menu" id="st-export-menu" role="menu" aria-label="${studioMenuKind === "settings" ? "Studio settings" : "Project actions"}"${exportMenuOpen ? "" : " hidden"}>
              <div class="st-menu-title">${studioMenuKind === "settings" ? "Studio settings" : "Project actions"}</div>
              <div class="st-menu-view"${studioMenuKind !== "settings" ? " hidden" : ""}>
                ${mowjWeb && exportMenuOpen && studioMenuKind==="settings" ? `<div class="st-menu-label">Browser audio</div>
                <label class="st-setting-field">Latency preference <select id="st-latency-mode" title="Applies when the next audio context starts">
                ${["interactive","balanced","playback"].map(mode=>`<option value="${mode}"${mode===browserLatencyPreference()?" selected":""}>${mode}</option>`).join("")}</select></label>
                <div class="st-menu-label">${audioContext?audioContext.sampleRate+" Hz":"Audio inactive"} · Base ${latencyMs(audioContext?.baseLatency)} · Output ${latencyMs(audioContext?.outputLatency)}</div>
                ${import.meta.env?.MODE==="candidate"
                  ? '<div class="st-menu-label" id="st-shared-diagnostics">Shared engine idle</div>'
                  : `<div class="st-menu-label">Scheduler underruns ${studioEngine.getSchedulerDiagnostics().underruns} · Skipped note-ons ${studioEngine.getSchedulerDiagnostics().skippedNoteOns}</div>`}`:""}
                <label class="st-setting-field">Tempo <input id="st-bpm-input" type="number" min="40" max="240" step="1" value="${tr.bpm}" aria-label="Tempo BPM" /><span>BPM</span></label>
                <button type="button" class="st-menu-item${studioEngine.isFiniteScoreExperimentEnabled()?" is-checked":""}" role="menuitemcheckbox" aria-checked="${studioEngine.isFiniteScoreExperimentEnabled()}" id="st-stable-audio-toggle" data-st-action="toggle-stable-audio"${tr.playing||tr.recording?" disabled":""} title="Experimental audio-clock scheduling for supported tracks; other tracks retain the original scheduler">${studioEngine.isFiniteScoreExperimentEnabled()?"✓ ":""}Audio stability preview</button>
                <button type="button" class="st-menu-item${recSettings.countIn ? " is-checked" : ""}" id="st-countin-btn" role="menuitemcheckbox" aria-checked="${recSettings.countIn}" data-st-action="count-in">${recSettings.countIn ? "✓ " : ""}1-Bar Count-in</button>
                ${!instrumentFocusMode ? `<button type="button" class="st-menu-item${keysVisible ? " is-checked" : ""}" role="menuitemcheckbox" aria-checked="${keysVisible}" id="st-keys-toggle" data-st-action="toggle-keys">${keysVisible ? "✓ " : ""}On-Screen Keys</button>` : ""}
              <div class="st-menu-label">Arrangement Length (Bars)</div>
              <div class="st-menu-bars">
                ${barButtons}
                <input type="number" class="st-bar-input" id="st-bars-custom" min="1" max="512" value="${tr.bars}" aria-label="Custom bar count" title="Custom bar length (1–512)" />
              </div>
              <div class="st-menu-sep"></div>
              <label class="st-click-level">Click volume <input id="st-click-volume" type="range" min="0" max="1" step="0.01" value="${recSettings.clickVolume}" aria-label="Metronome volume"></label>
                <label class="st-arr-snap-field" title="Arrangement region snap grid (independent from Piano Roll Snap)">
                  <span class="st-arr-snap-lbl">Snap</span>
                  <select class="st-select st-arr-snap-sel" id="st-arr-snap" aria-label="Arrangement region snap">
                    ${STUDIO_REGION_SNAP_OPTIONS.map(
                      (opt) =>
                        `<option value="${opt.ticks}"${studioEngine.regions.grid === opt.ticks ? " selected" : ""}>${escapeHtml(opt.label)}</option>`
                    ).join("")}
                  </select>
                </label>
              <div class="st-menu-label">Recording Mode</div>
              <button type="button" class="st-menu-item${recMode === "overdub" ? " is-checked" : ""}" role="menuitemradio" aria-checked="${recMode === "overdub"}" data-st-action="set-rec-mode" data-rec-mode="overdub">${recMode === "overdub" ? "✓ " : ""}Overdub (Merge)</button>
              <button type="button" class="st-menu-item${recMode === "takes" ? " is-checked" : ""}" role="menuitemradio" aria-checked="${recMode === "takes"}" data-st-action="set-rec-mode" data-rec-mode="takes">${recMode === "takes" ? "✓ " : ""}Separate Takes</button>
              <button type="button" class="st-menu-item${recMode === "replace" ? " is-checked" : ""}" role="menuitemradio" aria-checked="${recMode === "replace"}" data-st-action="set-rec-mode" data-rec-mode="replace">${recMode === "replace" ? "✓ " : ""}Replace Armed Track</button>

              </div>
              <div class="st-menu-view"${studioMenuKind !== "project" ? " hidden" : ""}>
                <button type="button" class="st-menu-item" role="menuitem" data-st-action="toggle-open-drawer">My Projects…</button>
                <button type="button" class="st-menu-item" role="menuitem" data-st-action="save-project">Save project</button>
                <div class="st-seg st-region-clipboard" role="group" aria-label="Region clipboard">
                  <button type="button" class="st-btn st-tiny-btn" data-st-action="copy-region"${studioEngine.regions.selection().length ? "" : " disabled"} title="Copy MIDI region (Cmd/Ctrl+C)">Copy</button>
                  <button type="button" class="st-btn st-tiny-btn" data-st-action="paste-region"${studioEngine.regions.canPaste() && !tr.recording ? "" : " disabled"} title="Paste MIDI at playhead (Cmd/Ctrl+V)">Paste</button>
                  <button type="button" class="st-btn st-tiny-btn" data-st-action="paste-region-in-place"${studioEngine.regions.canPaste() && !tr.recording ? "" : " disabled"} title="Paste at original position (Cmd/Ctrl+Shift+V)">Paste in place</button>
                </div>
                <div class="st-menu-sep"></div>
              ${mowjWeb && import.meta.env?.MODE==="candidate" ? `<button type="button" class="st-menu-item" role="menuitem" data-st-action="export-shared-wav"${exporting||exportingStems?" disabled":""}>Export shared-engine WAV</button>`:""}
              <button type="button" class="st-menu-item" role="menuitem" id="st-export-wav" data-st-action="export-wav"${exporting || exportingStems ? " disabled" : ""}>Export 24-bit WAV Mix</button>
              <button type="button" class="st-menu-item" role="menuitem" id="st-export-stems" data-st-action="export-stems"${exporting || exportingStems ? " disabled" : ""}>Export 24-bit WAV Stems</button>
              <button type="button" class="st-menu-item" role="menuitem" id="st-export-midi" data-st-action="export-midi">Export MIDI (SMF-1)</button>
              ${tr.hasLiveTake ? `<button type="button" class="st-menu-item" role="menuitem" id="st-export-live" data-st-action="export-live">Live Take WAV (${tr.liveTakeDurationSec.toFixed(1)}s)</button>` : ""}
              <div class="st-menu-sep"></div>
              <button type="button" class="st-menu-item" role="menuitem" id="st-export-project" data-st-action="export-project">Export .sy1studio</button>
              <button type="button" class="st-menu-item" role="menuitem" id="st-import-project-btn" data-st-action="trigger-import-project"${tr.recording ? " disabled" : ""}>Import .sy1studio</button>

                <div class="st-menu-sep"></div>
                ${mowjWeb && import.meta.env?.MODE==="candidate" ? `<button type="button" class="st-menu-item" role="menuitem" data-st-action="toggle-freeze" data-track-id="${escapeHtml(focused.id)}"${tr.recording?" disabled":""}>${studioEngine.getTrackFrozen(focused.id)?"Unfreeze":"Freeze"} ${escapeHtml(focusedMachine.name)}</button>`:""}
                <button type="button" class="st-menu-item st-menu-destructive" role="menuitem" data-st-action="clear-track" data-track-id="${escapeHtml(focused.id)}"${studioEngine.regions.regions(focused.id).length === 0 ? " disabled" : ""}>Clear ${escapeHtml(focusedMachine.name)} Track…</button>
              </div>
            </div>
           </div>
        </div>
      </header>

      ${
        tr.liveRecWarning || statusMessage || transportPending || preparationLabel
          ? `<div class="st-status-strip">
              ${preparationLabel?`<span class="st-export-status" id="st-project-preparation" role="status">${escapeHtml(preparationLabel)}</span>`:""}
              ${transportPending ? `<span class="st-export-status" id="st-transport-preparation" role="status">${transportPending==="record"?"Preparing recording…":transportPending==="play"?"Preparing playback…":"Finishing transport…"}</span>` : ""}
              ${tr.liveRecWarning ? `<span class="st-export-status is-error" id="st-rec-warn">${escapeHtml(tr.liveRecWarning)}</span>` : ""}
              ${statusMessage ? `<span class="st-export-status${statusTone === "error" ? " is-error" : statusTone === "ok" ? " is-ok" : ""}" id="st-status">${escapeHtml(statusMessage)}</span>` : ""}
            </div>`
          : ""
      }

      ${
        openDrawerVisible
          ? `<div class="st-drawer" id="st-open-drawer" role="region" aria-label="My Projects">
              <div class="st-drawer-head">
                <div class="st-drawer-head-title">
                  <span>My Projects</span>
                  <span class="st-drawer-local-note">Saved locally in this browser · No cloud sync</span>
                </div>
                <button type="button" class="st-btn st-tiny-btn" data-st-action="toggle-open-drawer">Close</button>
              </div>
              <div class="st-drawer-toolbar">
                <button type="button" class="st-btn st-tiny-btn is-active" id="st-new-project-btn" data-st-action="new-project"${tr.recording ? " disabled" : ""}>+ New Project</button>
                <button type="button" class="st-btn st-tiny-btn" id="st-duplicate-project-btn" data-st-action="duplicate-current-project"${tr.recording ? " disabled" : ""}>Save As / Duplicate</button>
                <button type="button" class="st-btn st-tiny-btn" id="st-rename-project-btn" data-st-action="rename-current-project"${tr.recording ? " disabled" : ""}>Rename Current</button>
                <button type="button" class="st-btn st-tiny-btn" data-st-action="trigger-import-project"${tr.recording ? " disabled" : ""}>Import .sy1studio</button>
                ${tr.recording ? `<span class="st-drawer-rec-guard">Stop recording to switch or create projects</span>` : ""}
              </div>
              <div class="st-drawer-list">
                ${corruptAutosave ? `<div class="st-drawer-item is-recovery">
                  <span>Corrupted autosave · Original data protected</span>
                  <div class="st-drawer-actions">
                    <button type="button" class="st-btn st-tiny-btn" data-st-action="export-corrupted-autosave">Export recovery data</button>
                    <button type="button" class="st-btn st-tiny-btn" data-st-action="discard-corrupted-autosave">Discard corrupted autosave</button>
                  </div>
                </div>` : ""}
                ${
                  autosaveMetaCache
                    ? `<div class="st-drawer-item is-recovery">
                        <div>
                          <div class="st-drawer-item-title">Autosave Recovery · ${escapeHtml(autosaveMetaCache.name)}</div>
                          <div class="st-drawer-item-meta">${autosaveMetaCache.trackCount} tracks · ${autosaveMetaCache.bpm} BPM · ${autosaveMetaCache.bars} bars · ${escapeHtml(fmtSavedTime(autosaveMetaCache.updatedAt))}</div>
                        </div>
                        <button type="button" class="st-btn st-tiny-btn" data-st-action="restore-autosave"${tr.recording ? " disabled" : ""}>Recover</button>
                      </div>`
                    : ""
                }
                ${
                  savedProjectsCache.length > 0
                    ? savedProjectsCache
                        .map(
                          (p) => {
                            const isCurrent = p.id === tr.projectId;
                            return `<div class="st-drawer-item${isCurrent ? " is-current" : ""}" data-project-id="${escapeHtml(p.id)}">
                              <div>
                                <div class="st-drawer-item-title">${escapeHtml(p.name)}${isCurrent ? ` <span class="st-current-tag">Active</span>` : ""}</div>
                                <div class="st-drawer-item-meta">${p.trackCount} tracks · ${p.noteCount} notes · ${p.bpm} BPM · ${p.bars} bars · ${escapeHtml(fmtSavedTime(p.savedAt))}</div>
                              </div>
                              <div class="st-drawer-actions">
                                <button type="button" class="st-btn st-tiny-btn" data-st-action="open-saved-project" data-project-id="${escapeHtml(p.id)}"${tr.recording ? " disabled" : ""}>Open</button>
                                <button type="button" class="st-btn st-tiny-btn" data-st-action="duplicate-saved-project" data-project-id="${escapeHtml(p.id)}"${tr.recording ? " disabled" : ""}>Duplicate</button>
                                <button type="button" class="st-btn st-tiny-btn" data-st-action="rename-saved-project" data-project-id="${escapeHtml(p.id)}"${tr.recording ? " disabled" : ""}>Rename</button>
                                <button type="button" class="st-btn st-tiny-btn" data-st-action="delete-saved-project" data-project-id="${escapeHtml(p.id)}"${tr.recording ? " disabled" : ""}>Delete</button>
                              </div>
                            </div>`;
                          }
                        )
                        .join("")
                    : `<div class="st-drawer-empty">No saved projects in local browser storage yet. Click Save or + New Project.</div>`
                }
              </div>
            </div>`
          : ""
      }

      <div class="st-workspace">
        ${renderInstrumentBrowserHtml(focused)}
        ${browserOpen ? `<div class="st-browser-backdrop" data-st-action="toggle-browser" aria-hidden="true"></div>` : ""}

        <div class="st-main">
          <section class="st-arr-wrap" aria-label="Arrangement Timeline">
            <div class="st-arr-toolbar">
              <div class="st-arr-tb-left">
                ${mowjWeb ? `<div class="mw-edit-tabs" role="group" aria-label="Workspace"><button type="button" class="st-btn${!dockExpanded && (dockCollapsed || activeDockTab==="piano-roll") ? " is-active" : ""}" data-st-action="mowj-arrange">Arrange</button><button type="button" class="st-btn${dockExpanded && activeDockTab==="piano-roll" ? " is-active" : ""}" data-st-action="mowj-edit-midi">${stIcon("notes")}<span>Edit MIDI</span></button><button type="button" class="st-btn${activeDockTab==="mixer" && !dockCollapsed ? " is-active" : ""}" data-st-action="dock-tab" data-st-dock-tab="mixer">${stIcon("mixer")}<span>Mixer</span></button></div>` : ""}
                ${
                  !instrumentFocusMode
                    ? `<button type="button" class="st-btn st-tiny-btn${browserOpen ? " is-active" : ""}" id="st-browser-toggle" data-st-action="toggle-browser" aria-pressed="${browserOpen}" title="Toggle Instrument Browser" aria-label="Instrument browser">${stIcon("browser")}</button>`
                    : ""
                }
                ${
                  tracks.length < STUDIO_MAX_TRACKS
                    ? `<button type="button" class="st-btn st-tiny-btn" id="st-add-track-btn" data-st-action="add-track" aria-label="Add track" title="Add track">${stIcon("plus")}<span class="st-tool-label">Track</span></button>`
                    : ""
                }
                <div class="st-seg st-history-seg" role="group" aria-label="Edit history">
                  <button type="button" class="st-btn st-tiny-btn st-hist-btn" id="st-undo-btn" data-st-action="undo" aria-label="Undo" title="Undo (Cmd/Ctrl+Z)"${canUndo ? "" : " disabled"}>${stIcon("undo")}</button>
                  <button type="button" class="st-btn st-tiny-btn st-hist-btn" id="st-redo-btn" data-st-action="redo" aria-label="Redo" title="Redo (Shift+Cmd/Ctrl+Z)"${canRedo ? "" : " disabled"}>${stIcon("redo")}</button>
                </div>
                ${
                  recMode !== "overdub" || tr.recording
                    ? `<span class="st-rec-mode-tag${recMode === "replace" ? " is-replace" : ""}" id="st-rec-mode-tag">${recMode === "replace" ? "Replace" : recMode === "takes" ? "New Take" : "Overdub"}</span>`
                    : ""
                }
              </div>
              <div class="st-arr-tb-right">
                ${mowjWeb ? `<details class="st-toolbar-menu" data-st-toolbar-menu="arr-grid">
                  <summary id="st-arr-grid-menu">Grid</summary>
                  <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-arr-grid-menu">${arrGridControls}</div>
                </details>
                <details class="st-toolbar-menu" data-st-toolbar-menu="arr-zoom">
                  <summary id="st-arr-zoom-menu">Zoom</summary>
                  <div class="st-toolbar-menu-panel" popover="manual" aria-labelledby="st-arr-zoom-menu">
                    <div class="st-toolbar-menu-row">${arrZoomControls}</div>
                  </div>
                </details>${arrangementZoom}` : arrGridControls + arrZoomControls}
              </div>
            </div>

            <div class="st-arr-scroll" id="st-arr-scroll">
              <div class="st-arr-canvas">
                <div class="st-ruler-row">
                  <div class="st-ruler-label">Tracks</div>
                  <div class="st-ruler" id="st-ruler" data-st-ruler="1" style="${laneZoomStyle}" title="Click or drag to seek · drag loop edges to adjust loop range">
                    ${
                      tr.loopEnabled
                        ? `<div class="st-ruler-loop" style="left:${loopLeftPct.toFixed(3)}%;width:${loopWidthPct.toFixed(3)}%">
                            <span class="st-loop-handle is-start" data-st-loop-handle="start" title="Drag to set loop start bar"></span>
                            <span class="st-loop-handle is-end" data-st-loop-handle="end" title="Drag to set loop end bar"></span>
                          </div>`
                        : ""
                    }
                    <div class="st-ruler-marks">${renderRulerMarks(tr.bars, arrZoom)}</div>
                    <div class="st-playhead" data-st-playhead="1" style="left:${playheadPct.toFixed(3)}%"></div>
                  </div>
                </div>
                <div class="st-tracks">${trackRows}</div>
              </div>
            </div>
          </section>

          <div class="st-dock-resizer" id="st-dock-resizer" role="separator" tabindex="0" aria-controls="st-dock" aria-valuemin="190" aria-valuemax="${dockHeightLimit()}" aria-valuenow="${dockHeightPx}" aria-orientation="horizontal" aria-label="Resize bottom editor panel" title="Drag to resize · Double-click to reset height"${dockCollapsed && !instrumentFocusMode ? " hidden" : ""}>
            <span class="st-dock-grip"></span>
          </div>

          <section class="st-dock" id="st-dock" aria-label="Studio Bottom Editor">
            ${inlineDock ? "" : dockHeadHtml}
            <div class="st-dock-body" id="st-dock-body"${dockCollapsed && !instrumentFocusMode ? " hidden" : ""}>
              ${dockContent}
            </div>
          </section>
        </div>
      </div>
      ${activeDialogHtml}
    </div>`;
}

// ------------------------------------------------------------ Live Playhead & Meters ----

function updateMetersDOM(zeroOut = false): void {
  if (cachedMeterEls.length === 0) return;
  const shared = studioEngine.getSharedAudioDiagnostics();
  const diagnosticLabel = document.getElementById("st-shared-diagnostics");
  if (diagnosticLabel) {
    const load = shared?.renderLoad == null ? "—" : shared.renderLoad.toFixed(1) + "%";
    const text = shared ? `Render load ${load} · Quantum ${shared.quantum} frames · Clock gaps ${shared.frameGaps} · Over-range frames ${shared.overFrames}` : "Shared engine idle";
    if (diagnosticLabel.textContent !== text) diagnosticLabel.textContent = text;
  }
  const clipLabel=document.getElementById('st-master-preclip');
  if(clipLabel){
    const peak=zeroOut?0:shared?.prePeak??studioEngine.readMasterPreClipPeak();
    const over=peak>=.98;
    clipLabel.textContent=over?'OVER':'Out';
    clipLabel.style.color=over?'#ef6a62':'';
    clipLabel.title=peak>0?`Pre-clip: ${(20*Math.log10(peak)).toFixed(1)} dBFS (recent sample peak)`:'Recent pre-clip stereo sample peak';
  }
  for (let i = 0; i < cachedMeterEls.length; i++) {
    const m = cachedMeterEls[i];
    let level = 0;
    if (!zeroOut) {
      if (m.id === "master") {
        level = shared?.outputPeak ?? studioEngine.readMasterMeterLevel();
      } else {
        const trk = studioEngine.getTrack(m.id);
        level = trk ? trk.readMeterLevel() : 0;
      }
    }
    const scaled = Math.min(1, Math.pow(level, 0.65));
    m.el.style.transform = m.axis === "y" ? `scaleY(${scaled.toFixed(3)})` : `scaleX(${scaled.toFixed(3)})`;
  }
}

let lastMeterUpdateAt = -Infinity;
function updatePlayheadOnly(): void {
  const container = document.getElementById("sy1-studio");
  if (!container || (container.hidden&&!cityMidiVisible())) return;
  const pos = studioEngine.getPlayheadPosition();
  const pct = pos.totalTicks > 0 ? Math.max(0, Math.min(100, (pos.currentTick / pos.totalTicks) * 100)) : 0;
  const pctStr = pct.toFixed(3) + "%";
  if (pctStr !== lastPlayheadPctStr) {
    lastPlayheadPctStr = pctStr;
    for (let i = 0; i < cachedPlayheadEls.length; i++) {
      const line = cachedPlayheadEls[i];
      const region = line.closest<HTMLElement>("[data-pr-origin]");
      if (!region) line.style.left = pctStr;
      else {
        const local = pos.currentTick - Number(region.dataset.prOrigin);
        const length = Number(region.dataset.prTotalTicks);
        line.style.visibility = local >= 0 && local <= length ? "visible" : "hidden";
        line.style.left = `${Math.max(0, Math.min(100, local / length * 100))}%`;
      }
    }
  }
  const countInBeat = studioEngine.getCountInBeat();
  const clockStr = countInBeat ? `IN : ${countInBeat}` : `${String(pos.currentBar).padStart(2, "0")} : ${pos.currentBeat}`;
  if (cachedClockEl && clockStr !== lastClockStr) {
    lastClockStr = clockStr;
    cachedClockEl.textContent = clockStr;
    cachedClockEl.classList.toggle("is-countin", !!countInBeat);
  }
  // Meters need not run at the display refresh rate (especially 120 Hz iPads).
  const now = performance.now();
  if (!studioEngine.isPlaying() || now - lastMeterUpdateAt >= 50) {
    lastMeterUpdateAt = now;
    updateMetersDOM(!studioEngine.isPlaying());
  }
}

function startPlayheadLoop(): void {
  if (rafId || !studioEngine.isPlaying()) return;
  const step = () => {
    const container = document.getElementById("sy1-studio");
    if (!container || (container.hidden&&!cityMidiVisible()) || !studioEngine.isPlaying()) {
      rafId = 0;
      if (container && (!container.hidden||cityMidiVisible())) updatePlayheadOnly();
      return;
    }
    updatePlayheadOnly();
    rafId = requestAnimationFrame(step);
  };
  rafId = requestAnimationFrame(step);
}

function stopPlayheadLoop(): void {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  updateMetersDOM(true);
}

function applyKeyboardVisibility(): void {
  const kbArea = document.querySelector<HTMLElement>(".kb-area");
  if (!kbArea) return;
  if (studioEngine.isActive()) {
    kbArea.hidden = !instrumentFocusMode && !keysVisible;
  } else {
    kbArea.hidden = false;
  }
}

// Each successful direct render satisfies earlier queued render requests.
let studioRenderRevision = 0;
// A trusted press owns its target until click/cancel. Async graph updates
// must not replace the target between finger-down and finger-up on Safari.
let studioButtonPress:{id:number;x:number;y:number}|null=null;
let deferredButtonRender=false;
// A renderer/status transition does not modify the arrangement. Updating
// these small nodes in place avoids replacing thousands of note DOM nodes
// while the transport is waiting for its exact graph and PCM receipt.
function updateTransportStatusDOM(container:HTMLElement):boolean{
  const header=container.querySelector<HTMLElement>(".st-topbar");
  const play=container.querySelector<HTMLButtonElement>("#st-play-btn");
  const record=container.querySelector<HTMLButtonElement>("#st-rec-btn");
  if(!header||!play||!record||container.hidden||container.inert!==isStudioProjectTransitionPending())return false;
  const tr=studioEngine.getTransportSnapshot(),pending=studioEngine.getTransportPending();
  const state=studioEngine.getProjectPreparationState(),loading=isStudioProjectTransitionPending();
  const preparation=loading?(projectTransition??"Loading project…"):!tr.playing&&!tr.recording&&!pending?
    state==="preparing"?"Preparing audio engine…":state==="activation"?"Audio will activate on Play or Record":state==="retry"?"Audio preparation deferred · Play or Record to retry":"":"";
  const progress=pending==="record"?"Preparing recording…":pending==="play"?"Preparing playback…":pending==="stop"?"Finishing transport…":"";
  play.disabled=loading;record.disabled=loading;
  play.setAttribute("aria-busy",String(pending==="play"));
  record.setAttribute("aria-busy",String(pending==="record"));
  container.querySelector("#st-stop-btn")?.setAttribute("aria-busy",String(pending==="stop"));
  if(play.getAttribute("aria-pressed")!==String(tr.playing)){
    play.setAttribute("aria-pressed",String(tr.playing));play.setAttribute("aria-label",tr.playing?"Pause":"Play");
    play.classList.toggle("is-active",tr.playing);play.innerHTML=stIcon(tr.playing?"pause":"play");
  }
  const recording=tr.recording&&pending!=="record";
  record.setAttribute("aria-pressed",String(recording));record.classList.toggle("is-active",recording);
  let strip=container.querySelector<HTMLElement>(".st-status-strip");
  if(!strip&&(preparation||progress||tr.liveRecWarning||statusMessage)){
    strip=document.createElement("div");strip.className="st-status-strip";header.after(strip);
  }
  if(strip){
    const sync=(id:string,message:string,role:boolean,css="st-export-status")=>{
      let el=strip!.querySelector<HTMLElement>("#"+id);
      if(!message){el?.remove();return;}
      if(!el){el=document.createElement("span");el.id=id;strip!.append(el);}
      el.className=css;if(role)el.setAttribute("role","status");
      if(el.textContent!==message)el.textContent=message;
    };
    sync("st-project-preparation",preparation,true);
    sync("st-transport-preparation",progress,true);
    sync("st-rec-warn",tr.liveRecWarning,false,"st-export-status is-error");
    sync("st-status",statusMessage,false,"st-export-status"+(statusTone==="error"?" is-error":statusTone==="ok"?" is-ok":""));
    if(!strip.childElementCount)strip.remove();
  }
  return true;
}
export function renderStudioPanel(): void {
  const container = document.getElementById("sy1-studio");
  if(!container||!studioEngine.isActive())return;
  const transition=isStudioProjectTransitionPending();
  // Region editors and their delegated gestures use separate listeners;
  // inert protects the whole surface, not only its button handlers.
  container.inert=transition;
  const host=document.getElementById("sy1-panel");
  if(host)host.inert=transition&&!!host.dataset.studioInstrument;
  if(studioButtonPress){deferredButtonRender=true;return;}
  if(isPianoRollNoteGestureActive()||isStudioAutomationGestureActive())return;
  if(instrumentFocusMode){studioRenderRevision++;renderProjectInstrumentHost(container);return;}
  if(container.hidden)return;
  studioRenderRevision++;

  // Preserve active search input focus & caret across browser search updates
  const activeEl = document.activeElement as HTMLInputElement | null;
  const restoreAutoFocus = captureAutomationFocus(activeEl);
  const restoreNoteFocus = activeEl?.id === "st-pr-grid";
  const restorePianoControl = activeEl?.closest("#st-piano-roll") && activeEl.id ? activeEl.id : null;
  const restoreSearch = activeEl?.id === "st-browser-search";
  const searchSelStart = restoreSearch ? activeEl.selectionStart : null;
  const searchSelEnd = restoreSearch ? activeEl.selectionEnd : null;

  const previousScroll = container.querySelector<HTMLElement>("#st-arr-scroll");
  if (previousScroll) arrScrollTop = previousScroll.scrollTop;
  if (orientalTrackId && !studioOrientalTrack()) closeStudioOriental();
  if (arpTrackKey && !studioArpTrack()) arpTrackKey = null;
  const previousOrientalScroll = container.querySelector<HTMLElement>(".oriental-pop")?.scrollTop ?? 0;
  const toolbarMenu = captureStudioToolbarMenu(container);
  const restoreMenuControl = activeEl?.closest("[data-st-toolbar-menu], .st-axis-zoom, #st-dock-resizer") && activeEl.id;
  restoreStandaloneInstrumentHost();container.innerHTML=renderStudioHtml();
  restoreStudioToolbarMenu(container, toolbarMenu);
  const orientalPop = container.querySelector<HTMLElement>(".oriental-pop");
  if (orientalPop) orientalPop.scrollTop = previousOrientalScroll;
  document.documentElement.classList.remove("is-studio-instrument");
  const arpBtn = document.getElementById("kb-arp");
  arpBtn?.classList.toggle("active", studioEngine.getFocusedTrack().patch.arpOn === "on");
  arpBtn?.classList.toggle("is-open", !!studioArpTrack());
  arpBtn?.setAttribute("aria-expanded", studioArpTrack() ? "true" : "false");
  const orientalBtn = document.getElementById("kb-oriental");
  orientalBtn?.classList.toggle("is-open", !!orientalPop);
  orientalBtn?.setAttribute("aria-expanded", orientalPop ? "true" : "false");

  cachedPlayheadEls = Array.from(container.querySelectorAll<HTMLElement>("[data-st-playhead]"));
  cachedClockEl = document.getElementById("st-clock");
  cachedMeterEls = [];
  container.querySelectorAll<HTMLElement>("[data-st-meter]").forEach((el) => {
    const id = el.getAttribute("data-st-meter");
    if (id) cachedMeterEls.push({ id, el, axis: "y" });
  });
  container.querySelectorAll<HTMLElement>("[data-st-hdr-meter]").forEach((el) => {
    const id = el.getAttribute("data-st-hdr-meter");
    if (id) cachedMeterEls.push({ id, el, axis: "x" });
  });
  lastPlayheadPctStr = "";
  lastClockStr = "";

  const arrScrollEl = container.querySelector<HTMLElement>("#st-arr-scroll");
  if (arrScrollEl) {
    arrScrollEl.scrollLeft = arrScrollLeft;
    arrScrollEl.scrollTop = arrScrollTop;
  }

  if (activeDockTab === "piano-roll" && !dockCollapsed) {
    syncPianoRollScroll(container);
    if(restoreAutoFocus)restoreAutomationFocus(restoreAutoFocus,container);
    else if(restorePianoControl)container.querySelector<HTMLElement>("#"+CSS.escape(restorePianoControl))?.focus({preventScroll:true});
    else if(restoreNoteFocus)container.querySelector<HTMLElement>("#st-pr-grid")?.focus({preventScroll:true});
  } else if (restoreAutoFocus) {
    restoreAutomationFocus(restoreAutoFocus, container);
  }

  if (restoreMenuControl) container.querySelector<HTMLElement>("#" + CSS.escape(restoreMenuControl))?.focus({preventScroll:true});

  if (exportMenuOpen) {
    clampExportMenuToViewport(container);
  }

  if (restoreSearch) {
    const nextSearch = document.getElementById("st-browser-search") as HTMLInputElement | null;
    if (nextSearch) {
      nextSearch.focus();
      if (searchSelStart !== null && searchSelEnd !== null) {
        try {
          nextSearch.setSelectionRange(searchSelStart, searchSelEnd);
        } catch (e) {}
      }
    }
  }
}

function clampExportMenuToViewport(container: HTMLElement): void {
  const menu = container.querySelector<HTMLElement>("#st-export-menu");
  if (!menu || menu.hidden) return;
  menu.style.left = "";
  menu.style.right = "0";
  const r = menu.getBoundingClientRect();
  const vw = window.innerWidth;
  if (r.left < 8) {
    menu.style.right = "auto";
    menu.style.left = "0";
    const r2 = menu.getBoundingClientRect();
    if (r2.right > vw - 8) {
      const shift = vw - 8 - r2.right;
      menu.style.left = `${Math.round(shift)}px`;
    }
  } else if (r.right > vw - 8) {
    menu.style.right = `${Math.round(r.right - (vw - 8))}px`;
  }
}

function seekFromPointer(el: HTMLElement, clientX: number): void {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(0.9999, (clientX - rect.left) / rect.width));
  const tick = snapRegionTick(ratio * studioEngine.getTotalTicks(), studioEngine.regions.grid);
  studioEngine.seekToTick(tick);
  updatePlayheadOnly();
}

export function showStudioPianoRoll(): void {
  setStudioDockTab("piano-roll");
}

export function initStudioPanel(opts: { onClose: () => void; instrumentHeader?:()=>{output:string;connections:string}; closeInstrumentMenus?:()=>void; exportInstrumentPattern?:()=>void }): void {
  onCloseStudio = opts.onClose;
  projectHeader=opts.instrumentHeader??projectHeader;closeInstrumentMenus=opts.closeInstrumentMenus??closeInstrumentMenus;exportInstrumentPattern=opts.exportInstrumentPattern??exportInstrumentPattern;
  if (initialized) return;
  initialized = true;

  const container = document.getElementById("sy1-studio");
  if (!container) return;
  bindStudioToolbarMenus();
  window.addEventListener("resize", () => {
    if (!document.documentElement.classList.contains("is-plugin") && !container.hidden && !instrumentFocusMode) renderStudioPanel();
  });
  const eventRoot=container.parentElement!;
  // The chooser must survive every Studio render. Safari requires the picker
  // to be opened in the actual user gesture, before any async save.
  const importFile=document.createElement("input");
  importFile.type="file";importFile.id="st-import-file";
  importFile.accept=".sy1studio,.json,application/json";importFile.hidden=true;
  eventRoot.appendChild(importFile);
  importFile.addEventListener("change",()=>{
    const file=importFile.files?.[0],sourceId=studioEngine.getProjectId();
    if(!file)return;
    void file.text().then(text=>{
      if(!studioEngine.isActive()||studioEngine.getProjectId()!==sourceId)return;
      if(studioEngine.getTransportPending()||studioEngine.getTransportSnapshot().recording)
        throw Error("Stop recording before importing a project.");
      const parsed=parseStudioProjectJson(text);
      if(parsed.ok===false)throw Error(parsed.error);
      const performImport=async()=>{await importStudioProjectJson(text);};
      if(projectDirty){
        pendingUnsavedAction={label:"importing a .sy1studio project",run:performImport};
        renderStudioPanel();
        container.querySelector<HTMLElement>("#st-unsaved-save-btn")?.focus();
      }else return performImport();
    }).catch(error=>{
      setStatus(error instanceof Error?error.message:String(error),"error");
      renderStudioPanel();
    });
  });
  if(studioEngine.isNativeSession())window.addEventListener("sy1-studio-offline-export",e=>{
    const result=(e as CustomEvent).detail;
    exporting=false;exportingStems=false;
    setStatus(result?.ok?`Saved ${result.count} WAV file(s): ${result.path}`:String(result?.error||"Native offline export failed"),result?.ok?"ok":"error");
    if(studioEngine.isActive())renderStudioPanel();
  });
  if(studioEngine.isNativeSession())window.addEventListener("sy1-studio-wav-export",e=>{const path=(e as CustomEvent).detail?.path;setStatus(path?`WAV saved: ${path}`:"Native WAV export failed",path?"ok":"error");if(studioEngine.isActive())renderStudioPanel();});
  window.addEventListener("sy1-studio-take-error", event => {
    setStatus(String((event as CustomEvent).detail), "error");
    if (studioEngine.isActive()) renderStudioPanel();
  });
  const projectTarget=(target:EventTarget|null):boolean=>studioEngine.isActive()&&!isStudioProjectTransitionPending()&&target instanceof Element&&
    (instrumentFocusMode?!!target.closest("#sy1-panel[data-studio-instrument]"):container.contains(target));
  let releaseButtonTimer:ReturnType<typeof setTimeout>|null=null;
  const releaseButton=()=>{
    if(releaseButtonTimer!==null){clearTimeout(releaseButtonTimer);releaseButtonTimer=null;}
    studioButtonPress=null;
    if(deferredButtonRender){
      deferredButtonRender=false;
      const revision=studioRenderRevision;
      setTimeout(()=>{if(revision===studioRenderRevision)renderStudioPanel();},0);
    }
  };
  document.addEventListener("pointerdown",event=>{
    if(!event.isTrusted||event.button!==0||!projectTarget(event.target))return;
    const button=(event.target as Element).closest("button,[data-st-action]");
    if(!button||button.matches(":disabled,[aria-disabled='true']"))return;
    releaseButton();
    studioButtonPress={id:event.pointerId,x:event.clientX,y:event.clientY};
  },true);
  document.addEventListener("pointermove",event=>{
    const press=studioButtonPress;
    if(press&&event.pointerId===press.id&&Math.hypot(event.clientX-press.x,event.clientY-press.y)>12)releaseButton();
  },true);
  document.addEventListener("pointerup",event=>{
    if(studioButtonPress?.id!==event.pointerId)return;
    // A click normally follows immediately. Retain the target across Safari's
    // compatibility click; pointercancel/drag/blur release it independently.
    if(releaseButtonTimer!==null)clearTimeout(releaseButtonTimer);
    releaseButtonTimer=setTimeout(releaseButton,400);
  },true);
  document.addEventListener("pointercancel",event=>{if(studioButtonPress?.id===event.pointerId)releaseButton();},true);
  document.addEventListener("click",()=>{if(studioButtonPress)releaseButton();},true);
  window.addEventListener("blur",releaseButton);
  const runTransportAction=(operation:()=>Promise<void>)=>{
    void operation().catch(error=>{
      setStatus(error instanceof Error?error.message:String(error),"error");
      renderStudioPanel();
    });
  };
  setInstrumentSessionReader(()=>instrumentFocusMode&&studioEngine.isActive()?{
    track:studioEngine.getFocusedTrack(),bpm:studioEngine.getBpm(),
    chooseMachine(id){studioEngine.setTrackMachine(studioEngine.getFocusedTrack().id,id);instPageFilter=studioEngine.getFocusedTrack().isDrumTrack()?"steps":"all";renderStudioPanel();},
    choosePreset(id,kind,keepKit){
      const track=studioEngine.getFocusedTrack(),m=getStudioMachineDef(track.machineId);
      if(kind==="style"){
        const style=m.styles?.find(x=>x.id===id);if(!style)return;
        const bank=track.getTrackDrumBank();
        if(!keepKit)studioEngine.setTrackMachinePreset(track.id,m.id,"kit:"+style.kit);
        track.setTrackDrumBank({...bank,selected:0,patterns:style.patterns});
        if(!studioEngine.isPlaying()){studioEngine.stopDrumPreview();studioEngine.startDrumPreview(track.id);}
      }else{
        studioEngine.setTrackMachinePreset(track.id,m.id,kind==="kit"?"kit:"+id:id);
        if(!studioEngine.isPlaying()&&!track.isDrumTrack()&&track.patch.hold!=="on"&&track.patch.arpOn!=="on")track.auditionNote(60,.78,320);
      }
      renderStudioPanel();
    }
  }:null);

  document.getElementById("kb-arp")?.addEventListener("click", () => {
    if (!studioEngine.isActive() || !instrumentFocusMode || isStudioProjectTransitionPending()) return;
    const ft = studioEngine.getFocusedTrack();
    if (ft.isDrumTrack()) return;
    closeStudioOriental();
    arpTrackKey = studioArpTrack() ? null : `${ft.id}:${ft.machineId}`;
    renderStudioPanel();
  });
  document.getElementById("kb-oriental")?.addEventListener("click", () => {
    if (!studioEngine.isActive() || !instrumentFocusMode || isStudioProjectTransitionPending()) return;
    const ft = studioEngine.getFocusedTrack();
    if (ft.isDrumTrack()) return;
    arpTrackKey = null;
    if (studioOrientalTrack()) closeStudioOriental();
    else { closeStudioOriental(); orientalTrackId = ft.id; orientalMachineId = ft.machineId; }
    renderStudioPanel();
  });

  // Trap modal focus & intercept Escape/Enter/background shortcuts for all in-app Studio dialogs
  const hasActiveModal = () =>
    Boolean(pendingClearTrackId || pendingUnsavedAction || pendingDeleteProject || pendingProjectNameModal);

  const dismissActiveModal = () => {
    if (pendingClearTrackId) {
      const restoreId = pendingClearTrackId;
      pendingClearTrackId = null;
      renderStudioPanel();
      container.querySelector<HTMLElement>(`button[data-st-action="clear-track"][data-track-id="${restoreId}"]`)?.focus();
      return;
    }
    if (pendingUnsavedAction) {
      pendingUnsavedAction = null;
      renderStudioPanel();
      return;
    }
    if (pendingDeleteProject) {
      pendingDeleteProject = null;
      renderStudioPanel();
      return;
    }
    if (pendingProjectNameModal) {
      pendingProjectNameModal = null;
      renderStudioPanel();
    }
  };

  document.addEventListener(
    "keydown",
    (e) => {
      if (!studioEngine.isActive()) return;
      if(isStudioProjectTransitionPending()){
        if(e.key!=="Tab"){e.preventDefault();e.stopImmediatePropagation();}
        return;
      }
      if (!hasActiveModal()) {
        if ((e.code === "Space" || e.key === " ") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing && !exportMenuOpen && !openDrawerVisible && !(e.target instanceof Element && e.target.closest("input,textarea,select,[contenteditable],.lib-pop,.mb-pop,.conn-pop,.daw-sheet,.st-region-menu,.st-note-context,summary, .sk, [role=slider]"))) {
          e.preventDefault();e.stopImmediatePropagation();
          if(!e.repeat)runTransportAction(()=>studioEngine.togglePlayback());
          return;
        }
        if (e.key === "Escape" && studioArpTrack() && !exportMenuOpen && !openDrawerVisible) {
          e.preventDefault(); e.stopPropagation(); arpTrackKey = null; renderStudioPanel();
          document.getElementById("kb-arp")?.focus(); return;
        }
        if (e.key === "Escape" && studioOrientalTrack() && !exportMenuOpen && !openDrawerVisible) {
          e.preventDefault(); e.stopPropagation(); closeStudioOriental(); renderStudioPanel();
          document.getElementById("kb-oriental")?.focus(); return;
        }
        const escTarget = e.target as Element | null;
        const pianoHandlesEsc = escTarget?.id === "st-pr-vel-input" ||
          !!document.querySelector(".st-note-context:not([hidden]), #st-pr-marquee") ||
          (!!document.querySelector("#sy1-panel[data-studio-instrument] #st-piano-roll") && !!document.querySelector("#st-pr-notes .st-pr-note.is-selected"));
        if (e.key === "Escape" && instrumentFocusMode && !exportMenuOpen && !openDrawerVisible && !pianoHandlesEsc) {
          e.preventDefault();
          e.stopPropagation();
          exitInstrumentFocusMode(true);
        }
        return;
      }
      const dialog = container.querySelector<HTMLElement>(".st-dialog");
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismissActiveModal();
        return;
      }
      if (e.key === "Tab") {
        const focusables = dialog
          ? Array.from(dialog.querySelectorAll<HTMLElement>("input:not(:disabled), button:not(:disabled)"))
          : [];
        if (focusables.length > 0) {
          e.preventDefault();
          e.stopImmediatePropagation();
          const idx = focusables.indexOf(document.activeElement as HTMLElement);
          const next = idx < 0 ? 0 : (idx + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
          focusables[next]?.focus();
        }
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.id === "st-project-name-modal-input") {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopImmediatePropagation();
          container.querySelector<HTMLButtonElement>("#st-project-name-confirm-btn")?.click();
          return;
        }
        // Allow normal text editing inside the project name input without triggering DAW shortcuts
        e.stopPropagation();
        return;
      }
      const inDialog = targetEl?.closest(".st-dialog");
      if (inDialog && (e.key === "Enter" || e.key === " ")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );

  bindRegionControls(container, {
    render: renderStudioPanel,
    openEditor: showStudioPianoRoll,
    error: message => setStatus(message, "error")
  });

  // Coalesce rapid state updates into a single microtask render
  let renderQueued = false;
  let requestedRenderRevision = -1;
  let recordingStatsFrame = 0;
  let draggingKnobParam: string | null = null;
  let draggingKnobTrackId: string | null = null;
  let draggingRange: { trackId: string; type: string } | null = null;
  let pendingAutosaveAfterDrag = false;
  let wasRecordingUi = false;
  let pendingAutosaveAfterRecord = false;
  let lastSavedContentSig = "";

  const computeProjectContentSig = (): string => {
    const tr = studioEngine.getTransportSnapshot();
    const rs = studioEngine.getRecordingSettings();
    const tracks = studioEngine.getTracks();
    // Track editing APIs advance their revision for patch, MIDI and region
    // changes. Include mixer and routing fields that the engine sets directly.
    return JSON.stringify([
      tr.projectId, tr.projectName, tr.bpm, tr.bars, studioEngine.getMasterTrimDb(),
      tr.loopEnabled, tr.loopStartBar, tr.loopEndBar, rs.metronome, rs.countIn, rs.clickVolume, rs.mode,
      tracks.map(track => [
        track.id, track.name, track.getChangeRevision(), track.volume, track.pan,
        track.mute, track.solo, track.armed, track.midiChannel, track.freezeMode
      ])
    ]);
  };
  refreshCleanBaseline = () => { lastSavedContentSig = computeProjectContentSig(); };
  refreshCleanBaseline();

  const syncCleanContentBaseline = markProjectSaved;

  const updateRecordingStatsDOM = () => {
    const tracks = studioEngine.getTracks();
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const metaEl = container.querySelector<HTMLElement>(`[data-st-meta="${t.id}"]`);
      if (metaEl) {
        const noteCount = t.getNoteCount();
        const noteUnit = t.isDrumTrack() ? (noteCount === 1 ? "hit" : "hits") : noteCount === 1 ? "note" : "notes";
        const nextText = `${noteCount} ${noteUnit}`;
        if (metaEl.textContent !== nextText) metaEl.textContent = nextText;
      }
    }
    const saveEl = container.querySelector<HTMLElement>("#st-save-state");
    if (saveEl && saveEl.textContent !== "Unsaved") {
      saveEl.textContent = "Unsaved";
      saveEl.className = "st-save-state is-dirty";
    }
    const saveBtn = container.querySelector<HTMLElement>("#st-save-btn");
    if (saveBtn && !saveBtn.classList.contains("is-dirty")) {
      saveBtn.classList.add("is-dirty");
    }
  };

  const requestRender = () => {
    if (!studioEngine.isActive()) return;
    requestedRenderRevision = studioRenderRevision;
    if (renderQueued) return;
    renderQueued = true;
    const render = () => {
      renderQueued = false;
      // Audition/worklet readiness can notify while a real pointer is held.
      // Do not replace the note grid or its live destination preview mid-drag.
      if (studioEngine.isActive() && requestedRenderRevision === studioRenderRevision && !isPianoRollNoteGestureActive()&&!isStudioAutomationGestureActive()) renderStudioPanel();
    };
    if (studioEngine.isPlaying()) requestAnimationFrame(render);
    else queueMicrotask(render);
  };

  bindPianoRollEvents(webCityUI()?eventRoot:container, requestRender, message => {setStatus(message,"error");if(cityMidiVisible())setCityNotice(message);});

  const updateTrackRangeLabelsDOM = (trackId: string) => {
    const t = studioEngine.getTrack(trackId);
    if (!t) return;
    const panStr = fmtPan(t.pan);
    container.querySelectorAll<HTMLElement>(`[data-st-pan-lbl="${trackId}"]`).forEach((el) => {
      el.textContent = panStr;
    });
    container.querySelectorAll<HTMLElement>(`[data-st-db-lbl="${trackId}"]`).forEach((el) => {
      if (el instanceof HTMLInputElement) { if (document.activeElement !== el) el.value = fmtDb(t.volume); }
      else el.textContent = fmtDb(t.volume);
    });
    container.querySelectorAll<HTMLInputElement>(`input[data-st-range="volume"][data-track-id="${trackId}"]`).forEach((inp) => {
      if (document.activeElement !== inp) inp.value = t.volume.toFixed(2);
    });
    container.querySelectorAll<HTMLInputElement>(`input[data-st-range="pan"][data-track-id="${trackId}"]`).forEach((inp) => {
      if (document.activeElement !== inp) inp.value = t.pan.toFixed(2);
    });
    const metaEl = container.querySelector<HTMLElement>(`[data-st-meta="${trackId}"]`);
    if (metaEl) {
      const noteCount = t.getNoteCount();
      const noteUnit = t.isDrumTrack() ? (noteCount === 1 ? "hit" : "hits") : noteCount === 1 ? "note" : "notes";
      metaEl.textContent = `${noteCount} ${noteUnit}`;
    }
  };

  studioEngine.onChange(kind => {
    const isRec = studioEngine.getTransportSnapshot().recording;

    if (studioEngine.isActive()) {
      if (studioEngine.isPlaying()) startPlayheadLoop();
      else stopPlayheadLoop();
    }

    // A transport-only notification does not change the stored project.
    // Avoid scanning all MIDI events and scheduling a storage write.
    // Recording start/end still follows the existing take lifecycle.
    if(kind==="transport"&&isRec===wasRecordingUi){
      if(studioEngine.isActive()){
        if(instrumentFocusMode){
          // The separate performance strip listens to the same event.
          // Only a project transition requires rebuilding its instrument.
          if(isStudioProjectTransitionPending()||document.getElementById("sy1-panel")?.inert)requestRender();
        }else if(!updateTransportStatusDOM(container))requestRender();
      }
      return;
    }
    // While live recording is already active, avoid full innerHTML rebuilds and IndexedDB churn on every incoming MIDI event
    if (isRec && wasRecordingUi) {
      markProjectDirty();
      pendingAutosaveAfterRecord = true;
      // MIDI input/recording is a hot path. Never synchronously query/update
      // the complete track UI for every individual recorded event.
      if (!container.hidden && !recordingStatsFrame) {
        recordingStatsFrame = requestAnimationFrame(() => {
          recordingStatsFrame = 0;
          if (!container.hidden && studioEngine.getTransportSnapshot().recording) updateRecordingStatsDOM();
        });
      }
      return;
    }

    if (isRec && !wasRecordingUi) {
      wasRecordingUi = true;
      if (autosaveTimer !== null) { clearTimeout(autosaveTimer); autosaveTimer = null; }
      pendingAutosaveAfterRecord = true;
      if (studioEngine.isActive()) requestRender();
      return;
    }

    if (!isRec && wasRecordingUi) {
      wasRecordingUi = false;
      if (pendingAutosaveAfterRecord) {
        pendingAutosaveAfterRecord = false;
        scheduleAutosave();
      }
    }

    if (!suppressDirtyTracking && !draggingKnobParam && !draggingRange) {
      const sig = computeProjectContentSig();
      if (sig !== lastSavedContentSig) {
        markProjectDirty();
      }
    }

    if (studioEngine.isActive()) {
      if (draggingKnobParam || draggingRange) {
        pendingAutosaveAfterDrag = true;
      } else {
        scheduleAutosave();
      }
    }
    if (!studioEngine.isActive()) return;
    if (draggingKnobParam) {
      const dragTrack = (draggingKnobTrackId ? studioEngine.getTrack(draggingKnobTrackId) : null) || studioEngine.getFocusedTrack();
      markProjectDirty();
      updateStudioInstrumentKnobDOM(eventRoot, dragTrack, draggingKnobParam);
      return;
    }
    if (draggingRange) {
      markProjectDirty();
      updateTrackRangeLabelsDOM(draggingRange.trackId);
      return;
    }
    if (document.activeElement && (document.activeElement.id === "st-project-name" || document.activeElement.id === "st-browser-search")) {
      return;
    }
    requestRender();
  });

  // Preserve arrangement horizontal scroll
  container.addEventListener(
    "scroll",
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target && target.id === "st-arr-scroll") {
        arrScrollLeft = target.scrollLeft;
        arrScrollTop = target.scrollTop;
      }
    },
    true
  );

  // Flush pending autosave cleanly on page hide / tab switch
  window.addEventListener("pagehide", () => {
    if (studioEngine.isActive() || studioEngine.getTransportSnapshot().recording) void flushAutosave();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && (studioEngine.isActive() || studioEngine.getTransportSnapshot().recording)) void flushAutosave();
  });

  // Close Export menu on outside click
  document.addEventListener("click", (e) => {
    if (!exportMenuOpen) return;
    const t = e.target as HTMLElement | null;
    if (!t || !t.closest(".st-export-wrap")) {
      exportMenuOpen = false;
      renderStudioPanel();
    }
  });

  // ---- Click actions ----
  eventRoot.addEventListener("click", (e) => {
    if(!projectTarget(e.target))return;
    if(isStudioProjectTransitionPending())return;
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const oriental = target.closest<HTMLElement>(".oriental-pop");
    if (oriental) {
      const ft = studioOrientalTrack();
      if (!ft) return;
      const control = target.closest<HTMLElement>("button");
      if (!control) return;
      const d = control.dataset;
      if (control.hasAttribute("data-oriental-close")) {
        closeStudioOriental(); renderStudioPanel(); document.getElementById("kb-oriental")?.focus(); return;
      }
      if (d.orScale && (d.orScale === "custom" || getScale(d.orScale))) {
        if (ft.patch.tuning !== d.orScale) { ft.setParam("scaleAlt", 0); ft.setParam("tuning", d.orScale); }
        ft.setParam("oriental", "on");
      } else if (d.orRoot !== undefined) {
        ft.setParam("tuneRoot", Number(d.orRoot)); ft.setParam("oriental", "on");
      } else if (d.orAlt !== undefined) {
        ft.setParam("scaleAlt", (Number(ft.patch.scaleAlt) || 0) ^ (1 << Number(d.orAlt)));
      } else if (d.orMicro === "24tet" || d.orMicro === "practice") {
        ft.setParam("microTone", d.orMicro);
      } else if (d.orAction === "toggle") {
        ft.setParam("oriental", ft.patch.oriental === "on" ? "off" : "on");
      } else if (d.orAction === "reset") {
        ft.setTrackCustomTuning(Array(12).fill(0)); orientalStatus = "";
      } else if (d.orAction === "import") {
        oriental.querySelector<HTMLInputElement>("#st-scl-file-input")?.click(); return;
      } else return;
      renderStudioPanel(); return;
    }

    const btn = target.closest<HTMLElement>("[data-st-action]");
    if (btn) {
      const action = btn.getAttribute("data-st-action");
      const trackId = btn.getAttribute("data-track-id") || "";

      if(btn.matches(":disabled,[aria-disabled='true']"))return;
      try{
      switch (action) {
        case "close-studio":
          if (onCloseStudio) onCloseStudio();
          break;
        case "toggle-browser":
          browserOpen = !browserOpen;
          renderStudioPanel();
          break;
        case "toggle-keys":
          keysVisible = !keysVisible;
          applyKeyboardVisibility();
          renderStudioPanel();
          break;
        case "toggle-settings-menu":
        case "toggle-export-menu": {
          const kind = action === "toggle-settings-menu" ? "settings" : "project";
          exportMenuOpen = !(exportMenuOpen && studioMenuKind === kind);
          studioMenuKind = kind;
          renderStudioPanel();
          container.querySelector<HTMLElement>(exportMenuOpen ? "#st-export-menu .st-menu-view:not([hidden]) [role^='menuitem']:not(:disabled)" : kind === "settings" ? "#st-settings-btn" : "#st-export-menu-btn")?.focus();
          break;
        }
        case "metronome":
          studioEngine.setRecordingSettings({ metronome: !studioEngine.getRecordingSettings().metronome });
          break;
        case "count-in":
          studioEngine.setRecordingSettings({ countIn: !studioEngine.getRecordingSettings().countIn });
          break;
        case "set-rec-mode": {
          const mode = btn.getAttribute("data-rec-mode") as StudioRecordingMode | null;
          if (mode === "overdub" || mode === "takes" || mode === "replace") {
            studioEngine.setRecordingSettings({ mode });
            setStatus(
              mode === "replace"
                ? "Recording mode: Replace armed track (undoable)"
                : mode === "takes"
                  ? "Recording mode: Separate takes"
                  : "Recording mode: Overdub (merge)",
              "info"
            );
            renderStudioPanel();
          }
          break;
        }
        case "copy-region":
          studioEngine.regions.copy();renderStudioPanel();break;
        case "paste-region":
        case "paste-region-in-place":
          try {
            const id=studioEngine.getFocusedTrack().id;
            if(action==="paste-region-in-place")studioEngine.regions.pasteInPlace(id);
            else studioEngine.regions.paste(id,studioEngine.getCurrentTick());
          } catch(error){setStatus(error instanceof Error?error.message:String(error),"error");}
          renderStudioPanel();break;
        case "toggle-stable-audio":
          try{studioEngine.setFiniteScoreExperiment(!studioEngine.isFiniteScoreExperimentEnabled());}
          catch(error){setStatus(error instanceof Error?error.message:String(error),"error");}
          renderStudioPanel();break;
        case "play":
          runTransportAction(()=>studioEngine.togglePlayback());
          break;
        case "rewind":
          studioEngine.seekToTick(0);
          break;
        case "stop":
          runTransportAction(()=>studioEngine.stop());
          break;
        case "record":
          runTransportAction(()=>studioEngine.toggleRecording({patternTrackId:instrumentFocusMode&&studioEngine.getFocusedTrack().isDrumTrack()?studioEngine.getFocusedTrack().id:undefined}));
          break;
        case "toggle-loop":
          studioEngine.setLoopEnabled(!studioEngine.getTransportSnapshot().loopEnabled);
          break;
        case "bpm-down":
          studioEngine.setBpm(studioEngine.getBpm() - 1);
          break;
        case "bpm-up":
          studioEngine.setBpm(studioEngine.getBpm() + 1);
          break;
        case "bpm-tap":
          studioEngine.tapBpm();
          break;
        case "set-bars": {
          const b = Number(btn.getAttribute("data-st-bars"));
          if (b > 0) studioEngine.setBars(b);
          break;
        }
        case "add-track":
          studioEngine.addTrack();
          break;
        case "focus-track":
          if (trackId) focusTrackSelection(trackId);
          break;
        case "open-track-instrument":
          if (trackId) focusTrackSelection(trackId);
          openInstrumentPage();
          break;
        case "close-arp":
          arpTrackKey = null; renderStudioPanel(); document.getElementById("kb-arp")?.focus();
          break;
        case "close-track-instrument":
          exitInstrumentFocusMode(true);
          break;
        case "open-browser-for-track":
          browserOpen = true;
          renderStudioPanel();
          break;
        case "toggle-arm": {
          const t = studioEngine.getTrack(trackId);
          if (t) studioEngine.setTrackArmed(trackId, !t.armed);
          break;
        }
        case "toggle-mute": {
          const t = studioEngine.getTrack(trackId);
          if (t) studioEngine.setTrackMute(trackId, !t.mute);
          break;
        }
        case "toggle-solo": {
          const t = studioEngine.getTrack(trackId);
          if (t) studioEngine.setTrackSolo(trackId, !t.solo);
          break;
        }
        case "toggle-freeze": {
          try {
            studioEngine.setTrackFrozen(trackId, !studioEngine.getTrackFrozen(trackId));
            exportMenuOpen = false;
          } catch (error) {
            setStatus(error instanceof Error ? error.message : String(error), "error");
          }
          renderStudioPanel();
          break;
        }
        case "clear-track": {
          if (!trackId) break;
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before editing regions.", "error");
            renderStudioPanel();
            break;
          }
          const t = studioEngine.getTrack(trackId);
          if (!t || (studioEngine.regions.regions(trackId).length === 0 && t.events.length === 0)) {
            setStatus("Track is already empty.", "info");
            renderStudioPanel();
            break;
          }
          pendingClearTrackId = trackId;
          exportMenuOpen = false;
          renderStudioPanel();
          container.querySelector<HTMLElement>("#st-clear-cancel-btn")?.focus();
          break;
        }
        case "cancel-clear-track": {
          const restoreId = pendingClearTrackId;
          pendingClearTrackId = null;
          renderStudioPanel();
          if (restoreId) {
            container.querySelector<HTMLElement>(`button[data-st-action="clear-track"][data-track-id="${restoreId}"]`)?.focus();
          }
          break;
        }
        case "confirm-clear-track": {
          const targetId = trackId || pendingClearTrackId || "";
          pendingClearTrackId = null;
          if (targetId) {
            try {
              studioEngine.clearTrackClip(targetId);
              setStatus("Cleared MIDI regions — use Undo to restore.", "info");
            } catch (error) {
              setStatus(error instanceof Error ? error.message : String(error), "error");
            }
          }
          renderStudioPanel();
          const undoBtn = container.querySelector<HTMLButtonElement>("#st-undo-btn");
          if (undoBtn && !undoBtn.disabled) undoBtn.focus();
          break;
        }
        case "undo":
          if (!studioEngine.regions.canUndo()) break;
          try {
            studioEngine.regions.undo();
          } catch (error) {
            setStatus(error instanceof Error ? error.message : String(error), "error");
          }
          renderStudioPanel();
          break;
        case "redo":
          if (!studioEngine.regions.canRedo()) break;
          try {
            studioEngine.regions.redo();
          } catch (error) {
            setStatus(error instanceof Error ? error.message : String(error), "error");
          }
          renderStudioPanel();
          break;
        case "arr-zoom-in":
          arrZoom = Math.min(4, Math.round((arrZoom + 0.5) * 100) / 100);
          renderStudioPanel();
          break;
        case "arr-zoom-out":
          arrZoom = Math.max(1, Math.round((arrZoom - 0.5) * 100) / 100);
          renderStudioPanel();
          break;
        case "arr-height-in":
        case "arr-height-out":
          trackRowHeight = Math.max(44, Math.min(92, trackRowHeight + (action === "arr-height-in" ? 8 : -8)));
          renderStudioPanel();
          break;
        case "arr-zoom-fit":
          arrZoom = 1;
          arrScrollLeft = 0;
          renderStudioPanel();
          break;
        case "mowj-arrange":
          dockExpanded = false;
          setStudioDockTab("piano-roll");
          break;
        case "mowj-edit-midi":
          dockExpanded = true;
          setStudioDockTab("piano-roll");
          break;
        case "dock-tab": {
          const tab = btn.getAttribute("data-st-dock-tab") as StudioDockTab | null;
          if (tab) setStudioDockTab(tab);
          break;
        }
        case "dock-expand":
          dockExpanded = !dockExpanded;
          if (dockExpanded) {
            dockCollapsed = false;
            dockPinnedOpen = true;
          }
          renderStudioPanel();
          break;
        case "dock-collapse":
          dockCollapsed = !dockCollapsed;
          if (dockCollapsed) {
            studioEngine.stopDrumPreview();
            dockExpanded = false;
            dockPinnedOpen = false;
          } else {
            dockPinnedOpen = true;
          }
          renderStudioPanel();
          break;
        case "inst-page": {
          const pg = btn.getAttribute("data-st-page") || "all";
          instPageFilter = pg;
          renderStudioPanel();
          break;
        }
        case "inst-preset-prev":
        case "inst-preset-next": {
          const ft = resolveInstrumentTrack(btn);
          const m = getStudioMachineDef(ft.machineId);
          const orderedIds = [
            ...(m.kind === "drums" && m.kits ? m.kits.map((k) => `kit:${k.id}`) : []),
            ...m.presets.map((p) => p.id)
          ];
          if (orderedIds.length === 0) break;
          const idx = orderedIds.indexOf(ft.presetId);
          const dir = action === "inst-preset-next" ? 1 : -1;
          const nextIdx = ((idx < 0 ? 0 : idx) + dir + orderedIds.length) % orderedIds.length;
          studioEngine.prepareAudioSync();
          studioEngine.setTrackMachinePreset(ft.id, m.id, orderedIds[nextIdx]);
          break;
        }
        case "browser-machine": {
          browserMachineId = btn.getAttribute("data-st-machine") || "all";
          browserCategory = "All";
          renderStudioPanel();
          break;
        }
        case "browser-toggle-favs": {
          browserFavsOnly = !browserFavsOnly;
          renderStudioPanel();
          break;
        }
        case "browser-star": {
          const mid = btn.getAttribute("data-st-machine") || "sy1";
          const pid = btn.getAttribute("data-st-preset") || "init";
          const k = favKey(mid, pid);
          if (studioFavs.has(k)) studioFavs.delete(k);
          else studioFavs.add(k);
          saveStudioFavs();
          renderStudioPanel();
          break;
        }
        case "browser-pick-preset": {
          const mid = btn.getAttribute("data-st-machine") || "sy1";
          const pid = btn.getAttribute("data-st-preset") || "init";
          const ft = studioEngine.getFocusedTrack();
          studioEngine.prepareAudioSync();
          studioEngine.setTrackMachinePreset(ft.id, mid, pid);
          instPageFilter = "all";
          // Gentle preview hit/note if not hold/arp
          if (ft.isDrumTrack()) {
            ft.noteOn(DRUM_NOTES.kick, 0.88);
          } else if (ft.patch.hold !== "on" && ft.patch.arpOn !== "on") {
            ft.auditionNote(60, 0.78, 320);
          }
          break;
        }
        case "track-seq-toggle":
          toggleTrackSequencer(resolveInstrumentTrack(btn));renderStudioPanel();break;
        case "track-seq-options":
          toggleTrackSequencerOptions(resolveInstrumentTrack(btn));renderStudioPanel();break;
        case "track-drum-download":
          exportInstrumentPattern();break;
        case "track-drum-preview": {
          const track = resolveInstrumentTrack(btn);
          try {
            if (studioEngine.isDrumPreviewEnabled(track.id)) studioEngine.stopDrumPreview();
            else studioEngine.startDrumPreview(track.id);
          } catch (error) { setStatus(error instanceof Error ? error.message : String(error), "error"); }
          renderStudioPanel(); break;
        }
        case "track-drum-live": {
          const ft = resolveInstrumentTrack(btn);
          try {
            const enabled = !studioEngine.isLiveDrumEnabled(ft.id);
            studioEngine.setLiveDrumEnabled(ft.id,enabled);
            setStatus(enabled ? (studioEngine.isNativeSession()?"Live pattern ready · use Play; insert as MIDI before recording this track":"Live pattern ready · use Play or Record") : "Live pattern off", "ok");
          } catch(error) { setStatus(error instanceof Error ? error.message : String(error),"error"); }
          renderStudioPanel(); break;
        }
        case "track-drum-pattern":
        case "track-drum-len":
        case "track-drum-edit":
        case "track-drum-clear":
        case "track-drum-step":
        case "track-drum-insert": {
          const ft = resolveInstrumentTrack(btn);
          if (!ft.isDrumTrack()) break;
          if(action==="track-drum-insert"&&e.shiftKey){exportInstrumentPattern();break;}
          if (action === "track-drum-insert" && studioEngine.getTransportSnapshot().recording) { setStatus("Stop recording before inserting a MIDI region.","error"); renderStudioPanel(); break; }
          const bank = ft.getTrackDrumBank(), pat = bank.patterns[bank.selected];
          if (action === "track-drum-edit") {
            setTrackDrumEdit(ft, STEP_EDITS[(STEP_EDITS.indexOf(getTrackDrumEdit(ft))+1)%STEP_EDITS.length]);
          } else if (action === "track-drum-insert") {
            try {
              const tick = studioEngine.insertDrumPattern(ft.id);
              const bar = Math.floor(tick / STUDIO_TICKS_PER_BAR) + 1;
              setStatus(`Pattern inserted as MIDI · bar ${bar}`, "ok");
              if (instrumentFocusMode) exitInstrumentFocusMode(true);
            } catch (error) { setStatus(error instanceof Error ? error.message : String(error), "error"); }
          } else {
            if (action === "track-drum-pattern") {
              const i = Number(btn.dataset.index); if (!Number.isInteger(i)||i<0||i>7) break; bank.selected=i;
            } else if (action === "track-drum-len") pat.len=btn.dataset.len==="12"?12:16;
            else if (action === "track-drum-clear") bank.patterns[bank.selected]=emptyPattern(pat.len);
            else {
              const lane=btn.dataset.gridVoice as DrumVoice | undefined;
              const voice=ft.machineId==="bushehr"&&lane&&DRUM_NOTES[lane]!==undefined?lane:getStudioSelectedDrumVoice(ft.id);
              if(!editTrackDrumStep(pat,voice,Number(btn.dataset.index),getTrackDrumEdit(ft))) break;
              if(lane&&voice===lane) setStudioSelectedDrumVoice(ft.id,voice);
            }
            ft.setTrackDrumBank(bank);
          }
          renderStudioPanel(); break;
        }
        case "drum-select-voice": {
          const dv = btn.getAttribute("data-st-drum-voice") as DrumVoice | null;
          const ft = resolveInstrumentTrack(btn);
          if (dv && DRUM_NOTES[dv] !== undefined) {
            setStudioSelectedDrumVoice(ft.id, dv);
            renderStudioPanel();
          }
          break;
        }
        case "drum-audition": {
          const dv = btn.getAttribute("data-st-drum-voice") as DrumVoice | null;
          const ft = resolveInstrumentTrack(btn);
          if (dv && DRUM_NOTES[dv] !== undefined) {
            const prevVoice = getStudioSelectedDrumVoice(ft.id);
            setStudioSelectedDrumVoice(ft.id, dv);
            studioEngine.prepareAudioSync();
            if (ft.id === studioEngine.getFocusedTrack().id) {
              studioEngine.liveNoteOn(DRUM_NOTES[dv], 0.9);
              studioEngine.liveNoteOff(DRUM_NOTES[dv]);
            } else {
              ft.noteOn(DRUM_NOTES[dv], 0.9);
            }
            if (prevVoice !== dv) renderStudioPanel();
          }
          break;
        }
        case "drum-pick-kit": {
          const kid = btn.getAttribute("data-st-kit") || "";
          const ft = resolveInstrumentTrack(btn);
          if (kid) {
            studioEngine.prepareAudioSync();
            studioEngine.setTrackMachinePreset(ft.id, ft.machineId, `kit:${kid}`);
            ft.noteOn(DRUM_NOTES.kick, 0.88);
          }
          break;
        }
        case "param-choice": {
          const param = btn.getAttribute("data-st-param");
          const val = btn.getAttribute("data-st-value");
          if (param && val !== null) {
            studioEngine.prepareAudioSync();
            resolveInstrumentTrack(btn).setParam(param, val);
          }
          break;
        }
        case "param-toggle": {
          const param = btn.getAttribute("data-st-param");
          const on = btn.getAttribute("data-st-on") || "on";
          const off = btn.getAttribute("data-st-off") || "off";
          if (param) {
            studioEngine.prepareAudioSync();
            const ft = resolveInstrumentTrack(btn);
            ft.setParam(param, String(ft.patch[param]) === on ? off : on);
          }
          break;
        }
        case "save-project": {
          void saveStudioProjectNow();
          break;
        }
        case "toggle-open-drawer": {
          exportMenuOpen = false;
          openDrawerVisible = !openDrawerVisible;
          if (openDrawerVisible) {
            void refreshOpenDrawerData().then(() => renderStudioPanel());
          } else {
            renderStudioPanel();
          }
          break;
        }
        case "new-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before creating a new project.", "error");
            renderStudioPanel();
            break;
          }
          const openNewModal = () => {
            pendingProjectNameModal = { kind: "new", initialName: `Session ${savedProjectsCache.length + 1}` };
            renderStudioPanel();
            const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
            inp?.focus();
            inp?.select();
          };
          if (projectDirty) {
            pendingUnsavedAction = { label: "creating a new project", run: openNewModal };
            renderStudioPanel();
            container.querySelector<HTMLElement>("#st-unsaved-save-btn")?.focus();
          } else {
            openNewModal();
          }
          break;
        }
        case "duplicate-current-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before duplicating the project.", "error");
            renderStudioPanel();
            break;
          }
          pendingProjectNameModal = {
            kind: "duplicate-current",
            initialName: `${studioEngine.getProjectName()} Copy`
          };
          renderStudioPanel();
          const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
          inp?.focus();
          inp?.select();
          break;
        }
        case "rename-current-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before renaming the project.", "error");
            renderStudioPanel();
            break;
          }
          pendingProjectNameModal = {
            kind: "rename-current",
            initialName: studioEngine.getProjectName()
          };
          renderStudioPanel();
          const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
          inp?.focus();
          inp?.select();
          break;
        }
        case "duplicate-saved-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before duplicating a project.", "error");
            renderStudioPanel();
            break;
          }
          const pid = btn.getAttribute("data-project-id") || "";
          const meta = savedProjectsCache.find((p) => p.id === pid);
          if (!pid || !meta) break;
          pendingProjectNameModal = {
            kind: "duplicate-saved",
            projectId: pid,
            initialName: `${meta.name} Copy`
          };
          renderStudioPanel();
          const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
          inp?.focus();
          inp?.select();
          break;
        }
        case "rename-saved-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before renaming a project.", "error");
            renderStudioPanel();
            break;
          }
          const pid = btn.getAttribute("data-project-id") || "";
          const meta = savedProjectsCache.find((p) => p.id === pid);
          if (!pid || !meta) break;
          pendingProjectNameModal = {
            kind: "rename-saved",
            projectId: pid,
            initialName: meta.name
          };
          renderStudioPanel();
          const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
          inp?.focus();
          inp?.select();
          break;
        }
        case "cancel-project-name-modal": {
          pendingProjectNameModal = null;
          renderStudioPanel();
          break;
        }
        case "confirm-project-name-modal": {
          const modal = pendingProjectNameModal;
          if (!modal) break;
          const inp = container.querySelector<HTMLInputElement>("#st-project-name-modal-input");
          const nextName = sanitizeProjectName(inp ? inp.value : modal.initialName);
          pendingProjectNameModal = null;
          if (modal.kind === "new") {
            void (async () => {
              if(!beginProjectTransition("Creating project…"))return;
              try {
                await studioEngine.createNewProject({ name: nextName });
                instrumentFocusMode = false;
                preInstFocusState = null;
                pendingClearTrackId = null;
                dockCollapsed = true;
                dockPinnedOpen = false;
                dockExpanded = false;
                const saved=await studioStorage.saveAutosave(studioEngine.exportProject());
                if(saved.ok===false){projectDirty=true;saveState="error";throw Error(saved.message);}
                preserveFailedRecovery=false;
                syncCleanContentBaseline();
                openDrawerVisible = false;
                setStatus(`Created "${nextName}"`, "ok");
              } catch (err) {
                setStatus(err instanceof Error ? err.message : "Failed to create project.", "error");
              } finally {
                endProjectTransition();
                await refreshOpenDrawerData();
                renderStudioPanel();
              }
            })();
          } else if (modal.kind === "duplicate-current") {
            void (async () => {
              try {
                suppressNextAutosave = true;
                suppressDirtyTracking = true;
                studioEngine.duplicateCurrentProject(nextName);
                const saved = await saveStudioProjectNow();
                if (saved && !projectDirty) {
                  setStatus(`Saved independent copy "${nextName}"`, "ok");
                }
              } catch (err) {
                setStatus(err instanceof Error ? err.message : "Failed to duplicate project.", "error");
              } finally {
                suppressNextAutosave = false;
                suppressDirtyTracking = false;
                await refreshOpenDrawerData();
                renderStudioPanel();
              }
            })();
          } else if (modal.kind === "rename-current") {
            void (async () => {
              const generation = studioEngine.projectSession.getGeneration();
              studioEngine.setProjectName(nextName);
              const curId = studioEngine.getProjectId();
              const existing = await studioStorage.loadProject(curId);
              if (existing.ok && existing.data) {
                await studioStorage.renameProject(curId, nextName);
              }
              if (generation !== studioEngine.projectSession.getGeneration() || curId !== studioEngine.getProjectId()) return;
              void flushAutosave();
              setStatus(`Renamed to "${nextName}"`, "ok");
              await refreshOpenDrawerData();
              renderStudioPanel();
            })();
          } else if (modal.kind === "rename-saved" && modal.projectId) {
            const targetId = modal.projectId;
            const generation = studioEngine.projectSession.getGeneration();
            void studioStorage.renameProject(targetId, nextName).then(async (res) => {
              if (res.ok === false) {
                setStatus(res.message, "error");
              } else {
                if (generation === studioEngine.projectSession.getGeneration() && studioEngine.getProjectId() === targetId) {
                  suppressDirtyTracking = true;
                  studioEngine.setProjectName(nextName);
                  if (!projectDirty) syncCleanContentBaseline();
                  suppressDirtyTracking = false;
                }
                if (generation === studioEngine.projectSession.getGeneration()) setStatus(`Renamed project to "${nextName}"`, "ok");
              }
              await refreshOpenDrawerData();
              renderStudioPanel();
            });
          } else if (modal.kind === "duplicate-saved" && modal.projectId) {
            const targetId = modal.projectId;
            void studioStorage.duplicateProject(targetId, nextName).then(async (res) => {
              if (res.ok === false) setStatus(res.message, "error");
              else setStatus(`Duplicated as "${res.data.name}"`, "ok");
              await refreshOpenDrawerData();
              renderStudioPanel();
            });
          }
          break;
        }
        case "cancel-unsaved-action": {
          pendingUnsavedAction = null;
          renderStudioPanel();
          break;
        }
        case "discard-unsaved-action": {
          const next = pendingUnsavedAction;
          pendingUnsavedAction = null;
          renderStudioPanel();
          if (next) void next.run();
          break;
        }
        case "save-and-continue-action": {
          const next = pendingUnsavedAction;
          pendingUnsavedAction = null;
          const current = studioEngine.projectSession.capture();
          void saveStudioProjectNow().then(async (ok) => {
            if (!ok || !current() || projectDirty || isStudioProjectTransitionPending()) return;
            if (next) await next.run();
          });
          break;
        }
        case "open-saved-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before opening another project.", "error");
            renderStudioPanel();
            break;
          }
          const pid = btn.getAttribute("data-project-id") || "";
          if (!pid) break;
          const performOpen = async () => {
            if(!beginProjectTransition("Opening saved project…"))return;
            try{
            const res = await studioStorage.loadProject(pid);
            if (res.ok === false) {
              setStatus(res.message, "error");
              renderStudioPanel();
              return;
            }
            if (!res.data) {
              setStatus("Saved project not found", "error");
              renderStudioPanel();
              return;
            }
              await studioEngine.loadProject(res.data);
              instrumentFocusMode = false;
              preInstFocusState = null;
              pendingClearTrackId = null;
              dockCollapsed = true;
              dockPinnedOpen = false;
              dockExpanded = false;
              const saved=await studioStorage.saveAutosave(studioEngine.exportProject());
              if(saved.ok===false){projectDirty=true;saveState="error";throw Error(saved.message);}
              preserveFailedRecovery=false;
              syncCleanContentBaseline();
              openDrawerVisible = false;
              setStatus(`Opened "${res.data.name}"`, "ok");
            } catch (err) {
              setStatus(err instanceof Error ? err.message : "Failed to open project", "error");
            } finally {endProjectTransition();}
          };
          if (projectDirty) {
            pendingUnsavedAction = { label: "opening another project", run: performOpen };
            renderStudioPanel();
            container.querySelector<HTMLElement>("#st-unsaved-save-btn")?.focus();
          } else {
            void performOpen();
          }
          break;
        }
        case "delete-saved-project": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before deleting a project.", "error");
            renderStudioPanel();
            break;
          }
          const pid = btn.getAttribute("data-project-id") || "";
          if (!pid) break;
          const meta = savedProjectsCache.find((p) => p.id === pid);
          pendingDeleteProject = { id: pid, name: meta?.name || "this project" };
          renderStudioPanel();
          container.querySelector<HTMLElement>("#st-delete-project-cancel-btn")?.focus();
          break;
        }
        case "cancel-delete-project": {
          pendingDeleteProject = null;
          renderStudioPanel();
          break;
        }
        case "confirm-delete-project": {
          const target = pendingDeleteProject;
          const pid = btn.getAttribute("data-project-id") || target?.id || "";
          const deletedName = target?.name || "project";
          pendingDeleteProject = null;
          if (!pid) {
            renderStudioPanel();
            break;
          }
          void studioStorage.deleteProject(pid).then(async (res) => {
            if (res.ok === false) setStatus(res.message, "error");
            else setStatus(`Deleted "${deletedName}"`, "info");
            await refreshOpenDrawerData();
            renderStudioPanel();
          });
          break;
        }
        case "export-corrupted-autosave": {
          void studioStorage.exportCorruptedAutosave().then(res => {
            if (res.ok) downloadBlob(res.data, "mowj-corrupted-autosave.json");
            else { setStatus(res.message, "error"); renderStudioPanel(); }
          });
          break;
        }
        case "discard-corrupted-autosave": {
          if (!window.confirm("Permanently discard corrupted recovery data? Export it first if you need a copy.")) break;
          if (!beginProjectTransition("Discarding corrupted autosave…")) break;
          void studioStorage.discardCorruptedAutosave().then(async res => {
            if (res.ok) preserveFailedRecovery = false;
            await refreshOpenDrawerData();
            setStatus(res.ok ? "Corrupted autosave discarded" : res.message, res.ok ? "ok" : "error");
          }).finally(endProjectTransition);
          break;
        }
        case "restore-autosave": {
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before recovering autosave.", "error");
            renderStudioPanel();
            break;
          }
          const performRestore = async () => {
            if(!beginProjectTransition("Recovering saved project…"))return;
            try{
            await inFlightAutosave;
            const res = await studioStorage.loadAutosave();
            if (res.ok === false || !res.data) {
              setStatus(res.ok === true ? "No autosave available" : res.message, "error");
              renderStudioPanel();
              return;
            }
              await studioEngine.loadProject(res.data.project);
              instrumentFocusMode = false;
              preInstFocusState = null;
              pendingClearTrackId = null;
              dockCollapsed = true;
              dockPinnedOpen = false;
              dockExpanded = false;
              syncCleanContentBaseline();
              openDrawerVisible = false;
              preserveFailedRecovery=false;
              setStatus(`Recovered "${res.data.project.name}"`, "ok");
            } catch (err) {
              setStatus(err instanceof Error ? err.message : "Recovery failed", "error");
            } finally {endProjectTransition();}
          };
          if (projectDirty) {
            pendingUnsavedAction = { label: "recovering autosave", run: performRestore };
            renderStudioPanel();
            container.querySelector<HTMLElement>("#st-unsaved-save-btn")?.focus();
          } else {
            void performRestore();
          }
          break;
        }
        case "export-project": {
          exportMenuOpen = false;
          const proj = studioEngine.exportProject();
          downloadBlob(studioEngine.exportProjectBlob(), projectFilename(proj));
          setStatus(`Exported ${projectFilename(proj)}`, "ok");
          renderStudioPanel();
          break;
        }
        case "trigger-import-project": {
          exportMenuOpen = false;
          if (studioEngine.getTransportSnapshot().recording) {
            setStatus("Stop recording before importing a project.", "error");
            renderStudioPanel();
            break;
          }
          // Select first, then validate and ask about unsaved edits. Selecting
          // a file alone never changes the current project.
          importFile.value="";
          importFile.click();
          renderStudioPanel();
          break;
        }
        case "export-midi": {
          exportMenuOpen = false;
          const blob = studioEngine.exportMidiBlob();
          const bpm = Math.round(studioEngine.getBpm());
          downloadBlob(blob, `sy1-studio-${bpm}bpm.mid`);
          setStatus("Exported SMF-1 MIDI", "ok");
          renderStudioPanel();
          break;
        }
        case "export-shared-wav":
        case "export-wav": {
          exportMenuOpen = false;
          if (exporting || exportingStems) break;
          if(studioEngine.isNativeSession()){
            const state=studioEngine.getTransportSnapshot();
            if(state.playing||state.recording){setStatus("Stop Studio before offline export","error");renderStudioPanel();break;}
            try{
              exporting=true;const plugin=(window as any).__SY1_PLUGIN__;
              if(!plugin?.send("nativeStudioOfflineExport",{project:studioEngine.exportNativePlayback(),stems:false}))throw Error("Native offline export bridge unavailable");
              setStatus("Rendering native 24-bit mix…","info");
            }catch(e){exporting=false;setStatus(String(e),"error");}
            renderStudioPanel();break;
          }
          exporting = true;
          setStatus("Rendering 24-bit mix…", "info");
          renderStudioPanel();
          (action==="export-shared-wav"||studioEngine.hasDeviceAutomation()&&studioEngine.isDeviceAutomationEnabled()?studioEngine.bounceSharedArrangementWav():studioEngine.bounceArrangementWav())
            .then((take) => {
              downloadBlob(take.wav, `sy1-studio-${Math.round(take.bpm)}bpm-24bit.wav`);
              setStatus(`Mix WAV ${take.durationSec.toFixed(1)}s · 24-bit · ${take.sampleRate}Hz`, "ok");
            })
            .catch((err) => {
              setStatus(err instanceof Error ? err.message : "WAV bounce failed", "error");
            })
            .finally(() => {
              exporting = false;
              renderStudioPanel();
            });
          break;
        }
        case "export-stems": {
          exportMenuOpen = false;
          if (exporting || exportingStems) break;
          if(studioEngine.isNativeSession()){
            const state=studioEngine.getTransportSnapshot();
            if(state.playing||state.recording){setStatus("Stop Studio before offline export","error");renderStudioPanel();break;}
            try{
              exportingStems=true;const plugin=(window as any).__SY1_PLUGIN__;
              if(!plugin?.send("nativeStudioOfflineExport",{project:studioEngine.exportNativePlayback(),stems:true}))throw Error("Native offline export bridge unavailable");
              setStatus("Rendering native 24-bit stems…","info");
            }catch(e){exportingStems=false;setStatus(String(e),"error");}
            renderStudioPanel();break;
          }
          exportingStems = true;
          setStatus("Rendering stems…", "info");
          renderStudioPanel();
          studioEngine
            .bounceTrackStemsWav({
              onProgress: (done, total, trackName) => {
                if (done < total) {
                  setStatus(`Stem ${done + 1}/${total}: ${trackName}…`, "info");
                  renderStudioPanel();
                }
              }
            })
            .then((stems) => {
              stems.forEach((st, idx) => {
                setTimeout(() => downloadBlob(st.wav, st.filename), idx * 180);
              });
              const first = stems[0];
              setStatus(`Exported ${stems.length} stems · 24-bit · ${first.sampleRate}Hz`, "ok");
            })
            .catch((err) => {
              setStatus(err instanceof Error ? err.message : "Stem export failed", "error");
            })
            .finally(() => {
              exportingStems = false;
              renderStudioPanel();
            });
          break;
        }
        case "export-live": {
          exportMenuOpen = false;
          if(studioEngine.isNativeSession()){
            const live=studioEngine.getNativeLiveTake();
            if(live){
              const plugin=(window as any).__SY1_PLUGIN__;
              if(!plugin?.send("revealStudioLiveWav",[live.take]))setStatus("Native WAV reveal unavailable","error");
            }
          }else{
            const live=studioEngine.getLastLiveTake();
            if(live){downloadBlob(live.wav,`sy1-studio-live-${Math.round(live.bpm)}bpm-24bit.wav`);setStatus(`Live WAV ${live.durationSec.toFixed(1)}s · 24-bit`,"ok");}
          }
          renderStudioPanel();
          break;
        }
        default:
          break;
      }
      }catch(error){
        setStatus(error instanceof Error?error.message:String(error),"error");
        renderStudioPanel();
      }
      return;
    }

    // Clicking anywhere in a track header (outside native selects/inputs/buttons) focuses that track
    if (!target.closest("select, input, button")) {
      const trackRow = target.closest<HTMLElement>(".st-track[data-track-id]");
      if (trackRow && target.closest(".st-track-ctl")) {
        const tid = trackRow.getAttribute("data-track-id");
        if (tid) focusTrackSelection(tid);
        return;
      }
      const mixStrip = target.closest<HTMLElement>(".st-mix-strip[data-mix-track]");
      if (mixStrip) {
        const tid = mixStrip.getAttribute("data-mix-track");
        if (tid) focusTrackSelection(tid);
        return;
      }
    }

    // Clicking a timeline lane focuses that track and seeks
    const lane = target.closest<HTMLElement>("[data-st-lane]");
    if (lane) {
      const tid = lane.getAttribute("data-track-id");
      if (tid) focusTrackSelection(tid);
      seekFromPointer(lane, e.clientX);
      return;
    }

    const ruler = target.closest<HTMLElement>("[data-st-ruler]");
    if (ruler && !target.closest("[data-st-loop-handle]")) {
      seekFromPointer(ruler, e.clientX);
    }
  });

  // ---- Selects & inputs ----
  eventRoot.addEventListener("change", (e) => {
    if(!projectTarget(e.target))return;
    const el = e.target as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return;

    const bh=readBushehrLevel(el);if(bh){resolveInstrumentTrack(el).setParam(bh.key,bh.value);draggingKnobParam=null;draggingKnobTrackId=null;scheduleAutosave();renderStudioPanel();return;}
    if (el.closest(".oriental-pop")) {
      const ft = studioOrientalTrack();
      if (!ft) return;
      if (el.classList.contains("or-cent-input")) {
        const degree = Number(el.dataset.deg), value = Number(el.value);
        if (Number.isInteger(degree) && degree >= 0 && degree < 12 && Number.isFinite(value)) {
          const offsets = ft.getTrackCustomTuning(); offsets[degree] = value; ft.setTrackCustomTuning(offsets);
        }
        renderStudioPanel();
      } else if (el.id === "st-scl-file-input") {
        const file = (el as HTMLInputElement).files?.[0];
        if (!file) return;
        const session = orientalSession;
        file.text().then(text => {
          if (session !== orientalSession || studioOrientalTrack() !== ft) return;
          const res = parseScalaScl(text);
          if (res.ok === true) { ft.setTrackCustomTuning(res.offsets); orientalStatus = `Loaded: ${res.description || file.name}`; orientalError = false; }
          else { orientalStatus = res.error; orientalError = true; }
          renderStudioPanel();
        }).catch(() => {
          if (session !== orientalSession || studioOrientalTrack() !== ft) return;
          orientalStatus = "Could not read tuning file."; orientalError = true; renderStudioPanel();
        });
      }
      return;
    }

    if (el.id === "st-latency-mode") {
      try {setBrowserLatencyPreference(el.value);setStatus("Latency preference saved · applies on reload","ok");}
      catch {setStatus("Could not save latency preference","error");}
      renderStudioPanel();return;
    }
    if (el.id === "st-master-trim") {
      studioEngine.setMasterTrimDb(Number(el.value));
      return;
    }
    if (el.id === "st-click-volume") {
      studioEngine.setRecordingSettings({clickVolume:Number(el.value)});
      return;
    }

    if (el.id === "st-browser-category") {
      browserCategory = el.value;
      renderStudioPanel();
      container.querySelector<HTMLSelectElement>("#st-browser-category")?.focus();
      return;
    }

    if (el.id === "st-project-name") {
      studioEngine.setProjectName(el.value);
      return;
    }
     if (el.id === "st-bpm-input") {
      const bpm = Number(el.value);
      if (Number.isFinite(bpm) && el.value.trim()) studioEngine.setBpm(bpm);
      renderStudioPanel();
      return;
    }
    if (el.id === "st-bars-custom") {
      studioEngine.setBars(Number(el.value));
      return;
    }
    if(el.id==="st-arr-automation"&&(el.value==="off"||studioEngine.getAutomationParamDefs(studioEngine.getFocusedTrack().id).some(def=>def.id===el.value))){
      arrAutomation=el.value as typeof arrAutomation;
      renderStudioPanel();return;
    }
    if (el.id === "st-arr-snap" || el.id === "mw-arr-snap") {
      studioEngine.regions.grid = Math.max(0, Number(el.value) || 0);
      renderStudioPanel();
      return;
    }
    if (el.id === "st-arr-zoom") {
      arrZoom = Math.max(1, Math.min(4, Number(el.value) || 1));
      renderStudioPanel();
      return;
    }
    const instSelectParam = el.getAttribute("data-st-param-select");
    if (instSelectParam) {
      studioEngine.prepareAudioSync();
      resolveInstrumentTrack(el).setParam(instSelectParam, el.value);
      return;
    }
    const rangeType = el.getAttribute("data-st-range");
    if (rangeType) {
      if (draggingRange) {
        draggingRange = null;
        if (pendingAutosaveAfterDrag) {
          pendingAutosaveAfterDrag = false;
          scheduleAutosave();
        }
        renderStudioPanel();
      }
      return;
    }
    const selType = el.getAttribute("data-st-select");
    const trackId = el.getAttribute("data-track-id") || "";
    if (selType === "focus-track" && el.value) {
      focusTrackSelection(el.value);
      renderStudioPanel();
      return;
    }
    if (selType === "machine" && trackId) {
      focusTrackSelection(trackId);
      instPageFilter = "all";
      studioEngine.prepareAudioSync();
      studioEngine.setTrackMachine(trackId, el.value);
      return;
    }
    if (selType === "preset" && trackId) {
      focusTrackSelection(trackId);
      studioEngine.prepareAudioSync();
      if (el.value !== "custom") {
        const t = studioEngine.getTrack(trackId);
        if (t) studioEngine.setTrackMachinePreset(trackId, t.machineId, el.value);
      }
      return;
    }
    if (selType === "channel" && trackId) {
      studioEngine.setTrackMidiChannel(trackId, Number(el.value));
    }
  });

  // ---- Live inputs (volume, pan, master volume, zoom, search, project name) ----
  eventRoot.addEventListener("input", (e) => {
    if(!projectTarget(e.target))return;
    const el = e.target as HTMLInputElement | null;
    if (!el) return;
    const bh=readBushehrLevel(el);if(bh){const track=resolveInstrumentTrack(el);draggingKnobParam=bh.key;draggingKnobTrackId=track.id;track.setParam(bh.key,bh.value);syncBushehrLevel(eventRoot,bh.key,bh.value);return;}
    if (el.id === "st-project-name") {
      studioEngine.setProjectName(el.value);
      return;
    }
    if (el.id === "st-browser-search") {
      browserSearch = el.value;
      renderStudioPanel();
      return;
    }
    if (el.id === "st-arr-zoom") {
      arrZoom = Math.max(1, Math.min(4, Number(el.value) || 1));
      renderStudioPanel();
      return;
    }
    if (el.getAttribute("data-st-master-vol")) {
      const v = Number(el.value);
      setMasterVolume(v);
      const dbEl = document.getElementById("st-master-db");
      if (dbEl instanceof HTMLInputElement) dbEl.value = fmtDb(v * v);
      else if (dbEl) dbEl.textContent = fmtDb(v * v);
      container.querySelectorAll<HTMLInputElement>("[data-st-master-vol]").forEach(input => { if (input !== el) input.value = String(v); });
      return;
    }
    const rangeType = el.getAttribute("data-st-range");
    const trackId = el.getAttribute("data-track-id") || "";
    if (!rangeType || !trackId) return;
    draggingRange = { trackId, type: rangeType };
    if (rangeType === "volume") studioEngine.setTrackVolume(trackId, Number(el.value));
    else if (rangeType === "pan") studioEngine.setTrackPan(trackId, Number(el.value));
    updateTrackRangeLabelsDOM(trackId);
  });

  // ---- Pointer interactions: Dock resizer, Loop handles, Ruler scrub, Embedded Original Synth Knobs ----
  let knobDrag: {
    trackId: string;
    key: string;
    startY: number;
    startX: number;
    startN: number;
    pointerId: number;
    el: HTMLElement;
  } | null = null;
  let rulerDrag: {
    el: HTMLElement;
    pointerId: number;
  } | null = null;
  let loopDrag: {
    edge: "start" | "end";
    rulerEl: HTMLElement;
    pointerId: number;
  } | null = null;
  let dockResizeDrag: {
    startY: number;
    startHeight: number;
    pointerId: number;
    dawEl: HTMLElement;
  } | null = null;

  let vecPadDrag: {
    trackId: string;
    svg: SVGSVGElement;
    pointerId: number;
  } | null = null;

  const resolveInstrumentTrack = (el: HTMLElement | SVGElement | null): SY1TrackEngine => {
    const synthRoot = el?.closest<HTMLElement>(".synth-panel[data-track-id]");
    const tid = synthRoot?.getAttribute("data-track-id") || el?.getAttribute("data-track-id") || "";
    return (tid ? studioEngine.getTrack(tid) : undefined) || studioEngine.getFocusedTrack();
  };

  const focusTrackSelection = (targetTrackId: string): void => {
    if (!targetTrackId || !studioEngine.getTrack(targetTrackId)) return;
    const prevId = studioEngine.getFocusedTrack().id;
    if (prevId !== targetTrackId) {
      instPageFilter = "all";
      if (studioEngine.regions.selection().length > 0) {
        const curRegion = studioEngine.regions.current(targetTrackId);
        if (!curRegion) studioEngine.regions.clearSelection();
      }
      if (knobDrag) {
        knobDrag.el.classList.remove("is-dragging");
        knobDrag = null;
      }
      if (vecPadDrag) {
        vecPadDrag = null;
      }
      draggingKnobParam = null;
      draggingKnobTrackId = null;
    }
    studioEngine.setFocusedTrack(targetTrackId);
    // Keep Piano Roll minimized when switching to a track that has no regions and no active selection
    if (
      activeDockTab === "piano-roll" &&
      !dockCollapsed &&
      studioEngine.regions.selection().length === 0 &&
      studioEngine.regions.regions(targetTrackId).length === 0
    ) {
      dockCollapsed = true;
      dockPinnedOpen = false;
      dockExpanded = false;
    }
    // GarageBand workflow: selecting a track arms it cleanly when not recording (unless multi-channel MIDI routing is active)
    if (!studioEngine.getTransportSnapshot().recording) {
      const allTracks = studioEngine.getTracks();
      const hasExplicitChannels = allTracks.some((t) => t.midiChannel > 0);
      if (!hasExplicitChannels) {
        for (const t of allTracks) {
          if (t.armed !== (t.id === targetTrackId)) {
            studioEngine.setTrackArmed(t.id, t.id === targetTrackId);
          }
        }
      }
    }
  };

  const updateVectorFromPointer = (trackId: string, svg: SVGSVGElement, clientX: number, clientY: number) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ux = ((clientX - rect.left) / rect.width) * 200;
    const uy = ((clientY - rect.top) / rect.height) * 200;
    const nx = Math.max(0, Math.min(1, (ux - 12) / 176));
    const ny = Math.max(0, Math.min(1, (uy - 12) / 176));
    const ft = studioEngine.getTrack(trackId);
    if (!ft) return;
    ft.setParam("vecX", nx);
    ft.setParam("vecY", ny);
    updateStudioVectorPadDOM(eventRoot, ft);
  };

  eventRoot.addEventListener("pointerdown", (e) => {
    if(!projectTarget(e.target))return;
    if (e.button === 2) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Nishapur embedded Vector XY pad drag
    const vecPad = target.closest<SVGSVGElement>("[data-st-vec-pad]");
    if (vecPad) {
      e.preventDefault();
      studioEngine.prepareAudioSync();
      const track = resolveInstrumentTrack(vecPad);
      draggingKnobParam = "vecX";
      draggingKnobTrackId = track.id;
      vecPadDrag = { trackId: track.id, svg: vecPad, pointerId: e.pointerId };
      try { vecPad.setPointerCapture(e.pointerId); } catch (err) {}
      updateVectorFromPointer(track.id, vecPad, e.clientX, e.clientY);
      return;
    }

    // Dock horizontal splitter drag
    const resizer = target.closest<HTMLElement>("#st-dock-resizer");
    if (resizer) {
      e.preventDefault();
      const dawEl = container.querySelector<HTMLElement>(".st-daw");
      if (!dawEl) return;
      dockCollapsed = false;
      dockExpanded = false;
      dockResizeDrag = {
        startY: e.clientY,
        startHeight: dockHeightPx,
        pointerId: e.pointerId,
        dawEl
      };
      resizer.classList.add("is-dragging");
      try { resizer.setPointerCapture(e.pointerId); } catch (err) {}
      return;
    }

    // Track/Mixer range drag guard
    const rangeEl = target.closest<HTMLInputElement>("[data-st-range]");
    if (rangeEl) {
      const rangeType = rangeEl.getAttribute("data-st-range") || "";
      const trackId = rangeEl.getAttribute("data-track-id") || "";
      if (rangeType && trackId) {
        studioEngine.prepareAudioSync();
        draggingRange = { trackId, type: rangeType };
      }
      return;
    }

    // Draggable Loop Start/End handle on ruler
    const loopHandle = target.closest<HTMLElement>("[data-st-loop-handle]");
    if (loopHandle) {
      e.preventDefault();
      e.stopPropagation();
      const rulerEl = loopHandle.closest<HTMLElement>("[data-st-ruler]");
      if (!rulerEl) return;
      const edge = loopHandle.getAttribute("data-st-loop-handle") === "start" ? "start" : "end";
      loopDrag = { edge, rulerEl, pointerId: e.pointerId };
      try { loopHandle.setPointerCapture(e.pointerId); } catch (err) {}
      return;
    }

    // Ruler scrub
    const ruler = target.closest<HTMLElement>("[data-st-ruler]");
    if (ruler) {
      e.preventDefault();
      studioEngine.prepareAudioSync();
      rulerDrag = { el: ruler, pointerId: e.pointerId };
      seekFromPointer(ruler, e.clientX);
      try { ruler.setPointerCapture(e.pointerId); } catch (err) {}
      return;
    }

    // Embedded original synthesizer .sk knob drag
    const knob = target.closest<HTMLElement>(".st-inst-knob");
    if (!knob || e.button!==0 || !e.isPrimary) return;
    const key = knob.getAttribute("data-st-param");
    if (!key) return;
    e.preventDefault();
    knob.focus({preventScroll:true});
    studioEngine.prepareAudioSync();
    const track = resolveInstrumentTrack(knob);
    draggingKnobParam = key;
    draggingKnobTrackId = track.id;
    knobDrag = {
      trackId: track.id,
      key,
      startY: e.clientY,
      startX: e.clientX,
      startN: synthNorm(key, Number(track.patch[key])),
      pointerId: e.pointerId,
      el: knob
    };
    knob.classList.add("is-dragging");
    try { knob.setPointerCapture(e.pointerId); } catch (err) {}
  });

  eventRoot.addEventListener("pointermove", (e) => {
    if (vecPadDrag && e.pointerId === vecPadDrag.pointerId) {
      e.preventDefault();
      updateVectorFromPointer(vecPadDrag.trackId, vecPadDrag.svg, e.clientX, e.clientY);
      return;
    }
    if (dockResizeDrag && e.pointerId === dockResizeDrag.pointerId) {
      e.preventDefault();
      const delta = dockResizeDrag.startY - e.clientY;
      dockHeightPx = Math.max(190, Math.min(dockHeightLimit(), Math.round(dockResizeDrag.startHeight + delta)));
      dockResizeDrag.dawEl.style.setProperty("--st-dock-h", `${dockHeightPx}px`);
      container.querySelector("#st-dock-resizer")?.setAttribute("aria-valuenow", String(dockHeightPx));
      return;
    }
    if (loopDrag && e.pointerId === loopDrag.pointerId) {
      e.preventDefault();
      const rect = loopDrag.rulerEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const tr = studioEngine.getTransportSnapshot();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const bar = Math.max(1, Math.min(tr.bars, Math.round(ratio * tr.bars) + (loopDrag.edge === "start" ? 1 : 0)));
      if (loopDrag.edge === "start") {
        studioEngine.setLoopRange(Math.min(bar, tr.loopEndBar), tr.loopEndBar);
      } else {
        studioEngine.setLoopRange(tr.loopStartBar, Math.max(tr.loopStartBar, bar));
      }
      return;
    }
    if (rulerDrag && e.pointerId === rulerDrag.pointerId) {
      e.preventDefault();
      seekFromPointer(rulerDrag.el, e.clientX);
      return;
    }
    if (!knobDrag || e.pointerId !== knobDrag.pointerId) return;
    if(!knobDrag.el.isConnected || !instrumentFocusMode || (e.pointerType==="mouse" && !(e.buttons&1))){endInteractiveDrags(e);return;}
    e.preventDefault();
    const dy = knobDrag.startY - e.clientY;
    const sens = e.shiftKey ? 1000 : 340;
    const nextVal = synthDenorm(knobDrag.key, knobDrag.startN + dy / sens);
    studioEngine.setTrackParam(knobDrag.trackId, knobDrag.key, nextVal);
  });

  const endInteractiveDrags = (e?: PointerEvent) => {
    if (vecPadDrag && (!e || e.pointerId === vecPadDrag.pointerId)) {
      vecPadDrag = null;
      draggingKnobParam = null;
      draggingKnobTrackId = null;
      if (pendingAutosaveAfterDrag) {
        pendingAutosaveAfterDrag = false;
        scheduleAutosave();
      }
      renderStudioPanel();
    }
    if (dockResizeDrag && (!e || e.pointerId === dockResizeDrag.pointerId)) {
      container.querySelector("#st-dock-resizer")?.classList.remove("is-dragging");
      dockResizeDrag = null;
    }
    if (loopDrag && (!e || e.pointerId === loopDrag.pointerId)) {
      loopDrag = null;
    }
    if (rulerDrag && (!e || e.pointerId === rulerDrag.pointerId)) {
      rulerDrag = null;
    }
    if (draggingRange) {
      draggingRange = null;
      if (pendingAutosaveAfterDrag) {
        pendingAutosaveAfterDrag = false;
        scheduleAutosave();
      }
      renderStudioPanel();
    }
    if (!knobDrag || (e && e.pointerId !== knobDrag.pointerId)) return;
    knobDrag.el.classList.remove("is-dragging");
    knobDrag = null;
    draggingKnobParam = null;
    draggingKnobTrackId = null;
    if (pendingAutosaveAfterDrag) {
      pendingAutosaveAfterDrag = false;
      scheduleAutosave();
    }
    renderStudioPanel();
  };

  eventRoot.addEventListener("pointerup", endInteractiveDrags);
  eventRoot.addEventListener("pointercancel", endInteractiveDrags);
  eventRoot.addEventListener("lostpointercapture",e=>{if(knobDrag&&e.pointerId===knobDrag.pointerId)endInteractiveDrags(e);});
  window.addEventListener("pointerup",e=>{if(knobDrag&&e.pointerId===knobDrag.pointerId)endInteractiveDrags(e);});
  window.addEventListener("pointercancel",e=>{if(knobDrag&&e.pointerId===knobDrag.pointerId)endInteractiveDrags(e);});
  document.addEventListener("visibilitychange",()=>{if(document.hidden)endInteractiveDrags();});
  window.addEventListener("blur", () => endInteractiveDrags());

  // Double-click: reset embedded synth knob, reset dock height, or open Piano Roll from lane
  eventRoot.addEventListener("dblclick", (e) => {
    if(!projectTarget(e.target))return;
    const target = e.target as HTMLElement | null;
    if (!target) return;

    if (target.closest("#st-dock-resizer")) {
      dockHeightPx = 310;
      dockExpanded = false;
      dockCollapsed = false;
      renderStudioPanel();
      return;
    }

    const lane = target.closest<HTMLElement>("[data-st-lane]");
    if (lane) {
      const tid = lane.getAttribute("data-track-id");
      if (tid) focusTrackSelection(tid);
      showStudioPianoRoll();
      return;
    }

    const knob = target.closest<HTMLElement>(".st-inst-knob");
    if (!knob) return;
    const key = knob.getAttribute("data-st-param");
    if (key && SYNTH_PARAMS[key]) {
      resolveInstrumentTrack(knob).setParam(key, SYNTH_PARAMS[key].def);
    }
  });

  // Wheel adjusts embedded synth knobs cleanly
  eventRoot.addEventListener(
    "wheel",
    (e) => {
      if(!projectTarget(e.target))return;
      const knob = (e.target as HTMLElement | null)?.closest<HTMLElement>(".st-inst-knob");
      // Plain mouse wheel / trackpad scrolling must never change a sound.
      if (!knob || !e.shiftKey || document.activeElement!==knob || e.ctrlKey || e.metaKey) return;
      const key = knob.getAttribute("data-st-param");
      if (!key) return;
      e.preventDefault();
      const track = resolveInstrumentTrack(knob);
      const curN = synthNorm(key, Number(track.patch[key]));
      track.setParam(key, synthDenorm(key, curN - Math.sign(e.deltaY) * 0.01));
    },
    { passive: false }
  );

  // Arrow keys adjust focused embedded synth knob
  eventRoot.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLElement && e.target.id === "st-dock-resizer"
        && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      dockHeightPx = Math.max(190, Math.min(dockHeightLimit(), dockHeightPx + (e.key === "ArrowUp" ? 20 : -20)));
      renderStudioPanel();
      return;
    }
    if(!projectTarget(e.target))return;
    if (exportMenuOpen && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      exportMenuOpen = false;
      renderStudioPanel();
      container.querySelector<HTMLElement>(studioMenuKind === "settings" ? "#st-settings-btn" : "#st-export-menu-btn")?.focus();
      return;
    }
    const inExportMenu = (e.target as HTMLElement | null)?.closest("#st-export-menu");
    if (inExportMenu && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      const items = Array.from(inExportMenu.querySelectorAll<HTMLElement>(".st-menu-view:not([hidden]) [role^='menuitem']:not(:disabled)"));
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 :
        (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
      return;
    }
    const knob = (e.target as HTMLElement | null)?.closest<HTMLElement>(".st-inst-knob");
    if (!knob) return;
    const dirMap: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 };
    const dir = dirMap[e.key];
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation();
    const key = knob.getAttribute("data-st-param");
    if (!key) return;
    const def = SYNTH_PARAMS[key];
    if (!def) return;
    const track = resolveInstrumentTrack(knob);
    const next = def.step
      ? Number(track.patch[key]) + dir * def.step
      : synthDenorm(key, synthNorm(key, Number(track.patch[key])) + dir * 0.02);
    track.setParam(key, next);
  });
}

let mowjInitialSplit = false;
export function showStudioPanel(): void {
  document.documentElement.classList.add("is-studio");
  if (!document.documentElement.classList.contains("is-plugin") && !mowjInitialSplit) {
    mowjInitialSplit = true;
    dockCollapsed = false;
    dockPinnedOpen = true;
    dockHeightPx = Math.max(190, Math.round(window.innerHeight * .45));
  } else if (!dockPinnedOpen && studioEngine.regions.selection().length === 0) {
    dockCollapsed = true;
  }
  const synthEl = document.getElementById("sy1-panel");
  const studioEl = document.getElementById("sy1-studio");
  if(instrumentFocusMode){exitInstrumentFocusMode(true);return;}
  if (synthEl) synthEl.hidden = true;
  if (studioEl) studioEl.hidden = false;
  applyKeyboardVisibility();
  renderStudioPanel();
  if (studioEngine.isPlaying()) startPlayheadLoop();
}

export function hideStudioPanel(): void {
  const studio=document.getElementById("sy1-studio"),synth=document.getElementById("sy1-panel");
  if(studio)studio.inert=false;if(synth)synth.inert=false;
  studioButtonPress=null;deferredButtonRender=false;
  restoreStandaloneInstrumentHost();
  stopPlayheadLoop();
  cachedPlayheadEls = [];
  cachedClockEl = null;
  cachedMeterEls = [];
  instrumentFocusMode = false;
  preInstFocusState = null;
  exportMenuOpen = false;
  pendingClearTrackId = null;
  pendingDeleteProject = null;
  pendingProjectNameModal = null;
  pendingUnsavedAction = null;
  closeStudioOriental();
  arpTrackKey = null;
  document.getElementById("kb-arp")?.classList.remove("is-open");
  document.getElementById("kb-arp")?.setAttribute("aria-expanded", "false");
  document.documentElement.classList.remove("is-studio", "is-studio-instrument");
  document.getElementById("kb-oriental")?.classList.remove("is-open");
  document.getElementById("kb-oriental")?.setAttribute("aria-expanded", "false");
  const synthEl = document.getElementById("sy1-panel");
  const studioEl = document.getElementById("sy1-studio");
  if (studioEl) studioEl.hidden = true;
  if (synthEl) synthEl.hidden = false;
  applyKeyboardVisibility();
}
