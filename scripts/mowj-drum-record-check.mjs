// Public candidate acceptance: actual native WASM transport, not fake clock.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const directory=await mkdtemp(join(tmpdir(),'mowj-drum-record-'));
const port=19319;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+directory,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');
let cdp,watchdog;
try{
  cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
  await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/?studio=1'});
  for(let i=0;i<120&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
  const result=await Promise.race([cdp.evaluate(`(async()=>{
    await SY1_STUDIO.ready;SY1_STUDIO.open();
    const e=SY1_STUDIO.engine,faults=[];
    window.addEventListener('sy1-studio-take-error',x=>faults.push(x.detail));
    const delay=ms=>new Promise(r=>setTimeout(r,ms));
    const check=(ok,msg)=>{if(!ok)throw Error(msg+' '+JSON.stringify(faults));};
    const wait=async(p,name)=>{for(let i=0;i<500;i++){check(!faults.length,name);if(p())return;await delay(20);}throw Error(name+' timeout '+JSON.stringify(e.getTransportSnapshot()));};
    const click=action=>document.querySelector('[data-st-action="'+action+'"]').click();
    const original=e.exportProject(),first=original.tracks[0];
    const second={...structuredClone(first),id:'backing',name:'Backing',armed:false,volume:.15,regions:undefined,events:[{type:'noteOn',tick:1920,midi:60,velocity:.5},{type:'noteOff',tick:2880,midi:60}]};
    await e.loadProject({...original,tracks:[{...first,id:'drum',armed:true,regions:[],events:[]},second],focusedTrackId:'drum'});
    const backing=JSON.stringify(e.exportProject().tracks[1].regions);
    check(e.exportProject().tracks[1].events.length===2,'fixture contains backing MIDI');
    const trials=[];
    for(const [machine,bpm,countIn,steps] of [['kerman',120,false,16],['bushehr',90,true,12],['rasht',150,false,16],['hormoz',110,false,16]]){
      await e.stop();const t=e.getTrack('drum');t.clearEvents();e.setTrackMachine(t.id,machine);
      const bank=t.getTrackDrumBank(),p=bank.patterns[bank.selected];p.len=steps;
      for(const voice of Object.keys(p.steps))p.steps[voice].fill(0);
      p.steps.kick[0]=1;p.steps.kick[4]=2;
      t.setTrackDrumBank(bank);t.setParam('drumSwing',0);e.setBars(4);e.setLoopEnabled(false);e.setBpm(bpm);
      e.setRecordingSettings({countIn,mode:'overdub'});
      e.seekToTick(1920+60);
      // Real instrument Record path. Preview must not survive the transition.
      e.startDrumPreview(t.id);
      await e.record({patternTrackId:t.id,midiOnly:false});
      const transport=e.sharedTransport;
      check(!!transport&&!!e.sharedDrumTake,'prepared capture');
      const score=transport.currentProject.tracks.find(x=>x.trackId===t.id).sharedDrumHits;
      check(score[0].tick===1920&&score[1].tick===2400,'selected measure / tempo PPQ');
      if(countIn){check(t.events.length===0,'count-in must not capture');}
      await wait(()=>e.getTransportSnapshot().currentTick>2500,'record through second beat');
      check(!e.isDrumPreviewEnabled(t.id),'no preview duplication');
      const diag=e.getSharedAudioDiagnostics();
      await e.pause();
      const project=e.exportProject(),events=project.tracks[0].events;
      const starts=events.filter(x=>x.type==='noteOn').map(x=>x.tick);
      check(JSON.stringify(starts)===JSON.stringify([1920,2400]),'captured exact hits '+JSON.stringify(events));
      check(events.filter(x=>x.type==='noteOff').length===2,'two note-off events');
      check(project.tracks[1].events.length===2&&JSON.stringify(project.tracks[1].regions)===backing,'preserve backing MIDI '+JSON.stringify(project.tracks[1]));
      check(e.getLastLiveTake()?.wav?.size>44,'WAV capture');
      check(!e.isLiveDrumEnabled(t.id),'live source off after commit');
      e.seekToTick(1920);await e.play();await wait(()=>e.getTransportSnapshot().currentTick>2000,'recorded playback');
      const replay=e.sharedTransport.currentProject.tracks.find(x=>x.trackId===t.id);
      check(replay.events.filter(x=>x.type==='noteOn').length===2&&!replay.sharedDrumHits,'recorded pattern replayed exactly once');
      await e.stop();trials.push({machine,bpm,countIn,steps,starts,diag});
    }
    // Stop during count-in: no MIDI must be committed.
    const t=e.getTrack('drum');t.clearEvents();e.setRecordingSettings({countIn:true,mode:'overdub'});
    await e.record({patternTrackId:t.id,midiOnly:true});await e.stop();
    check(e.exportProject().tracks[0].events.length===0,'cancelled count-in captured nothing');
    // Loop over the same pattern multiple times, then record exactly once per location.
    e.setRecordingSettings({countIn:false,mode:'overdub'});e.setBars(1);e.setLoopRange(1,1);e.setLoopEnabled(true);e.setBpm(240);
    await e.record({patternTrackId:t.id,midiOnly:true});
    const looping=e.sharedTransport;
    await wait(()=>looping.position.cycle>=2,'two loop cycles');await e.pause();
    check(e.exportProject().tracks[0].events.filter(x=>x.type==='noteOn').length===2,'loop captured twice');
    await e.stop();t.clearEvents();e.setLoopEnabled(false);e.setBars(4);e.setBpm(120);
    e.setLiveDrumEnabled(t.id,true);
    await e.play();await wait(()=>e.getTransportSnapshot().currentTick>150&&e.getTransportSnapshot().currentTick<400,'running drum before punch-in');
    const running=e.sharedTransport,graph=running.graph;
    await e.record({midiOnly:true,patternTrackId:t.id});
    check(e.sharedTransport===running&&running.graph===graph&&e.getTransportSnapshot().currentTick>100,'historical punch-in retains transport');
    await wait(()=>e.getTransportSnapshot().currentTick>550,'capture next running hit');
    const beforeTempo=e.getTransportSnapshot().currentTick;
    e.setBpm(90);
    await wait(()=>e.getBpm()===90,'tempo acknowledged');
    check(e.sharedTransport===running&&running.graph===graph&&e.getTransportSnapshot().currentTick>=beforeTempo,'tempo change retains playback');
    await e.pause();
    const punch=e.exportProject().tracks[0].events.filter(x=>x.type==='noteOn').map(x=>x.tick);
    check(JSON.stringify(punch)===JSON.stringify([480]),'historical punch-in captures only new hits '+JSON.stringify(punch));
    return {trials,punch,faults};
  })()`),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('drum recording watchdog')),90000)})]);
  assert.equal(result.faults.length,0);console.log('PASS sample-clock drum pattern recording',JSON.stringify(result));
}finally{clearTimeout(watchdog);if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
