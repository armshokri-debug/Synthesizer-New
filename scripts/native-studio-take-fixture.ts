import assert from 'node:assert/strict';
import { SY1StudioEngine } from '../src/studio/studio-engine';
import {createNativeStudioControl} from '../src/studio/native-studio-control';
import {projectRecordedStudioTake, type NativeCaptureFrame} from '../src/studio/native-studio-take';
const engine=new SY1StudioEngine({isolatedTempo:true,initialBpm:120});
try {
  engine.setLoopEnabled(false);
  const sent:{name:string,args:any}[]=[];
  const c=createNativeStudioControl(engine,(name,args)=>{sent.push({name,args});return true;});
  c.prepareLocal(0,false);
  let staged:unknown[]=[];
  let saved:ReturnType<typeof engine.exportNativePlayback>|undefined;
  const observe=(frame:NativeCaptureFrame)=>{
    staged.push(...frame.events);
    if(!frame.completedTake)return null;
    const pending=staged;
    staged=[];
    const prepared=engine.exportNativePlayback();
    const result=projectRecordedStudioTake(prepared,0,{...frame,events:pending},"take-"+frame.completedTake);
    if(!result.session){
      c.acceptReceipt({take:frame.completedTake,beat:frame.completedBeat,error:result.error});
      throw Error(result.error);
    }
    const updates=result.changed.map(id=>({id,regions:result.session.editableProject.tracks.find(track=>track.id===id)!.regions!}));
    c.acceptReceipt({take:frame.completedTake,beat:frame.completedBeat,projectId:prepared.editableProject.id,tracks:updates});
    saved=result.session as typeof saved;
    return {take:frame.completedTake,tracks:updates.length};
  };
  const id=c.beginCapture(0), track=engine.getTracks()[0];
  const before=engine.exportProject().tracks[0].regions;
  assert.equal(observe({completedTake:0,overflowTake:0,completedBeat:0,events:[{take:id,generation:1,track:0,tick:12,midi:[144,60,100]}]}),null);
  assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  c.endCapture();
  assert.deepEqual(observe({completedTake:id,overflowTake:0,completedBeat:1,events:[]}),{take:id,tracks:1});
  assert.equal(sent.at(-1)?.name,'nativeStudioAck');
  assert.deepEqual(saved?.editableProject.tracks[0].regions,engine.exportProject().tracks[0].regions);
  assert.deepEqual(track.events,[{type:'noteOn',tick:12,midi:60,velocity:100/127},{type:'noteOff',tick:480,midi:60}]);
  engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  c.prepareLocal(0,false);const invalid=c.beginCapture(0);
  assert.throws(()=>observe({completedTake:invalid,overflowTake:invalid,completedBeat:1,events:[]}),/invalidated/);
  assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  engine.setLoopEnabled(true);engine.setLoopRange(1,1);c.prepareLocal(0,false);const loop=c.beginCapture(0);
  assert.equal(c.isCapturing(),true);
  assert.equal(observe({completedTake:0,overflowTake:0,completedBeat:0,events:[{take:loop,generation:2,track:0,cycle:0,tick:1800,midi:[144,60,100]},{take:loop,generation:2,track:0,cycle:2,tick:100,midi:[144,64,90]}]}),null);
  c.endCapture();
  assert.deepEqual(observe({completedTake:loop,overflowTake:0,completedCycle:2,completedBeat:1,events:[]}),{take:loop,tracks:1});
  assert.deepEqual(track.events,[{type:'noteOn',tick:100,midi:64,velocity:90/127},{type:'noteOff',tick:480,midi:64},{type:'noteOn',tick:1800,midi:60,velocity:100/127},{type:'noteOff',tick:1920,midi:60}]);
  assert.equal(c.isCapturing(),false);engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  // Actual sequencer hits can be delivered after later direct input in the
  // same audio span, and must become one-shot MIDI rather than held notes.
  c.prepareLocal(0,false);const pattern=c.beginCapture(0);
  assert.equal(observe({completedTake:0,overflowTake:0,completedBeat:0,events:[
    {take:pattern,generation:3,track:0,cycle:0,tick:110,midi:[144,60,100]},
    {take:pattern,generation:3,track:0,cycle:0,tick:100,midi:[144,36,90],patternHit:true},
    {take:pattern,generation:3,track:0,cycle:0,tick:120,midi:[128,60,0]}
  ]}),null);
  c.endCapture();
  assert.deepEqual(observe({completedTake:pattern,overflowTake:0,completedCycle:0,completedBeat:1,events:[]}),{take:pattern,tracks:1});
  assert.deepEqual(track.events,[{type:'noteOn',tick:100,midi:36,velocity:90/127},{type:'noteOff',tick:101,midi:36},{type:'noteOn',tick:110,midi:60,velocity:100/127},{type:'noteOff',tick:120,midi:60}]);
  engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  // Generated ARP notes (including their gate lengths) persist as ordinary MIDI.
  c.prepareLocal(0,false);const arp=c.beginCapture(0);
  const arpEvent=(tick:number,midi:number[])=>({take:arp,generation:4,track:0,cycle:0,tick,midi,arpGenerated:true});
  assert.deepEqual(observe({completedTake:arp,overflowTake:0,completedCycle:0,completedBeat:1,events:[
    arpEvent(0,[144,60,100]),arpEvent(58,[128,60,0]),arpEvent(120,[144,72,100]),arpEvent(178,[128,72,0])
  ]}),{take:arp,tracks:1});
  assert.deepEqual(track.events,[{type:'noteOn',tick:0,midi:60,velocity:100/127},{type:'noteOff',tick:58,midi:60},
    {type:'noteOn',tick:120,midi:72,velocity:100/127},{type:'noteOff',tick:178,midi:72}]);
  engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  c.prepareLocal(0,false);const mixed=c.beginCapture(0);
  const input=(tick:number,midi:number[],fromUi:boolean)=>({take:mixed,generation:5,track:0,cycle:0,tick,midi,fromUi});
  assert.deepEqual(observe({completedTake:mixed,overflowTake:0,completedCycle:0,completedBeat:1,events:[
    input(4,[144,60,100],false),input(6,[144,60,100],true),
    input(12,[128,60,0],true),input(19,[128,60,0],false)
  ]}),{take:mixed,tracks:1});
  assert.deepEqual(track.events,[{type:'noteOn',tick:4,midi:60,velocity:100/127},{type:'noteOff',tick:19,midi:60}]);
  engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  c.prepareLocal(0,false);const overlap=c.beginCapture(0);
  assert.deepEqual(observe({completedTake:overlap,overflowTake:0,completedCycle:0,completedBeat:1,events:[
    {...arpEvent(0,[144,60,100]),take:overlap},{...arpEvent(20,[144,60,90]),take:overlap},
    {...arpEvent(30,[128,60,0]),take:overlap},{...arpEvent(40,[128,60,0]),take:overlap}
  ]}),{take:overlap,tracks:1});
  assert.deepEqual(track.events,[{type:'noteOn',tick:0,midi:60,velocity:100/127},{type:'noteOff',tick:40,midi:60}]);
  engine.regions.undo();assert.deepEqual(engine.exportProject().tracks[0].regions,before);
  c.storeProject();assert.equal(sent.at(-1)?.name,'nativeStudioStore');
  c.prepareLocal(0,false);c.beginCapture(0);c.rejectCommand('nativeStudioTransport');
  assert.equal(c.isCapturing(),false);assert.throws(()=>c.beginCapture(0),/unavailable/);
  console.log('PASS: linear and loop take, skipped silent cycle, boundary note closure, atomic undo, overflow rejection, generated ARP gates and overlapping-source closure');
} finally {engine.dispose();}
