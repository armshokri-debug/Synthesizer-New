import type { MachineDef } from "../machines/types";
export type CityView="main"|"sound"|"midi";
const family=new Set(["sy1","yazd","tabriz","bam","isfahan","shiraz"]);
let view:CityView="main",notice="";
export function webCityUI(){return !(globalThis as any).__SY1_PLUGIN__ && typeof document!=="undefined" && !!document.documentElement?.classList;}
export function cityFrameView(attrs:string):CityView|"" {
  if(!webCityUI()||!family.has(attrs.match(/data-machine="([^"]+)"/)?.[1]||""))return "";
  // A Studio track faceplate keeps its own page system. The Tehran workspace
  // summary and its sound view belong to the standalone layout: their
  // attributes hide the faceplate's sections, tabs and top bar — where the
  // Studio button lives — so they stay out of the Studio instrument page. The
  // explicit MIDI page remains, because the Studio page renders it inline.
  if(attrs.includes("data-track-id="))return view==="midi"?"midi":"";
  return view==="midi"&&!attrs.includes("data-track-id=")?"main":view;
}
export function cityView(){return view;}
export function setCityView(v:CityView){view=v;notice="";}
export function cityNotice(){return notice;}
export function setCityNotice(v:string){notice=v;const el=document.querySelector<HTMLElement>(".tehran-layout-status");if(el){el.textContent=v;el.hidden=!v;}}
export function cityMidiVisible(){return webCityUI()&&!!document.querySelector?.('#sy1-panel:not([hidden]) [data-tehran-view="midi"] #st-piano-roll');}
export function cityActions(v:CityView){return `<div class="tehran-actions"><button type="button" class="synth-midi-btn tehran-edit-btn" data-tehran-action="sound" aria-pressed="${v==="sound"}">${v==="sound"?"‹ Back":"Edit Sound"}</button><button type="button" class="synth-midi-btn tehran-edit-btn" data-tehran-action="midi" aria-expanded="${v==="midi"}">${v==="midi"?"Close MIDI":"Edit MIDI"}</button></div>`;}
export function cityInstrumentLayout(m:MachineDef):MachineDef{
  if(!webCityUI()||m.id!=="bushehr")return m;
  return {...m,pages:[{id:"steps",label:"Sequencer"},{id:"mixer",label:"Mixer"},{id:"sound",label:"Sound"},{id:"fx",label:"Effects"},{id:"groove",label:"Groove"}],sections:[...m.sections.map(s=>s.title.toUpperCase()==="GROOVE"?{...s,page:"groove"}:s),{title:"MIXER",page:"mixer",custom:"bushehr-mixer",controls:[],wide:true,span:3}]};
}
