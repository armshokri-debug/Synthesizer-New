/** Isolated browser smoke test for the actual built MOWJ Studio, not a mockup. */
import assert from "node:assert/strict";
import fs from "node:fs";
import {spawn} from "node:child_process";
import {CdpClient,sleep,waitForCdp} from "./studio-cdp.mjs";
const port=Number(process.env.SY1_CDP_PORT||9268);
const chrome=spawn(process.env.SY1_CHROME_BIN||"/usr/bin/chromium",["--headless","--no-sandbox","--disable-dev-shm-usage","--autoplay-policy=no-user-gesture-required","--remote-debugging-port="+port,"about:blank"],{stdio:"ignore"});
let cdp;
const out=process.env.SY1_EVIDENCE_DIR||"mowj-evidence";
fs.mkdirSync(out,{recursive:true});
try{
  cdp=new CdpClient(await waitForCdp(port));await cdp.connect();
  await cdp.send("Page.enable");await cdp.send("Runtime.enable");
  const errors=[];cdp.on("Runtime.exceptionThrown",e=>errors.push(e.exceptionDetails.exception?.description||e.exceptionDetails.text));
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send("Page.navigate",{url:process.env.SY1_URL||"http://127.0.0.1:4178/"});
  for(let i=0;i<200;i++){if(await cdp.evaluate("!!window.SY1_STUDIO"))break;await sleep(100);}
  assert(await cdp.evaluate("!!window.SY1_STUDIO"),"Studio API missing");
  await cdp.evaluate("(async()=>{await SY1_STUDIO.ready;SY1_STUDIO.open()})()");
  await sleep(200);
  assert(await cdp.evaluate("!!document.querySelector('.mw-logo') && !!document.querySelector('.st-arr-wrap') && !!document.querySelector('.st-pr')"),"split workspace missing");
  const click=async selector=>{assert(await cdp.evaluate("!!document.querySelector("+JSON.stringify(selector)+")"),selector);await cdp.evaluate("document.querySelector("+JSON.stringify(selector)+").click()");await sleep(90);};
  await click('[data-st-action="mowj-edit-midi"]');
  assert(await cdp.evaluate("document.querySelector('.st-daw').classList.contains('is-dock-expanded')"),"MIDI expand failed");
  await click('.mw-nav-current');
  assert(await cdp.evaluate("!document.querySelector('.st-daw').classList.contains('is-dock-expanded')"),"return to Arrange failed");
  await click('#st-tab-mixer');
  assert(await cdp.evaluate("!!document.querySelector('.st-mixer')"),"Mixer missing");
  await click('#st-tab-pianoroll');
  await click('.mw-nav-browser');
  assert(await cdp.evaluate("!document.querySelector('#st-browser').hidden"),"Browser failed to open");
  await click('.mw-nav-browser');
  const before=await cdp.evaluate("SY1_STUDIO.engine.getTracks().length");
  await click('#st-add-track-btn');
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"),before+1);
  // Delete a track from its compact contextual menu, confirm, then Undo it.
  const deleteId=await cdp.evaluate("SY1_STUDIO.engine.getTracks().at(-1).id");
  await click('[data-st-action="track-menu"][data-track-id="'+deleteId+'"]');
  assert(await cdp.evaluate("!!document.querySelector('.st-track-menu')"),"track menu missing");
  await click('[data-st-action="delete-track"][data-track-id="'+deleteId+'"]');
  assert(await cdp.evaluate("!!document.querySelector('#st-delete-track-dialog')"),"delete confirmation missing");
  await click('#st-delete-track-confirm-btn');
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"),before,"track delete failed");
  assert(await cdp.evaluate("!document.querySelector('#st-undo-btn').disabled"),"track delete must be undoable");
  await click('#st-undo-btn');
  assert.equal(await cdp.evaluate("SY1_STUDIO.engine.getTracks().length"),before+1,"track Undo failed");
  // Real note/region data, not a hardcoded illustrative arrangement.
  await cdp.evaluate("(()=>{const e=SY1_STUDIO.engine;while(e.getTracks().length<3)e.addTrack();e.setBars(12);const tracks=e.getTracks().slice(0,3),names=['tabriz','bam','kashan'];tracks.forEach((t,i)=>{e.setTrackMachine(t.id,names[i]);t.replaceNoteSpans(Array.from({length:10},(_,n)=>({midi:60+i*3+[0,2,4,5,7,5,4,2,0,4][n],startTick:n*480+(i===2?9600:0),endTick:n*480+400+(i===2?9600:0),velocity:.6+(n%3)*.1})));});e.setFocusedTrack(tracks[1].id);const region=e.regions.regions(tracks[1].id)[0];if(region)e.regions.select(region.id)})()");
  await click('.mw-nav-current');
  for(const [width,height] of [[1440,900],[1280,800],[1024,768],[820,1180],[390,844]]){
    await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    await sleep(120);
    const m=await cdp.evaluate("(()=>{const e=document.querySelector('.st-daw'),d=document.querySelector('.st-dock'),r=e.getBoundingClientRect(),q=d.getBoundingClientRect();return {root:document.documentElement.scrollWidth,inner:innerWidth,visible:q.height>0,inside:r.left>=-1&&r.right<=innerWidth+1&&q.bottom<=innerHeight+1}})()");
    assert(m.root<=m.inner+1&&m.visible&&m.inside,"layout overflow "+width+"x"+height+" "+JSON.stringify(m));
    if(width>=1000){const h=await cdp.evaluate("document.querySelector('.st-arr-toolbar').getBoundingClientRect().height");assert(h<=62,"desktop toolbar unexpectedly wrapped: "+h);}
    assert(await cdp.evaluate("!!document.querySelector('#mw-arr-snap')"),"arrangement snap missing");
    const {data}=await cdp.send("Page.captureScreenshot",{format:"png"});fs.writeFileSync(out+"/"+width+"x"+height+".png",Buffer.from(data,"base64"));
  }
  // Protect all seven approved instrument faces against a future Studio rebuild.
  await cdp.send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.evaluate("SY1_STUDIO.close()");await sleep(180);
  for(const [id,asset] of [["sy1","tehran-night-full"],["yazd","yazd-night"],["tabriz","tabriz-twilight"],["bam","bam-day"],["isfahan","isfahan-approved"],["shiraz","shiraz-approved"]]){
    await cdp.evaluate("SY1.setMachine("+JSON.stringify(id)+")");await sleep(120);
    const data=await cdp.evaluate("(()=>{const p=document.querySelector('#sy1-panel .synth-panel');return {id:p?.dataset.machine,view:p?.dataset.tehranView,bg:getComputedStyle(p,'::before').backgroundImage}})()");
    assert.equal(data.id,id);assert.equal(data.view,"main");assert(data.bg.includes(asset),"approved city image missing "+id+" "+data.bg);
    const {data:shot}=await cdp.send("Page.captureScreenshot",{format:"png"});fs.writeFileSync(out+"/city-"+id+"-main.png",Buffer.from(shot,"base64"));
    await click('[data-tehran-action="sound"]');
    assert(await cdp.evaluate("document.querySelector('#sy1-panel .synth-panel').dataset.tehranView==='sound'"),"sound view "+id);
    await click('[data-tehran-action="sound"]');
  }
  await cdp.evaluate("SY1.setMachine('bushehr')");await sleep(150);
  assert(await cdp.evaluate("document.querySelectorAll('#kb .bh-art').length===8"),"Bushehr photographed pads missing");
  await click('.synth-tab[data-page="mixer"]');
  assert(await cdp.evaluate("document.querySelectorAll('#sy1-panel .bh-channel').length===8"),"Bushehr mixer missing");
  await cdp.evaluate("(()=>{const e=document.querySelector('#sy1-panel [data-bh-level=kickLevel]');e.value='0.5';e.dispatchEvent(new Event('input',{bubbles:true}));})()");
  assert(Math.abs(await cdp.evaluate("SY1.getPatch().kickLevel")-.5)<.001,"Bushehr level control not bound");
  await click('.synth-tab[data-page="steps"]');
  const {data:drumshot}=await cdp.send("Page.captureScreenshot",{format:"png"});fs.writeFileSync(out+"/city-bushehr.png",Buffer.from(drumshot,"base64"));
  await cdp.evaluate("SY1.setMachine('bam')");await sleep(120);await click('[data-tehran-action="midi"]');await sleep(200);
  assert(await cdp.evaluate("!!document.querySelector('#sy1-panel [data-tehran-view=midi] #st-piano-roll')"),"inline MIDI missing");
  await click('#st-inst-back-btn');await sleep(150);
  assert(await cdp.evaluate("!document.querySelector('#sy1-studio').hidden && !!document.querySelector('.mw-logo')"),"MOWJ return missing");
  assert.deepEqual(errors,[]);
  console.log("MOWJ Studio: real browser split, MIDI editor, browser, mixer, add-track and 5 viewport checks passed");
}finally{cdp?.close();chrome.kill();}
