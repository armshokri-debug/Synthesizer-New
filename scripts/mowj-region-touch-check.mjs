// Trusted touch and mouse input on the exact candidate build; never dispatch synthetic PointerEvents.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-touch-region-')),port=19335;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:1194,height:834,deviceScaleFactor:1,mobile:false});
 await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 await cdp.evaluate(`(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
  const events=[{type:'noteOn',tick:120,midi:60,velocity:.75},{type:'noteOff',tick:600,midi:60}];
  const clip={id:'touch-clip',trackId:'a',startTick:0,length:1920,sourceLength:1920,offset:0,loop:false,events};
  await e.loadProject({...p,bars:8,tracks:[{...first,id:'a',events,regions:[clip]},{...first,id:'b',events:[],regions:[]}],focusedTrackId:'a'});
  e.setLoopEnabled(false);e.regions.grid=120;e.regions.clearSelection();
  const dock=document.querySelector('#st-dock-collapse');
  if(dock?.getAttribute('aria-pressed')==='false')dock.click();
  document.querySelector('[data-st-action="arr-zoom-fit"]')?.click();
  window.regionPointerTrace=[];
  for(const type of ['pointerdown','pointermove','pointerup','pointercancel'])window.addEventListener(type,ev=>regionPointerTrace.push({type,trusted:ev.isTrusted,pointerType:ev.pointerType}),true);
 })()`);
 await sleep(250);
 const state=()=>cdp.evaluate(`(()=>{const e=SY1_STUDIO.engine;return {selected:e.regions.selection(),a:e.regions.regions('a'),b:e.regions.regions('b'),trace:regionPointerTrace}})()`);
 const geom=()=>cdp.evaluate(`(()=>{const el=document.querySelector('[data-region-id="touch-clip"]'),b=el.getBoundingClientRect(),lane=el.closest('[data-st-lane]'),l=lane.getBoundingClientRect(),dest=document.querySelector('[data-st-lane][data-track-id="b"]').getBoundingClientRect(),sc=document.querySelector('#st-arr-scroll').getBoundingClientRect();
 const x=b.left+b.width*.28,y=b.top+Math.min(10,b.height*.2),dx=l.width*1920/SY1_STUDIO.engine.getTotalTicks(),ty=(Math.max(dest.top,sc.top)+Math.min(dest.bottom,sc.bottom))/2;
 const hit=document.elementFromPoint(x,y);
 return {x,y,dx,ty,hit:hit?.closest('[data-region-id]')?.dataset.regionId,edge:!!hit?.closest('[data-region-edge],.st-region-more'),visible:x+dx<sc.right&&ty>=sc.top&&ty<sc.bottom};})()`);
 const touch=(type,x,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'||type==='touchCancel'?[]:[{x,y,id:1}]});
 let g=await geom();assert.equal(g.hit,'touch-clip',JSON.stringify(g));assert.ok(!g.edge&&g.visible,JSON.stringify(g));
 await touch('touchStart',g.x,g.y);await sleep(50);await touch('touchEnd',g.x,g.y);await sleep(420);
 let s=await state();assert.deepEqual(s.selected,['touch-clip'],'trusted tap selects entire region');
 const original=s.a[0];
 async function drag(cross=false){
  const g=await geom();assert.equal(g.hit,'touch-clip');assert.ok(!g.edge&&g.visible,JSON.stringify(g));
  const destY=cross?g.ty:g.y;
  await touch('touchStart',g.x,g.y);
  for(let i=1;i<=8;i++){await touch('touchMove',g.x+g.dx*i/8,g.y+(destY-g.y)*i/8);await sleep(15);}
  await cdp.evaluate("SY1_STUDIO.engine.setTrackVolume('a',.81)");
  await sleep(100);
  assert.equal(await cdp.evaluate("document.querySelectorAll('.st-edit-ghost').length"),1,'live ghost survives engine notification');
  await touch('touchEnd',g.x+g.dx,destY);await sleep(250);
 }
 await drag();s=await state();assert.equal(s.a[0].startTick,1920,'touch moves whole region horizontally');assert.deepEqual(s.a[0].events,original.events);assert.equal(s.a[0].length,original.length);
 await sleep(350);await drag(true);s=await state();assert.equal(s.a.length,0);assert.equal(s.b[0].id,original.id);assert.equal(s.b[0].startTick,3840);assert.deepEqual(s.b[0].events,original.events);assert.equal(s.b[0].length,original.length);
 assert.ok(s.trace.some(e=>e.trusted&&e.pointerType==='touch'&&e.type==='pointermove'));assert.ok(!s.trace.some(e=>e.type==='pointercancel'));
 await cdp.evaluate('SY1_STUDIO.engine.regions.undo()');await sleep(150);s=await state();assert.equal(s.a[0].startTick,1920);assert.equal(s.b.length,0);
 console.log('PASS trusted touch selection, same-track move, cross-track move, render continuity and Undo; original MIDI events preserved',JSON.stringify(s.trace));
 const tap=async(x,y)=>{await touch('touchStart',x,y);await sleep(50);await touch('touchEnd',x,y);await sleep(200);};
 const menuButton=async command=>{
  const q=await cdp.evaluate(`(()=>{const el=document.querySelector('.st-region-menu:not([hidden]) [data-region-command="'+${JSON.stringify(command)}+'"]');if(!el||el.disabled)return null;const b=el.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2,hit:document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)===el||el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))};})()`);
  assert.ok(q?.hit,'visible menu action '+command+' '+JSON.stringify(q));await tap(q.x,q.y);
 };
 // Start with no selected clips and use only visible touch actions.
 await cdp.evaluate("SY1_STUDIO.engine.regions.clearSelection();SY1_STUDIO.engine.setTrackVolume('a',.82)");await sleep(150);
 g=await geom();await tap(g.x,g.y);s=await state();assert.deepEqual(s.selected,['touch-clip']);
 g=await geom();await tap(g.x,g.y);await menuButton('copy');
 assert.equal(await cdp.evaluate('SY1_STUDIO.engine.regions.canPaste()'),true);
 const lanePoint=async(id,tick)=>cdp.evaluate(`(()=>{const lane=document.querySelector('[data-st-lane][data-track-id="'+${JSON.stringify(id)}+'"]'),b=lane.getBoundingClientRect(),sc=document.querySelector('#st-arr-scroll').getBoundingClientRect(),x=b.left+b.width*${tick}/SY1_STUDIO.engine.getTotalTicks(),y=(Math.max(b.top,sc.top)+Math.min(b.bottom,sc.bottom))/2;return {x,y,hit:document.elementFromPoint(x,y)?.closest('[data-st-lane]')?.dataset.trackId,empty:!document.elementFromPoint(x,y)?.closest('[data-region-id]')};})()`);
 const destination=await lanePoint('b',5760);assert.equal(destination.hit,'b');assert.ok(destination.empty);await tap(destination.x,destination.y);
 const target=await cdp.evaluate(`(()=>{const m=document.querySelector('.st-region-menu:not([hidden])');return {id:m?.dataset.destinationTrack,tick:Number(m?.dataset.destinationTick),focused:SY1_STUDIO.engine.getFocusedTrack().id}})()`);
 assert.deepEqual(target,{id:'b',tick:5760,focused:'b'});
 await menuButton('paste');s=await state();assert.equal(s.a.length,1);assert.equal(s.a[0].id,original.id);assert.equal(s.a[0].startTick,1920);
 assert.equal(s.b.length,1);assert.notEqual(s.b[0].id,original.id);assert.equal(s.b[0].startTick,5760);assert.equal(s.b[0].length,original.length);assert.deepEqual(s.b[0].events,original.events);
 const again=await lanePoint('a',7680);assert.equal(again.hit,'a');assert.ok(again.empty);await tap(again.x,again.y);await menuButton('paste');s=await state();
 assert.equal(s.a.length,2);assert.equal(s.a.find(r=>r.id!==original.id).startTick,7680);assert.equal(s.b.length,1);
 await cdp.evaluate('SY1_STUDIO.engine.regions.undo()');await sleep(150);s=await state();assert.equal(s.a.length,1);assert.equal(s.b.length,1);
 console.log('PASS touch Copy menu, exact destination lane and snapped tick, repeat Paste, independent region IDs, intact source and Undo');
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
