import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {webkit,chromium,devices}=require(process.env.PW_ROOT);
const src=await readFile(new URL('./mowj-edit-gestures-check.mjs',import.meta.url),'utf8');
const anchor='cdp.evaluate(`(async()=>{',end='})()`);';
assert.equal(src.split(anchor).length,2);assert.equal(src.split(end).length,2);
const expression='(async()=>{'+src.split(anchor)[1].split(end)[0]+'})()';
for(const [name,type,config] of [
 ['Chromium',chromium,{viewport:{width:1024,height:700}}],
 ['WebKit',webkit,{...devices['iPad Pro 11'],viewport:{width:1194,height:834}}]
]){
 const browser=await type.launch({headless:true});
 try{
  const context=await browser.newContext(config);
  const page=await context.newPage();
  page.on('pageerror',e=>console.error(name,'PAGE ERROR',e.message));
  await page.goto('http://127.0.0.1:4178/?studio=1');
  await page.waitForFunction(()=>!!window.SY1_STUDIO);
  const arrangement=await page.evaluate(expression);
  console.log('PASS '+name+' arrangement',JSON.stringify(arrangement));
  for(const [machine,midi] of [['tabriz',60],['kerman',36]]){
   await page.evaluate(async({machine,midi})=>{
     const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
     await e.loadProject({...p,bars:8,tracks:[{...first,id:'edit',regions:undefined,events:[{type:'noteOn',tick:120,midi,velocity:.75},{type:'noteOff',tick:600,midi}]}],focusedTrackId:'edit'});
     e.setTrackMachine('edit',machine);
     e.regions.clearSelection();
     document.querySelector('[data-st-action="mowj-edit-midi"]').click();
   },{machine,midi});
   const note=page.locator('#st-pr-notes [data-pr-note-idx]').first();
   await note.waitFor({state:'visible'});
   await note.scrollIntoViewIfNeeded();
   const result=await page.evaluate(async()=>{
     const e=SY1_STUDIO.engine,root=document.querySelector('#st-piano-roll'),grid=document.querySelector('#st-pr-grid');
     const note=document.querySelector('#st-pr-notes [data-pr-note-idx]'),b=note.getBoundingClientRect();
     const sc=document.querySelector('#st-pr-scroll').getBoundingClientRect();
     const x=b.left+Math.min(6,b.width/3),y=b.top+b.height/2;
     const dx=Number(root.dataset.prWidth)/Number(root.dataset.prTotalTicks)*960;
     if(x+dx>=sc.right||y<sc.top||y>=sc.bottom)throw Error('note fixture outside visible grid '+JSON.stringify({x,y,dx,scroll:sc.toJSON()}));
     const send=(target,type,xx,yy,alt)=>target.dispatchEvent(new PointerEvent(type,{pointerId:51,pointerType:'mouse',button:0,buttons:1,bubbles:true,cancelable:true,clientX:xx,clientY:yy,altKey:alt}));
     const original=e.regions.wholeTrackNotes('edit');
     if(original.length!==1)throw Error('expected one original note');
     send(note,'pointerdown',x,y,true);send(note,'pointermove',x+dx,y,true);
     const ghost=document.querySelector('#st-pr-notes .st-edit-ghost.is-copy');
     if(!ghost||note.classList.contains('st-edit-source-dim'))throw Error('note copy ghost missing');
     if(e.regions.wholeTrackNotes('edit').length!==1)throw Error('premature note copy');
     send(note,'pointerup',x+dx,y,true);
     await new Promise(r=>setTimeout(r,150));
     const copied=e.regions.wholeTrackNotes('edit');
     if(copied.length!==2||copied[0].startTick!==120||copied[1].startTick!==1080||copied[1].endTick!==1560||copied[1].midi!==copied[0].midi)throw Error('copied notes '+JSON.stringify(copied));
     const focus=document.querySelector('#st-pr-grid');focus.focus({preventScroll:true});
     focus.dispatchEvent(new KeyboardEvent('keydown',{key:'d',metaKey:true,bubbles:true,cancelable:true}));
     await new Promise(r=>setTimeout(r,150));
     const duplicated=e.regions.wholeTrackNotes('edit');
     if(duplicated.length!==3||duplicated[2].startTick!==1560||duplicated[2].endTick!==2040)throw Error('Cmd D note '+JSON.stringify(duplicated));
     if(document.querySelector('.st-edit-ghost'))throw Error('stale ghost');
     return {copied,duplicated};
   });
   console.log('PASS '+name+' '+machine+' note copy and duplicate',JSON.stringify(result));
  }
 }finally{await browser.close();}
}
