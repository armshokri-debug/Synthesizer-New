import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-auto-ui-')),port=19332;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4179/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  const faults=[];window.addEventListener('sy1-studio-take-error',ev=>faults.push(ev.detail));
  const check=(ok,msg)=>{if(!ok)throw Error(msg+' '+JSON.stringify(faults));};
  await delay(120);
  document.getElementById('st-tab-mixer')?.click();await delay(120);
  const details=document.querySelector('#st-mixer .st-mix-auto-details');
  check(!!details&&!details.open,'automation disclosure defaults closed');
  details.querySelector('summary').click();await delay(80);
  check(details.open,'automation disclosure opens');
  const dock=document.getElementById('st-auto-dock');
  check(!!dock,'automation dock rendered in the mixer');
  const bodies=[...document.querySelectorAll('#st-auto-dock [data-auto-body]')];
  check(bodies.length===2,'two lanes (volume + pan): '+bodies.length);
  const id=e.getFocusedTrack().id;
  const laneOf=param=>e.getProjectAutomation()?.[id]?.[param]??[];
  const body=bodies.find(el=>el.dataset.autoBody.endsWith(':volume'));
  const rect=body.getBoundingClientRect();
  const tap=(el,x,y,type='pointerdown')=>el.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:7,pointerType:'mouse',button:0,clientX:x,clientY:y,isPrimary:true}));
  // Tap at 25% of the lane width: one snapped point appears in the engine.
  const x1=rect.left+rect.width*.25,y=rect.top+rect.height*.5;
  tap(body,x1,y);document.body.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:7,pointerType:'mouse',button:0,clientX:x1,clientY:y,isPrimary:true}));
  await delay(80);
  let lane=laneOf('volume');
  check(lane.length===1,'tap created one point: '+lane.length);
  const firstTick=lane[0].tick,firstValue=lane[0].value;
  // Drag the point one eighth to the right: the engine point moves, none added.
  const handle=document.querySelector('#st-auto-dock [data-auto-point="'+firstTick+'"]');
  check(!!handle,'point handle rendered');
  const hr=handle.getBoundingClientRect();
  const dx=rect.width*.125;
  tap(handle,hr.left+7,hr.top+7);
  document.body.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:7,pointerType:'mouse',clientX:hr.left+7+dx,clientY:hr.top+7,isPrimary:true}));
  document.body.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:7,pointerType:'mouse',button:0,clientX:hr.left+7+dx,clientY:hr.top+7,isPrimary:true}));
  await delay(80);
  lane=laneOf('volume');
  check(lane.length===1,'drag moved instead of duplicating: '+lane.length);
  check(lane[0].tick>firstTick,'dragged point moved right');
  check(Math.abs(lane[0].value-firstValue)<.2,'drag kept the value near the gesture height');
  // Double-click the handle: the curve toggles to stepped in the engine.
  const moved=document.querySelector('#st-auto-dock [data-auto-point="'+lane[0].tick+'"]');
  const mr=moved.getBoundingClientRect();
  moved.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,clientX:mr.left+7,clientY:mr.top+7}));
  await delay(80);
  check(laneOf('volume')[0].curve==='stepped','double-tap toggled the curve to stepped');
  // Select and press Delete: the point is removed from the engine.
  const selected=document.querySelector('#st-auto-dock [data-auto-point="'+laneOf('volume')[0].tick+'"]');
  const sr=selected.getBoundingClientRect();
  tap(selected,sr.left+sr.width/2,sr.top+sr.height/2);
  document.body.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:7,pointerType:'mouse',button:0,clientX:sr.left+sr.width/2,clientY:sr.top+sr.height/2,isPrimary:true}));
  selected.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',code:'Delete',bubbles:true}));
  await delay(80);
  check(laneOf('volume').length===0,'Delete removed the selected point');
  // The dock Undo button restores the deleted point (atomic history).
  document.querySelector('#st-auto-dock [data-auto-undo]')?.click();
  await delay(80);
  lane=laneOf('volume');
  check(lane.length===1&&lane[0].tick>firstTick&&lane[0].curve==='stepped','Undo restored the deleted point');
  check(!document.querySelector('#st-auto-dock [data-auto-undo]').disabled,'undo button enabled after a capture');
  // Pan lane stays separate and untouched by the volume gesture stream.
  check(laneOf('pan').length===0,'pan lane untouched');
  return {ticks:lane.map(p=>p.tick),curve:lane[0].curve,faults};
 })()`);
 assert.deepEqual(result.faults,[]);
 assert.equal(result.curve,'stepped');
 assert.equal(result.ticks.length,1);
 console.log('PASS browser automation dock interaction (create/move/curve/delete/undo)',JSON.stringify(result));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
