import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {webkit,devices}=require(process.env.PW_ROOT);
const src=await readFile(new URL('./mowj-arp-record-check.mjs',import.meta.url),'utf8');
const anchor='cdp.evaluate(`(async()=>{';
const end='})()`),new Promise';
assert.equal(src.split(anchor).length,2);assert.equal(src.split(end).length,2);
const expression='(async()=>{'+src.split(anchor)[1].split(end)[0].replace("['nishapur',7,120]","['nishapur',7,120],['sy1',6,120],['baku',5,100],['isfahan',6,110],['konya',7,130]")+'})()';
const browser=await webkit.launch({headless:true});
try{
 const context=await browser.newContext({...devices['iPad Pro 11'],viewport:{width:1194,height:834}});
 const page=await context.newPage();
 page.on('pageerror',e=>console.error('PAGE ERROR',e.message));
 page.on('console',m=>{if(['error','warning'].includes(m.type()))console.log('BROWSER',m.type(),m.text());});
 page.on('requestfailed',r=>console.log('REQUEST FAILED',r.url(),r.failure()));
 await page.goto('http://127.0.0.1:4178/?studio=1');
 await page.waitForFunction(()=>!!window.SY1_STUDIO);
 await page.evaluate(async()=>{await SY1_STUDIO.ready;SY1_STUDIO.open();const b=document.createElement('button');b.id='audit-unlock';b.textContent='Enable audio';b.style.cssText='position:fixed;top:10px;left:10px;z-index:2147483647';document.body.append(b);});
 await page.locator('#audit-unlock').tap();
 await page.locator('#audit-unlock').evaluate(b=>b.remove());
 const result=await page.evaluate(expression);
 assert.deepEqual(result.faults,[]);assert.equal(result.trials.length,11);
 console.log('PASS WEBKIT actual Studio ARP recording',JSON.stringify(result));
}finally{await browser.close();}
