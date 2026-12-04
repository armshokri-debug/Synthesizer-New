import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit,devices}=createRequire(import.meta.url)(process.env.PW_ROOT);
const browserType=process.env.BROWSER==='webkit'?webkit:chromium;
const browser=await browserType.launch({headless:true});
try {
  for (const url of ['http://127.0.0.1:3000','http://127.0.0.1:4178']) {
    const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
    try {
      const page=await context.newPage();
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.on('requestfailed',r=>console.log('REQUEST FAILED',r.url(),r.failure()));
      await page.addInitScript(()=>{
        window.auditContexts=[];window.auditFaults=[];window.auditTaps=[];
        const Original=window.AudioContext||window.webkitAudioContext;
        if(Original){
          const observed=new Proxy(Original,{construct(t,a,n){const c=Reflect.construct(t,a,n);auditContexts.push(c);return c;}});
          if(window.AudioContext)window.AudioContext=observed;else window.webkitAudioContext=observed;
        }
        window.addEventListener('sy1-studio-take-error',e=>auditFaults.push(String(e.detail)));
        window.addEventListener('unhandledrejection',e=>auditFaults.push(String(e.reason)));
        document.addEventListener('pointerup',e=>{if(e.target.closest?.('#st-play-btn'))auditTaps.push({trusted:e.isTrusted,time:performance.now()});},true);
      });
      const wasm=await context.request.get(url+'/shared-studio/studio.wasm');
      assert.ok(wasm.ok(),'WASM unavailable');
      const bytes=await wasm.body();
      assert.deepEqual([...bytes.subarray(0,4)],[0,97,115,109]);
      await page.goto(url+'/?studio=1');
      await page.waitForFunction(()=>!!window.SY1_STUDIO);
      await page.evaluate(async()=>{
        await SY1_STUDIO.ready;SY1_STUDIO.open();
        const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
        await e.loadProject({...p,bars:8,tracks:[{...first,id:'audit-play',regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:7680,midi:60}]}],focusedTrackId:'audit-play'});
        e.setTrackMachine('audit-play','tabriz');e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,metronome:false});e.seekToTick(0);
      });
      const status=()=>page.evaluate(()=>{const e=SY1_STUDIO.engine;return {playing:e.isPlaying(),tick:e.getTransportSnapshot().currentTick,start:e.getSharedStartDiagnostics(),audio:e.getSharedAudioDiagnostics(),contexts:auditContexts.map(c=>({state:c.state,time:c.currentTime,rate:c.sampleRate})),faults:auditFaults,taps:auditTaps,status:document.querySelector('#st-status')?.textContent};});
      const samples=[];
      for(let i=0;i<3;i++){
        await page.locator('#st-play-btn:visible').first().tap({timeout:5000});
        await page.waitForFunction(()=>{const e=SY1_STUDIO.engine;return e.isPlaying()&&e.getSharedStartDiagnostics()?.firstPcmMs!=null&&e.getSharedAudioDiagnostics()?.outputPeak>0&&e.getTransportSnapshot().currentTick>0;},{},{timeout:12000});
        const s=await status();samples.push(s);
        assert.ok(s.taps.at(-1)?.trusted);assert.deepEqual(s.faults,[]);assert.equal(s.contexts.length,1);assert.ok(s.start.firstPcmMs>=0);
        if(i<2){await page.evaluate(()=>SY1_STUDIO.engine.stop());await page.waitForFunction(()=>!SY1_STUDIO.engine.isPlaying());}
      }
      console.log('GEMINI_PARITY',JSON.stringify({browser:process.env.BROWSER,url,samples,errors}));
      assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
} finally {await browser.close();}
