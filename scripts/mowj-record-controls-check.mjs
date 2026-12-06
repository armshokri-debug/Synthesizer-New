// Trusted iPad-sized touch gestures against the exact release candidate.
// No engine.record(), engine.play(), or synthetic DOM click in this gate.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';

const dir=await mkdtemp(join(tmpdir(),'mowj-record-controls-'));
const port=19339;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',
 ['--headless','--no-sandbox','--disable-dev-shm-usage','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');
let cdp, watchdog;
try {
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();
 await cdp.send('Page.enable');await cdp.send('Runtime.enable');
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:1194,height:834,deviceScaleFactor:1,mobile:false});
 await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/'});
 const wait=async(expression,label,timeout=20000)=>{
  const until=Date.now()+timeout;
  while(Date.now()<until){try{if(await cdp.evaluate(expression))return;}catch{}await sleep(50);}
  throw Error(label+' timeout '+JSON.stringify(await cdp.evaluate('window.SY1_STUDIO?.engine.getTransportSnapshot()'))+' '+JSON.stringify(await cdp.evaluate('document.querySelector("#sr-status")?.textContent')));
 };
 await wait('!!window.SY1_STUDIO','app init');
 await cdp.evaluate('SY1_STUDIO.ready');
 const tap=async(sel)=>{
  const js='(async()=>{const el=[...document.querySelectorAll('+JSON.stringify(sel)+')].find(x=>x.getClientRects().length&&!x.disabled);if(!el)throw Error("Missing visible control: "+'+JSON.stringify(sel)+');el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const box=el.getBoundingClientRect();const x=Math.round(box.left+box.width/2),y=Math.round(box.top+box.height/2);const hit=document.elementFromPoint(x,y);if(!el.contains(hit))throw Error("Control obstructed: "+'+JSON.stringify(sel)+'+" by "+hit?.outerHTML.slice(0,300));return {x,y};})()';
  const point=await cdp.evaluate(js);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
  await sleep(45);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await sleep(120);
 };
 const evalJS=js=>cdp.evaluate(js);
 const choose=async(id,shelf)=>{
  await tap('#machine-btn');await tap('[data-mb-shelf="'+shelf+'"]');
  await tap('[data-mb-pick="'+id+'"]');
  await wait('document.querySelector("#sy1-panel .synth-panel")?.dataset.machine==='+JSON.stringify(id),'machine '+id);
 };
 const clear=async()=>evalJS('(async()=>{const e=SY1_STUDIO.engine;await e.createNewProject({name:"Record controls",bars:2,bpm:120});e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,metronome:false,mode:"overdub"});})()');
 const report=[];
 const run=async()=>{
  // The actual independent Kerman faceplate: select an edited pattern, Record,
  // wait for its musical clock, stop by touch, and verify persisted MIDI.
  await clear();
  await choose('kerman','drums');
  const step='[data-action="drum-step"][data-index="0"]';
  if(!await evalJS('!!document.querySelector('+JSON.stringify(step)+')?.getClientRects().length'))await tap('[data-action="synth-page"][data-page="steps"]');
  // Pick a separate pattern slot, clear the fixture, then enter two hits.
  await tap('[data-action="drum-pattern"][data-index="7"]');
  await tap('[data-action="drum-clear"]');
  await tap(step);
  await tap('[data-action="drum-step"][data-index="4"]');
  await tap('#sr-record');
  await wait('SY1_STUDIO.engine.getTransportSnapshot().recording&&SY1_STUDIO.engine.getTransportSnapshot().playing','Kerman Record');
  await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick>650','Kerman recorded clock');
  await tap('#sr-stop');
  await wait('!SY1_STUDIO.engine.getTransportSnapshot().recording&&!SY1_STUDIO.engine.getTransportSnapshot().playing','Kerman Stop');
  await wait('SY1_STUDIO.engine.exportProject().tracks.some(t=>t.machineId==="kerman"&&t.regions?.some(r=>r.events.some(e=>e.type==="noteOn")))','Kerman saved MIDI');
  const standalone=await evalJS('SY1_STUDIO.engine.exportProject().tracks.find(t=>t.machineId==="kerman")');
  assert.deepEqual(standalone.events.filter(e=>e.type==='noteOn').map(e=>e.tick),[0,480],'Edited standalone pattern must be recorded at exact beats');
  assert.equal(standalone.events.filter(e=>e.type==='noteOff').length,2);
  report.push({view:'standalone',machine:'kerman',notes:2});
  await tap('#sr-play');await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick>100','standalone Play');
  await tap('#sr-play');await wait('!SY1_STUDIO.engine.getTransportSnapshot().playing','standalone Pause');
  await tap('#sr-stop');
  await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick===0','standalone Rewind');

  // Instrument focus inside Studio: the selected instrument Record path and
  // the arrangement transport are tested by trusted UI gestures.
  await evalJS('SY1_STUDIO.open()');
  for(const machine of ['kerman','bushehr','rasht','hormoz']){
   await clear();
   await tap('#st-tab-instrument');
   await choose(machine,'drums');
   await evalJS('(()=>{const e=SY1_STUDIO.engine,t=e.getFocusedTrack(),b=t.getTrackDrumBank(),p=b.patterns[b.selected];p.len=16;for(const voice of Object.keys(p.steps))p.steps[voice].fill(0);p.steps.kick[0]=1;p.steps.kick[4]=1;t.setTrackDrumBank(b);t.setParam("drumSwing",0);})()');
   await tap('#sr-record');
   await wait('SY1_STUDIO.engine.getTransportSnapshot().recording&&SY1_STUDIO.engine.getTransportSnapshot().playing',machine+' Record');
   await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick>650',machine+' transport');
   await tap('#sr-stop');
   await wait('!SY1_STUDIO.engine.getTransportSnapshot().recording&&!SY1_STUDIO.engine.getTransportSnapshot().playing',machine+' Stop');
   await wait('SY1_STUDIO.engine.exportProject().tracks.some(t=>t.regions?.some(r=>r.events.some(e=>e.type==="noteOn")))',machine+' region');
   const track=await evalJS('SY1_STUDIO.engine.exportProject().tracks.find(t=>t.machineId==='+JSON.stringify(machine)+')');
   assert.deepEqual(track.events.filter(e=>e.type==='noteOn').map(e=>e.tick),[0,480],machine+' MIDI');
   assert.equal(track.events.filter(e=>e.type==='noteOff').length,2);
   report.push({view:'studio instrument',machine,notes:2});
   await evalJS('SY1_STUDIO.close();SY1_STUDIO.open()');
  }
  // Arrangement controls, including actual on-screen keyboard recording.
  await clear();
  await evalJS('(()=>{const e=SY1_STUDIO.engine,t=e.getFocusedTrack();e.setTrackMachine(t.id,"sy1");t.setParam("arpOn","off");})()');
  await tap('#st-rec-btn');
  await wait('SY1_STUDIO.engine.getTransportSnapshot().playing&&SY1_STUDIO.engine.getTransportSnapshot().recording&&SY1_STUDIO.engine.getTransportSnapshot().currentTick>50','arrangement Record');
  await tap('.key[data-midi="60"]');
  await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick>400','keyboard capture');
  await tap('#st-stop-btn');
  await wait('!SY1_STUDIO.engine.getTransportSnapshot().recording','arrangement Stop');
  await wait('SY1_STUDIO.engine.exportProject().tracks[0].events.some(e=>e.type==="noteOn"&&e.midi===60)','keyboard MIDI');
  const notes=await evalJS('SY1_STUDIO.engine.exportProject().tracks[0].events');
  assert(notes.some(e=>e.type==='noteOff'&&e.midi===60),'keyboard note release');
  await tap('#st-play-btn');await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick>100','arrangement Play');
  await tap('#st-play-btn');await wait('!SY1_STUDIO.engine.getTransportSnapshot().playing','arrangement Pause');
  await tap('#st-stop-btn');await wait('SY1_STUDIO.engine.getTransportSnapshot().currentTick===0','arrangement Rewind');
  const initialLoop=await evalJS('SY1_STUDIO.engine.getTransportSnapshot().loopEnabled');
  await tap('#st-loop-btn');assert.equal(await evalJS('SY1_STUDIO.engine.getTransportSnapshot().loopEnabled'),!initialLoop);
  const initialClick=await evalJS('SY1_STUDIO.engine.getRecordingSettings().metronome');
  await tap('#st-click-btn');assert.equal(await evalJS('SY1_STUDIO.engine.getRecordingSettings().metronome'),!initialClick);
  report.push({view:'arrangement',controls:['Record','Stop','Play','Pause','Loop','Metronome','keyboard']});
 };
 await Promise.race([run(),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('Record control watchdog')),150000)})]);
 console.log('PASS trusted touch Record controls and actual MIDI commits',JSON.stringify(report));
} finally {
 clearTimeout(watchdog);
 if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();
 await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
