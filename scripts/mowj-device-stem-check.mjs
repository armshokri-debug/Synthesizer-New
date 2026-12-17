import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
try{
 const page=await browser.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto('http://127.0.0.1:4178/?studio=1');await page.waitForFunction(()=>!!window.SY1_STUDIO);
 const result=await page.evaluate(async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();
   const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
   const lane=(a,b)=>[{tick:0,value:a,curve:'linear'},{tick:480,value:b,curve:'stepped'}];
   const tracks=['a','b'].map((id,i)=>({...structuredClone(first),id,name:'Stem '+id,mute:i===1,solo:false,armed:false,volume:.25,midiChannel:0,regions:undefined,events:[{type:'noteOn',tick:0,midi:60+i*7,velocity:.5},{type:'noteOff',tick:960,midi:60+i*7}]}));
   await e.loadProject({...p,bars:1,bpm:120,focusedTrackId:'a',tracks,automation:undefined});
   e.setTrackMachine('a','sy1');e.setTrackMachine('b','sy1');
   e.replaceProjectAutomation({a:{'instrument:cutoff':lane(1000,5000),'fx:revMix':lane(.1,.4),volume:lane(.2,.3)},b:{'fx:delayMix':lane(.1,.5)}},e.projectSession.getGeneration());
   // savedAt is generated on every export and is not editable content.
   const content=()=>{const {savedAt,...editable}=e.exportProject();return JSON.stringify(editable);};
   const snapshot=content();
   const check=async stems=>Promise.all(stems.map(async s=>{
     const bytes=new Uint8Array(await s.wav.arrayBuffer()),v=new DataView(bytes.buffer);
     const text=(at,n)=>String.fromCharCode(...bytes.subarray(at,at+n));
     if(text(0,4)!=='RIFF'||text(8,4)!=='WAVE'||v.getUint16(20,true)!==1||v.getUint16(22,true)!==2||v.getUint16(34,true)!==24||v.getUint32(24,true)!==s.sampleRate||v.getUint32(40,true)!==s.frames*6||bytes.length!==44+s.frames*6)throw Error('Invalid WAV');
     if(!bytes.subarray(44).some(n=>n!==0))throw Error('Silent stem');
     return {id:s.trackId,frames:s.frames,rate:s.sampleRate,bytes:bytes.length};
   }));
   const normal=await check(await e.bounceTrackStemsWav({sampleRate:44100}));
   const all=await check(await e.bounceTrackStemsWav({sampleRate:48000,includeMuted:true}));
   let rejected=false;try{await e.bounceTrackStemsWav({tailSec:1});}catch(err){rejected=String(err).includes('full arrangement');}
   if(!rejected)throw Error('Stem export ignored unsupported tail range');
   if(content()!==snapshot)throw Error('Stem export modified editable project content');
   return {normal,all,rejected};
 });
 assert.deepEqual(result.normal.map(t=>t.id),['a']);
 assert.deepEqual(result.all.map(t=>t.id),['a','b']);
 assert.ok(result.normal.every(t=>t.rate===44100)&&result.all.every(t=>t.rate===48000));
 assert.deepEqual(errors,[]);
 console.log('PASS actual browser device stem worker, 24-bit WAV, mute selection, both rates and immutable project',JSON.stringify({browser:name,...result}));
}finally{await browser.close();}
