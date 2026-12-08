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
  ...(process.env.MOWJ_BROWSER_PROXY?{proxy:{server:process.env.MOWJ_BROWSER_PROXY}}:{})
});
try {
  // Keep the immediate first-Play test, then measure one fresh production
  // WebKit context with a representative pre-Play dwell, on the same runner.
  const scenarios=urls.map(url=>({url,dwellMs:Number(process.env.MOWJ_STUDIO_DWELL_MS??0),label:'immediate'}));
  if(process.env.BROWSER==='webkit'&&!process.env.MOWJ_STUDIO_DWELL_MS&&urls.length){
    scenarios.push({url:urls.at(-1),dwellMs:1000,label:'preactivation'});
    scenarios.push({url:urls.at(-1),dwellMs:1000,label:'idle-renewal'});
  }
  for (const {url,dwellMs,label} of scenarios) {
    const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
    try {
      const page=await context.newPage();
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.on('requestfailed',r=>console.log('REQUEST FAILED',r.url(),r.failure()));
      await page.addInitScript(()=>{
        window.auditContexts=[];window.auditFaults=[];window.auditTaps=[];window.auditWorklets=[];window.auditResumes=[];
        const Original=window.AudioContext||window.webkitAudioContext;
        if(Original){
          const observed=new Proxy(Original,{construct(t,a,n){
            const c=Reflect.construct(t,a,n);auditContexts.push(c);
            const resume=c.resume;
            Object.defineProperty(c,'resume',{configurable:true,value:function(...args){
              auditResumes.push({time:performance.now(),activation:navigator.userActivation?.isActive??null});
              return Reflect.apply(resume,this,args);
            }});
            const worklet=c.audioWorklet;
            if(worklet){
              const add=worklet.addModule;
              Object.defineProperty(worklet,'addModule',{configurable:true,value:function(url,...options){
                const record={url:new URL(String(url),location.href).href,start:performance.now(),end:null,ok:null};
                auditWorklets.push(record);
                return Reflect.apply(add,this,[url,...options]).then(value=>{
                  record.end=performance.now();record.ok=true;return value;
                },error=>{record.end=performance.now();record.ok=false;throw error;});
              }});
            }
            return c;
          }});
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
      await page.goto(new URL(process.env.MOWJ_STARTUP_PROFILE!=='0'?'?studio=1&startupProfile=1':'?studio=1',url).href);
      await page.waitForFunction(()=>!!window.SY1_STUDIO);
      await page.evaluate(async()=>{
        await SY1_STUDIO.ready;SY1_STUDIO.open();
        const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
        await e.loadProject({...p,bars:8,tracks:[{...first,id:'audit-play',regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:7680,midi:60}]}],focusedTrackId:'audit-play'});
        e.setTrackMachine('audit-play','tabriz');e.setLoopEnabled(false);e.setRecordingSettings({countIn:false,metronome:false});e.seekToTick(0);
      });
      if (dwellMs>0) await new Promise(resolve=>setTimeout(resolve,dwellMs));
      let renewalEvidence=null;
      if(label==='idle-renewal'){
        // Simulate the idle deadline, not the probe result: the actual Worker
        // must requalify the real graph, with no renderer replacement.
        await page.waitForFunction(()=>SY1_STUDIO.engine.isSharedStandbyReady(),{},{timeout:12000});
        renewalEvidence=await page.evaluate(async()=>{
          const e=SY1_STUDIO.engine,entry=e.sharedStandby,transport=entry.transport,graph=transport.graph;
          const original=Date.now()-51000;
          transport.firstPreparationAt=original;
          e.scheduleSharedStandby(0);
          for(let i=0;i<400;i++){
            if(e.sharedStandby===entry&&entry.ready&&transport.firstPreparationAt>original+1000){
              if(transport.graph!==graph)throw Error('Idle renewal replaced renderer');
              return {sameGraph:true,renewed:true};
            }
            await new Promise(resolve=>setTimeout(resolve,20));
          }
          throw Error('Exact workload was not renewed before first Play');
        });
      }
      const prePlay=await page.evaluate(()=>({
        standby:SY1_STUDIO.engine.isSharedStandbyReady(),
        playing:SY1_STUDIO.engine.isPlaying(),
        contexts:auditContexts.map(c=>({state:c.state,rate:c.sampleRate,time:c.currentTime})),
        worklets:auditWorklets.map(w=>({...w})),resumes:[...auditResumes]
      }));
      assert.equal(prePlay.playing,false);
      assert.equal(prePlay.resumes.length,0,'Unexpected resume before the first trusted gesture');
      assert.ok(prePlay.contexts.length<=1);
      const status=()=>page.evaluate(()=>{const e=SY1_STUDIO.engine;return {observedAt:performance.now(),playing:e.isPlaying(),tick:e.getTransportSnapshot().currentTick,start:e.getSharedStartDiagnostics(),audio:e.getSharedAudioDiagnostics(),contexts:auditContexts.map(c=>({state:c.state,time:c.currentTime,rate:c.sampleRate})),faults:auditFaults,taps:auditTaps,worklets:auditWorklets.map(w=>({...w})),status:document.querySelector('#st-status')?.textContent};});
      // A real touchscreen gesture, not a synthetic DOM click. Verify the
      // center hit target and enabled state without requiring two consecutive
      // animation frames on a button that can be replaced during startup.
      const tapPlay=async()=>{
        const point=await page.evaluate(()=>{
          const button=[...document.querySelectorAll('#st-play-btn')].find(b=>{
            const r=b.getBoundingClientRect();
            return r.width>0&&r.height>0&&getComputedStyle(b).visibility==='visible';
          });
          if(!button||button.disabled||button.getAttribute('aria-disabled')==='true')return null;
          const r=button.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          const hit=document.elementFromPoint(x,y);
          return hit&&button.contains(hit)?{x,y}:null;
        });
        assert.ok(point,'Play button is not visible, enabled and hit-testable');
        const prior=await page.evaluate(()=>auditTaps.length);
        await page.touchscreen.tap(point.x,point.y);
        const receipt=await page.evaluate(()=>({count:auditTaps.length,last:auditTaps.at(-1)}));
        assert.equal(receipt.count,prior+1,'Physical tap did not reach Play exactly once');
        assert.equal(receipt.last?.trusted,true,'Play tap was not trusted');
      };
      const samples=[];
      for(let i=0;i<(label==='immediate'?3:1);i++){
        try{await tapPlay();}
        catch(error){
          // Do not retry or relax the trusted touch gate. Distinguish a
          // browser/geometry stall from missing audio after a delivered tap.
          let evidence=null;
          try{evidence=await page.evaluate(()=>{
            const b=document.querySelector('#st-play-btn'),r=b?.getBoundingClientRect();
            const top=r?document.elementFromPoint(r.x+r.width/2,r.y+r.height/2):null;
            return {rect:r?.toJSON(),button:b?.outerHTML,hit:top?.outerHTML?.slice(0,400),
              visible:document.visibilityState,contexts:auditContexts.map(c=>({state:c.state,time:c.currentTime})),
              taps:auditTaps,worklets:auditWorklets,pending:SY1_STUDIO.engine.getTransportPending(),
              state:SY1_STUDIO.engine.getTransportSnapshot(),faults:auditFaults};
          });}catch{}
          console.error('MOWJ_STARTUP_TAP_FAILURE',JSON.stringify({browser:process.env.BROWSER,url:url.href,scenario:label,index:i,error:String(error),evidence}));
          throw error;
        }
        await page.waitForFunction(()=>{const e=SY1_STUDIO.engine;return e.isPlaying()&&e.getSharedStartDiagnostics()?.firstPcmMs!=null&&e.getSharedAudioDiagnostics()?.outputPeak>0&&e.getTransportSnapshot().currentTick>0;},{},{timeout:12000});
        const s=await status();
        const tap=s.taps.at(-1);
        assert.ok(tap?.trusted);
        const handlerAt=s.start.trace?.requestEpochMs;
        const origin=await page.evaluate(()=>performance.timeOrigin);
        const tapToHandlerMs=Number.isFinite(handlerAt)?Math.max(0,handlerAt-origin-tap.time):null;
        const tapToRenderedPcmMs=tapToHandlerMs===null?null:tapToHandlerMs+s.start.firstPcmMs;
        samples.push({...s,tapToHandlerMs,tapToRenderedPcmMs,tapToObservedPlayingAndPcmMs:s.observedAt-tap.time});assert.deepEqual(s.faults,[]);assert.equal(s.contexts.length,1);assert.ok(s.start.firstPcmMs>=0);
        const registrations=s.worklets.filter(w=>new URL(w.url).pathname.endsWith('/shared-studio/studio-worklet.mjs'));
        assert.equal(registrations.length,1,JSON.stringify(s.worklets));
        assert.equal(registrations[0].ok,true,JSON.stringify(s.worklets));
        // Opening/playing an arrangement without any audition must not load
        // the independent HQ synth voice processor.
        assert.ok(!s.worklets.some(w=>new URL(w.url).pathname.includes('sy1-processor')),JSON.stringify(s.worklets));
        if(i<2){await page.evaluate(()=>SY1_STUDIO.engine.stop());await page.waitForFunction(()=>!SY1_STUDIO.engine.isPlaying());}
      }
      if (label==='immediate'&&process.env.MOWJ_CHECK_OVERLAPPING_RESTART === "1") {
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
        // A project transition invalidates queued transport intent before its
        // asynchronous storage read completes. Do not start the old project.
        for (const action of ['play','record']) {
          await page.evaluate(async action=>{
            const engine=SY1_STUDIO.engine;
            const stopping=engine.stop();
            const pending=action==='play'?engine.togglePlayback():engine.toggleRecording({midiOnly:true});
            engine.projectSession.invalidate();
            await Promise.all([stopping,pending]);
          },action);
          await page.waitForFunction(()=>{
            const engine=SY1_STUDIO.engine;
            return !engine.isPlaying()&&!engine.isRecording()&&!engine.getTransportPending();
          },null,{timeout:12000});
          assert.deepEqual((await status()).faults,[]);
          // Reestablish a real running graph for the next overlap.
          await tapPlay();
          await page.waitForFunction(()=>SY1_STUDIO.engine.isPlaying()&&SY1_STUDIO.engine.getSharedStartDiagnostics()?.firstPcmMs!=null,null,{timeout:12000});
        }
        console.log('PASS superseded queued Play and Record cannot restart an older project generation');
      }
      const wasmRequests=await page.evaluate(()=>performance.getEntriesByType('resource')
        .filter(entry=>new URL(entry.name).pathname.endsWith('/shared-studio/studio.wasm'))
        .map(entry=>({initiator:entry.initiatorType,start:entry.startTime,end:entry.responseEnd,transferBytes:entry.transferSize})));
      console.log('GEMINI_PARITY',JSON.stringify({browser:process.env.BROWSER,url:url.href,scenario:label,dwellMs,prePlay,renewalEvidence,samples,wasmRequests,errors}));
      assert.deepEqual(errors,[]);
    } finally {await context.close();}
  }
} finally {await browser.close();}
