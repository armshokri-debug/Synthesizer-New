// The approved three-view city design: Main shows the artwork alone, Edit Sound
// shows the sound controls, Edit MIDI shows the MIDI editor, and the three views
// are mutually exclusive. Real screenshots of every view on desktop and iPad.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpClient, sleep, waitForCdp } from "./studio-cdp.mjs";
const port=9286,profile=mkdtempSync(join(tmpdir(),"sy1-yazd-"));
const chrome=spawn(process.env.SY1_CHROME_BIN||"/usr/bin/chromium",["--user-data-dir="+profile,"--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--autoplay-policy=no-user-gesture-required","--remote-debugging-port="+port,"about:blank"],{stdio:"ignore"});
let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();
 await cdp.send("Page.enable");await cdp.send("Runtime.enable");
 await cdp.send("Emulation.setDeviceMetricsOverride",{width:1440,height:850,deviceScaleFactor:1,mobile:false});
 await cdp.send("Page.navigate",{url:process.env.SY1_URL||"http://127.0.0.1:4178/"});
 for(let i=0;i<150;i++){if(await cdp.evaluate("!!window.SY1_STUDIO"))break;await sleep(50);}
 await cdp.evaluate(`(async()=>{await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;e.setTrackMachine(e.getFocusedTrack().id,"yazd");document.querySelector("#st-tab-instrument").click();})()`);
 await sleep(100);
 const geometry=()=>cdp.evaluate(`(()=>{const r=s=>{const x=document.querySelector(s).getBoundingClientRect();return {w:x.width,h:x.height,y:x.y}};return {shell:r(".sy1-shell"),keys:r(".kb-main"),bar:r(".kb-bar"),key:r(".kb .key:not(.black)")};})()`);
 const baseline=await geometry();
 await cdp.evaluate('document.querySelector("#st-inst-back-btn").click()');
 await cdp.evaluate('SY1_STUDIO.engine.setTrackMachine(SY1_STUDIO.engine.getFocusedTrack().id,"sy1");document.querySelector("#st-tab-instrument").click()');
 await sleep(100);
 const revised=await geometry();
 assert.equal(revised.keys.h,baseline.keys.h,"keyboard height must be shared");
 assert.equal(revised.shell.w,baseline.shell.w,"chassis width must be shared");
 assert(Math.abs(revised.keys.w-baseline.keys.w)<=30,"original skin padding only");
 console.log("YAZD shared geometry",JSON.stringify({baseline,revised}));
 await cdp.evaluate('SY1_STUDIO.engine.setTrackMachine(SY1_STUDIO.engine.getFocusedTrack().id,"yazd");');
 await sleep(100);
 const state=()=>cdp.evaluate(`(()=>{const p=document.querySelector("#sy1-panel .synth-panel"),seen=el=>!!el&&el.getClientRects().length>0;
  const s=p.querySelector(".synth-sections"),t=p.querySelector(".synth-tabs"),art=getComputedStyle(p,"::before");
  return {machine:p.dataset.machine,view:p.dataset.tehranView||"",sections:s.children.length,visible:[...s.children].filter(seen).length,
   tabs:seen(t),knobs:[...p.querySelectorAll(".st-inst-knob")].length,knobsVisible:[...p.querySelectorAll(".st-inst-knob")].filter(seen).length,
   art:art.backgroundImage,artShown:art.display!=="none",midi:seen(p.querySelector(".tehran-midi")),pianoRoll:!!p.querySelector("#st-piano-roll"),
   identity:!!p.querySelector(".yazd-identity"),actions:!!p.querySelector("[data-tehran-action=sound]")&&!!p.querySelector("[data-tehran-action=midi]"),
   keyboard:document.querySelector(".kb-area").getBoundingClientRect().height};})()`);
 const main=await state();
 assert.equal(main.machine,"yazd");
 assert.equal(main.view,"main");
 assert.equal(main.sections,9);
 assert.equal(main.visible,0,"Main shows the city artwork alone");
 assert.equal(main.knobsVisible,0,"no parameter cards over the artwork");
 assert.equal(main.tabs,false,"no sound-editing tabs over the artwork");
 assert.equal(main.midi,false,"no MIDI editor over the artwork");
 assert.equal(main.artShown,true);
 assert(main.art.includes("url("));
 assert(main.identity);
 assert(main.actions);
 assert(main.keyboard>100);
 mkdirSync("design-preview",{recursive:true});
 const snap=async name=>{const shot=await cdp.send("Page.captureScreenshot",{format:"png"});writeFileSync("design-preview/"+name+".png",Buffer.from(shot.data,"base64"));};
 const views=async label=>{
  await snap("Yazd-"+label+"-main");
  await cdp.evaluate('document.querySelector("[data-tehran-action=sound]").click()');await sleep(120);
  const sound=await state();
  assert.equal(sound.view,"sound");
  assert.equal(sound.visible,9,"Edit Sound shows every sound control");
  assert(sound.knobsVisible>0);
  assert.equal(sound.tabs,true);
  assert.equal(sound.artShown,false,"Edit Sound hides the city artwork");
  assert.equal(sound.midi,false);
  await snap("Yazd-"+label+"-sound");
  await cdp.evaluate('document.querySelector("[data-tehran-action=midi]").click()');await sleep(120);
  const midi=await state();
  assert.equal(midi.view,"midi");
  assert.equal(midi.visible,0,"Edit MIDI shows no sound controls");
  assert.equal(midi.tabs,false);
  assert.equal(midi.artShown,false,"Edit MIDI hides the city artwork");
  assert(midi.midi,"Edit MIDI shows the MIDI editor");
  assert(midi.pianoRoll);
  await snap("Yazd-"+label+"-midi");
  await cdp.evaluate('document.querySelector("[data-tehran-action=midi]").click()');await sleep(120);
  assert.equal((await state()).view,"main");
  return {sound,midi};
 };
 const desktop=await views("desktop");
 await cdp.send("Emulation.setDeviceMetricsOverride",{width:1024,height:768,deviceScaleFactor:1,mobile:true});await sleep(150);
 const ipad=await views("ipad");
 const tablet=await state();
 assert(tablet.visible===0&&tablet.artShown);
 assert.equal(tablet.sections,9);
 console.log("PASS: Yazd three-view design on desktop and iPad",JSON.stringify({desktop,ipad}));
}finally{cdp?.close();chrome.kill();chrome.once("exit",()=>{try{rmSync(profile,{recursive:true,force:true});}catch{}});}
