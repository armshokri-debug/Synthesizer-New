import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {webkit,devices}=require(process.env.PW_ROOT);
const browser=await webkit.launch({headless:true});
try{
  const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
  const page=await context.newPage();
  page.on('pageerror',e=>console.error('PAGE ERROR',e.message));
  const url='https://armshokri-debug.github.io/Synthesizer-New/ipad';
  const revision=await context.request.get(url+'/source-commit.txt?audit=20261204');
  assert.equal((await revision.text()).trim(),'e4df76e4f49d0351b3f01f52827a25a6abae0cea');
  await page.goto(url+'/?studio=1');
  await page.waitForFunction(()=>!!window.SY1_STUDIO);
  await page.evaluate(async()=>{
    await SY1_STUDIO.ready;SY1_STUDIO.open();
    const e=SY1_STUDIO.engine,base=e.exportProject(),first=base.tracks[0];
    const tracks=Array.from({length:4},(_,i)=>({...structuredClone(first),id:'demo-'+i,name:'Demo '+i,armed:i===0,midiChannel:0,volume:.15,regions:[],events:[{type:'noteOn',tick:0,midi:48+i*5,velocity:.45},{type:'noteOff',tick:960,midi:48+i*5}]}));
    await e.loadProject({...base,tracks,focusedTrackId:tracks[0].id});
    e.setBars(16);e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,mode:'overdub'});
    window.demoFaults=[];window.addEventListener('sy1-studio-take-error',event=>demoFaults.push(event.detail));
  });
  await page.locator('[data-st-action="record"]').first().click();
  await page.waitForFunction(()=>SY1_STUDIO.engine.isRecording()&&SY1_STUDIO.engine.isPlaying()&&SY1_STUDIO.engine.getSharedAudioDiagnostics()?.outputPeak>0,{},{timeout:15000});
  const evidence=await page.evaluate(async()=>{
    const e=SY1_STUDIO.engine,t=e.sharedTransport,report=t.graph.report;
    const delay=ms=>new Promise(r=>setTimeout(r,ms));
    for(let i=0;i<16;i++){e.liveNoteOn(79,.6);await delay(60);e.liveNoteOff(79);await delay(60);}
    for(let i=0;i<100&&t.receipts.size;i++)await delay(20);
    const receipts=t.receipts.size,diagnostics=e.getSharedAudioDiagnostics();
    await e.pause();
    const notes=e.exportProject().tracks[0].events.filter(x=>x.midi===79);
    const take=e.getLastLiveTake();
    return {live:report.live,frozen:report.frozen,receipts,diagnostics,notes:notes.length,wavBytes:take?.wav?.size??0,faults:demoFaults};
  });
  console.log('PUBLIC_WEBKIT',JSON.stringify(evidence));
  assert.equal(evidence.live+evidence.frozen,4);
  assert.equal(evidence.receipts,0);assert.equal(evidence.notes,32);
  assert.ok(evidence.wavBytes>44);assert.deepEqual(evidence.faults,[]);
}finally{await browser.close();}
