import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CdpClient,sleep,waitForCdp} from './studio-cdp.mjs';
const dir=await mkdtemp(join(tmpdir(),'mowj-edit-')),port=19331;
const chrome=spawn(process.env.SY1_CHROME_BIN??'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--user-data-dir='+dir,'--remote-debugging-port='+port,'about:blank'],{stdio:'ignore'});
const exited=once(chrome,'exit');let cdp;
try{
 cdp=new CdpClient(await waitForCdp(port));await cdp.connect();await cdp.send('Page.enable');
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:1024,height:700,deviceScaleFactor:1,mobile:false});
 await cdp.send('Page.navigate',{url:process.argv[2]??'http://127.0.0.1:4178/?studio=1'});
 for(let i=0;i<200&&!await cdp.evaluate('!!window.SY1_STUDIO');i++)await sleep(50);
 const result=await cdp.evaluate(`(async()=>{
   await SY1_STUDIO.ready;SY1_STUDIO.open();const e=SY1_STUDIO.engine;
   const check=(v,m)=>{if(!v)throw Error(m)};
   const settle=()=>new Promise(r=>setTimeout(r,80));
   const project=e.exportProject(),first=project.tracks[0];
   await e.loadProject({...project,bars:8,tracks:[{...first,id:'a',regions:[],events:[]},{...first,id:'b',regions:[],events:[]}],focusedTrackId:'a'});
   e.setLoopEnabled(false);e.regions.grid=120;
   // Explicitly collapse the dock and fit the timeline; the fixture must
   // expose both destination lanes, rather than dragging into clipped content.
   const dock=document.querySelector('#st-dock-collapse');
   if(dock?.getAttribute('aria-pressed')==='false')dock.click();
   document.querySelector('[data-st-action="arr-zoom-fit"]')?.click();
   await settle();
   e.regions.create('a',0);e.regions.create('a',1920);e.regions.clearSelection();await settle();
   let clip=document.querySelector('[data-region-id]');
   check(clip,'region visible');
   const box=clip.getBoundingClientRect();
   // Open from a genuine point on the clip; then exercise the actual shared
   // positioning function at the lower-right viewport edge separately.
   clip.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:box.left+box.width/2,clientY:box.top+box.height/2}));
   await settle();
   const menu=document.querySelector('.st-region-menu:not([hidden])');check(menu,'menu visible '+JSON.stringify({active:e.isActive(),clips:document.querySelectorAll('[data-region-id]').length,menus:[...document.querySelectorAll('.st-region-menu')].map(m=>({hidden:m.hidden,buttons:m.querySelectorAll('button').length}))}));
   // A render/scroll restoration must not dismiss the menu.
   document.querySelector('#st-arr-scroll').dispatchEvent(new Event('scroll'));
   await settle();check(!menu.hidden,'menu survives scroll restoration');
   menu.querySelector('summary').click();await settle();
   const m=menu.getBoundingClientRect();
   // Repeat near the bottom-right edge to verify expansion clamps there too.
   const again=document.querySelector('[data-region-id]');
   again.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:innerWidth-12,clientY:innerHeight-12}));
   await settle();check(!menu.hidden,'edge menu visible');
   menu.querySelector('summary').click();await settle();
   const edge=menu.getBoundingClientRect();
   check(edge.top>=0&&edge.left>=0&&edge.bottom<=innerHeight+1&&edge.right<=innerWidth+1,'edge menu fully visible '+JSON.stringify(edge.toJSON()));
   check(m.top>=0&&m.left>=0&&m.bottom<=innerHeight+1&&m.right<=innerWidth+1,'expanded menu inside viewport '+JSON.stringify(m.toJSON()));
   (document.activeElement??menu).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await settle();
   check(menu.hidden,'Escape closes menu');
   clip=document.querySelector('[data-region-id]');
   clip.click();await settle();clip=document.querySelector('[data-region-id].is-selected');clip.focus();
   clip.dispatchEvent(new KeyboardEvent('keydown',{key:'d',metaKey:true,bubbles:true,cancelable:true}));await settle();
   check(e.regions.regions('a').length===3,'Cmd D duplicates region');
   e.regions.undo();await settle();
   check(e.regions.regions('a').length===2,'undo duplicate');
   e.regions.clearSelection();await settle();
   const src=document.querySelector('[data-region-id]'),rect=src.getBoundingClientRect();
   const lane=document.querySelector('[data-st-lane][data-track-id="b"]'),dest=lane.getBoundingClientRect();
   const scroll=document.querySelector('#st-arr-scroll').getBoundingClientRect();
   const px=rect.left+Math.min(rect.width/2,40),py=(Math.max(rect.top,scroll.top)+Math.min(rect.bottom,scroll.bottom))/2;
   const tx=Math.min(px+dest.width/8,scroll.right-16),ty=(Math.max(dest.top,scroll.top)+Math.min(dest.bottom,scroll.bottom))/2;
   const geometry={source:rect.toJSON(),destination:dest.toJSON(),scroll:scroll.toJSON(),px,py,tx,ty};
   check(Math.max(rect.top,scroll.top)<Math.min(rect.bottom,scroll.bottom)&&Math.max(dest.top,scroll.top)<Math.min(dest.bottom,scroll.bottom)&&tx>=dest.left&&tx<dest.right,'fixture lanes visible '+JSON.stringify(geometry));
   const send=(target,type,xx,yy,alt=false)=>target.dispatchEvent(new PointerEvent(type,{pointerId:41,pointerType:'mouse',button:0,buttons:1,bubbles:true,cancelable:true,clientX:xx,clientY:yy,altKey:alt}));
   send(src,'pointerdown',px,py,true);send(src,'pointermove',tx,ty,true);
   const ghost=lane.querySelector('.st-edit-ghost.is-copy');check(ghost,'destination ghost before drop '+JSON.stringify({...geometry,invalid:!!document.querySelector('.st-invalid-drop'),ghosts:document.querySelectorAll('.st-edit-ghost').length,connected:src.isConnected}));
   check(!src.classList.contains('st-edit-source-dim'),'original unchanged in copy preview');
   check(e.regions.regions('b').length===0,'preview not committed');
   send(src,'pointerup',tx,ty,true);await settle();
   check(e.regions.regions('a').length===2&&e.regions.regions('b').length===1,'copy preserves original');
   check(!document.querySelector('.st-edit-ghost'),'ghost removed');
   await new Promise(r=>setTimeout(r,350));
   const header=document.querySelector('.st-track-focus[data-track-id="a"]');
   const hb=header.getBoundingClientRect(),laneB=document.querySelector('[data-st-lane][data-track-id="b"]'),lb=laneB.getBoundingClientRect();
   const sc=document.querySelector('#st-arr-scroll').getBoundingClientRect(),gx=Math.min(lb.left+lb.width*.5,sc.right-16),gy=(Math.max(lb.top,sc.top)+Math.min(lb.bottom,sc.bottom))/2;
   send(header,'pointerdown',hb.left+hb.width/2,hb.top+hb.height/2,true);
   send(header,'pointermove',gx,gy,true);
   check(laneB.querySelectorAll('.st-edit-ghost.is-copy').length===2,'whole-track ghost group');
   send(header,'pointerup',gx,gy,true);await settle();
   check(e.regions.regions('a').length===2&&e.regions.regions('b').length===3,'whole-track copy preserves both originals');
   check(e.regions.selectedRegions().length===2,'new group selected');
   check(!document.querySelector('.st-edit-ghost'),'group ghosts removed');
   // Cancel a move outside the arrangement, without committing any edit.
   const before=JSON.stringify(e.exportProject().tracks.map(t=>t.regions));
   const selected=document.querySelector('[data-region-id].is-selected'),sb=selected.getBoundingClientRect();
   send(selected,'pointerdown',sb.left+20,sb.top+25);
   send(selected,'pointermove',5,5);send(selected,'pointerup',5,5);await settle();
   check(JSON.stringify(e.exportProject().tracks.map(t=>t.regions))===before,'invalid drop did not move data');
   return {menu:m.toJSON(),regions:e.regions.regions('a').length,copies:e.regions.regions('b').length,selected:e.regions.selectedRegions().length};
 })()`);
 console.log('PASS arrangement context menu, duplicate, cross-track Option ghost and whole-track selection',JSON.stringify(result));
}finally{if(chrome.exitCode===null&&chrome.signalCode===null){await Promise.race([cdp?.send('Browser.close').catch(()=>{}),exited,sleep(1500)]);if(chrome.exitCode===null&&chrome.signalCode===null)chrome.kill();}await exited;cdp?.close();await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
