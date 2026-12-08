import {describe,expect,test} from "bun:test";
import {createStudioEngine} from "../src/studio/studio-engine";
import {validateStudioProject,parseStudioProjectJson,serializeStudioProject} from "../src/studio/project-io";
import {validateProjectAutomation,requireAutomationRenderer} from "../src/studio/automation-project";

function fails(fn:()=>unknown):boolean {try{fn();return false;}catch{return true;}}
function fixture() {
  const engine=createStudioEngine({isolatedTempo:true,clockNow:()=>0});
  const project=engine.exportProject(), id=project.tracks[0].id;
  const automation={ [id]: { volume:[{tick:120,value:.25,curve:"linear" as const},{tick:1920,value:.8,curve:"stepped" as const}] } };
  return {engine,project,id,automation};
}
describe("automation project persistence boundary",()=>{
  test("legacy projects retain v1; v2 lanes round-trip exactly",()=>{
    const {engine,project,automation}=fixture();
    expect(validateStudioProject(project).ok).toBe(true);
    expect(project.version).toBe(1);
    const result=parseStudioProjectJson(serializeStudioProject({...project,version:2,automation}));
    expect(result.ok).toBe(true);
    if(result.ok){expect(result.project.automation).toEqual(automation);expect(result.project.version).toBe(2);}
    engine.dispose();
  });
  test("rejects unknown tracks, duplicate ticks, out-of-range values and silent version downgrade",()=>{
    const {engine,project,id,automation}=fixture();
    expect(validateStudioProject({...project,automation}).ok).toBe(false);
    expect(validateStudioProject({...project,version:2}).ok).toBe(false);
    for(const bad of [
      {missing:automation[id]},
      {[id]:{volume:[{tick:0,value:2,curve:"linear"}]}},
      {[id]:{volume:[{tick:0,value:.2,curve:"linear"},{tick:0,value:.3,curve:"linear"}]}},
      {[id]:{pan:[{tick:1e9,value:.2,curve:"linear"}]}},
      {[id]:{unrecognized:automation[id].volume}},
      {[id]:{volume:[]}}
    ])expect(validateStudioProject({...project,version:2,automation:bad}).ok).toBe(false);
    engine.dispose();
  });
  test("native candidate accepts mixer lanes but refuses unsupported renderer parameters",()=>{
    const {engine,project,automation}=fixture();
    const snapshot=validateProjectAutomation(automation,project.tracks,project.bars*1920);
    expect(fails(()=>requireAutomationRenderer(snapshot))).toBe(true);
    expect(fails(()=>requireAutomationRenderer(snapshot,true))).toBe(false);
    const unsupported=validateProjectAutomation({[project.tracks[0].id]:{
      "instrument:cutoff":[{tick:0,value:100,curve:"linear" as const}]
    }},project.tracks,project.bars*1920);
    expect(fails(()=>requireAutomationRenderer(unsupported,true))).toBe(true);
    engine.replaceProjectAutomation(automation,engine.projectSession.getGeneration());
    const payload=engine.exportNativePlayback({automationRenderer:true});
    expect(payload.editableProject.version).toBe(2);
    expect(payload.tracks[0].automation).toEqual(automation[project.tracks[0].id]);
    engine.dispose();
  });
  test("validated snapshots are immutable and independent from caller data",()=>{
    const {engine,project,id,automation}=fixture();
    const snapshot=validateProjectAutomation(automation,project.tracks,project.bars*1920);
    automation[id].volume[0].value=.9;
    expect(snapshot[id].volume[0].value).toBe(.25);
    expect(Object.isFrozen(snapshot[id].volume[0])).toBe(true);
    expect(Object.isFrozen(snapshot[id].volume)).toBe(true);
    engine.dispose();
  });
  test("generation checks, duplicate, project replacement and malformed import preserve data",async()=>{
    const {engine,project,id,automation}=fixture();
    const generation=engine.projectSession.getGeneration();
    engine.replaceProjectAutomation(automation,generation);
    expect(engine.exportProject().automation).toEqual(automation);
    const copy=engine.duplicateCurrentProject("Automation copy");
    expect(copy.id===project.id).toBe(false);
    expect(copy.automation).toEqual(automation);
    expect(fails(()=>engine.replaceProjectAutomation({},generation))).toBe(true);
    let rejected=false;try{await engine.loadProject({...copy,automation:{bad:automation[id]}});}catch{rejected=true;}
    expect(rejected).toBe(true);
    expect(engine.exportProject().automation).toEqual(automation);
    // The shared WASM renderer still refuses automation until its ramp inputs exist.
    let blocked=false;try{await engine.bounceSharedArrangementWav();}catch{blocked=true;}
    expect(blocked).toBe(true);
    await engine.createNewProject();
    expect(engine.exportProject().automation).toBe(undefined);
    await engine.loadProject(copy);
    expect(engine.exportProject().automation).toEqual(automation);
    engine.dispose();
  });
  test("lane edits are atomic, undoable and generation-safe",async()=>{
    const {engine,project,id,automation}=fixture();
    const generation=engine.projectSession.getGeneration();
    engine.replaceProjectAutomation(automation,generation);
    expect(engine.getProjectAutomation()).toEqual(automation);
    // One lane replacement preserves the other lane and outside points.
    engine.applyAutomationEdit(id,"pan",[{tick:480,value:.25,curve:"linear"}],generation);
    const after=engine.getProjectAutomation()!;
    expect(after[id].volume).toEqual(automation[id].volume);
    expect(after[id].pan.map(p=>p.tick)).toEqual([480]);
    // Undo restores the exact previous map; redo re-applies the lane edit.
    expect(engine.canAutomationUndo()).toBe(true);
    engine.automationUndo(generation);
    expect(engine.getProjectAutomation()).toEqual(automation);
    expect(engine.canAutomationRedo()).toBe(true);
    engine.automationRedo(generation);
    const redone=engine.getProjectAutomation();
    expect(redone?.[id].pan?.length ?? 0).toBe(1);
    expect(redone?.[id].volume).toEqual(automation[id].volume);
    // Invalid lane data cannot enter the persisted project, and the project
    // state survives the refused transaction untouched.
    expect(fails(()=>engine.applyAutomationEdit(id,"volume",[{tick:0,value:2,curve:"linear"}],generation))).toBe(true);
    expect(engine.getProjectAutomation()?.[id].volume).toEqual(automation[id].volume);
    // A stale generation is refused for edit and undo alike.
    expect(fails(()=>engine.applyAutomationEdit(id,"volume",[{tick:0,value:.5,curve:"linear"}],generation+1))).toBe(true);
    expect(fails(()=>engine.automationUndo(generation+1))).toBe(true);
    // Redo with an empty future is a silent no-op (matching the region editor),
    // so it neither throws nor touches the project.
    const beforeNoopRedo=engine.getProjectAutomation();
    engine.automationRedo(generation+1);
    expect(engine.getProjectAutomation()).toEqual(beforeNoopRedo);
    // History clears across project boundaries.
    engine.automationUndo(generation);
    await engine.createNewProject();
    expect(engine.canAutomationUndo()).toBe(false);
    expect(engine.canAutomationRedo()).toBe(false);
    engine.dispose();
  });
});
