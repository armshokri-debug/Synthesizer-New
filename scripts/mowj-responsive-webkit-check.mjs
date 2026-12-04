import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const {webkit,devices}=require(process.env.PW_ROOT);
const browser=await webkit.launch({headless:true});
try{
 const page=await browser.newPage({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
 page.on('pageerror',e=>console.error('PAGE ERROR',e.message));
 await page.goto('http://127.0.0.1:4178/?studio=1');
 await page.waitForFunction(()=>!!window.SY1_STUDIO);
 const src=await readFile(new URL('./mowj-edit-gestures-check.mjs',import.meta.url),'utf8');
 const anchor='cdp.evaluate(`(async()=>{',end='})()`);';
 assert.equal(src.split(anchor).length,2);assert.equal(src.split(end).length,2);
 const arr=await page.evaluate('(async()=>{'+src.split(anchor)[1].split(end)[0]+'})()');
 console.log('PASS WebKit arrangement',JSON.stringify(arr));
 await page.evaluate(()=>{window.faults=[];window.addEventListener('sy1-studio-take-error',e=>faults.push(e.detail));});
 for(const [machine,midi] of [['tabriz',60],['kerman',36]]){
  await page.evaluate(async({machine,midi})=>{
   const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
   await e.loadProject({...p,bars:8,tracks:[{...first,id:'edit',regions:undefined,events:[{type:'noteOn',tick:120,midi,velocity:.75},{type:'noteOff',tick:600,midi}]}],focusedTrackId:'edit'});
   e.setTrackMachine('edit',machine);e.regions.clearSelection();
   document.querySelector('[data-st-action="mowj-edit-midi"]').click();
  },{machine,midi});
  const note=page.locator('#st-pr-notes [data-pr-note-idx]').first();
  await note.scrollIntoViewIfNeeded();
  const g=await note.evaluate(n=>{const b=n.getBoundingClientRect(),root=document.querySelector('#st-piano-roll'),sc=document.querySelector('#st-pr-scroll').getBoundingClientRect();return {x:b.right-2,y:b.top+b.height/2,dx:Number(root.dataset.prWidth)/Number(root.dataset.prTotalTicks)*960,visibleRight:sc.right,originalLeft:b.left};});
  assert.ok(g.x+g.dx<g.visibleRight,JSON.stringify(g));
  await page.keyboard.down('Alt');await page.mouse.move(g.x,g.y);await page.mouse.down();await page.mouse.move(g.x+g.dx,g.y,{steps:8});
  await page.waitForTimeout(150);
  await page.evaluate(()=>SY1_STUDIO.engine.setTrackVolume('edit',.83));
  await page.waitForTimeout(250);
  const visual=await page.evaluate(()=>{
   const n=document.querySelector('#st-pr-notes .st-edit-ghost.is-copy');
   if(!n)return null;
   const b=n.getBoundingClientRect(),s=getComputedStyle(n);
   return {left:b.left,width:b.width,height:b.height,outline:s.outlineStyle,opacity:s.opacity,visibility:s.visibility,notes:SY1_STUDIO.engine.regions.wholeTrackNotes('edit').length};
  });
  assert.ok(visual&&visual.width>1&&visual.height>1,JSON.stringify(visual));
  assert.equal(visual.outline,'dashed');assert.equal(visual.opacity,'1');assert.equal(visual.visibility,'visible');assert.equal(visual.notes,1);
  assert.ok(Math.abs(visual.left-g.originalLeft-g.dx)<3);
  await page.mouse.up();await page.keyboard.up('Alt');
  await page.waitForTimeout(150);
  const notes=await page.evaluate(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('edit'));
  assert.deepEqual(notes.map(n=>[n.startTick,n.endTick]),[[120,600],[1080,1560]]);
  console.log('PASS WebKit real pointer ghost '+machine,JSON.stringify(visual));
 }
 await page.evaluate(async()=>{
  const e=SY1_STUDIO.engine;await e.stop();const p=e.exportProject(),first=p.tracks[0];
  await e.loadProject({...p,bars:8,tracks:[{...first,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.8},{type:'noteOff',tick:1920,midi:60}]}]});
  e.setTrackMachine(e.getTracks()[0].id,'tabriz');e.setRecordingSettings({countIn:false,metronome:false});e.setLoopEnabled(false);e.seekToTick(0);
 });
 const play=async(label)=>{
  await page.locator('[data-st-action="play"]').first().click();
  await page.waitForFunction(()=>{const d=SY1_STUDIO.engine.getSharedStartDiagnostics();return d&&d.appliedMs!==null;},{},{timeout:15000});
  const diag=await page.evaluate(()=>({...SY1_STUDIO.engine.getSharedStartDiagnostics()}));
  await page.waitForFunction(()=>SY1_STUDIO.engine.getSharedAudioDiagnostics()?.outputPeak>.00001,{},{timeout:15000});
  const peak=await page.evaluate(()=>SY1_STUDIO.engine.getSharedAudioDiagnostics().outputPeak);
  await page.evaluate(()=>SY1_STUDIO.engine.stop());
  return {...diag,peak,label};
 };
 const cold=await play('cold'),warm=[];
 for(let i=0;i<3;i++){await page.waitForFunction(()=>SY1_STUDIO.engine.isSharedStandbyReady(),{},{timeout:15000});const d=await play('warm '+i);assert.equal(d.warm,true,JSON.stringify(d));assert.ok(Math.abs(d.leadMs-10)<1&&d.appliedMs<=150,JSON.stringify(d));warm.push(d);}
 assert.deepEqual(await page.evaluate(()=>faults),[]);
 console.log('PASS WebKit prepared normal Play render acknowledgement and PCM',JSON.stringify({cold,warm}));
}finally{await browser.close();}
