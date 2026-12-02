// Actual V12 control model snapshot -> native Studio prepared-playback decoder.
#include "../Source/NativeStudioPlayback.h"
#include "host/sy1_engine.hpp"
#include <cassert>
#include <cstdio>
#include <fstream>
static std::string readFile(const char* name){std::ifstream f(name,std::ios::binary);return {std::istreambuf_iterator<char>(f),{}};}
int main(int argc,char** argv){
 assert(argc==3||argc==4);
 for(double rate:{44100.,48000.}){
  std::string error;
  auto model=sy1::Sy1Engine::prepare(rate,readFile(argv[1]),readFile(argv[2]),"{}",error,true);
  assert(model.runtime&&error.empty());
  auto payload=juce::JSON::parse(R"({"format":"sy1-native-studio-playback","version":1,"masterTrimDb":-3,"tracks":[]})");
  juce::Array<juce::var> tracks;
  for(const auto* id:{"sy1","tabriz","kashan","bushehr"}){
   const auto args=std::string("[\"")+id+"\"]";
   assert(model.runtime->callEngine("setMachine",args.c_str()).empty());
   auto nativePatch=juce::JSON::parse(juce::String(model.runtime->evalString("JSON.stringify(SY1E.nativeProductSnapshot())")));
   auto track=juce::JSON::parse(R"({"volume":0.7,"pan":0.0,"mute":false,"solo":false,"events":[{"type":"noteOn","tick":2,"midi":60,"velocity":0.8},{"type":"pitchBend","tick":12,"value":0.5},{"type":"cc","tick":16,"cc":1,"value":80},{"type":"noteOff","tick":30,"midi":60}]})");
   if(std::string(id)=="bushehr")track=juce::JSON::parse(R"({"volume":0.7,"pan":0.0,"mute":false,"solo":false,"events":[{"type":"noteOn","tick":4,"midi":36,"velocity":0.8},{"type":"noteOff","tick":30,"midi":36}]})");
   track.getDynamicObject()->setProperty("nativePatch",nativePatch);tracks.add(track);
  }
  payload.getDynamicObject()->setProperty("tracks",tracks);
  payload.getDynamicObject()->setProperty("focusedTrackIndex",1);
  tracks.getReference(1).getDynamicObject()->setProperty("midiChannel",2);
  auto a=sy1::product::prepareStudioPlayback(rate,payload),b=sy1::product::prepareStudioPlayback(rate,payload);
  assert(a&&b&&a->trackCount()==4);
  std::array<float,4096> l{},r{},refL{},refR{};
  for(int start=0;start<4096;start+=32)a->render(l.data()+start,r.data()+start,32,start*120/(rate*60),120,true);
  b->render(refL.data(),refR.data(),4096,0,120,true);assert(l==refL&&r==refR);
  assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>1e-5f;}));
  auto mixer=juce::JSON::parse(R"({"format":"sy1-native-studio-mixer","version":1,"masterTrimDb":-6,"tracks":[{"volume":0.4,"pan":0.3,"mute":false,"solo":true},{"volume":0.7,"pan":-0.2,"mute":true,"solo":false},{"volume":1,"pan":0,"mute":false,"solo":false},{"volume":0,"pan":0,"mute":false,"solo":false}]})");
  sy1::rebuild::StudioMixerState state;assert(sy1::product::decodeStudioMixer(mixer,4,state));
  assert(state.tracks[0].volume==.4&&state.tracks[0].solo&&state.tracks[1].mute);
  assert(std::abs(state.masterGain-std::pow(10.,-.3))<1e-12);assert(a->applyMixer(state));
  // Persist the live mix and entire prepared timeline in the legacy string
  // storage envelope, then reconstruct at both the original and another rate.
  auto session=payload.clone();
  assert(sy1::product::updateStudioSessionMixer(session,mixer,state));
  assert((*session.getProperty("tracks",{}).getArray())[0].getProperty("volume",{})==juce::var(0.4));
  assert((*payload.getProperty("tracks",{}).getArray())[0].getProperty("volume",{})==juce::var(0.7));
  auto storage=juce::JSON::parse(R"({"sy1_machine":"sy1","sy1.host.macros":"[0.375]"})");
  sy1::product::writeStudioSession(storage,session);
  auto saved=juce::JSON::parse(juce::JSON::toString(storage,true));
  assert(saved.getProperty("sy1_machine",{}).toString()=="sy1");
  juce::var restored;
  assert(sy1::product::readStudioSession(saved,restored));
  assert(juce::JSON::toString(restored,true)==juce::JSON::toString(session,true));
  auto restoredPlayback=sy1::product::prepareStudioPlayback(rate,restored);
  auto expectedPlayback=sy1::product::prepareStudioPlayback(rate,session);
  assert(restoredPlayback&&expectedPlayback);
  restoredPlayback->render(l.data(),r.data(),4096,0,120,true);
  expectedPlayback->render(refL.data(),refR.data(),4096,0,120,true);
  assert(l==refL&&r==refR);
  assert(sy1::product::prepareStudioPlayback(rate==44100?48000:44100,restored));
  assert(!sy1::product::decodeStudioMixer(mixer,3,state));
  auto rawMixerTracks=mixer.getProperty("tracks",{});
  rawMixerTracks.getArray()->getReference(0).getDynamicObject()->setProperty("pan",2);
  assert(!sy1::product::decodeStudioMixer(mixer,4,state));assert(state.tracks[0].pan==.3);
  const auto before=juce::JSON::toString(session,true);
  assert(!sy1::product::updateStudioSessionMixer(session,mixer,state));
  assert(juce::JSON::toString(session,true)==before);
  saved.getDynamicObject()->setProperty(sy1::product::studioSessionKey,"not json");
  assert(!sy1::product::readStudioSession(saved,restored));
  assert(juce::JSON::toString(restored,true)==before);
  sy1::product::writeStudioSession(saved,{});
  assert(sy1::product::readStudioSession(saved,restored)&&restored.isVoid());
  auto invalidRoute=payload.clone();invalidRoute.getDynamicObject()->setProperty("focusedTrackIndex",4);assert(!sy1::product::prepareStudioPlayback(rate,invalidRoute));
  tracks.getReference(0).getDynamicObject()->setProperty("events",juce::JSON::parse(R"([{"type":"noteOn","tick":-1,"midi":60,"velocity":0.8}])"));
  payload.getDynamicObject()->setProperty("tracks",tracks);assert(!sy1::product::prepareStudioPlayback(rate,payload));
  if(argc==4){
   auto project=juce::JSON::parse(juce::String(readFile(argv[3])));
   assert(sy1::product::validStudioEditableProject(project));
   auto automated=project.clone();
   sy1::rebuild::StudioMacroState macroSnapshot;macroSnapshot.mask=uint16_t(1u|1u<<15);macroSnapshot.values[0]=.37;macroSnapshot.values[15]=.62;
   assert(sy1::product::updateStudioSessionMacros(automated,macroSnapshot));
   assert(sy1::product::validStudioEditableProject(automated));
   auto automatedPatch=automated.getProperty("tracks",{})[2].getProperty("nativePatch",{}).getProperty("patch",{});
   assert(std::abs(double(automatedPatch.getProperty("volume",0))-.62)<1e-12);
   assert(std::abs(double(automatedPatch.getProperty("cutoff",0))-40*std::pow(18000./40.,.37))<1e-8);
   auto beforeAutomation=juce::JSON::toString(automated,true);
   assert(!sy1::product::updateStudioSessionMacros(automated,macroSnapshot));
   assert(juce::JSON::toString(automated,true)==beforeAutomation);
   auto automatedPlayback=sy1::product::prepareStudioPlayback(rate,automated);assert(automatedPlayback);
   assert(std::abs(automatedPlayback->focusedMacroValues()[0]-.37)<1e-12);
   assert(std::abs(automatedPlayback->focusedMacroValues()[15]-.62)<1e-12);
   auto editable=project.getProperty("editableProject",{});
   assert(editable.isObject());
   auto transport=juce::JSON::parse(R"({"format":"sy1-native-studio-transport","version":1,"beat":0,"bpm":120,"playing":true,"loopEnabled":false,"loopStartBar":1,"loopEndBar":1})");
   transport.getDynamicObject()->setProperty("projectId",editable.getProperty("id",{}));
   sy1::rebuild::StudioTransportState command;
   assert(sy1::product::decodeStudioTransport(project,transport,rate,command));
   assert(command.playing&&command.end==double(editable.getProperty("bars",{}))*4);
   auto wrongTransport=transport.clone();wrongTransport.getDynamicObject()->setProperty("projectId","unrelated");
   assert(!sy1::product::decodeStudioTransport(project,wrongTransport,rate,command));
   transport.getDynamicObject()->setProperty("beat",-1);
   assert(!sy1::product::decodeStudioTransport(project,transport,rate,command));
   const auto projectRegions=juce::JSON::toString(editable.getProperty("tracks",{})[0].getProperty("regions",{}),true);
   auto updated=project.clone();
   auto editableMix=juce::JSON::parse(R"({"format":"sy1-native-studio-mixer","version":1,"masterTrimDb":-5,"tracks":[]})");
   editableMix.getDynamicObject()->setProperty("projectId",editable.getProperty("id",{}));
   juce::Array<juce::var> newMixTracks;
   for(const auto& raw:*project.getProperty("tracks",{}).getArray()) {
    juce::var item(new juce::DynamicObject());
    for(const auto* key:{"trackId","volume","pan","mute","solo"})item.getDynamicObject()->setProperty(key,raw.getProperty(key,{}));
    newMixTracks.add(item);
   }
   newMixTracks.getReference(0).getDynamicObject()->setProperty("volume",.42);
   editableMix.getDynamicObject()->setProperty("tracks",newMixTracks);
   assert(sy1::product::updateStudioSessionMixer(updated,editableMix,state));
   auto updatedDoc=updated.getProperty("editableProject",{});
   assert(updatedDoc.getProperty("tracks",{})[0].getProperty("volume",{})==juce::var(.42));
   assert(updatedDoc.getProperty("masterTrimDb",{})==juce::var(-5));
   assert(juce::JSON::toString(updatedDoc.getProperty("tracks",{})[0].getProperty("regions",{}),true)==projectRegions);
   auto wrongProject=editableMix.clone();wrongProject.getDynamicObject()->setProperty("projectId","unrelated");
   auto snapshot=juce::JSON::toString(updated,true);
   assert(!sy1::product::updateStudioSessionMixer(updated,wrongProject,state));
   auto wrongTrack=editableMix.clone();wrongTrack.getProperty("tracks",{}).getArray()->getReference(0).getDynamicObject()->setProperty("trackId","unrelated");
   assert(!sy1::product::updateStudioSessionMixer(updated,wrongTrack,state));
   assert(juce::JSON::toString(updated,true)==snapshot);
   auto mismatched=updated.clone();mismatched.getProperty("editableProject",{}).getProperty("tracks",{}).getArray()->getReference(0).getDynamicObject()->setProperty("volume",.99);
   assert(!sy1::product::prepareStudioPlayback(rate,mismatched));
   assert(sy1::product::studioSessionActive(updated));
   assert(sy1::product::deactivateStudioSession(updated));
   assert(!sy1::product::studioSessionActive(updated));
   juce::var persisted(new juce::DynamicObject()),loaded;
   sy1::product::writeStudioSession(persisted,updated);
   assert(sy1::product::readStudioSession(persisted,loaded));
   assert(!sy1::product::studioSessionActive(loaded));
   assert(juce::JSON::toString(loaded,true)==juce::JSON::toString(updated,true));
   assert(sy1::product::prepareStudioPlayback(rate,loaded));
   std::printf("PASS: %.0f Hz editable V12 state, inactive session retention, mixer synchronization, stale project/track rejection and mismatch rejection\n",rate);
   auto reference=sy1::product::prepareStudioPlayback(rate,project);
   assert(reference&&reference->trackCount()==4);
   reference->render(refL.data(),refR.data(),4096,0,120,true);
   assert(std::any_of(refL.begin(),refL.end(),[](float x){return std::abs(x)>1e-5f;}));
   for(int block:{32,64,128,256,257}){
    auto candidate=sy1::product::prepareStudioPlayback(rate,project);assert(candidate);
    for(int start=0;start<4096;start+=block){int n=std::min(block,4096-start);candidate->render(l.data()+start,r.data()+start,n,start*120/(rate*60),120,true);}
    assert(l==refL&&r==refR);
   }
   std::printf("PASS: %.0f Hz direct TypeScript V12 project export to native four-track C++ renderer, exact PCM across five block sizes\n",rate);
  }
  std::printf("PASS: %.0f Hz real V12 snapshots for Tehran, Tabriz, Kashan and Bushehr; 4-track bridge, flattened event decode, block invariance, invalid payload rejection, persisted session and mixer round-trip\n",rate);
 }
}
