import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit,devices}=createRequire(import.meta.url)(process.env.PW_ROOT);
const browserType=process.env.BROWSER==='webkit'?webkit:chromium;
const targets=process.argv.slice(2);
const urls=(targets.length?targets:['http://127.0.0.1:3000','http://127.0.0.1:4178'])
  .map(target=>new URL(target.endsWith('/')?target:target+'/'));
const browser=await browserType.launch({
  headless:true,
  executablePath:process.env.BROWSER==='webkit'?undefined:process.env.SY1_CHROME_BIN,
  // Chromium pauses Web Audio without a gesture; the page's own tap is the
  // gesture this run measures, so the policy must not block the first context.
  args:process.env.BROWSER==='webkit'?[]:['--autoplay-policy=no-user-gesture-required'],
  ...(process.env.MOWJ_BROWSER_PROXY?{proxy:{server:process.env.MOWJ_BROWSER_PROXY}}:{})
});
try {
  for (const url of urls) {
    console.log('GEMINI_BROWSER',JSON.stringify({browser:process.env.BROWSER,url:url.href}));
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
      const wasm=await context.request.get(new URL('shared-studio/studio.wasm',url).href);
      if (process.env.MOWJ_EXPECT_REVISION) {
        const revision=await context.request.get(new URL('source-commit.txt',url).href);
        assert.ok(revision.ok(),'Published revision unavailable');
        assert.equal((await revision.text()).trim(),process.env.MOWJ_EXPECT_REVISION);
      }
      assert.ok(wasm.ok(),'WASM unavailable');
      const bytes=await wasm.body();
      assert.deepEqual([...bytes.subarray(0,4)],[0,97,115,109]);
      await page.goto(new URL(process.env.MOWJ_STARTUP_PROFILE==='1'?'?studio=1&startupProfile=1':'?studio=1',url).href);
      await page.waitForFunction(()=>!!window.SY1_STUDIO);
      await page.evaluate(async()=>{
        await SY1_STUDIO.ready;SY1_STUDIO.open();
        const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
        await e.loadProject({...p,bars:8,tracks:[{...first,id:'audit-play',regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:7680,midi:60}]}],focusedTrackId:'audit-play'});
        e.setTrackMachine('audit-play','tabriz');e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,metronome:false});e.seekToTick(0);
      });
      const dwellMs=Number(process.env.MOWJ_STUDIO_DWELL_MS??0);
      if (dwellMs>0) await new Promise(resolve=>setTimeout(resolve,dwellMs));
      const status=()=>page.evaluate(()=>{const e=SY1_STUDIO.engine;return {observedAt:performance.now(),playing:e.isPlaying(),tick:e.getTransportSnapshot().currentTick,start:e.getSharedStartDiagnostics(),audio:e.getSharedAudioDiagnostics(),contexts:auditContexts.map(c=>({state:c.state,time:c.currentTime,rate:c.sampleRate})),faults:auditFaults,taps:auditTaps,status:document.querySelector('#st-status')?.textContent};});
      const samples=[];
      for(let i=0;i<3;i++){
        await page.locator('#st-play-btn:visible').first().tap({timeout:5000});
        await page.waitForFunction(()=>{const e=SY1_STUDIO.engine;return e.isPlaying()&&e.getSharedStartDiagnostics()?.firstPcmMs!=null&&e.getSharedAudioDiagnostics()?.outputPeak>0&&e.getTransportSnapshot().currentTick>0;},{},{timeout:12000});
        const s=await status();
        const tap=s.taps.at(-1);
        assert.ok(tap?.trusted);
        samples.push({...s,tapToObservedPlayingAndPcmMs:s.observedAt-tap.time});assert.deepEqual(s.faults,[]);assert.equal(s.contexts.length,1);assert.ok(s.start.firstPcmMs>=0);
        if(i<2){await page.evaluate(()=>SY1_STUDIO.engine.stop());await page.waitForFunction(()=>!SY1_STUDIO.engine.isPlaying());}
      }
      if (process.env.MOWJ_CHECK_OVERLAPPING_RESTART === "1") {
        const previousFrame=samples.at(-1).start.firstPcmFrame;
        await page.evaluate(async()=>{
          const engine=SY1_STUDIO.engine;
          await Promise.all([engine.stop(),engine.togglePlayback()]);
        });
        await page.waitForFunction(frame=>{
          const engine=SY1_STUDIO.engine;
          return engine.getSharedStartDiagnostics()?.firstPcmFrame>frame &&
            engine.getSharedAudioDiagnostics()?.outputPeak>0;
        },previousFrame,{timeout:12000});
        const restart=await status();
        assert.deepEqual(restart.faults,[]);
        console.log('GEMINI_OVERLAPPING_RESTART',JSON.stringify({browser:process.env.BROWSER,url:url.href,start:restart.start}));
      }
      const wasmRequests=await page.evaluate(()=>performance.getEntriesByType('resource')
        .filter(entry=>new URL(entry.name).pathname.endsWith('/shared-studio/studio.wasm'))
        .map(entry=>({initiator:entry.initiatorType,start:entry.startTime,end:entry.responseEnd,transferBytes:entry.transferSize})));
      console.log('GEMINI_PARITY',JSON.stringify({browser:process.env.BROWSER,url:url.href,samples,wasmRequests,errors}));
      assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
} finally {await browser.close();}
