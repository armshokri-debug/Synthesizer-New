import {writeFileSync} from "node:fs";
import {MACHINES} from "../src/machines";
import {createStudioEngine} from "../src/studio/studio-engine";
const e=createStudioEngine({isolatedTempo:true,initialBpm:120,clockNow:()=>0});
const track=e.getTracks()[0],out=[];
for(const m of MACHINES.filter(m=>m.kind==="synth"))for(const p of m.presets){
  e.setTrackMachinePreset(track.id,m.id,p.id);
  const project=e.exportNativePlayback(),t=project.tracks[0];
  // Dry voice only: existing preset envelopes and ARP retained; wet tails
  // cannot be mistaken for a stuck note. Production patches are not modified.
  t.nativePatch.patch={...t.nativePatch.patch,delayMix:0,revMix:0,chorusMix:0};
  out.push({label:m.id+"/"+p.id,project:{...project,tracks:[t],focusedTrackIndex:0}});
}
writeFileSync(process.argv[2],JSON.stringify(out));
e.dispose();
