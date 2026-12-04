// Exercise the real iPad candidate: the held key must produce separate
// recorded MIDI gates from the rendered WASM ARP, not one input note.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-arp-')),port=19327;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp,watchdog;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await Promise.race([cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
  const delay=ms=>new Promise(r=>setTimeout(r,ms)),faults=[];
  window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const check=(ok,msg)=>{if(!ok)throw Error(msg+' '+JSON.stringify(faults));};
  const wait=async(p,msg)=>{for(let i=0;i<500;i++){check(!faults.length,msg);if(p())return;await delay(20);}throw Error(msg+' '+JSON.stringify(e.getTransportSnapshot()));};
  const p=e.exportProject(),first=p.tracks[0];
  await e.loadProject({...p,tracks:[{...first,id:'arp',armed:true,regions:[],events:[]}],focusedTrackId:'arp'});
  const t=e.getTrack('arp'),trials=[];
  for(const [machine,division,bpm] of [['tabriz',6,120],['yazd',5,90],['merv',7,150],['bam',6,100],['kashan',6,120],['shiraz',5,120],['nishapur',7,120]]){
    await e.stop();t.clearEvents();e.setTrackMachine(t.id,machine);
    for(const [k,v] of Object.entries({arpOn:'on',arpMode:'up',arpRate:division,arpGate:.5,arpSwing:0,arpOct:1,hold:'off'}))t.setParam(k,v);
    e.setBars(4);e.setLoopEnabled(false);e.setBpm(bpm);e.setRecordingSettings({countIn:false,mode:'overdub'});
    await e.record({midiOnly:true});await wait(()=>e.getTransportSnapshot().currentTick>20,'playing');
    const shared=e.sharedTransport;
    e.liveNoteOn(60,.8);
    await wait(()=>t.events.filter(x=>x.type==='noteOn').length>=5,'five ARP gates');
    e.liveNoteOff(60);
    await wait(()=>t.events.filter(x=>x.type==='noteOff').length>=5,'five ARP releases');
    await e.pause();
    const notes=t.getNoteSpans(e.getTotalTicks()),step=division===5?160:division===6?120:80;
    check(notes.length>=5,'recorded note count '+JSON.stringify(notes));
    check(notes.every(n=>n.midi===60&&n.endTick>n.startTick&&n.endTick-n.startTick<=Math.ceil(step*.49)+1),'recorded gate '+JSON.stringify(notes));
    check(notes.every((n,i)=>i===0||Math.abs(n.startTick-notes[i-1].startTick-step)<=1),'exact ARP division '+JSON.stringify(notes));
    check(notes.every(n=>Math.abs(n.startTick/step-Math.round(n.startTick/step))<.0125),'grid phase');
    e.seekToTick(0);await e.play();await wait(()=>e.getTransportSnapshot().currentTick>step*2,'ARP replay');
    check(e.sharedTransport.currentProject.tracks[0].events.filter(x=>x.type==='noteOn').length===notes.length,'timeline is persisted sounding MIDI');
    const peak=e.getSharedAudioDiagnostics()?.outputPeak??0;
    await e.stop();trials.push({machine,division,bpm,notes:notes.map(n=>[n.startTick,n.endTick]),peak});
  }
  // A single held key through a loop produces real repeated gates on both
  // passes, with no fabricated full-length note at the seam.
  t.clearEvents();e.setTrackMachine(t.id,'tabriz');t.setParam('arpOn','on');t.setParam('arpMode','up');t.setParam('arpRate',6);t.setParam('arpGate',.5);t.setParam('arpSwing',0);t.setParam('hold','off');
  e.setBars(1);e.setLoopRange(1,1);e.setLoopEnabled(true);e.setBpm(240);
  await e.record({midiOnly:true});await wait(()=>e.getTransportSnapshot().currentTick>20,'loop playback');e.liveNoteOn(62);
  await wait(()=>e.sharedTransport.position.cycle>=1&&e.getTransportSnapshot().currentTick>400,'second pass');e.liveNoteOff(62);await delay(100);await e.pause();
  const loop=t.getNoteSpans(e.getTotalTicks());check(loop.some(n=>n.startTick===0),'held ARP survives loop seam');
  check(loop.every(n=>n.endTick-n.startTick<=60),'no long seam gates');
  return {trials,loop:loop.map(n=>[n.startTick,n.endTick]),faults};
 })()`),new Promise((_,reject)=>{watchdog=setTimeout(()=>reject(Error('ARP acceptance timeout')),120000)})]);
 assert.deepEqual(result.faults,[]);console.log('PASS actual Studio ARP recording',JSON.stringify(result));
}finally{clearTimeout(watchdog);if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
