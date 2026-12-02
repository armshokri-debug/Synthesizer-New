
/* Geometry only: keep original controls in the synth panel so every existing
   delegated click handler, preset update and Studio transition stays intact. */
(()=>{
 const shell=document.querySelector('.sy1-shell'),host=document.getElementById('sy1-panel'),bar=document.querySelector('.kb-bar'),orient=document.getElementById('kb-oriental'),strip=document.querySelector('.kb-strip');
 if(!shell||!host||!bar||!orient||!strip)return;
 let pending=0,watchedPanel=null;
 const refresh=()=>{
  pending=0;
  const panel=host.querySelector('.synth-panel:is([data-machine=sy1],[data-machine=yazd],[data-machine=tabriz],[data-machine=bam],[data-machine=isfahan],[data-machine=shiraz])[data-tehran-view=main]');
  if(watchedPanel!==panel){if(watchedPanel)ro?.unobserve(watchedPanel);watchedPanel=panel;if(panel)ro?.observe(panel);}
  if(!panel||host.hidden||document.documentElement.classList.contains('is-plugin')||!window.matchMedia('(orientation: landscape) and (min-width: 760px)').matches){delete shell.dataset.tehranDocked;return;}
  const pr=panel.getBoundingClientRect(),br=bar.getBoundingClientRect(),sr=strip.getBoundingClientRect(),or=orient.getBoundingClientRect();
  const start=Math.ceil(Math.max(sr.right,or.right))+8,end=Math.floor(br.right)-8,space=end-start-72-12;
  if(!pr.width||!br.width||space<170){delete shell.dataset.tehranDocked;return;}
  const set=(name,value)=>{const v=Math.round(value)+'px';if(shell.style.getPropertyValue(name)!==v)shell.style.setProperty(name,v)};
  set('--tehran-dock-y',br.top-pr.top-panel.clientTop+(br.height-36)/2);
  set('--tehran-studio-x',start-pr.left-panel.clientLeft);
  set('--tehran-dock-right',pr.right-panel.clientLeft-end);
  set('--tehran-preset-width',Math.min(244,space));
  shell.dataset.tehranDocked='true';
 };
 const schedule=()=>{if(!pending)pending=requestAnimationFrame(refresh)};
 const ro=typeof ResizeObserver==='function'?new ResizeObserver(schedule):null;
 for(const e of [bar,orient,strip])ro?.observe(e);
 new MutationObserver(schedule).observe(host,{childList:true,attributes:true,attributeFilter:['hidden','data-studio-instrument']});
 window.addEventListener('resize',schedule,{passive:true});
 document.addEventListener('sy1-view-change',schedule);
 schedule();
})();


(()=>{const b=document.getElementById('tehran-keys-size'),shell=document.querySelector('.sy1-shell');if(!b||!shell)return;b.addEventListener('click',()=>{const compact=shell.dataset.tehranCompact!=='true';shell.dataset.tehranCompact=String(compact);b.setAttribute('aria-pressed',String(compact));b.querySelector('span').textContent=compact?'Keys Full':'Keys ½';});})();
