import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium,webkit}=createRequire(import.meta.url)(process.env.PW_ROOT);
const name=process.env.BROWSER==='webkit'?'webkit':'chromium';
const browser=await (name==='webkit'?webkit:chromium).launch({headless:true});
const reports=[];
try{
 for(const viewport of [{width:1280,height:800},{width:1024,height:768},{width:390,height:844}]){
  const context=await browser.newContext({viewport,hasTouch:viewport.width<1100});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
  try{
   await page.goto('http://127.0.0.1:4178/?studio=1');await page.waitForFunction(()=>!!window.SY1_STUDIO);
   await page.evaluate(async()=>{
    await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine,p=e.exportProject();
    const tracks=Array.from({length:12},(_,i)=>({...structuredClone(p.tracks[0]),id:'mix-'+i,name:'Channel '+(i+1),armed:false,midiChannel:0,regions:[],events:[]}));
    await e.loadProject({...p,automation:undefined,tracks,focusedTrackId:'mix-0'});
   });
   await page.locator('#st-tab-mixer').filter({visible:true}).first().click();
   await page.locator('#st-mixer').waitFor({state:'visible'});
   const evidence=await page.evaluate(()=>{
    const root=document.querySelector('#st-mixer'),bank=root.querySelector('.st-mix-channels'),master=root.querySelector('.is-master'),r=bank.getBoundingClientRect(),m=master.getBoundingClientRect();
    const before=m.left;bank.scrollLeft=bank.scrollWidth;
    return {channels:bank.querySelectorAll('[data-mix-track]').length,masterCount:root.querySelectorAll('.is-master.st-mix-strip').length,
     bankRight:r.right,bankWidth:r.width,masterLeft:m.left,masterRight:m.right,masterTop:m.top,bankTop:r.top,after:master.getBoundingClientRect().left,scroll:bank.scrollLeft,viewport:innerWidth,
     collapsed:!root.querySelector('.st-mix-auto-details').open};
   });
   assert.equal(evidence.channels,12);assert.equal(evidence.masterCount,1);assert.ok(evidence.collapsed);
   assert.ok(evidence.bankWidth>0&&evidence.scroll>0&&Math.abs(evidence.masterTop-evidence.bankTop)<2&&evidence.masterLeft>=evidence.bankRight-1&&evidence.masterRight<=evidence.viewport+1&&Math.abs(evidence.masterLeft-evidence.after)<1,JSON.stringify(evidence));
   const mode=page.locator('#st-mixer [data-auto-record-mode]');
   await mode.selectOption('latch');
   await page.waitForFunction(()=>SY1_STUDIO.engine.getAutomationRecordMode()==='latch');
   const disclosure=page.locator('#st-mixer .st-mix-auto-details');
   await disclosure.locator('summary').click();await page.waitForFunction(()=>document.querySelector('#st-mixer .st-mix-auto-details')?.open);
   await page.evaluate(()=>SY1_STUDIO.engine.setFocusedTrack('mix-3'));
   await page.waitForFunction(()=>document.querySelector('#st-mixer [data-auto-dock-track]')?.dataset.autoDockTrack==='mix-3');
   assert.equal(await disclosure.evaluate(element=>element.open),true);
   assert.equal(await mode.inputValue(),'latch');
   await mode.selectOption('off');
   assert.equal(await page.evaluate(()=>SY1_STUDIO.engine.getAutomationRecordMode()),'off');
   assert.deepEqual(errors,[]);
   reports.push({viewport,evidence,mode:'verified',disclosure:'retained'});
  }finally{await context.close();}
 }
 console.log('PASS pinned mixer master, optional automation, scroll and mode selection '+JSON.stringify({browser:name,reports}));
}finally{await browser.close();}
