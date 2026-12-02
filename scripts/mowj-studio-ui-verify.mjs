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
  // Real note/region data, not a hardcoded illustrative arrangement.
  await cdp.evaluate("(()=>{const e=SY1_STUDIO.engine;while(e.getTracks().length<3)e.addTrack();e.getTracks().slice(0,3).forEach((t,i)=>t.replaceNoteSpans([{midi:60+i*3,startTick:0,endTick:480,velocity:.7},{midi:64+i*3,startTick:720,endTick:1200,velocity:.8}]));e.setFocusedTrack(e.getTracks()[1].id)})()");
  await click('.mw-nav-current');
  for(const [width,height] of [[1440,900],[1280,800],[1024,768],[820,1180],[390,844]]){
    await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    await sleep(120);
    const m=await cdp.evaluate("(()=>{const e=document.querySelector('.st-daw'),d=document.querySelector('.st-dock'),r=e.getBoundingClientRect(),q=d.getBoundingClientRect();return {root:document.documentElement.scrollWidth,inner:innerWidth,visible:q.height>0,inside:r.left>=-1&&r.right<=innerWidth+1&&q.bottom<=innerHeight+1}})()");
    assert(m.root<=m.inner+1&&m.visible&&m.inside,"layout overflow "+width+"x"+height+" "+JSON.stringify(m));
    const {data}=await cdp.send("Page.captureScreenshot",{format:"png"});fs.writeFileSync(out+"/"+width+"x"+height+".png",Buffer.from(data,"base64"));
  }
  assert.deepEqual(errors,[]);
  console.log("MOWJ Studio: real browser split, MIDI editor, browser, mixer, add-track and 5 viewport checks passed");
}finally{cdp?.close();chrome.kill();}
