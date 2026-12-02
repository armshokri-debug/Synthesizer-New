import assert from 'node:assert/strict';
import {noteOn,noteOff} from '../src/engine/synth';
import {setMirrorSink,runUnmirrored} from '../src/engine/mirror';
// The actual exported keyboard API and the exact JSON serialization of the
// WebView bridge; no browser audio is required for this control-side test.
(globalThis as any).window={};
const messages:{name:string,args:unknown[]}[]=[];
setMirrorSink((name,args)=>messages.push({name,args:JSON.parse(JSON.stringify(args))}));
try {
  noteOn(60,undefined); // targetNoteOn(m, vel) with no pointer velocity
  noteOn(61);
  noteOn(62,.8);
  noteOn(63,0); // explicit zero must not be turned into a note attack
  noteOff(60);
  runUnmirrored(()=>noteOn(64,.8)); // host feedback must not echo
  assert.deepEqual(messages,[{name:'noteOn',args:[60,1]},{name:'noteOn',args:[61,1]},{name:'noteOn',args:[62,.8]},{name:'noteOn',args:[63,0]},{name:'noteOff',args:[60]}]);
  console.log('PASS: actual UI note API sends default velocity, preserves zero, note-off and host feedback isolation');
}finally{setMirrorSink(null);}
