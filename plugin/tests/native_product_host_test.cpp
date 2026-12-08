#include "../Source/PluginProcessor.h"
#include "../Source/NativeStudioOffline.h"
#include "rebuild/vst3_block_scope.hpp"

#include <algorithm>
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <chrono>
#include <ctime>
#include <thread>
#include <atomic>
#include <vector>
#include <cmath>
#include <cstdint>

namespace {
using namespace Steinberg;
using namespace Steinberg::Vst;
#define TEST_REFCOUNT \
  tresult PLUGIN_API queryInterface(const TUID, void** out) override { *out = nullptr; return kNoInterface; } \
  uint32 PLUGIN_API addRef() override { return 1; } \
  uint32 PLUGIN_API release() override { return 1; }

struct Points : IParamValueQueue {
  TEST_REFCOUNT
  ParamID PLUGIN_API getParameterId() override { return 19; }
  int32 PLUGIN_API getPointCount() override { return 2; }
  tresult PLUGIN_API getPoint(int32 index, int32& offset, ParamValue& value) override {
    if (index == 0) { offset = 0; value = firstValue; return kResultTrue; }
    if (index == 1) { offset = finalOffset; value = finalValue; return kResultTrue; }
    return kResultFalse;
  }
  tresult PLUGIN_API addPoint(int32, ParamValue, int32&) override { return kNotImplemented; }
  int finalOffset = 24;
  double firstValue=0, finalValue=1;
};

struct Queues : IParameterChanges {
  TEST_REFCOUNT
  int32 PLUGIN_API getParameterCount() override { return 1; }
  IParamValueQueue* PLUGIN_API getParameterData(int32 index) override { return index == 0 ? &points : nullptr; }
  IParamValueQueue* PLUGIN_API addParameterData(const ParamID&, int32&) override { return nullptr; }
  Points points;
};
#undef TEST_REFCOUNT

juce::MemoryBlock oldState() {
  juce::MemoryBlock bytes;
  juce::MemoryOutputStream write(bytes,false);
  write.writeString("SY1STATE1");
  write.writeString(R"({"sy1_machine":"sy1","sy1.m.sy1.patch":"{\"cutoff\":1234,\"volume\":0.7}","musicher_synth_midi_map":"{\"128\":\"volume\"}","sy1.host.macros":"[0.375,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]"})");
  return bytes;
}

float render(double rate, int offset) {
  SY1Processor processor;
  const auto old = oldState();
  processor.setStateInformation(old.getData(),old.getSize());
  processor.prepareToPlay(rate,32);
  if (auto error = processor.engineError(); error.isNotEmpty()) std::fprintf(stderr,"%s\n",error.toRawUTF8());
  assert(processor.engineError().isEmpty());
  assert(processor.getParameters().size() == 16);
  for (int i = 0; i < 16; ++i)
    assert(static_cast<juce::AudioProcessorParameterWithID*>(processor.getParameters()[i])->paramID ==
           "macro" + juce::String(i+1));
  assert(processor.getParameters()[0]->getValue() == 0.375f);
  juce::AudioBuffer<float> audio(2,32);
  juce::MidiBuffer midi;
  midi.addEvent(juce::MidiMessage::noteOn(1,60,0.8f),7);
  Queues automation;
  automation.points.finalOffset = offset;
  {
    sy1::rebuild::Vst3BlockScope view({&processor,&automation,processor.getParameters()[0],
        +[](void* context, ParamID id) noexcept -> juce::AudioProcessorParameter* {
          return id == 19 ? static_cast<juce::AudioProcessorParameter*>(context) : nullptr;
        }});
    processor.processBlock(audio,midi);
  }
  for (int i = 0; i < 7; ++i) assert(audio.getSample(0,i) == 0);
  float sum = 0;
  for (int i = 7; i < 32; ++i) {
    assert(std::isfinite(audio.getSample(0,i)));
    sum += std::abs(audio.getSample(0,i));
  }
  assert(sum > 0);
  juce::MemoryBlock roundTrip;
  processor.getStateInformation(roundTrip);
  juce::MemoryInputStream read(roundTrip.getData(),roundTrip.getSize(),false);
  assert(read.readString() == "SY1STATE1");
  assert(juce::JSON::parse(read.readString()).getProperty("sy1_machine", {}).toString() == "sy1");
  return sum;
}
void keyboardVelocity(double rate) {
  // Match the actual WebView JSON, including older omitted/null velocity.
  const auto energy=[&](const char* args) {
    SY1Processor processor;
    const auto state=oldState();
    processor.setStateInformation(state.getData(),state.getSize());
    processor.prepareToPlay(rate,64);
    juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;
    processor.processBlock(audio,midi);
    processor.post("noteOn",args);
    float peak=0;
    for(int block=0;block<32;++block){midi.clear();processor.processBlock(audio,midi);peak=std::max(peak,audio.getMagnitude(0,64));}
    processor.post("noteOff","[60]");midi.clear();processor.processBlock(audio,midi);
    return peak;
  };
  const auto full=energy("[60,1]");
  assert(full>0);
  assert(energy("[60]")==full);
  assert(energy("[60,null]")==full);
  assert(energy("[60,0.8]")>0);
  assert(energy("[60,0]")==0);
  assert(energy("[60,\"invalid\"]")==0);
  std::printf("PASS: WebView keyboard JSON default/null/explicit/zero velocity at %.0f Hz\n",rate);
}

void keyboardMidiOutput(double rate) {
  SY1Processor processor;const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());processor.prepareToPlay(rate,32);
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);
  processor.processBlock(audio,midi);midi.clear();
  processor.post("noteOn","[62,0.8]");processor.processBlock(audio,midi);
  assert(midi.getNumEvents()==1);auto on=(*midi.begin()).getMessage();assert(on.isNoteOn()&&on.getNoteNumber()==62&&on.getVelocity()==102);
  midi.clear();processor.processBlock(audio,midi);assert(midi.isEmpty());
  processor.post("noteOff","[62]");processor.processBlock(audio,midi);
  assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOff());
  midi.clear();midi.addEvent(juce::MidiMessage::noteOn(1,64,0.8f),7);processor.processBlock(audio,midi);assert(midi.isEmpty());
  processor.post("noteOn","[65,1]");processor.processBlock(audio,midi);midi.clear();
  processor.post("setPluginMidiOut","[false]");processor.processBlock(audio,midi);assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOff());
  midi.clear();processor.post("noteOn","[66,1]");processor.processBlock(audio,midi);assert(midi.isEmpty());
  processor.post("setPluginMidiOut","[true]");processor.processBlock(audio,midi);midi.clear();
  processor.post("noteOn","[67,1]");processor.processBlock(audio,midi);assert(midi.getNumEvents()==1);midi.clear();
  processor.post("allNotesOff","[]");processor.processBlock(audio,midi);assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOff());
  std::printf("PASS: actual processor UI MIDI output, duration, opt-out, panic and no host echo at %.0f Hz\n",rate);
}

struct CapturedVstEvents : IEventList {
  std::array<Event,256> events{};int32 count=0;bool reject=false;
  tresult PLUGIN_API queryInterface(const TUID,void** out) override{*out=nullptr;return kNoInterface;}
  uint32 PLUGIN_API addRef() override{return 1;}
  uint32 PLUGIN_API release() override{return 1;}
  int32 PLUGIN_API getEventCount() override{return count;}
  tresult PLUGIN_API getEvent(int32 index,Event& e) override{if(index<0||index>=count)return kResultFalse;e=events[index];return kResultOk;}
  tresult PLUGIN_API addEvent(Event& e) override{if(reject||count>=int32(events.size()))return kResultFalse;events[count++]=e;return kResultOk;}
};
void actualVst3MidiOutput(double rate) {
  SY1Processor processor;const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());processor.prepareToPlay(rate,32);
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);CapturedVstEvents sink;
  auto block=[&](bool enabled=true){sy1::rebuild::Vst3BlockScope view({&processor,nullptr,nullptr,nullptr,&sink,enabled});processor.processBlock(audio,midi);assert(midi.isEmpty());};
  block();processor.post("noteOn","[62,0.8]");block();assert(sink.count==1);
  const auto on=sink.events[0];assert(on.type==Event::kNoteOnEvent&&on.busIndex==0&&on.sampleOffset==0&&on.noteOn.pitch==62&&on.noteOn.channel==0);
  assert(on.noteOn.noteId==-1&&std::abs(on.noteOn.velocity-102.f/127.f)<1e-6f);
  for(int i=0;i<32;++i)block();assert(sink.count==1);
  processor.post("noteOff","[62]");block();assert(sink.count==2&&sink.events[1].type==Event::kNoteOffEvent&&sink.events[1].noteOff.noteId==on.noteOn.noteId);
  midi.addEvent(juce::MidiMessage::noteOn(1,64,0.8f),7);block();assert(sink.count==2);
  processor.post("noteOn","[65,1]");block(false);assert(sink.count==2);
  processor.post("noteOff","[65]");block(false);
  sink.reject=true;processor.post("noteOn","[67,1]");block();processor.post("noteOff","[67]");block();assert(sink.count==2);
  sink.reject=false;processor.post("noteOn","[69,1]");block();processor.post("noteOff","[69]");block();assert(sink.count==4);
  auto status=processor.diagnosticSummary();assert(status.contains("accepted=4")&&status.contains("rejected=2")&&status.contains("no bus=2"));
  processor.post("setModWheel","[0.5]");block();assert(sink.count==5&&sink.events[4].type==Event::kLegacyMIDICCOutEvent&&sink.events[4].midiCCOut.controlNumber==1);
  processor.post("setPitchBend","[0]");block();assert(sink.count==6&&sink.events[5].type==Event::kLegacyMIDICCOutEvent&&sink.events[5].midiCCOut.controlNumber==129&&sink.events[5].midiCCOut.value2==64);
  std::printf("PASS: actual product processor -> Steinberg IEventList, note identity, no echo, inactive bus and rejection accounting at %.0f Hz\n",rate);
}

void editorLifetimeAndOverflow(double rate) {
  SY1Processor processor;processor.prepareToPlay(rate,32);
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);
  auto block=[&]{midi.clear();processor.processBlock(audio,midi);};
  block();
  processor.post("noteOn","[63,1]");block();
  assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOn());
  processor.releaseEditorKeys();block();
  assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOff());
  processor.releaseEditorKeys();block();assert(midi.isEmpty());
  // The rejected release invalidates the prefix already waiting in the FIFO.
  for(int n=0;n<8192;++n)processor.post("noteOn","[60,1]");
  processor.post("noteOff","[60]");block();
  for(auto e:midi)assert(!e.getMessage().isNoteOn());
  processor.post("noteOn","[62,1]");block();
  assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().getNoteNumber()==62);
}

void hostControllerMapping(double rate) {
  SY1Processor processor;const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());processor.prepareToPlay(rate,32);
  processor.post("setMidiChannel","[2]");
  processor.post("setMidiPickup","[false]");
  processor.post("mapCcToParam",R"([21,"cutoff"])");
  assert(processor.engineError().isEmpty());
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);
  midi.addEvent(juce::MidiMessage::controllerEvent(1,21,0),3);
  midi.addEvent(juce::MidiMessage::controllerEvent(2,21,127),7);
  processor.processBlock(audio,midi);assert(midi.isEmpty());
  auto edits=processor.takeOutgoing();
  assert(std::count(edits.begin(),edits.end(),sy1::UiEvents::Event{"hostCC","[2,21,127]"})==1);
  assert(std::count(edits.begin(),edits.end(),sy1::UiEvents::Event{"hostCC","[1,21,0]"})==0);
  assert(processor.takeOutgoing().empty());
  processor.post("setLearnMode","[true]");
  processor.post("selectLearnParam",R"(["cutoff"])");
  midi.addEvent(juce::MidiMessage::controllerEvent(2,80,30),9);
  processor.processBlock(audio,midi);
  edits=processor.takeOutgoing();
  assert(std::count(edits.begin(),edits.end(),sy1::UiEvents::Event{"hostCC","[2,80,30]"})==1);
  midi.addEvent(juce::MidiMessage::controllerEvent(2,80,90),9);
  processor.processBlock(audio,midi);
  edits=processor.takeOutgoing();
  assert(std::count(edits.begin(),edits.end(),sy1::UiEvents::Event{"hostCC","[2,80,90]"})==1);
  std::printf("PASS: JUCE host CC learns and routes mapped events outside the callback at %.0f Hz\n",rate);
}

void arpMidiOutput(double rate) {
  SY1Processor processor;const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());processor.prepareToPlay(rate,32);
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);
  auto block=[&]{midi.clear();processor.processBlock(audio,midi);};
  processor.post("setSynthParam",R"(["arpOn","on"])");
  processor.post("setSynthParam",R"(["arpMode","up"])");
  block();
  processor.post("noteOn","[63,1]");
  block();assert(midi.isEmpty());
  const auto first=std::lround(.02*rate);
  for(int n=1;n<=first/32;++n){block();if(n<first/32)assert(midi.isEmpty());}
  assert(midi.getNumEvents()==1);
  const auto on=*midi.begin();
  assert(on.samplePosition==first%32&&on.getMessage().isNoteOn()&&on.getMessage().getNoteNumber()==63);
  processor.post("noteOff","[63]");block();
  assert(midi.getNumEvents()==1&&(*midi.begin()).getMessage().isNoteOff());
  std::printf("PASS: product ARP to stock JUCE MIDI with sample offsets, no raw duplicate at %.0f Hz\n",rate);
}

void processorSustainStress(double rate) {
  SY1Processor processor;const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());processor.prepareToPlay(rate,32);
  processor.post("setMachine",R"(["yazd"])");
  processor.post("setSynthParam",R"(["oriental","off"])");
  processor.post("setSynthParam",R"(["arpOn","off"])");
  processor.post("setSynthParam",R"(["polyMode","poly"])");
  processor.post("setSynthParam",R"(["aS",0.8])");
  assert(processor.engineError().isEmpty());
  juce::AudioBuffer<float> audio(2,32);juce::MidiBuffer midi;midi.ensureSize(65536);
  processor.processBlock(audio,midi);midi.clear();
  for(int n:{48,55,60,64,67,72})midi.addEvent(juce::MidiMessage::noteOn(1,n,0.8f),0);
  processor.processBlock(audio,midi);midi.clear();
  double maxWall=0,maxCpu=0,totalCpu=0;unsigned lateWall=0,lateCpu=0;float peak=0;constexpr int blocks=8192;const double deadline=32e6/rate;
  const auto cpu=[](){timespec t{};return clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0?t.tv_sec*1e6+t.tv_nsec/1e3:0;};
  for(int b=0;b<blocks;++b){
    if(b%16==0&&(b<2048||b>=6144)){
      const auto x=(b/16%128)/127.;
      processor.post("setSynthParam","[\"cutoff\","+std::to_string(40*std::pow(450.,x))+"]");
      processor.post("setSynthParam","[\"res\","+std::to_string(.1+17.9*(1-x))+"]");
      assert(processor.engineError().isEmpty());
    }
    const auto c=cpu();const auto start=std::chrono::steady_clock::now();processor.processBlock(audio,midi);
    const auto wall=std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now()-start).count(),cost=cpu()-c;
    maxWall=std::max(maxWall,wall);maxCpu=std::max(maxCpu,cost);totalCpu+=cost;lateWall+=wall>deadline;lateCpu+=cost>deadline;
    for(int ch=0;ch<2;++ch)for(int i=0;i<32;++i){const auto v=audio.getSample(ch,i);assert(std::isfinite(v));peak=std::max(peak,std::abs(v));}
    assert(midi.isEmpty());
  }
  assert(peak>0);
  std::printf("HOST STRESS %.0f Hz / 32 frames / Yazd: mean CPU %.2f us, peak CPU %.2f us, peak wall %.2f us, deadline %.2f us, misses %u CPU / %u wall of %d\n",rate,totalCpu/blocks,maxCpu,maxWall,deadline,lateCpu,lateWall,blocks);
  std::puts("PASS: actual processor held-note and rapid snapshot filter stress, finite output and no host echo; deadline statistics above");
}

// Reproduce actual host queues and concurrent control-thread edits, including
// the 64-frame blocks observed in Live. This is not a substitute for Live.
void queuedConcurrentStress(double rate,int frames) {
  SY1Processor processor;
  juce::MemoryBlock state;
  {juce::MemoryOutputStream out(state,false);out.writeString("SY1STATE1");
   out.writeString(R"({"sy1_machine":"sy1","sy1.m.sy1.patch":"{\"cutoff\":1234,\"volume\":0.7}","musicher_synth_midi_map":"{\"128\":\"cutoff\"}","sy1.host.macros":"[0.375,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]"})");}
  processor.setStateInformation(state.getData(),state.getSize());
  processor.prepareToPlay(rate,frames);
  processor.post("setSynthParam",R"(["oriental","off"])" );
  processor.post("setSynthParam",R"(["arpOn","off"])" );
  processor.post("setSynthParam",R"(["polyMode","poly"])" );
  assert(processor.engineError().isEmpty());
  std::atomic<bool> ready{false},done{false};
  std::atomic<unsigned> overlapped{0};
  unsigned late=0,blocks=0;double peakUs=0;float peak=0;
  std::thread audio([&]{
    juce::AudioBuffer<float> buffer(2,frames);juce::MidiBuffer midi;midi.ensureSize(65536);
    for(int note:{48,55,60,64,67,72})midi.addEvent(juce::MidiMessage::noteOn(1,note,0.8f),0);
    processor.processBlock(buffer,midi);midi.clear();
    Queues automation;automation.points.finalOffset=frames-1;
    ready.store(true,std::memory_order_release);
    for(unsigned b=0;b<4096||(!done.load(std::memory_order_acquire)&&b<32768);++b){
      automation.points.firstValue=(b%127)/126.;automation.points.finalValue=((b+1)%127)/126.;
      auto* p=processor.getParameters()[0];p->setValue(static_cast<float>(automation.points.finalValue));
      sy1::rebuild::Vst3BlockScope view({&processor,&automation,p,+[](void* context,ParamID id) noexcept -> juce::AudioProcessorParameter*{return id==19?static_cast<juce::AudioProcessorParameter*>(context):nullptr;}});
      auto t=std::chrono::steady_clock::now();processor.processBlock(buffer,midi);
      const double us=std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now()-t).count();
      peakUs=std::max(peakUs,us);late+=us>frames*1e6/rate;++blocks;
      if(!done.load(std::memory_order_relaxed))overlapped.fetch_add(1,std::memory_order_relaxed);
      assert(midi.isEmpty());for(int ch=0;ch<2;++ch)for(int i=0;i<frames;++i){const auto v=buffer.getSample(ch,i);assert(std::isfinite(v));peak=std::max(peak,std::abs(v));}
    }
  });
  while(!ready.load(std::memory_order_acquire))std::this_thread::yield();
  for(int i=0;i<512;++i){const std::string arg="[\"cutoff\","+std::to_string(40.+(i%128)*100.)+"]";processor.post("setSynthParam",arg);}
  done.store(true,std::memory_order_release);audio.join();
  assert(peak>0&&overlapped.load()>0&&processor.engineError().isEmpty());
  assert(!processor.diagnosticSummary().contains("host parameter callbacks=0 |"));
  std::printf("QUEUED CONCURRENT STRESS %.0f Hz %d frames: %u blocks, %u overlapping audio blocks, %u late, peak %.2f us\n",rate,frames,blocks,overlapped.load(),late,peakUs);
}

void liveRestore() {
  SY1Processor processor;
  processor.prepareToPlay(48000,64);
  juce::AudioBuffer<float> audio(2,64);
  juce::MidiBuffer midi;
  processor.processBlock(audio,midi);
  processor.post("noteOn","[60,0.8]");
  const auto state = oldState();
  const auto revision = processor.editorRevision();
  processor.setStateInformation(state.getData(),state.getSize());
  assert(processor.editorRevision() == revision+1);
  processor.processBlock(audio,midi);
  assert(audio.getMagnitude(0,64) == 0);
  processor.post("noteOn","[64,0.8]");
  processor.processBlock(audio,midi);
  assert(audio.getMagnitude(0,64) > 0);
}

struct Playhead : juce::AudioPlayHead {
  double beats = 0;
  juce::Optional<PositionInfo> getPosition() const override {
    PositionInfo position;
    position.setBpm(120);
    position.setPpqPosition(beats);
    position.setIsPlaying(true);
    return position;
  }
};

void drumOutput() {
  SY1Processor processor;
  processor.prepareToPlay(48000,64);
  processor.post("setMachine","[\"kerman\"]");
  processor.post("applyDrumStyle","[\"k808\"]");
  if (auto error = processor.engineError(); error.isNotEmpty()) std::fprintf(stderr,"%s\n",error.toRawUTF8());
  assert(processor.engineError().isEmpty());
  juce::AudioBuffer<float> audio(2,64);
  juce::MidiBuffer midi;
  midi.ensureSize(65536);
  Playhead host;
  processor.setPlayHead(&host);
  processor.processBlock(audio,midi);
  bool kick = false;
  for (const auto event : midi) {
    const auto message = event.getMessage();
    if (message.isNoteOn() && message.getNoteNumber() == 36) {
      assert(message.getChannel() == 10 && event.samplePosition == 0);
      kick = true;
    }
  }
  assert(kick);

  // Seek before the first gate has ended: clear old output notes before
  // retriggering the new downbeat, with no stale note-off at the old time.
  host.beats = 4;
  midi.clear();
  processor.processBlock(audio,midi);
  assert(!midi.isEmpty());
  assert((*midi.begin()).getMessage().isAllNotesOff());
  for (const auto event : midi) assert(!event.getMessage().isNoteOff());

  processor.setPlayHead(nullptr);
  midi.clear();
  processor.post("setPluginMidiOut","[false]");
  processor.post("playDrum","[\"kick\",1]");
  processor.processBlock(audio,midi);
  assert(midi.getNumEvents() == 1);
  assert((*midi.begin()).getMessage().isAllNotesOff());
  assert(audio.getMagnitude(0,64) > 0);

  midi.clear();
  midi.addEvent(juce::MidiMessage::noteOn(10,38,0.8f),7);
  processor.post("setPluginMidiOut","[true]");
  processor.processBlock(audio,midi);
  assert(midi.isEmpty());
}



juce::var nativeAutomationProject(bool enabled,bool panOnly=false) {
  auto project=juce::JSON::parse(R"({"format":"sy1-native-studio-playback","version":1,"masterTrimDb":0,"focusedTrackIndex":0,"tracks":[]})");
  auto patch=juce::JSON::parse(R"({"machine":"sy1","preset":"","patch":{},"macros":[]})");
  juce::Array<juce::var> tuning;for(int i=0;i<128;++i)tuning.add(0);
  patch.getDynamicObject()->setProperty("tuning",tuning);
  auto events=juce::JSON::parse(R"([{"type":"noteOn","tick":2,"midi":60,"velocity":0.8},{"type":"noteOff","tick":192,"midi":60}])");
  auto editTrack=juce::JSON::parse(R"({"id":"automation-track","machineId":"sy1","presetId":"","patch":{},"volume":1,"pan":0,"mute":false,"solo":false,"midiChannel":0,"events":[],"regions":[]})");
  editTrack.getDynamicObject()->setProperty("events",events.clone());
  auto renderTrack=juce::JSON::parse(R"({"trackId":"automation-track","volume":1,"pan":0,"mute":false,"solo":false,"midiChannel":0,"events":[]})");
  renderTrack.getDynamicObject()->setProperty("events",events.clone());
  renderTrack.getDynamicObject()->setProperty("nativePatch",patch);
  auto doc=juce::JSON::parse(R"({"format":"sy1-studio-project","version":1,"id":"automation-project","focusedTrackId":"automation-track","masterTrimDb":0,"tracks":[]})");
  juce::Array<juce::var> editTracks;editTracks.add(editTrack);
  doc.getDynamicObject()->setProperty("tracks",editTracks);
  if(enabled) {
    auto lanes=juce::JSON::parse(R"({"volume":[{"tick":0,"value":0.2,"curve":"linear"},{"tick":48,"value":0.8,"curve":"stepped"},{"tick":96,"value":0.5,"curve":"stepped"}],"pan":[{"tick":0,"value":-0.25,"curve":"linear"},{"tick":96,"value":0.25,"curve":"stepped"}]})");
    if(panOnly)lanes.getDynamicObject()->removeProperty("volume");
    renderTrack.getDynamicObject()->setProperty("automation",lanes.clone());
    auto map=juce::var(new juce::DynamicObject());
    map.getDynamicObject()->setProperty("automation-track",lanes.clone());
    doc.getDynamicObject()->setProperty("version",2);
    doc.getDynamicObject()->setProperty("automation",map);
  }
  juce::Array<juce::var> renderTracks;renderTracks.add(renderTrack);
  project.getDynamicObject()->setProperty("tracks",renderTracks);
  project.getDynamicObject()->setProperty("editableProject",doc);
  return project;
}

void nativeStudioAutomationBridge() {
  auto automated=nativeAutomationProject(true),baseline=nativeAutomationProject(false),panReference=nativeAutomationProject(true,true);
  assert(sy1::product::validStudioEditableProject(automated));
  assert(sy1::product::validStudioEditableProject(baseline));
  auto session=automated.clone();
  juce::var storage(new juce::DynamicObject()),restored;
  sy1::product::writeStudioSession(storage,session);
  assert(sy1::product::readStudioSession(storage,restored));
  assert(juce::JSON::toString(restored,true)==juce::JSON::toString(session,true));
  auto mixer=juce::JSON::parse(R"({"format":"sy1-native-studio-mixer","version":1,"projectId":"automation-project","masterTrimDb":-3,"tracks":[{"trackId":"automation-track","volume":0.5,"pan":0,"mute":false,"solo":false}]})");
  sy1::rebuild::StudioMixerState mix;
  assert(sy1::product::updateStudioSessionMixer(session,mixer,mix));
  assert(sy1::product::validStudioEditableProject(session));
  assert(juce::JSON::toString(session.getProperty("tracks",{})[0].getProperty("automation",{}),true)==
         juce::JSON::toString(automated.getProperty("tracks",{})[0].getProperty("automation",{}),true));

  auto mismatch=automated.clone();
  auto renderTracks=mismatch.getProperty("tracks",{});
  auto renderLanes=renderTracks.getArray()->getReference(0).getProperty("automation",{});
  auto renderVolume=renderLanes.getProperty("volume",{});
  renderVolume.getArray()->getReference(1).getDynamicObject()->setProperty("value",.9);
  renderLanes.getDynamicObject()->setProperty("volume",renderVolume);
  renderTracks.getArray()->getReference(0).getDynamicObject()->setProperty("automation",renderLanes);
  mismatch.getDynamicObject()->setProperty("tracks",renderTracks);
  assert(!sy1::product::validStudioEditableProject(mismatch));
  assert(!sy1::product::prepareStudioPlayback(48000,mismatch));

  auto unsorted=automated.clone();
  auto unsortedTracks=unsorted.getProperty("tracks",{});
  auto unsortedLanes=unsortedTracks.getArray()->getReference(0).getProperty("automation",{});
  auto unsortedVolume=unsortedLanes.getProperty("volume",{});
  unsortedVolume.getArray()->getReference(1).getDynamicObject()->setProperty("tick",0);
  unsortedLanes.getDynamicObject()->setProperty("volume",unsortedVolume);
  unsortedTracks.getArray()->getReference(0).getDynamicObject()->setProperty("automation",unsortedLanes);
  unsorted.getDynamicObject()->setProperty("tracks",unsortedTracks);
  auto unsortedDoc=unsorted.getProperty("editableProject",{});
  auto unsortedMap=unsortedDoc.getProperty("automation",{});
  unsortedMap.getDynamicObject()->setProperty("automation-track",unsortedLanes);
  unsortedDoc.getDynamicObject()->setProperty("automation",unsortedMap);
  unsorted.getDynamicObject()->setProperty("editableProject",unsortedDoc);
  assert(!sy1::product::validStudioEditableProject(unsorted));

  auto unknown=automated.clone();
  auto unknownTracks=unknown.getProperty("tracks",{});
  auto unknownLanes=unknownTracks.getArray()->getReference(0).getProperty("automation",{});
  unknownLanes.getDynamicObject()->setProperty("instrument:cutoff",juce::Array<juce::var>{});
  unknownTracks.getArray()->getReference(0).getDynamicObject()->setProperty("automation",unknownLanes);
  unknown.getDynamicObject()->setProperty("tracks",unknownTracks);
  auto unknownDoc=unknown.getProperty("editableProject",{});
  auto unknownMap=unknownDoc.getProperty("automation",{});
  unknownMap.getDynamicObject()->setProperty("automation-track",unknownLanes);
  unknownDoc.getDynamicObject()->setProperty("automation",unknownMap);
  unknown.getDynamicObject()->setProperty("editableProject",unknownDoc);
  assert(!sy1::product::validStudioEditableProject(unknown));

  auto wrongVersion=automated.clone();
  wrongVersion.getProperty("editableProject",{}).getDynamicObject()->setProperty("version",1);
  assert(!sy1::product::validStudioEditableProject(wrongVersion));

  for(double rate:{44100.,48000.})for(int block:{32,64,128,256,257}) {
    auto reference=sy1::product::prepareStudioPlayback(rate,panReference);
    auto candidate=sy1::product::prepareStudioPlayback(rate,automated);
    assert(reference&&candidate&&reference->trackCount()==1&&candidate->trackCount()==1);
    const int frames=8192;
    std::vector<float> baseL(frames),baseR(frames),autoL(frames),autoR(frames);
    for(int start=0;start<frames;start+=block) {
      const int n=std::min(block,frames-start);
      const double beat=double(start)*120/(rate*60);
      reference->render(baseL.data()+start,baseR.data()+start,n,beat,120,true);
      candidate->render(autoL.data()+start,autoR.data()+start,n,beat,120,true);
    }
    bool audible=false;
    for(int i=0;i<frames;++i) {
      const double tick=double(i)*960/rate;
      const double gain=tick<48?.2+.6*tick/48.:tick<96?.8:.5;
      if(std::abs(baseL[size_t(i)])>1e-7f)audible=true;
      assert(std::abs(autoL[size_t(i)]-baseL[size_t(i)]*gain)<2e-5);
      assert(std::abs(autoR[size_t(i)]-baseR[size_t(i)]*gain)<2e-5);
    }
    assert(audible);
    auto staticGraph=sy1::product::prepareStudioPlayback(rate,baseline);
    auto panGraph=sy1::product::prepareStudioPlayback(rate,panReference);
    assert(staticGraph&&panGraph);
    std::vector<float> staticL(frames),staticR(frames),panL(frames),panR(frames);
    for(int start=0;start<frames;start+=256) {
      const int n=std::min(256,frames-start);
      const double beat=double(start)*120/(rate*60);
      staticGraph->render(staticL.data()+start,staticR.data()+start,n,beat,120,true);
      panGraph->render(panL.data()+start,panR.data()+start,n,beat,120,true);
    }
    double panDifference=0;
    for(int i=0;i<frames;++i)
      panDifference+=std::abs(panL[size_t(i)]-staticL[size_t(i)])+
                     std::abs(panR[size_t(i)]-staticR[size_t(i)]);
    assert(panDifference>1e-3);
  }
  std::puts("PASS: V2 editable automation state, strict lane validation, session/mixer preservation, sample-aligned native volume/pan PCM at 44.1/48 kHz and five block sizes");
}


void nativeStudioAutomationOffline() {
  auto baseline=nativeAutomationProject(false),automated=nativeAutomationProject(true);
  const auto setDuration=[](juce::var& project){
    auto doc=project.getProperty("editableProject",{});
    doc.getDynamicObject()->setProperty("bpm",120);
    doc.getDynamicObject()->setProperty("bars",1);
    project.getDynamicObject()->setProperty("editableProject",doc);
  };
  setDuration(baseline);setDuration(automated);
  const auto readRms=[](const juce::File& file,int frames){
    juce::MemoryBlock bytes;assert(file.loadFileAsData(bytes));
    assert(bytes.getSize()>=size_t(44+frames*6));
    const auto* data=static_cast<const uint8_t*>(bytes.getData());
    double sum=0;
    for(int i=0;i<frames;++i)for(int channel=0;channel<2;++channel){
      const size_t at=size_t(44)+size_t(i)*6+size_t(channel)*3;
      const uint32_t raw=uint32_t(data[at])|(uint32_t(data[at+1])<<8)|(uint32_t(data[at+2])<<16);
      const int32_t sample=(raw&0x800000u)?int32_t(raw|0xff000000u):int32_t(raw);
      const double value=double(sample)/8388608.;
      sum+=value*value;
    }
    return std::sqrt(sum/double(frames*2));
  };
  const auto baselineJson=juce::JSON::toString(baseline,true);
  const auto automatedJson=juce::JSON::toString(automated,true);
  const auto runOffline=[](const juce::String& json,bool stems){
    sy1::product::StudioOfflineJob job(json,stems,48000);
    const auto deadline=std::chrono::steady_clock::now()+std::chrono::seconds(30);
    while(!job.done()&&std::chrono::steady_clock::now()<deadline)
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    assert(job.done());
    return job.result();
  };
  const auto baselineResult=runOffline(baselineJson,false);
  const auto automatedResult=runOffline(automatedJson,false);
  const auto stemsResult=runOffline(automatedJson,true);
  assert(bool(baselineResult.getProperty("ok",false))&&bool(automatedResult.getProperty("ok",false))&&bool(stemsResult.getProperty("ok",false)));
  assert(int(stemsResult.getProperty("count",0))==1);
  const juce::File baselineDir(baselineResult.getProperty("path",{}).toString());
  const juce::File automatedDir(automatedResult.getProperty("path",{}).toString());
  const juce::File stemsDir(stemsResult.getProperty("path",{}).toString());
  const auto baselineWav=baselineDir.getChildFile("SY1-mix-24bit.wav");
  const auto automatedWav=automatedDir.getChildFile("SY1-mix-24bit.wav");
  const auto stemsWav=stemsDir.getChildFile("1-Track-24bit.wav");
  assert(baselineWav.existsAsFile()&&automatedWav.existsAsFile()&&stemsWav.existsAsFile());
  const double baseRms=readRms(baselineWav,4800),autoRms=readRms(automatedWav,4800),stemRms=readRms(stemsWav,4800);
  assert(baseRms>1e-6&&autoRms<baseRms*.9&&autoRms>baseRms*.2);
  assert(std::abs(autoRms-stemRms)<baseRms*.002);
  baselineDir.deleteRecursively();automatedDir.deleteRecursively();stemsDir.deleteRecursively();
  std::puts("PASS: native offline 24-bit mix and stem exports both apply V2 volume automation");
}
void nativeStudioAutomationHost() {
  auto automated=nativeAutomationProject(true),baseline=nativeAutomationProject(true,true);
  SY1Processor reference,candidate;
  reference.prepareToPlay(48000,64);candidate.prepareToPlay(48000,64);
  reference.post("nativeStudioPlayback",juce::JSON::toString(baseline,true).toStdString());
  candidate.post("nativeStudioPlayback",juce::JSON::toString(automated,true).toStdString());
  assert(reference.engineError().isEmpty()&&candidate.engineError().isEmpty());
  Playhead refHead,autoHead;reference.setPlayHead(&refHead);candidate.setPlayHead(&autoHead);
  juce::AudioBuffer<float> refAudio(2,64),autoAudio(2,64);
  juce::MidiBuffer refMidi,autoMidi;
  bool audible=false;
  for(int start=0;start<8192;start+=64) {
    const double beat=double(start)*120/(48000*60);
    refHead.beats=autoHead.beats=beat;
    reference.processBlock(refAudio,refMidi);candidate.processBlock(autoAudio,autoMidi);
    for(int i=0;i<64;++i) {
      const double tick=double(start+i)*960/48000;
      const double gain=tick<48?.2+.6*tick/48.:tick<96?.8:.5;
      const float base=refAudio.getSample(0,i),actual=autoAudio.getSample(0,i);
      if(std::abs(base)>1e-7f)audible=true;
      assert(std::abs(actual-base*gain)<3e-5f);
    }
    refMidi.clear();autoMidi.clear();
  }
  assert(audible&&reference.engineError().isEmpty()&&candidate.engineError().isEmpty());
  std::puts("PASS: actual SY-1 VST3 processBlock applies sample-aligned native Studio automation");
}
void preparedStudioPlayback() {
  SY1Processor processor;
  processor.prepareToPlay(48000,64);
  auto patch=juce::JSON::parse(R"({"machine":"sy1","preset":"","patch":{},"macros":[]})");
  juce::Array<juce::var> tuning;
  for(int i=0;i<128;++i)tuning.add(0);
  patch.getDynamicObject()->setProperty("tuning",tuning);
  auto track=juce::JSON::parse(R"({"volume":1,"pan":0,"mute":false,"solo":false,"events":[{"type":"noteOn","tick":2,"midi":60,"velocity":0.8},{"type":"noteOff","tick":16,"midi":60}]})");
  track.getDynamicObject()->setProperty("nativePatch",patch);
  auto project=juce::JSON::parse(R"({"format":"sy1-native-studio-playback","version":1,"tracks":[]})");
  juce::Array<juce::var> tracks;tracks.add(track);
  project.getDynamicObject()->setProperty("tracks",tracks);
  processor.post("nativeStudioPlayback",juce::JSON::toString(project,true).toStdString());
  assert(processor.engineError().isEmpty());
  Playhead host;processor.setPlayHead(&host);
  juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;midi.ensureSize(65536);
  processor.processBlock(audio,midi);assert(audio.getMagnitude(0,64)==0);
  host.beats=64.*120/(48000*60);processor.processBlock(audio,midi);
  assert(audio.getMagnitude(0,64)>0);
  // Mixer-only publication must not rebuild the graph or interrupt the held note.
  processor.post("nativeStudioMixer",R"({"format":"sy1-native-studio-mixer","version":1,"masterTrimDb":0,"tracks":[{"volume":0.5,"pan":0,"mute":false,"solo":false}]})");
  assert(processor.engineError().isEmpty());
  juce::MemoryBlock saved;processor.getStateInformation(saved);
  juce::MemoryInputStream savedInput(saved.getData(),saved.getSize(),false);
  assert(savedInput.readString()=="SY1STATE1");
  auto stored=juce::JSON::parse(savedInput.readString());juce::var session;
  assert(sy1::product::readStudioSession(stored,session)&&session.isObject());
  assert((*session.getProperty("tracks",{}).getArray())[0].getProperty("volume",{})==juce::var(0.5));
  // Restore before prepare, save before prepare, and then reprepare at a new rate.
  SY1Processor restored;restored.setStateInformation(saved.getData(),saved.getSize());
  juce::MemoryBlock again;restored.getStateInformation(again);
  juce::MemoryInputStream againInput(again.getData(),again.getSize(),false);
  assert(againInput.readString()=="SY1STATE1");juce::var againSession;
  assert(sy1::product::readStudioSession(juce::JSON::parse(againInput.readString()),againSession));
  assert(juce::JSON::toString(againSession,true)==juce::JSON::toString(session,true));
  restored.prepareToPlay(44100,64);assert(restored.engineError().isEmpty());
  Playhead restoredHead;restored.setPlayHead(&restoredHead);
  juce::AudioBuffer<float> restoredAudio(2,64);juce::MidiBuffer restoredMidi;
  restored.processBlock(restoredAudio,restoredMidi);
  restoredHead.beats=64.*120/(44100*60);restored.processBlock(restoredAudio,restoredMidi);
  assert(restoredAudio.getMagnitude(0,64)>0);
  restored.prepareToPlay(48000,64);assert(restored.engineError().isEmpty());
  restoredHead.beats=0;restored.processBlock(restoredAudio,restoredMidi);
  restoredHead.beats=64.*120/(48000*60);restored.processBlock(restoredAudio,restoredMidi);
  assert(restoredAudio.getMagnitude(0,64)>0);
  // Reject corrupt session state without replacing the current valid graph.
  auto corrupt=stored.clone();corrupt.getDynamicObject()->setProperty(sy1::product::studioSessionKey,"bad JSON");
  juce::MemoryBlock bad;{juce::MemoryOutputStream out(bad,false);out.writeString("SY1STATE1");out.writeString(juce::JSON::toString(corrupt,true));}
  restored.setStateInformation(bad.getData(),bad.getSize());assert(restored.engineError().isNotEmpty());
  juce::MemoryBlock kept;restored.getStateInformation(kept);
  juce::MemoryInputStream keptInput(kept.getData(),kept.getSize(),false);assert(keptInput.readString()=="SY1STATE1");
  juce::var keptSession;assert(sy1::product::readStudioSession(juce::JSON::parse(keptInput.readString()),keptSession));
  assert(juce::JSON::toString(keptSession,true)==juce::JSON::toString(session,true));
  const auto legacy=oldState();restored.setStateInformation(legacy.getData(),legacy.getSize());
  assert(restored.engineError().isEmpty());
  juce::MemoryBlock cleared;restored.getStateInformation(cleared);
  juce::MemoryInputStream clearedInput(cleared.getData(),cleared.getSize(),false);assert(clearedInput.readString()=="SY1STATE1");
  assert(sy1::product::readStudioSession(juce::JSON::parse(clearedInput.readString()),keptSession)&&keptSession.isVoid());
  // Invalid import is rejected, preserving the active prepared playback.
  processor.post("nativeStudioPlayback","{}");assert(processor.engineError().isNotEmpty());
  host.beats=128.*120/(48000*60);processor.processBlock(audio,midi);assert(audio.getMagnitude(0,64)>0);
  // Real processor route: with no timeline events and transport stopped, a
  // DAW note must reach the prepared Studio engine at its actual offset.
  auto liveProject=project.clone();
  (*liveProject.getProperty("tracks",{}).getArray())[0].getDynamicObject()->setProperty("events",juce::Array<juce::var>{});
  processor.post("nativeStudioPlayback",juce::JSON::toString(liveProject,true).toStdString());
  assert(processor.engineError().isEmpty());processor.setPlayHead(nullptr);
  midi.clear();processor.processBlock(audio,midi);assert(audio.getMagnitude(0,64)==0);
  midi.addEvent(juce::MidiMessage::noteOn(1,64,0.8f),17);
  processor.processBlock(audio,midi);assert(midi.isEmpty());
  for(int i=0;i<17;++i)assert(audio.getSample(0,i)==0);
  assert(audio.getMagnitude(0,64)>0);
  processor.post("allNotesOff","[]");processor.processBlock(audio,midi);
  processor.post("noteOn","[67,0.8]");processor.processBlock(audio,midi);
  assert(audio.getMagnitude(0,64)>0);
  processor.post("nativeStudioStop","[]");processor.setPlayHead(nullptr);
  processor.processBlock(audio,midi);
  midi.addEvent(juce::MidiMessage::noteOn(1,67,0.8f),0);
  processor.processBlock(audio,midi);assert(audio.getMagnitude(0,64)>0);
}

juce::var awaitRecordingReceipt(SY1Processor& processor,uint64_t take) {
  for(int tries=0;tries<300;++tries) {
    auto receipt=processor.studioRecordingSnapshot().getProperty("receipt",{});
    if(static_cast<uint64_t>(static_cast<juce::int64>(receipt.getProperty("take",0)))==take)
      return receipt;
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  assert(false && "Native recording did not publish its receipt");
  return {};
}

void studioPunchIn(double rate,const char* fixture) {
  SY1Processor processor;processor.prepareToPlay(rate,64);
  auto project=juce::JSON::parse(juce::File(juce::String::fromUTF8(fixture)).loadFileAsString());
  auto transport=juce::JSON::parse(R"({"format":"sy1-native-studio-transport","version":1,"beat":0,"bpm":120,"playing":true,"loopEnabled":false,"loopStartBar":1,"loopEndBar":1,"metronome":false})");
  transport.getDynamicObject()->setProperty("projectId",project.getProperty("editableProject",{}).getProperty("id",{}));
  project.getDynamicObject()->setProperty("transport",transport.clone());
  assert(processor.postStudioCommand("nativeStudioLocalPlayback",juce::JSON::toString(project,true).toStdString()).isEmpty());
  juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;midi.ensureSize(65536);
  for(int n=0;n<16;++n)processor.processBlock(audio,midi);
  // A stale UI cursor must not restart transport or move the captured note.
  transport.getDynamicObject()->setProperty("take",776);
  transport.getDynamicObject()->setProperty("armedMask",1);
  assert(processor.postStudioCommand("nativeStudioTransport",juce::JSON::toString(transport,true).toStdString()).isEmpty());
  midi.addEvent(juce::MidiMessage::noteOn(1,65,0.8f),11);
  midi.addEvent(juce::MidiMessage::noteOff(1,65),55);
  processor.processBlock(audio,midi);
  assert(processor.postStudioCommand("nativeStudioEndTake","776").isEmpty());
  processor.processBlock(audio,midi);
  const auto receipt=awaitRecordingReceipt(processor,776);
  assert(receipt.getProperty("error",{}).toString().isEmpty());
  assert(std::abs(double(receipt.getProperty("beat",{}))-17*64*2/rate)<1e-12);
  const auto updates=receipt.getProperty("tracks",{});
  assert(updates.isArray()&&updates.size()==1);
  const auto regions=updates[0].getProperty("regions",{});
  bool host=false;
  for(const auto& region:*regions.getArray()) {
    const auto events=region.getProperty("events",{});
    for(const auto& event:*events.getArray())
      if(event.getProperty("type",{}).toString()=="noteOn"&&int(event.getProperty("midi",0))==65)
        host|=int(region.getProperty("startTick",0))+int(event.getProperty("tick",0))-int(region.getProperty("offset",0))==
          std::lround((16*64+11)*960/rate);
  }
  assert(host);
  std::printf("PASS: actual processor Studio punch-in uses the running audio clock at %.0f Hz\n",rate);
}

void diskCapture(double rate,const char* fixture){
  SY1Processor processor;processor.prepareToPlay(rate,64);
  auto project=juce::JSON::parse(juce::File(juce::String::fromUTF8(fixture)).loadFileAsString());
  assert(sy1::product::validStudioEditableProject(project));
  const auto editable=project.getProperty("editableProject",{});
  auto transport=juce::JSON::parse(R"({"format":"sy1-native-studio-transport","version":1,"beat":0,"bpm":120,"playing":false,"loopEnabled":false,"loopStartBar":1,"loopEndBar":1,"metronome":false})");
  transport.getDynamicObject()->setProperty("projectId",editable.getProperty("id",{}));
  project.getDynamicObject()->setProperty("transport",transport.clone());
  assert(processor.postStudioCommand("nativeStudioLocalPlayback",juce::JSON::toString(project,true).toStdString()).isEmpty());
  auto start=transport.clone();start.getDynamicObject()->setProperty("playing",true);start.getDynamicObject()->setProperty("take",777);start.getDynamicObject()->setProperty("armedMask",1);start.getDynamicObject()->setProperty("recordAudio",true);
  assert(processor.postStudioCommand("nativeStudioTransport",juce::JSON::toString(start,true).toStdString()).isEmpty());
  const auto pending=processor.studioRecordingSnapshot();
  assert(static_cast<juce::int64>(pending.getProperty("requestedTake",0))==777);
  assert(static_cast<juce::int64>(pending.getProperty("activeTake",0))==0);
  juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;midi.ensureSize(65536);
  std::array<float,256> reference{};
  // No editor or polling during the take. The virtual keyboard is queued
  // after Studio is published and before its first audio callback.
  processor.post("noteOn","[63,0.8]");
  for(int block=0;block<2;++block){
    if(block==0)midi.addEvent(juce::MidiMessage::noteOn(1,65,0.8f),51);
    processor.processBlock(audio,midi);
    for(int i=0;i<64;++i)for(int ch=0;ch<2;++ch)reference[block*128+i*2+ch]=audio.getSample(ch,i);
  }
  assert(processor.postStudioCommand("nativeStudioEndTake","777").isEmpty());
  processor.processBlock(audio,midi);
  const auto receipt=awaitRecordingReceipt(processor,777);
  assert(receipt.getProperty("error",{}).toString().isEmpty());
  assert(std::abs(double(receipt.getProperty("beat",{}))-128*2/rate)<1e-12);
  const auto updates=receipt.getProperty("tracks",{});
  assert(updates.isArray()&&updates.size()==1);
  const auto regions=updates[0].getProperty("regions",{});
  bool host=false,keyboard=false;
  for(const auto& region:*regions.getArray()) {
    const auto events=region.getProperty("events",{});
    for(const auto& event:*events.getArray()) {
      if(event.getProperty("type",{}).toString()!="noteOn")continue;
      if(int(event.getProperty("midi",0))==63)keyboard=int(event.getProperty("tick",0))==0;
      if(int(event.getProperty("midi",0))==65)host=int(event.getProperty("tick",0))==1;
    }
  }
  assert(host&&keyboard);
  // A dropped browser notification or wrong ACK cannot discard the take.
  assert(processor.postStudioCommand("nativeStudioAck","776").isEmpty());
  assert(juce::JSON::toString(awaitRecordingReceipt(processor,777),true)==juce::JSON::toString(receipt,true));
  juce::MemoryBlock state;processor.getStateInformation(state);
  SY1Processor restore;restore.setStateInformation(state.getData(),int(state.getSize()));
  const auto restored=juce::JSON::parse(juce::String(restore.currentStudioProject()));
  assert(juce::JSON::toString(restored.getProperty("tracks",{})[0].getProperty("regions",{}),true)==juce::JSON::toString(regions,true));
  assert(processor.postStudioCommand("nativeStudioAck","777").isEmpty());
  assert(processor.studioRecordingSnapshot().getProperty("receipt",{}).isVoid());
  const auto result=receipt.getProperty("audioFile",{});
  assert(result.getProperty("error",{}).toString().isEmpty());
  assert(static_cast<juce::int64>(result.getProperty("frames",0))==128);
  const juce::File file(result.getProperty("path",{}).toString());juce::MemoryBlock wav;
  assert(file.loadFileAsData(wav)&&wav.getSize()==44+128*6);const auto* bytes=static_cast<const uint8_t*>(wav.getData());
  assert(std::memcmp(bytes,"RIFF",4)==0&&bytes[34]==24);
  for(size_t i=0;i<reference.size();++i){const double v=std::clamp(double(reference[i]),-1.,1.);const auto q=uint32_t(int32_t(std::floor(v*(v<0?8388608.:8388607.)+.5)));for(unsigned b=0;b<3;++b)assert(bytes[44+i*3+b]==uint8_t(q>>(b*8)));}
  assert(file.deleteFile());
  // An immediate Stop cannot overwrite a not-yet-consumed Start.
  assert(processor.postStudioCommand("nativeStudioLocalPlayback",juce::JSON::toString(project,true).toStdString()).isEmpty());
  start.getDynamicObject()->setProperty("take",779);
  start.getDynamicObject()->setProperty("recordAudio",false);
  assert(processor.postStudioCommand("nativeStudioTransport",juce::JSON::toString(start,true).toStdString()).isEmpty());
  assert(processor.postStudioCommand("nativeStudioEndTake","779").isEmpty());
  processor.processBlock(audio,midi);
  const auto empty=awaitRecordingReceipt(processor,779);
  assert(empty.getProperty("error",{}).toString().isEmpty()&&empty.getProperty("tracks",{}).size()==0);
  std::printf("PASS: editor-independent project commit, ACK retry, immediate stop, recall and disk WAV PCM at %.0f Hz\n",rate);
}

void diskCaptureWithoutEditor(double rate,const char* fixture){
  SY1Processor processor;processor.prepareToPlay(rate,64);
  auto project=juce::JSON::parse(juce::File(juce::String::fromUTF8(fixture)).loadFileAsString());
  const auto editable=project.getProperty("editableProject",{});
  auto transport=juce::JSON::parse(R"({"format":"sy1-native-studio-transport","version":1,"beat":0,"bpm":120,"playing":false,"loopEnabled":false,"loopStartBar":1,"loopEndBar":1,"metronome":false})");
  transport.getDynamicObject()->setProperty("projectId",editable.getProperty("id",{}));
  project.getDynamicObject()->setProperty("transport",transport.clone());
  assert(processor.postStudioCommand("nativeStudioLocalPlayback",juce::JSON::toString(project,true).toStdString()).isEmpty());
  const auto folder=juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("SY-1-test-captures");
  const auto before=folder.findChildFiles(juce::File::findFiles,false,"*.wav");
  auto start=transport.clone();start.getDynamicObject()->setProperty("playing",true);start.getDynamicObject()->setProperty("take",778);start.getDynamicObject()->setProperty("armedMask",1);start.getDynamicObject()->setProperty("recordAudio",true);
  assert(processor.postStudioCommand("nativeStudioTransport",juce::JSON::toString(start,true).toStdString()).isEmpty());
  juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;midi.ensureSize(65536);
  // More blocks than the queue holds; never request recording state while recording.
  constexpr int groups=64, blocks=40;
  for(int g=0;g<groups;++g){for(int b=0;b<blocks;++b)processor.processBlock(audio,midi);std::this_thread::sleep_for(std::chrono::milliseconds(12));}
  assert(processor.postStudioCommand("nativeStudioEndTake","778").isEmpty());
  processor.processBlock(audio,midi);
  juce::File recorded;
  for(int attempt=0;attempt<200&&!recorded.existsAsFile();++attempt){
    for(const auto& f:folder.findChildFiles(juce::File::findFiles,false,"*.wav"))if(!before.contains(f)){recorded=f;break;}
    if(!recorded.existsAsFile())std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  // Existence and expected size are checked before any editor/control polling.
  assert(recorded.existsAsFile()&&recorded.getSize()==44+int64_t(groups)*blocks*64*6);
  const auto result=awaitRecordingReceipt(processor,778).getProperty("audioFile",{});
  assert(result.getProperty("error",{}).toString().isEmpty()&&result.getProperty("path",{}).toString()==recorded.getFullPathName());
  assert(recorded.deleteFile());std::printf("PASS: actual processor disk WAV without editor polling at %.0f Hz\n",rate);
}

#if JUCE_MAC
// Opt-in real macOS IAC integration test, using the production UI-to-port
// path. The dedicated bus must exist and DAWs must be closed before running.
void keyboardIacRoundtrip() {
  if(juce::SystemStats::getEnvironmentVariable("SY1_IAC_LOOPBACK_TEST",{})!="1") {
    std::puts("NOT RUN: macOS IAC integration (opt-in and dedicated bus required)");return;
  }
  struct Capture final : juce::MidiInputCallback {
    std::mutex mutex;
    std::vector<std::array<uint8_t,3>> events;
    void handleIncomingMidiMessage(juce::MidiInput*,const juce::MidiMessage& msg) override {
      if(msg.getRawDataSize()!=3||(!msg.isNoteOn()&&!msg.isNoteOff()))return;
      const auto* p=msg.getRawData();
      const std::lock_guard<std::mutex> lock(mutex);
      events.push_back({p[0],p[1],p[2]});
    }
    std::vector<std::array<uint8_t,3>> snapshot() {
      const std::lock_guard<std::mutex> lock(mutex);return events;
    }
  } capture;
  juce::String identifier;unsigned matches=0;
  for(const auto& device:juce::MidiInput::getAvailableDevices()) {
    if(device.name=="IAC Driver SY1 Record"||device.name=="SY1 Record") {
      identifier=device.identifier;++matches;
    }
  }
  if(matches!=1)std::fputs("Create one online IAC bus named SY1 Record before building.\n",stderr);
  assert(matches==1);
  auto input=juce::MidiInput::openDevice(identifier,&capture);assert(input);input->start();
  SY1Processor processor;
  const auto state=oldState();processor.setStateInformation(state.getData(),state.getSize());
  processor.prepareToPlay(44100.,64);
  juce::AudioBuffer<float> audio(2,64);juce::MidiBuffer midi;
  processor.processBlock(audio,midi);
  const auto route=processor.setKeyboardRecording(true);
  if(!bool(route.getProperty("enabled",false)))std::fprintf(stderr,"%s\n",route.getProperty("error",{}).toString().toRawUTF8());
  assert(bool(route.getProperty("enabled",false)));
  const int channel=int(route.getProperty("channel",1));
  processor.post("noteOn","[60,0.8]");
  // Without host return, the UI event must not leak into plugin MIDI output.
  midi.clear();processor.processBlock(audio,midi);const bool noDirectOutput=midi.isEmpty();
  // Editor closure must release the note but retain the processor's mode.
  processor.releaseEditorKeys();
  const bool stillEnabled=bool(processor.keyboardRecordingState().getProperty("enabled",false));
  for(int tries=0;tries<200&&capture.snapshot().size()<2;++tries)
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  const auto off=processor.setKeyboardRecording(false);
  input->stop();const auto events=capture.snapshot();
  assert(noDirectOutput&&stillEnabled&&!bool(off.getProperty("enabled",true)));
  assert(events.size()==2);
  assert((events[0]==std::array<uint8_t,3>{uint8_t(0x90|(channel-1)),60,102}));
  assert((events[1]==std::array<uint8_t,3>{uint8_t(0x80|(channel-1)),60,0}));
  // Return the captured real IAC note through the normal host input.
  midi.clear();midi.addEvent(juce::MidiMessage(events[0].data(),3),0);
  float energy=0;
  for(int b=0;b<8;++b) {
    processor.processBlock(audio,midi);
    assert(midi.isEmpty());
    for(int i=0;i<64;++i)energy+=std::abs(audio.getSample(0,i));
    midi.clear();
  }
  assert(energy>0);
  midi.addEvent(juce::MidiMessage(events[1].data(),3),0);processor.processBlock(audio,midi);
  std::puts("PASS: actual IAC input roundtrip from production UI, editor release, no VST echo, host return sound");
}
#endif

}

int main() {
  juce::ScopedJuceInitialiser_GUI init;
#if JUCE_MAC
  keyboardIacRoundtrip();
#endif
  for (double rate : {44100.,48000.}) {
    assert(render(rate,13) != render(rate,29));
    keyboardVelocity(rate);
    keyboardMidiOutput(rate);
    actualVst3MidiOutput(rate);
    hostControllerMapping(rate);
    editorLifetimeAndOverflow(rate);
    arpMidiOutput(rate);
    processorSustainStress(rate);
    queuedConcurrentStress(rate,32);
    queuedConcurrentStress(rate,64);
  }
  liveRestore();
  drumOutput();
  preparedStudioPlayback();
  nativeStudioAutomationBridge();
  nativeStudioAutomationHost();
  nativeStudioAutomationOffline();
  if(const auto* fixture=std::getenv("SY1_STUDIO_PROJECT_FIXTURE"))
    for(double rate:{44100.,48000.}) {studioPunchIn(rate,fixture);diskCapture(rate,fixture);diskCaptureWithoutEditor(rate,fixture);}
  else std::puts("NOT RUN: disk capture host test (SY1_STUDIO_PROJECT_FIXTURE missing)");
  std::puts("PASS: production native playback, 16 macro IDs, SY1STATE1, continuous ramps and native drum MIDI without echo");
}
