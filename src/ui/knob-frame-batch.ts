// Only human pointer-drag input, not incoming host automation or MIDI.
// The final pointer value is flushed synchronously before the gesture ends.
export function createKnobFrameBatch(schedule:(f:()=>void)=>number,cancel:(id:number)=>void,apply:(key:string,value:number)=>void){
  let frame:number|null=null,pending:{key:string,value:number}|null=null;
  const flush=()=>{if(frame!==null){cancel(frame);frame=null;}const next=pending;pending=null;if(next)apply(next.key,next.value);};
  return { push(key:string,value:number){if(pending&&pending.key!==key)flush();pending={key,value};if(frame===null)frame=schedule(()=>{frame=null;flush();});},flush };
}
