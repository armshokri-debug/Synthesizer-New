// Actual V12 state bridge, without GUI or audio device dependencies.
#include "../Source/NativeProductState.h"
#include "host/sy1_engine.hpp"
#include <cassert>
#include <cstdio>
#include <fstream>
#include <iterator>

namespace {
std::string file(const char* path) {
  std::ifstream in(path,std::ios::binary);
  return {std::istreambuf_iterator<char>(in),{}};
}
sy1::product::Patch snapshot(sy1::WaJs& model) {
  sy1::product::Patch patch;
  assert(sy1::product::decodePatch(juce::JSON::parse(juce::String(model.evalString("JSON.stringify(SY1E.nativeProductSnapshot())"))),patch));
  return patch;
}
void call(sy1::WaJs& model,const char* command,const std::string& args) {
  const auto error=model.callEngine(command,args.c_str());
  if(!error.empty())std::fprintf(stderr,"%s: %s\n",command,error.c_str());
  assert(error.empty());
}
}
int main(int argc,char** argv) {
  assert(argc==3);
  const auto shim=file(argv[1]),bundle=file(argv[2]);
  assert(!shim.empty()&&!bundle.empty());
  for(double rate:{44100.,48000.}) {
    std::string error;
    auto prepared=sy1::Sy1Engine::prepare(rate,shim,bundle,"{}",error,true);
    assert(prepared.runtime&&error.empty());
    auto& model=*prepared.runtime;
    auto engine=std::make_unique<sy1::rebuild::Engine>(rate);
    call(model,"setMachine","[\"sy1\"]");
    call(model,"applySynthPreset","[\"acidBass\"]");
    auto original=snapshot(model);
    assert(original.explicitPreset&&original.preset=="acidBass");
    call(model,"setSynthParam","[\"cutoff\",1800]");
    auto custom=snapshot(model);
    assert(!custom.explicitPreset&&custom.preset=="custom");
    assert(sy1::rebuild::productProgramForSnapshot(original.program,custom.program,custom.explicitPreset,false,
      [](int p){return sy1::rebuild::Engine::programMachine(p);})==original.program);
    call(model,"mapCcToParam","[128,\"osc1Wave\"]");
    auto patch=snapshot(model);
    assert(patch.macros[0].key=="osc1Wave"&&patch.macros[0].discrete());
    assert(patch.macros[0].choices.size()==4);
    assert(patch.macros[0].sameTarget(.26,.49));
    assert(!patch.macros[0].sameTarget(.49,.5));
    for(double n:{0.,.24,.25,.49,.5,.74,.75,1.}) {
      call(model,"hostMacro","[0,"+std::to_string(n)+"]");
      const auto choice=model.evalString("String(SY1E.getSynthPatch().osc1Wave)");
      assert(choice==patch.macros[0].choices[sy1::rebuild::productChoiceIndex(n,patch.macros[0].choices.size())]);
      patch.macros[0].apply(*engine,n);
    }
    // Actual QuickJS bridge, plus defensive decoding of the stale legacy
    // tuning table. Explicitly selected Oriental/custom values remain valid.
    call(model,"setMachine","[\"yazd\"]");
    call(model,"applySynthPreset","[\"dawnGlass\"]");
    call(model,"setSynthParam","[\"tuning\",\"shur\"]");
    call(model,"setSynthParam","[\"tuneRoot\",0]");
    call(model,"setSynthParam","[\"scaleAlt\",0]");
    call(model,"setSynthParam","[\"microTone\",\"24tet\"]");
    call(model,"setSynthParam","[\"oriental\",\"off\"]");
    auto standard=snapshot(model);
    for(double cents:standard.tuning)assert(cents==0);
    auto raw=juce::JSON::parse(juce::String(model.evalString("JSON.stringify(SY1E.nativeProductSnapshot())")));
    juce::Array<juce::var> stale;
    for(int note=0;note<128;++note)stale.add(note%12==2?-50:0);
    raw.getDynamicObject()->setProperty("tuning",stale);
    sy1::product::Patch sanitized;
    assert(sy1::product::decodePatch(raw,sanitized));
    for(double cents:sanitized.tuning)assert(cents==0);
    call(model,"setSynthParam","[\"oriental\",\"on\"]");
    auto oriental=snapshot(model);
    for(int note=0;note<128;++note)assert(oriental.tuning[note]==(note%12==2?-50:0));
    call(model,"setSynthParam","[\"microTone\",\"practice\"]");
    assert(std::abs(snapshot(model).tuning[62]+35)<1e-10);
    call(model,"setSynthParam","[\"oriental\",\"off\"]");
    for(double cents:snapshot(model).tuning)assert(cents==0);
    call(model,"setSynthParam","[\"oriental\",\"on\"]");
    call(model,"setSynthParam","[\"tuning\",\"12tet\"]");
    call(model,"setSynthParam","[\"scaleAlt\",3]");
    for(double cents:snapshot(model).tuning)assert(cents==0);
    std::printf("PASS: %.0f Hz: V12 native tuning gate, all 128 notes, legacy stale-table rejection, Shur, practice and explicit 12-TET\n",rate);
    unsigned count=0;
    for(int i=0;i<sy1::rebuild::programCount;++i){
      const auto& factory=sy1::rebuild::factoryPrograms[i];
      if(!*factory.presetId)continue; // The generated machine default is not a V12 preset ID.
      call(model,"setMachine","[\""+std::string(factory.machineId)+"\"]");
      call(model,"applySynthPreset","[\""+std::string(factory.presetId)+"\"]");
      auto actual=snapshot(model);
      if(actual.program!=i)std::fprintf(stderr,"Expected %d, got %d: %s/%s -> %s/%s\n",i,actual.program,factory.machineId,factory.presetId,actual.machine.toRawUTF8(),actual.preset.toRawUTF8());
      assert(actual.program==i&&actual.explicitPreset);
      call(model,"setSynthParam","[\"oriental\",\"off\"]");
      for(double cents:snapshot(model).tuning)assert(cents==0);
      ++count;
    }
    std::printf("PASS: %.0f Hz: real QuickJS V12 snapshot, %u named factory presets, custom-edit selection, macro choice semantics\n",rate,count);
  }
}
