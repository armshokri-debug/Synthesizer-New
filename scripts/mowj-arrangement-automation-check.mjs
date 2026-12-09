import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
const reports=[];
try{
 for(const viewport of [{width:1280,height:800},{width:1024,height:768}]){
  const context=await browser.newContext({viewport,hasTouch:viewport.width===1024});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
  try{
   await page.goto('http://127.0.0.1:4178/?studio=1');await page.waitForFunction(()=>!!window.SY1_STUDIO);
   await page.evaluate(async()=>{
    await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject(),first=p.tracks[0];
    await e.loadProject({...p,bars:8,automation:undefined,tracks:[{...first,id:'a',regions:undefined,events:[{type:'noteOn',tick:0,midi:60,velocity:.5},{type:'noteOff',tick:240,midi:60}]},{...structuredClone(first),id:'b',regions:[],events:[]}],focusedTrackId:'a'});
    window.autoFaults=[];window.addEventListener('sy1-studio-take-error',e=>autoFaults.push(String(e.detail)));
   });
   await page.locator('.mw-edit-tabs [data-st-action="mowj-arrange"]').click();
   const collapse=page.locator('#st-dock-collapse');
   if(await collapse.getAttribute('aria-pressed')==='false')await collapse.click();
   const selector=page.locator('#st-arr-automation');
   assert.equal(await selector.inputValue(),'off');
   const before=await page.evaluate(()=>JSON.stringify(SY1_STUDIO.engine.exportProject().tracks.map(t=>t.regions)));
   await selector.selectOption('volume');
   const lane=page.locator('#st-arr-auto-dock [data-auto-body]');
   await lane.waitFor({state:'visible'});
   const geometry=()=>page.evaluate(()=>{
    const r=document.querySelector('#st-ruler').getBoundingClientRect(),l=document.querySelector('[data-st-lane][data-track-id="a"]').getBoundingClientRect(),a=document.querySelector('#st-arr-auto-dock [data-auto-body]').getBoundingClientRect();
    return {r:r.left,rw:r.width,l:l.left,lw:l.width,a:a.left,aw:a.width};
   });
   const aligned=g=>Math.abs(g.r-g.a)<=2&&Math.abs(g.l-g.a)<=2&&Math.abs(g.rw-g.aw)<=2&&Math.abs(g.lw-g.aw)<=2;
   const fit=await geometry();assert.ok(aligned(fit),JSON.stringify(fit));
   await page.locator('[data-st-action="arr-zoom-in"]').click();
   const zoom=await geometry();assert.ok(aligned(zoom)&&zoom.aw>fit.aw,JSON.stringify(zoom));
   const box=await lane.boundingBox();assert.ok(box&&box.height>20);
   await page.mouse.click(box.x+80,box.y+box.height*.5);
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.a?.volume?.length===1);
   const point=await page.evaluate(()=>SY1_STUDIO.engine.getProjectAutomation().a.volume[0]);
   const grid=await page.evaluate(()=>SY1_STUDIO.engine.regions.grid);
   assert.ok(!grid||point.tick%grid===0);
   await page.locator('#st-arr-auto-dock [data-auto-undo]').click();
   await page.waitForFunction(()=>!SY1_STUDIO.engine.getProjectAutomation()?.a?.volume?.length);
   await page.locator('#st-arr-auto-dock [data-auto-redo]').click();
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.a?.volume?.length===1);
   await selector.selectOption('pan');
   await page.waitForFunction(()=>document.querySelector('#st-arr-auto-dock [data-auto-body]')?.dataset.autoBody==='a:pan');
   const p=await lane.boundingBox();await page.mouse.click(p.x+100,p.y+p.height*.3);
   await page.waitForFunction(()=>SY1_STUDIO.engine.getProjectAutomation()?.a?.pan?.length===1);
   await page.evaluate(()=>SY1_STUDIO.engine.setFocusedTrack('b'));
   await page.waitForFunction(()=>document.querySelector('#st-arr-auto-dock [data-auto-body]')?.dataset.autoBody==='b:pan');
   await page.evaluate(()=>SY1_STUDIO.engine.setFocusedTrack('a'));
   await page.waitForFunction(()=>document.querySelector('#st-arr-auto-dock [data-auto-body]')?.dataset.autoBody==='a:pan');
   const after=await page.evaluate(()=>({regions:JSON.stringify(SY1_STUDIO.engine.exportProject().tracks.map(t=>t.regions)),auto:SY1_STUDIO.engine.getProjectAutomation()}));
   assert.equal(after.regions,before);assert.deepEqual(after.auto.a.volume,[point]);assert.equal(after.auto.a.pan.length,1);assert.ok(!after.auto.b);
   await selector.selectOption('off');assert.equal(await lane.count(),0);
   await page.locator('.mw-edit-tabs [data-st-action="mowj-edit-midi"]').click();
   await page.locator('#st-pr-lane').selectOption('volume');
   await page.waitForFunction(()=>document.querySelector('#st-pr-auto-dock [data-auto-point]')?.dataset.autoPoint===String(SY1_STUDIO.engine.getProjectAutomation().a.volume[0].tick));
   assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>autoFaults),[]);
   reports.push({viewport,fit,zoom,point,regionsPreserved:true,samePianoRollLane:true});
  }finally{await context.close();}
 }
 console.log('PASS aligned arrangement automation with shared Piano Roll data '+JSON.stringify({browser:name,reports}));
}finally{await browser.close();}
