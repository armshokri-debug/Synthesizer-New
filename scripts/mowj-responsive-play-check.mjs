import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-responsive-')),port=19333;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:1194,height:834,deviceScaleFactor:1,mobile:false});
 await cdp.send('Page.navigate',{url:'http://127.0.0.1:4178/?studio=1&mixerProfile=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 await cdp.evaluate(`(async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
   window.faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
   const p=e.exportProject(),first=p.tracks[0];
   await e.loadProject({...p,bars:8,tracks:[{...first,id:'edit',regions:undefined,events:[{type:'noteOn',tick:120,midi:60,velocity:.75},{type:'noteOff',tick:600,midi:60}]}],focusedTrackId:'edit'});
   e.setTrackMachine('edit','tabriz');e.regions.clearSelection();
   document.querySelector('[data-st-action="mowj-edit-midi"]').click();
 })()`);
 await sleep(200);
 const geom=await cdp.evaluate(`(()=>{
   window.pointerTrace=[];
   for(const type of ['pointerdown','pointermove','pointerup','pointercancel','gotpointercapture','lostpointercapture','blur','dragstart']){
     window.addEventListener(type,e=>{
       const t=e.target;
       pointerTrace.push({type,id:e.pointerId,x:e.clientX,y:e.clientY,alt:e.altKey,buttons:e.buttons,target:t?.id||t?.className?.baseVal||t?.className||'',ghosts:document.querySelectorAll('.st-edit-ghost').length,invalid:!!document.querySelector('.st-invalid-drop')});
     },true);
   }
   const note=document.querySelector('#st-pr-notes [data-pr-note-idx]');
   note.scrollIntoView({block:'center',inline:'nearest'});
   const b=note.getBoundingClientRect(),root=document.querySelector('#st-piano-roll');
   const x=b.right-2,y=b.top+b.height/2,dx=Number(root.dataset.prWidth)/Number(root.dataset.prTotalTicks)*960;
   const sc=document.querySelector('#st-pr-scroll').getBoundingClientRect(),grid=document.querySelector('#st-pr-grid').getBoundingClientRect();
   return {x,y,dx,hit:!!document.elementFromPoint(x,y)?.closest('[data-pr-note-idx]'),source:b.toJSON(),scroll:sc.toJSON(),grid:grid.toJSON(),viewport:[innerWidth,innerHeight]};
 })()`);
 assert.ok(geom.hit,JSON.stringify(geom));
 const mouse=(type,x,y,buttons,modifiers=1)=>cdp.send('Input.dispatchMouseEvent',{type,x,y,button:type==='mouseMoved'&&!buttons?'none':'left',buttons,modifiers,clickCount:1});
 assert.ok(geom.x+geom.dx<Math.min(geom.scroll.right,geom.grid.right,geom.viewport[0])&&geom.y>=Math.max(geom.scroll.top,geom.grid.top)&&geom.y<Math.min(geom.scroll.bottom,geom.grid.bottom),JSON.stringify(geom));
 await cdp.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Alt',code:'AltLeft',windowsVirtualKeyCode:18,modifiers:1});
 await mouse('mouseMoved',geom.x,geom.y,0);
 await mouse('mousePressed',geom.x,geom.y,1);
 for(let i=1;i<=8;i++){await mouse('mouseMoved',geom.x+geom.dx*i/8,geom.y,1);await sleep(12);}
 await sleep(150);
 const pre=await cdp.evaluate("({ghosts:document.querySelectorAll('#st-pr-notes .st-edit-ghost.is-copy').length,trace:pointerTrace})");
 console.log('pointer preview before notification',JSON.stringify({geom,pre}));
 // A normal engine state notification while the pointer is held must not
 // replace the note grid or erase the preview.
 await cdp.evaluate('SY1_STUDIO.engine.setTrackVolume("edit",.83)');
 await sleep(250);
 const visual=await cdp.evaluate(`(()=>{
   const g=document.querySelector('#st-pr-notes .st-edit-ghost.is-copy'),n=document.querySelector('#st-pr-notes [data-pr-note-idx]');
   if(!g)return {missing:true,notes:document.querySelectorAll('#st-pr-notes [data-pr-note-idx]').length,faults,trace:pointerTrace};
   const b=g.getBoundingClientRect(),s=getComputedStyle(g),old=n.getBoundingClientRect();
   return {box:b.toJSON(),original:old.toJSON(),background:s.backgroundColor,outline:s.outlineStyle,
     opacity:s.opacity,display:s.display,visibility:s.visibility,notes:SY1_STUDIO.engine.regions.wholeTrackNotes('edit'),faults};
 })()`);
 assert.ok(!visual.missing&&visual.box.width>1&&visual.box.height>1,JSON.stringify(visual));
 assert.equal(visual.outline,'dashed');assert.equal(visual.opacity,'1');assert.equal(visual.notes.length,1);
 assert.ok(Math.abs(visual.box.left-visual.original.left-geom.dx)<3,JSON.stringify(visual));
 if(process.env.RUNNER_TEMP){const shot=await cdp.send('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.RUNNER_TEMP,'mowj-piano-ghost.png'),Buffer.from(shot.data,'base64'));}
 await mouse('mouseReleased',geom.x+geom.dx,geom.y,0);
 await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Alt',code:'AltLeft',windowsVirtualKeyCode:18,modifiers:0});
 await sleep(150);
 const notes=await cdp.evaluate("SY1_STUDIO.engine.regions.wholeTrackNotes('edit')");
 assert.deepEqual(notes.map(n=>[n.startTick,n.endTick]),[[120,600],[1080,1560]]);
 console.log('PASS real pointer Option-copy ghost survives held drag and state render',JSON.stringify(visual));
 const evidence=await cdp.evaluate(`(async()=>{
   const e=SY1_STUDIO.engine,wait=async(fn,label)=>{for(let i=0;i<500;i++){if(faults.length)throw Error(label+JSON.stringify(faults));if(fn())return;await new Promise(r=>setTimeout(r,10));}throw Error('timeout '+label);};
   await e.stop();const p=e.exportProject(),first=p.tracks[0];
   await e.loadProject({...p,bars:8,tracks:[{...first,volume:.83,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:1920,midi:60}]}]});
   e.setRecordingSettings({countIn:false,metronome:false});e.setLoopEnabled(false);e.seekToTick(0);
   const play=async(label)=>{
     const start=performance.now();
     document.querySelector('[data-st-action="play"]').click();
     await wait(()=>e.getSharedStartDiagnostics()?.firstPcmMs!==null&&e.getSharedStartDiagnostics()?.firstPcmMs!==undefined,label+' first PCM');
     const observedMs=performance.now()-start,diag={...e.getSharedStartDiagnostics()};
     const graph=e.sharedTransport.graph;
     await wait(()=>e.getSharedAudioDiagnostics()?.outputPeak>.00001,label+' PCM');
     const {outputPeak:peak,outputPeakFrame,windowStartFrame,windowEndFrame}=e.getSharedAudioDiagnostics();
     await wait(()=>!!e.sharedTransport.alignedPCM,label+' aligned PCM');
     const pcm=e.sharedTransport.alignedPCM,receipt=e.getSharedStartDiagnostics();
     if(pcm.gap||pcm.left.length!==8192||pcm.right.length!==8192||pcm.frame!==receipt.transportAppliedFrame||
        pcm.mixerId!==receipt.mixerCommandId||pcm.mixerFrame!==receipt.mixerAppliedFrame||pcm.mixerFrame>pcm.frame)
       throw Error(label+' incorrect PCM or mixer acknowledgement '+JSON.stringify({receipt,frame:pcm.frame,mixerFrame:pcm.mixerFrame,mixerId:pcm.mixerId,gap:pcm.gap}));
     let alignedPeak=0,settledPower=0,settledSamples=0;
     const settled=Math.ceil(pcm.rate*.060);
     for(const channel of [pcm.left,pcm.right])for(let i=0;i<channel.length;i++){
       const sample=channel[i];if(!Number.isFinite(sample))throw Error('non-finite aligned PCM');
       alignedPeak=Math.max(alignedPeak,Math.abs(sample));
       if(i>=settled){settledPower+=sample*sample;settledSamples++;}
     }
     await e.stop();return {...diag,observedMs,peak,outputPeakFrame,windowStartFrame,windowEndFrame,
       alignedPeak,settledRms:Math.sqrt(settledPower/settledSamples),mixerLeadFrames:pcm.frame-pcm.mixerFrame,
       pcm,reused:e.sharedStandby?.transport.graph===graph};
   };
   const compact=({pcm,...summary})=>summary;
   const difference=(a,b)=>{
     let maxAbs=0,power=0,first=-1,count=0;
     for(const key of ['left','right'])for(let i=0;i<a.pcm[key].length;i++){
       const delta=a.pcm[key][i]-b.pcm[key][i];if(delta!==0&&(first<0||i<first))first=i;
       maxAbs=Math.max(maxAbs,Math.abs(delta));power+=delta*delta;count++;
     }
     return {maxAbs,rms:Math.sqrt(power/count),firstDivergentFrame:first};
   };
   const cold=await play('cold'),warm=[];
   for(let i=0;i<5;i++){
     const result=await play('immediate restart '+i);
     if(!result.warm||!result.reused||result.leadMs>4||result.firstPcmMs>100)
       throw Error('immediate PCM startup '+JSON.stringify(result));
     warm.push(result);
   }
   const t=e.getTracks()[0];e.setTrackVolume(t.id,.31);
   const changed=await play('mixer edit');
   const mixerEvidence={reference:compact(warm[0]),changed:compact(changed),
     unchangedRepeats:warm.slice(1).map(r=>({mixerLeadFrames:r.mixerLeadFrames,...difference(warm[0],r)})),
     changedPCM:difference(warm[0],changed)};
   console.log('ALIGNED_MIXER_PCM '+JSON.stringify(mixerEvidence));
   // A live oscillator/effect graph retains phase and state across Stop.
   // Its peak is not a gain oracle: even unchanged repeats differ substantially.
   // Keep the 90% reduction limit on the settled live RMS against EVERY
   // reference repeat. The original peak limit is enforced below with the
   // exact same frozen PCM and retained graph, including its initial ramp.
   mixerEvidence.livePeakRatio=changed.alignedPeak/warm[0].alignedPeak;
   mixerEvidence.liveRmsRatio=changed.settledRms/Math.min(...warm.map(r=>r.settledRms));
   if(!changed.warm||!changed.reused||!warm.every(r=>r.settledRms>1e-5)||
      changed.settledRms<=1e-5||mixerEvidence.liveRmsRatio>=.9)
     throw Error('live mixer update '+JSON.stringify(mixerEvidence));
   t.setEvents([{type:'noteOn',tick:0,midi:67,velocity:.8},{type:'noteOff',tick:1920,midi:67}]);
   const score=await play('score edit');
   if(!score.warm||!score.reused||score.firstPcmMs>100)throw Error('score update '+JSON.stringify(score));
   const p6=e.exportProject(),seed=p6.tracks[0];
   const tracks=Array.from({length:6},(_,i)=>({...structuredClone(seed),id:'latency-'+i,
     armed:i===0,volume:i===0?.5:0,regions:undefined,events:i===0?seed.events:[]}));
   await e.loadProject({...p6,tracks,focusedTrackId:tracks[0].id});
   await wait(()=>e.isSharedStandbyReady(),'six-track prepared graph');
   const six=await play('six tracks');
   if(!six.warm||!six.reused||six.firstPcmMs>150)throw Error('six-track PCM '+JSON.stringify(six));
   // The app itself prepares a real frozen synth stem. Keep one silent live
   // route so this exercises the ordinary mandatory capacity/graph path too.
   // Reuse the same graph and frozen PCM, not a second render of the synth.
   const fp=e.exportProject(),template=structuredClone(fp.tracks[0]);
   const stem={...structuredClone(template),id:'mixer-stem',volume:.83,pan:0,
     mute:false,solo:false,armed:false,midiChannel:0,freezeMode:'frozen',
     regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:1920,midi:60}]};
   const silent={...structuredClone(template),id:'mixer-silent-live',volume:0,pan:0,
     mute:false,solo:false,armed:true,midiChannel:0,freezeMode:'live',regions:undefined,events:[]};
   await e.loadProject({...fp,bars:2,tracks:[silent,stem],focusedTrackId:silent.id});
   e.setLoopEnabled(false);e.seekToTick(0);
   await wait(()=>e.isSharedStandbyReady(),'frozen mixer prepared graph');
   const originalGraph=e.sharedStandby.transport.graph;
   if(originalGraph.report.frozen!==1||originalGraph.report.live!==1)
     throw Error('incorrect mixer control workload '+JSON.stringify(originalGraph.report));
   const fixed=await play('frozen mixer reference');
   const fixedRepeat=await play('frozen mixer unchanged repeat');
   const unchanged=difference(fixed,fixedRepeat);
   if(!fixed.reused||!fixedRepeat.reused||e.sharedStandby.transport.graph!==originalGraph||
      fixed.alignedPeak<=1e-5||unchanged.maxAbs>1e-6)
     throw Error('frozen PCM control not deterministic '+JSON.stringify({fixed:compact(fixed),repeat:compact(fixedRepeat),unchanged}));
   e.setTrackVolume(stem.id,.31);
   const fixedChanged=await play('frozen mixer changed');
   if(!fixedChanged.warm||!fixedChanged.reused||e.sharedStandby.transport.graph!==originalGraph)
     throw Error('mixer replaced deterministic control graph');
   // Same pre-fader samples: compare the full stereo output to the actual
   // frame-anchored 12 ms exponential coefficient ramp, not unrelated peaks.
   const rate=fixed.pcm.rate,target=.31/.83,lead=fixedChanged.mixerLeadFrames;
   if(fixedChanged.pcm.rate!==rate||lead<0)throw Error('invalid frozen mixer timing');
   let maxRampError=0,rampErrorPower=0,samples=0,settledReferencePower=0,settledChangedPower=0;
   for(const channel of ['left','right']){
     const a=fixed.pcm[channel],b=fixedChanged.pcm[channel];
     for(let i=0;i<a.length;i++){
       const expected=a[i]*(target+(1-target)*Math.exp(-(lead+i+1)/(rate*.012)));
       const delta=b[i]-expected;
       maxRampError=Math.max(maxRampError,Math.abs(delta));rampErrorPower+=delta*delta;samples++;
       if(i>=Math.ceil(rate*.060)){settledReferencePower+=a[i]*a[i];settledChangedPower+=b[i]*b[i];}
     }
   }
   const fixedEvidence={reference:compact(fixed),repeat:compact(fixedRepeat),changed:compact(fixedChanged),
     unchanged,maxRampError,rmsRampError:Math.sqrt(rampErrorPower/samples),
     expectedSettledGain:target,settledGain:Math.sqrt(settledChangedPower/settledReferencePower),
     peakRatio:fixedChanged.alignedPeak/fixed.alignedPeak,polledPeakRatio:fixedChanged.peak/fixed.peak};
   // Retain the previous numeric peak gate, with a much stronger causal PCM
   // criterion and exact repeat control. No relaxed gain target or DSP edit.
   if(!Number.isFinite(fixedEvidence.settledGain)||fixedEvidence.peakRatio>=.9||
      fixedEvidence.polledPeakRatio>=.9||Math.abs(fixedEvidence.settledGain-target)>.01||
      maxRampError>1e-5||fixedEvidence.rmsRampError>1e-6)
     throw Error('deterministic mixer PCM '+JSON.stringify(fixedEvidence));
   return {cold:compact(cold),warm:warm.map(compact),changed:compact(changed),score:compact(score),six:compact(six),faults,mixerEvidence,fixedEvidence};
 })()`);
 console.log('PASS immediate repeat Play first actual PCM, retained graph and compatible edits',JSON.stringify(evidence));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
