import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const type=process.env.BROWSER==='webkit'?webkit:chromium;
const browser=await type.launch({headless:true,...(process.env.BROWSER==='webkit'?{}:{args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']})});
let page;
const errors=[];
try {
 page=await browser.newPage({...(process.env.BROWSER==='webkit'?{}:{permissions:['microphone']})});
 page.on('pageerror',e=>errors.push(String(e)));
 if(process.env.BROWSER==='webkit')await page.addInitScript(()=>{
   // Use one gesture-activated AudioContext; creating a second context after
   // awaiting resume can be blocked by browser autoplay policy.
   const Original=window.AudioContext;
   let current;
   window.AudioContext=new Proxy(Original,{construct(target,args){current=Reflect.construct(target,args);return current;}});
   Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:async()=>{
     if(!current||current.state!=='running')throw Error('Synthetic source context not active');
     const destination=current.createMediaStreamDestination(), tone=current.createOscillator(), gain=current.createGain();
     gain.gain.value=.2;tone.connect(gain);gain.connect(destination);tone.start();
     const track=destination.stream.getAudioTracks()[0], stop=track.stop.bind(track);
     track.stop=()=>{stop();try{tone.stop();tone.disconnect();gain.disconnect();}catch{}};
     return destination.stream;
   }});
 });
 await page.goto('http://127.0.0.1:4178/audio-input-lab.html');
 await page.locator('#record').click();
 await page.waitForFunction(()=>/Recording input|Recording stopped/.test(document.querySelector('#status').textContent),{},{timeout:15000});
 assert.match(await page.locator('#status').textContent(),/Recording input/);
 await page.waitForTimeout(650);
 await page.locator('#stop').click();
 await page.waitForFunction(()=>document.querySelector('article[data-saved="true"]')||/Recording stopped|Save failed/.test(document.querySelector('#status').textContent),{},{timeout:15000});
 assert.equal(await page.locator('article[data-saved="true"]').count(),1,await page.locator('#status').textContent());
 const id=await page.locator('article').getAttribute('data-asset');
 assert.ok(id);
 // Verify non-silent captured PCM, rather than only a successful empty container.
 const info=await page.evaluate(async()=>{
   const response=await fetch(document.querySelector('audio').src);
   const raw=new Uint8Array(await response.arrayBuffer());
   const dv=new DataView(raw.buffer);
   let peak=0;for(let i=44;i+2<raw.length;i+=3){let x=raw[i]|(raw[i+1]<<8)|(raw[i+2]<<16);if(x&0x800000)x-=0x1000000;peak=Math.max(peak,Math.abs(x)/8388608);}
   return {frames:dv.getUint32(40,true)/6,rate:dv.getUint32(24,true),peak};
 });
 assert.ok(info.frames/info.rate>.3&&info.frames/info.rate<2,JSON.stringify(info));
 assert.ok(info.peak>.01&&info.peak<=1,JSON.stringify(info));
 await page.getByRole('button',{name:'Play take'}).click();
 await page.waitForFunction(()=>document.querySelector('audio').currentTime>0);
 const original=await page.evaluate(async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await (await fetch(document.querySelector('audio').src)).arrayBuffer()))));
 await page.reload();
 await page.locator('article[data-saved="true"]').waitFor({timeout:15000});
 assert.equal(await page.locator('article').getAttribute('data-asset'),id);
 assert.equal(await page.locator('article').count(),1);
 assert.equal(await page.locator('canvas').count(),1);
 const restored=await page.evaluate(async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await (await fetch(document.querySelector('audio').src)).arrayBuffer()))));
 assert.deepEqual(restored,original,'WAV bytes changed after reload');
 assert.equal(errors.length,0,errors.join('\n'));
 console.log('PASS external audio: synthetic stream, real worklet, non-silent WAV, waveform, playback, IndexedDB recovery',process.env.BROWSER,info);
} catch(error) {
 console.error('AUDIO_INPUT_LAB_FAILURE',process.env.BROWSER,{status:await page?.locator('#status').textContent({timeout:1000}).catch(()=>null),errors});
 throw error;
}finally{await browser.close();}
