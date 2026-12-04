/** Body-portaled context menu, measured on every content/viewport change.
 * Layout coordinates are used with the visual viewport on mobile and zoom. */
export function placeStudioMenu(menu:HTMLElement,x:number,y:number):void {
  const v=window.visualViewport, margin=8;
  const left=v?.offsetLeft??0,top=v?.offsetTop??0;
  const width=v?.width??window.innerWidth,height=v?.height??window.innerHeight;
  menu.style.maxWidth=Math.max(0,width-2*margin)+"px";
  menu.style.maxHeight=Math.max(0,height-2*margin)+"px";
  const w=menu.offsetWidth,h=menu.offsetHeight;
  const fit=(anchor:number,size:number,origin:number,extent:number)=>{
    const lo=origin+margin,hi=Math.max(lo,origin+extent-margin-size);
    return Math.max(lo,Math.min(hi,anchor+size<=origin+extent-margin?anchor:anchor-size));
  };
  menu.style.left=fit(x,w,left,width)+"px";
  menu.style.top=fit(y,h,top,height)+"px";
}
export function studioMenuPositioner(menu:HTMLElement){
  let anchor:{x:number;y:number}|null=null;
  const update=()=>{if(anchor&&!menu.hidden)placeStudioMenu(menu,anchor.x,anchor.y);};
  const close=()=>{anchor=null;menu.hidden=true;};
  const observer=new ResizeObserver(update);observer.observe(menu);
  menu.addEventListener("toggle",update,true);
  window.addEventListener("resize",update);
  window.visualViewport?.addEventListener("resize",update);
  window.visualViewport?.addEventListener("scroll",update);
  window.addEventListener("blur",close);
  document.addEventListener("sy1-view-change",close);
  document.addEventListener("scroll",event=>{
    // Restoring the arrangement's scroll position during a render also
    // emits scroll. Keep the portal open and re-clamp its viewport position.
    if(event.target instanceof Node&&menu.contains(event.target))return;
    update();
  },true);
  return {open(x:number,y:number){anchor={x,y};menu.hidden=false;menu.scrollTop=0;update();},close,update};
}
/** Non-interactive copy/move preview. Never duplicates DOM ids, controls,
 * selection or note hit targets. The real edit is committed only on drop. */
export function dragGhost(source:HTMLElement,host:HTMLElement):HTMLElement{
  const clone=source.cloneNode(true) as HTMLElement;
  clone.removeAttribute("id");clone.removeAttribute("role");clone.removeAttribute("tabindex");
  clone.removeAttribute("data-region-id");clone.removeAttribute("data-pr-note-idx");
  clone.removeAttribute("aria-pressed");clone.setAttribute("aria-hidden","true");
  clone.classList.remove("is-selected","is-dragging");clone.classList.add("st-edit-ghost");
  clone.querySelectorAll("button,[data-region-edge],[data-pr-resize]").forEach(el=>el.remove());
  clone.querySelectorAll("[id]").forEach(el=>el.removeAttribute("id"));
  host.append(clone);return clone;
}
