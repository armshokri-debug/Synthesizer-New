import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
try{
 const context=await browser.newContext({viewport:{width:1280,height:800},hasTouch:true});
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto('http://127.0.0.1:4178/?studio=1');await page.waitForFunction(()=>!!window.SY1_STUDIO);
 await page.evaluate(async()=>{
  await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
  await e.loadProject({...p,bars:8,automation:undefined,tracks:[{...first,id:'tools-a',armed:false,regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.5},{type:'noteOff',tick:480,midi:60}]}],focusedTrackId:'tools-a'});
  e.setTrackMachine('tools-a','sy1');
 });
 await page.locator('.mw-edit-tabs [data-st-action="mowj-edit-midi"]').click();
 const grid=page.locator('#st-pr-grid').filter({visible:true}),root=page.locator('#st-piano-roll').filter({visible:true});
 const notes=()=>page.evaluate(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a'));
 const initial=await notes();assert.equal(initial.length,1);
 assert.equal(await root.getAttribute('data-pr-tool'),'pointer');
 const cell=await page.evaluate(()=>{
   const g=document.querySelector('#st-pr-grid'),r=g.getBoundingClientRect(),s=document.querySelector('#st-pr-scroll').getBoundingClientRect();
   for(let x=Math.max(r.left,s.left+85)+30;x<Math.min(r.right,s.right,r.left+r.width/8)-10;x+=18)
    for(let y=Math.max(r.top,s.top)+35;y<Math.min(r.bottom,s.bottom)-10;y+=20){
     const t=document.elementFromPoint(x,y);
     if(t?.closest('#st-pr-grid')&&!t.closest('.st-pr-note'))return {x,y};
    }
   throw Error('No visible empty MIDI cell');
 });
 await page.mouse.click(cell.x,cell.y);assert.deepEqual(await notes(),initial);
 await page.touchscreen.tap(cell.x,cell.y);assert.deepEqual(await notes(),initial);
 await page.locator('#st-pr-pencil').click();assert.equal(await root.getAttribute('data-pr-tool'),'pencil');
 await page.touchscreen.tap(cell.x,cell.y);await page.waitForFunction(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a').length===2);
 await page.locator('#st-pr-pointer').click();assert.equal(await root.getAttribute('data-pr-tool'),'pointer');
 await grid.focus();await page.keyboard.press('Control+a');
 await page.waitForFunction(()=>document.querySelectorAll('#st-pr-notes .is-selected').length===2);
 await page.keyboard.press('Meta+d');await page.waitForFunction(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a').length===4);
 assert.equal(await page.evaluate(()=>document.activeElement?.id),'st-pr-grid');
 await page.keyboard.press('Control+d');await page.waitForFunction(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a').length===6);
 await page.keyboard.press('Meta+z');await page.waitForFunction(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a').length===4);
 await page.locator('#st-pr-options').click();
 assert.ok(await page.locator('.st-pr-edit-options').evaluate(e=>e.open));
 await page.evaluate(()=>SY1_STUDIO.engine.setBpm(121));
 await page.waitForFunction(()=>document.querySelector('.st-pr-edit-options')?.open===true);
 await page.locator('#st-pr-select-all').click();
 await page.locator('#st-pr-duplicate-notes').click();
 await page.waitForFunction(()=>SY1_STUDIO.engine.regions.wholeTrackNotes('tools-a').length===8);
 await grid.focus();await page.keyboard.press('b');assert.equal(await root.getAttribute('data-pr-tool'),'pencil');
 await page.keyboard.press('b');assert.equal(await root.getAttribute('data-pr-tool'),'pointer');
 assert.equal((await notes()).length,8);assert.deepEqual(errors,[]);
 console.log('PASS pointer/pencil mouse+touch, Cmd/Ctrl D and undo, disclosure and toolbar duplicate',JSON.stringify({browser:name,notes:8}));
}finally{await browser.close();}
