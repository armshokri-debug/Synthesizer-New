import {expect,test} from "bun:test";
import {createStudioEngine} from "../src/studio/studio-engine";
test("keyboard focus loss releases input only; backing notes and transport survive",async()=>{
 let now=0;const e=createStudioEngine({isolatedTempo:true,initialBpm:120,clockNow:()=>now});
 const [a,b]=e.getTracks();b.setEvents([{type:"noteOn",tick:0,midi:55,velocity:.8},{type:"noteOff",tick:1920,midi:55}]);
 const offs:string[]=[];let panics=0;
 for(const t of [a,b]){const off=t.noteOff.bind(t),panic=t.allNotesOff.bind(t);t.noteOff=(m,at)=>{offs.push(t.id+":"+m);off(m,at);};t.allNotesOff=(at,fast)=>{panics++;panic(at,fast);};}
 await e.play();e.liveNoteOn(72);e.setFocusedTrack(b.id);const before=panics;
 e.releaseKeyboardNotes([72,72,66]);e.releaseKeyboardNotes([72]);
 expect(offs).toEqual([a.id+":72"]);expect(panics).toBe(before);expect(e.isPlaying()).toBe(true);
 now=.5;expect(e.getCurrentTick()).toBeCloseTo(480);
 await e.stop();e.dispose();
});
test("pedal-up follows original sustain destination after focus change",()=>{
 const e=createStudioEngine({isolatedTempo:true,clockNow:()=>0});
 const [a,b]=e.getTracks();e.liveCC(64,127);expect(a.getSustainPedal()).toBe(true);
 e.setFocusedTrack(b.id);e.liveCC(64,0);expect(a.getSustainPedal()).toBe(false);expect(b.getSustainPedal()).toBe(false);e.dispose();
});
test("preset switch releases old key ownership without releasing the new focused track",()=>{
 const e=createStudioEngine({isolatedTempo:true,clockNow:()=>0});
 const [a,b]=e.getTracks();const offs:string[]=[];
 for(const t of [a,b]){const off=t.noteOff.bind(t);t.noteOff=(m,at)=>{offs.push(t.id+":"+m);off(m,at);};}
 e.liveNoteOn(60);e.setTrackPreset(a.id,a.presetId);
 expect(offs).toEqual([a.id+":60"]);e.setFocusedTrack(b.id);e.releaseKeyboardNotes([60]);
 expect(offs).toEqual([a.id+":60"]);e.dispose();
});
