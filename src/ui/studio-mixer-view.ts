/**
 * Professional Studio mixer view.
 *
 * Contract with src/ui/studio-panel.ts (must not change):
 * - renderMixerHtml(tracks, focused, masterVol, masterTrimDb, trackColor) → dock HTML
 * - fmtDb / fmtPan re-exported for the panel's live label updates
 * - every strip keeps: data-mix-track, data-st-action focus-track /
 *   toggle-mute / toggle-solo / toggle-arm with data-track-id, data-st-range
 *   pan/volume inputs with data-track-id, exactly one [data-st-meter] per
 *   strip, data-st-pan-lbl / data-st-db-lbl per track, data-st-select="channel",
 *   the master .st-mix-strip.is-master with data-st-master-vol, #st-master-db,
 *   #st-master-preclip and #st-master-trim.
 * - gain law: track dB = fmtDb(t.volume), master dB = fmtDb(v²).
 *
 * Interactions (double-tap resets, dB entry, keyboard steps, rail navigation
 * and scroll restoration across panel re-renders) live in
 * ./studio-mixer-interactions; formatting helpers live in ./mixer-format.
 */
import { escapeHtml } from "../engine/params";
import { getStudioMachineDef } from "../studio/studio-instrument-registry";
import { studioEngine } from "../studio/studio-engine";
import type { SY1TrackEngine } from "../studio/track-engine";
import { fmtDb, fmtPan } from "./mixer-format";
import { ensureMixerInteractions } from "./studio-mixer-interactions";
import { ensureStudioAutomationDock, renderStudioAutomationHtml, renderAutomationModeHtml } from "./automation/studio-automation-dock";

export { fmtDb, fmtPan } from "./mixer-format";

function trackIcon(isDrum: boolean): string {
  if (isDrum) {
    return `<svg class="st-mix-trk-svg" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.9"/><rect x="9" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.55"/><rect x="2" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.55"/><rect x="9" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.9"/></svg>`;
  }
  return `<svg class="st-mix-trk-svg" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M1.5 9.5L4 4.5l3 7 3-6 2.5 4h2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function midiChannelOptionsHtml(selected: number): string {
  let html = `<option value="0"${selected === 0 ? " selected" : ""}>Ch All</option>`;
  for (let ch = 1; ch <= 16; ch++) {
    html += `<option value="${ch}"${selected === ch ? " selected" : ""}>Ch ${ch}</option>`;
  }
  return html;
}

function trackMetaLabel(t: SY1TrackEngine): string {
  const count = t.getNoteCount();
  if (!Number.isFinite(count)) return "";
  const unit = t.isDrumTrack() ? (count === 1 ? "hit" : "hits") : count === 1 ? "note" : "notes";
  return ` · ${count} ${unit}`;
}

let automationExpanded=false;
export function renderMixerHtml(
  tracks: readonly SY1TrackEngine[],
  focused: SY1TrackEngine,
  masterVol: number,
  masterTrimDb: number,
  trackColor: (index: number) => string
): string {
  const anySolo = tracks.some((t) => t.solo);

  const railChips = tracks
    .map((t, idx) => {
      const color = trackColor(idx);
      const isFocused = t.id === focused.id;
      const mDef = getStudioMachineDef(t.machineId);
      return `<button type="button" class="st-mix-rail-chip${isFocused ? " is-active" : ""}" data-rail-track="${escapeHtml(t.id)}" data-st-action="focus-track" data-track-id="${escapeHtml(t.id)}" style="--trk-color:${color}" aria-label="Show track ${idx + 1}: ${escapeHtml(mDef.name)}"${isFocused ? ' aria-current="true"' : ""}>
        <span class="st-mix-rail-num" aria-hidden="true">${idx + 1}</span>
        <span class="st-mix-rail-name">${escapeHtml(mDef.name)}</span>
      </button>`;
    })
    .join("");

  const strips = tracks
    .map((t, idx) => {
      const color = trackColor(idx);
      const isFocused = t.id === focused.id;
      const mDef = getStudioMachineDef(t.machineId);
      const panStr = fmtPan(t.pan);
      const frozen = studioEngine.getTrackFrozen(t.id);
      const soloDimmed = anySolo && !t.solo;
      const meta = trackMetaLabel(t);
      return `<div class="st-mix-strip${isFocused ? " is-focused" : ""}${soloDimmed ? " is-solo-dimmed" : ""}" data-mix-track="${escapeHtml(t.id)}" style="--trk-color:${color}" role="group" aria-label="${escapeHtml(mDef.name)} channel strip">
        <div class="st-mix-top">
          <div class="st-mix-idrow">
            <span class="st-mix-idx" aria-hidden="true">${idx + 1}</span>
            <button type="button" class="st-mix-name" data-st-action="focus-track" data-track-id="${escapeHtml(t.id)}" aria-label="Select ${escapeHtml(mDef.name)}" title="Focus track · drag all regions · Option-drag to copy · Cmd+D to duplicate">${trackIcon(t.isDrumTrack())}${escapeHtml(mDef.name)}</button>
            ${frozen ? `<span class="st-mix-frozen" title="Frozen — plays rendered audio, CPU-light playback">FRZ</span>` : ""}
          </div>
          <span class="st-mix-sub" title="${escapeHtml(t.name)} · ${escapeHtml(t.presetName)}${meta}">${escapeHtml(t.name)}</span>
        </div>
        <div class="st-mix-btns">
          <button type="button" class="st-btn st-mini-btn is-mute${t.mute ? " is-active" : ""}" data-st-action="toggle-mute" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.mute}" aria-label="Mute ${escapeHtml(mDef.name)}" title="Mute">M</button>
          <button type="button" class="st-btn st-mini-btn is-solo${t.solo ? " is-active" : ""}" data-st-action="toggle-solo" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.solo}" aria-label="Solo ${escapeHtml(mDef.name)}" title="Solo">S</button>
          <button type="button" class="st-btn st-mini-btn is-rec${t.armed ? " is-active" : ""}" data-st-action="toggle-arm" data-track-id="${escapeHtml(t.id)}" aria-pressed="${t.armed}" aria-label="Record arm ${escapeHtml(mDef.name)}" title="Record Arm">R</button>
        </div>
        <div class="st-mix-pan">
          <span class="st-mix-lbl" data-st-pan-lbl="${escapeHtml(t.id)}">${panStr}</span>
          <input type="range" class="st-range" min="-1" max="1" step="0.02" value="${t.pan.toFixed(2)}" data-st-range="pan" data-track-id="${escapeHtml(t.id)}" aria-label="${escapeHtml(t.name)} mixer pan" aria-valuetext="${panStr === "C" ? "center" : panStr.toLowerCase()}" title="Double-tap to center · Shift+arrow ±5" />
        </div>
        <div class="st-mix-fader-row">
          <div class="st-mix-meter" aria-hidden="true">
            <div class="st-mix-meter-fill" data-st-meter="${escapeHtml(t.id)}" style="transform:scaleY(0)"></div>
          </div>
          <div class="st-mix-vfader-wrap">
            <span class="st-mix-unity" aria-hidden="true"></span>
            <input type="range" class="st-vrange" min="0" max="1" step="0.01" value="${t.volume.toFixed(2)}" data-st-range="volume" data-track-id="${escapeHtml(t.id)}" aria-label="${escapeHtml(t.name)} mixer fader" aria-valuetext="${fmtDb(t.volume)}" title="Double-tap to 0 dB · Shift+arrow ±0.5 dB · Page keys ±1 dB" />
          </div>
        </div>
        <input type="text" class="st-mix-db" inputmode="decimal" data-st-db-lbl="${escapeHtml(t.id)}" data-st-db-edit="${escapeHtml(t.id)}" value="${fmtDb(t.volume)}" aria-label="${escapeHtml(mDef.name)} fader gain in decibels" title="Exact gain in dB — press Enter to apply" />
        <select class="st-select st-mix-ch-sel" data-st-select="channel" data-track-id="${escapeHtml(t.id)}" aria-label="${escapeHtml(mDef.name)} MIDI input channel">${midiChannelOptionsHtml(t.midiChannel)}</select>
      </div>`;
    })
    .join("");

  ensureMixerInteractions();
  ensureStudioAutomationDock();
  installMixerDisclosure();

  return `
    <div class="st-mixer" id="st-mixer">
      <div class="st-mix-toolbar">
        <div class="st-mix-rail" aria-label="Track navigator"><div class="st-mix-rail-chips">${railChips}</div></div>
        ${renderAutomationModeHtml()}
      </div>
      <div class="st-mix-console">
      <div class="st-mix-channels">${strips}</div>
      <div class="st-mix-strip is-master" role="group" aria-label="Master channel strip">
        <div class="st-mix-top">
          <div class="st-mix-idrow">
            <span class="st-mix-idx" aria-hidden="true">◆</span>
            <span class="st-mix-name is-static">Master</span>
          </div>
          <span class="st-mix-sub" id="st-master-preclip" title="Recent pre-clip stereo sample peak">Out</span>
        </div>
        <div class="st-mix-fader-row">
          <div class="st-mix-meter is-master" aria-hidden="true">
            <div class="st-mix-meter-fill" data-st-meter="master" style="transform:scaleY(0)"></div>
          </div>
          <div class="st-mix-vfader-wrap">
            <span class="st-mix-unity" aria-hidden="true"></span>
            <input type="range" class="st-vrange" min="0" max="1" step="0.01" value="${masterVol.toFixed(2)}" data-st-master-vol="1" aria-label="Master output volume" aria-valuetext="${fmtDb(masterVol * masterVol)}" title="Double-tap to 0 dB" />
          </div>
        </div>
        <input type="text" class="st-mix-db" inputmode="decimal" id="st-master-db" data-st-master-db-edit="1" value="${fmtDb(masterVol * masterVol)}" aria-label="Master output gain in decibels" title="Exact master gain in dB — press Enter to apply" />
        <select class="st-select st-mix-ch-sel" id="st-master-trim" aria-label="Master pre-clip trim" title="Master pre-clip trim (dB)">${[...new Set([0,-3,-6,-9,-12,-18,-24,masterTrimDb])].sort((a,b)=>b-a).map(db=>`<option value="${db}"${db===masterTrimDb?" selected":""}>Trim ${db} dB</option>`).join("")}</select>
      </div>
      </div>
      <details class="st-mix-auto-details"${automationExpanded?" open":""}>
        <summary>Track automation · ${escapeHtml(focused.name)}</summary>
        ${renderStudioAutomationHtml(focused.id,trackColor(tracks.findIndex(t=>t.id===focused.id)))}
      </details>
    </div>`;
}

let disclosureInstalled=false;
function installMixerDisclosure():void{
  // Keep the pure markup renderer usable under minimal DOM/host adapters.
  // Register only after the actual document event API is available.
  if(disclosureInstalled||typeof document==="undefined"||typeof document.addEventListener!=="function")return;
  disclosureInstalled=true;
  // Capture the intended state synchronously: Chromium can defer the toggle event
  // until after a focused-track rerender replaces the details element.
  document.addEventListener("click",event=>{
    const target=event.target;
    if(!(target instanceof Element))return;
    const summary=target.closest("#st-mixer .st-mix-auto-details > summary");
    const details=summary?.parentElement;
    if(details instanceof HTMLDetailsElement)automationExpanded=!details.open;
  },true);
  document.addEventListener("toggle",event=>{
    const target=event.target;
    if(target instanceof HTMLDetailsElement&&target.isConnected&&target.matches("#st-mixer .st-mix-auto-details"))
      automationExpanded=target.open;
  },true);
}
