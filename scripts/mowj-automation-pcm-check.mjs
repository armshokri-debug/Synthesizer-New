import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const shared=process.argv.includes('--shared');
const dir=await mkdtemp(join(tmpdir(),'mowj-auto-pcm-')),port=19331;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4179/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;const e=SY1_STUDIO.engine;
  const bounce=()=>e.${shared?'bounceSharedArrangementWav':'bounceArrangementWav'}();
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  const faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const rms=(rawBytes,from,to)=>{
    const bytes=rawBytes instanceof Uint8Array?rawBytes:new Uint8Array(rawBytes);
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let off=12;let data=null,depth=24;
    while(off+8<=view.byteLength){const id=String.fromCharCode(view.getUint8(off),view.getUint8(off+1),view.getUint8(off+2),view.getUint8(off+3));
      const size=view.getUint32(off+4,true);
      if(id==='fmt '){depth=view.getUint16(off+22,true);}
      if(id==='data'){data={start:off+8,size};break;}
      off+=8+size+(size%2);}
    if(!data)throw Error('no data chunk');
    if(depth!==16&&depth!==24)throw Error('unexpected bit depth '+depth);
    const bytesPer=depth/8;const total=(data.size/bytesPer)|0;
    const a=Math.max(0,(total*from)|0),b=Math.min(total,(total*to)|0);
    let sum=0;for(let i=a;i<b;i++){let v=0;
      if(depth===24){v=(view.getUint8(data.start+i*3)|view.getUint8(data.start+i*3+1)<<8|view.getUint8(data.start+i*3+2)<<16)<<8;v=(v|0)/2147483648;}
      else{v=view.getInt16(data.start+i*2,true)/32768;}
      sum+=v*v;}
    return Math.sqrt(sum/Math.max(1,b-a));};
  const decode=async take=>{const raw=take.wav instanceof Blob?await take.wav.arrayBuffer():take.wav;
    return raw instanceof ArrayBuffer?new Uint8Array(raw):raw;};
  // One synth track with a simple phrase; automation ramps its fader.
  const base=e.exportProject(),first=base.tracks[0];
  // Repeat the same phrase in every bar; a late silent quarter cannot
  // prove or disprove a rising envelope. Explicit regions are authoritative
  // over legacy events, so omit regions when testing legacy event import.
  const phrase=Array.from({length:8},(_,bar)=>[
    {type:'noteOn',tick:bar*1920,midi:60,velocity:.8},
    {type:'noteOff',tick:bar*1920+1530,midi:60}
  ]).flat();
  const {regions:unusedRegions,...legacyTrack}=first;
  await e.loadProject({...base,bars:8,tracks:[{...legacyTrack,armed:false,events:phrase}],focusedTrackId:first.id});
  e.setBars(8);e.setBpm(120);e.setLoopEnabled(false);e.setTrackVolume(first.id,1);
  const id=e.getTracks()[0].id,total=e.getTotalTicks();
  // A stochastic pad (drift, unison, chorus and reverb) is not an
  // equivalence reference. Use a single dry sine with fixed envelope.
  e.setTrackMachine(id,'sy1');
  for(const [key,value] of Object.entries({
    osc1Wave:'sine',osc1Oct:0,osc2Wave:'sine',osc2Oct:0,osc2Detune:0,oscMix:0,
    sub:0,noise:0,unison:1,uniDetune:0,uniWidth:0,drift:0,cutoff:12000,res:.7,
    envAmt:0,filterDrive:0,aA:.01,aD:.05,aS:1,aR:.05,velSens:0,
    lfoDepth:0,drive:0,delayMix:0,revMix:0,chorusMix:0,arpOn:'off',hold:'off',glide:0,
    polyMode:'poly'
  }))e.setTrackParam(id,key,value);
  e.setTrackPan(id,0);
  // Offline reference first: the same fixture without automation must render
  // audibly, proving the offline renderer itself before any envelope claim.
  e.setTrackVolume(id,1);
  const verified=e.exportProject().tracks[0].events.filter(ev=>ev.type==='noteOn');
  if(verified.length!==8)throw Error('fixture lost MIDI notes: '+verified.length);
  const plainRef=await decode(await bounce());
  const refPeak=rms(plainRef,0,1),refQ1=rms(plainRef,0,.25),refQ4=rms(plainRef,.75,1);
  if(!(refPeak>.001&&refQ1>.001&&refQ4>.001))throw Error('offline reference render is silent or incomplete: '+JSON.stringify({refPeak,refQ1,refQ4,notes:verified.length}));
  // 1) Linear ramp 0.05 -> 0.95: the rendered envelope must rise across quarters.
  const generation=e.projectSession.getGeneration();
  e.replaceProjectAutomation({[id]:{volume:[{tick:0,value:.05,curve:'linear'},{tick:total,value:.95,curve:'linear'}]}},generation);
  const ramped=await bounce();
  const rampedBytes=await decode(ramped);
  const q1=rms(rampedBytes,0,.25),q4=rms(rampedBytes,.75,1);
  const ratio=(q4/refQ4)/(q1/refQ1);
  if(!(q1>0&&ratio>3))throw Error('normalized ramp envelope did not rise: '+JSON.stringify({q1,q4,refQ1,refQ4,ratio,frames:ramped.frames}));
  // 2) A constant automation lane renders exactly like the static fader value.
  e.replaceProjectAutomation({[id]:{volume:[{tick:0,value:.5,curve:'stepped'}]}},e.projectSession.getGeneration());
  const constant=await decode(await bounce());
  e.replaceProjectAutomation({},e.projectSession.getGeneration());
  e.setTrackVolume(id,.5);
  const plain=await decode(await bounce());
  const repeated=await decode(await bounce());
  const rc=rms(constant,0,1),rp=rms(plain,0,1),repeatRms=rms(repeated,0,1);
  if(!(rp>.001&&Math.abs(repeatRms/rp-1)<.01))throw Error('static reference not repeatable: '+JSON.stringify({rp,repeatRms,rc}));
  if(!(rc>.001))throw Error('constant automation silent');
  if(!(Math.abs(rc/rp-1)<.02))throw Error('constant automation != static fader: '+rc.toFixed(5)+' vs '+rp.toFixed(5));
  return {refPeak,refQ1,refQ4,q1,q4,ratio,rc,rp,repeatRms,faults};
 })()`);
 assert.ok(result.ratio>3,'rising envelope ratio '+result.ratio);
 assert.ok(Math.abs(result.rc/result.rp-1)<.02);
 assert.ok(Math.abs(result.repeatRms/result.rp-1)<.01);
 assert.deepEqual(result.faults,[]);
 console.log('PASS browser automation PCM ('+(shared?'shared WASM':'local Web Audio')+' offline bounce envelope + constant-lane equivalence)',JSON.stringify(result));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
