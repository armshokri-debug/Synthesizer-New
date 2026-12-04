import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url);
const {webkit,devices}=require(process.env.PW_ROOT);
const browser=await webkit.launch({headless:true});
try{
  const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
  const page=await context.newPage();
  page.on('pageerror',e=>console.error('PAGE ERROR',e.message));
  page.on('console',m=>{if(['error','warning'].includes(m.type()))console.log('BROWSER',m.type(),m.text());});
  page.on('requestfailed',r=>console.log('REQUEST FAILED',r.url(),r.failure()));
  page.on('response',r=>{if(r.status()>=400)console.log('HTTP ERROR',r.status(),r.url());});
  await page.addInitScript(()=>{
    window.auditAudio=[];
    window.auditErrors=[];
    window.addEventListener('unhandledrejection',e=>auditErrors.push(String(e.reason)));
    window.addEventListener('sy1-studio-take-error',e=>auditErrors.push(String(e.detail)));
    const Original=window.AudioContext||window.webkitAudioContext;
    if(Original) {
      const observed=new Proxy(Original,{construct(target,args,newTarget){
        const c=Reflect.construct(target,args,newTarget);
        auditAudio.push(c);
        return c;
      }});
      if(window.AudioContext)window.AudioContext=observed;
      else window.webkitAudioContext=observed;
    }
  });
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
    // Keep an audible backing note throughout the startup observation window.
    for(const [i,t] of e.getTracks().entries()) t.setEvents([{type:'noteOn',tick:0,midi:48+i*5,velocity:.45},{type:'noteOff',tick:16*480,midi:48+i*5}]);
    window.demoFaults=[];window.addEventListener('sy1-studio-take-error',event=>demoFaults.push(event.detail));
  });
  const record=page.locator('[data-st-action="record"]:visible').first();
  console.log('RECORD BUTTON',await record.evaluate(el=>({html:el.outerHTML,rect:el.getBoundingClientRect().toJSON()})));
  await record.click();
  const status=()=>page.evaluate(()=>{
    const e=SY1_STUDIO.engine,t=e.sharedTransport,c=t?.output?.context;
    return {snapshot:e.getTransportSnapshot(),preparing:e.sharedPreparing,preparingRecord:e.preparingRecord,
      contexts:auditAudio.map(a=>({state:a.state,time:a.currentTime,rate:a.sampleRate})),
      context:c&&{state:c.state,time:c.currentTime,rate:c.sampleRate},graph:t?.graph?.report??null,
      position:t?.position??null,diagnostics:e.getSharedAudioDiagnostics(),faults:demoFaults,errors:auditErrors,
      status:document.querySelector('#st-status')?.textContent};
  });
  let ready=false;
  for(let i=0;i<60;i++){
    const a=await status();
    if(i===0||i%8===0||a.faults.length||a.errors.length)console.log('STARTUP',JSON.stringify(a));
    if(a.snapshot.recording&&a.snapshot.playing&&a.diagnostics?.outputPeak>0){ready=true;break;}
    if(a.faults.length||a.errors.length)break;
    await page.waitForTimeout(250);
  }
  if(!ready){
    console.log('FINAL_STARTUP',JSON.stringify(await status()));
    // Independent audio-clock control in a fresh document: distinguish an
    // unusable laboratory audio sink from the application DSP/recorder path.
    const control=await context.newPage();
    await control.goto(url+'/source-commit.txt');
    await control.setContent('<button id="audio-control">Start independent AudioWorklet control</button>');
    await control.evaluate(()=>{
      document.querySelector('#audio-control').onclick=async()=>{
        try{
          const c=new AudioContext(),before=c.currentTime;
          window.controlContext=c;
          const source=new Blob(["class P extends AudioWorkletProcessor {process(i,o){o[0][0].fill(0.01);if(!this.sent){this.sent=true;this.port.postMessage(currentFrame)}return true}};registerProcessor('audit-control',P)"],{type:'text/javascript'});
          await c.resume();const u=URL.createObjectURL(source);
          await c.audioWorklet.addModule(u);URL.revokeObjectURL(u);
          const n=new AudioWorkletNode(c,'audit-control');
          n.port.onmessage=e=>window.controlFrame=e.data;n.connect(c.destination);
          window.controlNode=n;window.controlBefore=before;
        }catch(e){window.controlError=String(e);}
      };
    });
    await control.locator('#audio-control').click();
    await control.waitForTimeout(1500);
    console.log('INDEPENDENT_AUDIO_CONTROL',JSON.stringify(await control.evaluate(()=>({state:window.controlContext?.state,time:window.controlContext?.currentTime,before:window.controlBefore,frame:window.controlFrame,error:window.controlError}))));
    await control.close();
    throw Error('Public WebKit recording startup did not produce PCM; see diagnostics above');
  }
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
