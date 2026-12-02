#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/common/memorystream.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstmessage.h"

#include <algorithm>
#include <array>
#include <cassert>
#include <chrono>
#include <cmath>
#include <ctime>
#include <cstdio>
#include <cstdlib>
#include <string_view>
#include <memory>
#include <vector>

using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {
struct HostPlugin {
  IPtr<IComponent> component;
  FUnknownPtr<IAudioProcessor> processor;
  HostPlugin(const VST3::Hosting::PluginFactory& factory, const VST3::UID& cls,
             HostApplication& host, double sampleRate, int maxFrames)
      : component(factory.createInstance<IComponent>(cls)), processor(component.get()) {
    assert(component && processor);
    assert(component->initialize(&host) == kResultOk);
    SpeakerArrangement stereo = SpeakerArr::kStereo;
    assert(processor->setBusArrangements(nullptr, 0, &stereo, 1) == kResultOk);
    ProcessSetup setup{kRealtime, kSample32, maxFrames, sampleRate};
    assert(processor->setupProcessing(setup) == kResultOk);
    assert(component->activateBus(kAudio, kOutput, 0, true) == kResultOk);
    assert(component->activateBus(kEvent, kInput, 0, true) == kResultOk);
    assert(component->setActive(true) == kResultOk);
    assert(processor->setProcessing(true) == kResultOk);
  }
  ~HostPlugin() {
    processor->setProcessing(false);
    component->setActive(false);
    component->terminate();
  }
  using Pcm = std::array<std::array<float, 256>, 2>;
  tresult renderBlock(Pcm& pcm, int frames, IParameterChanges* changes, IEventList* events)
#if defined(SY1_NATIVE_RTSAN)
      [[clang::nonblocking]]
#endif
  {
    float* output[] = {pcm[0].data(), pcm[1].data()};
    AudioBusBuffers bus;
    bus.numChannels = 2;
    bus.channelBuffers32 = output;
    ProcessData data;
    data.processMode = kRealtime;
    data.symbolicSampleSize = kSample32;
    data.numSamples = frames;
    data.numOutputs = 1;
    data.outputs = &bus;
    data.inputParameterChanges = changes;
    data.inputEvents = events;
    return processor->process(data);
  }
};

ParamID findParameter(const VST3::Hosting::PluginFactory& factory, IComponent& component,
                      HostApplication& host, std::u16string_view title) {
  TUID cid;
  assert(component.getControllerClassId(cid) == kResultOk);
  auto ctl = factory.createInstance<IEditController>(VST3::UID::fromTUID(cid));
  assert(ctl && ctl->initialize(&host) == kResultOk);
  FUnknownPtr<IConnectionPoint> componentConnection(&component), controllerConnection(ctl.get());
  assert(componentConnection && controllerConnection);
  assert(componentConnection->connect(controllerConnection.get()) == kResultOk);
  assert(controllerConnection->connect(componentConnection.get()) == kResultOk);
  for (int32 i = 0; i < ctl->getParameterCount(); ++i) {
    ParameterInfo info{};
    assert(ctl->getParameterInfo(i, info) == kResultOk);
    if (std::u16string_view(info.title) != title) continue;
    controllerConnection->disconnect(componentConnection.get());
    componentConnection->disconnect(controllerConnection.get());
    ctl->terminate();
    return info.id;
  }
  std::fprintf(stderr, "Missing parameter in controller (%d parameters)\n", ctl->getParameterCount());
  std::abort();
}

void verify(const VST3::Hosting::PluginFactory& factory, const VST3::UID& cls, double rate, int frames, bool product) {
  HostApplication host;
  HostPlugin early(factory, cls, host, rate, frames);
  HostPlugin late(factory, cls, host, rate, frames);
  if (product) {
    const char storage[] = "SY1STATE1\0{\"sy1_machine\":\"sy1\",\"musicher_synth_midi_map\":\"{\\\"128\\\":\\\"volume\\\"}\"}";
    for (auto* plugin : {&early, &late}) {
      MemoryStream state;
      int32 written{};
      assert(state.write(const_cast<char*>(storage),sizeof storage,&written) == kResultOk);
      assert(state.seek(0,IBStream::kIBSeekSet,nullptr) == kResultOk);
      assert(plugin->component->setState(&state) == kResultOk);
    }
  }
  const auto volume = findParameter(factory, *early.component, host, product ? u"Macro 1" : u"volume");
  EventList input;
  Event note{};
  note.sampleOffset = 7;
  note.type = Event::kNoteOnEvent;
  note.noteOn = {0, 62, 0.f, .8f, 0, -1};
  assert(input.addEvent(note) == kResultOk);
  ParameterChanges first(1), second(1);
  int32 index{};
  auto* a = first.addParameterData(volume, index);
  auto* b = second.addParameterData(volume, index);
  assert(a && b);
  assert(a->addPoint(0, 0.0, index) == kResultOk);
  assert(b->addPoint(0, 0.0, index) == kResultOk);
  assert(a->addPoint(8, 0.8, index) == kResultOk);
  assert(b->addPoint(frames-1, 0.8, index) == kResultOk);
  HostPlugin::Pcm x{}, y{};
  assert(early.renderBlock(x, frames, &first, &input) == kResultOk);
  assert(late.renderBlock(y, frames, &second, &input) == kResultOk);
  for (int i = 0; i < 7; ++i) assert(x[0][i] == 0.f && y[0][i] == 0.f);
  assert(x != y);  // Same final scalar; only real host offsets can differ.
  for (int i = 0; i < frames; ++i) assert(std::isfinite(x[0][i]) && std::isfinite(y[0][i]));

  MemoryStream state;
  assert(early.component->getState(&state) == kResultOk);
  assert(state.seek(0, IBStream::kIBSeekSet, nullptr) == kResultOk);
  HostPlugin restored(factory, cls, host, rate, frames);
  assert(restored.component->setState(&state) == kResultOk);
  assert(restored.renderBlock(y, frames, nullptr, &input) == kResultOk);
  MemoryStream roundTrip;
  assert(restored.component->getState(&roundTrip) == kResultOk);
  if (product) {
    const auto bytes = std::string_view(roundTrip.getData(),static_cast<size_t>(roundTrip.getSize()));
    assert(bytes.find("SY1STATE1") != std::string_view::npos);
    assert(bytes.find("musicher_synth_midi_map") != std::string_view::npos);
  } else {
    assert(roundTrip.getSize() == state.getSize());
    assert(std::equal(state.getData(), state.getData() + state.getSize(), roundTrip.getData()));
  }

  if (frames == 32) {
    // 512 short events exceed the stock JUCE wrapper's original 2 KiB
    // reserve. A SysEx event used to allocate despite being ignored by DSP.
    EventList dense(4097);
    Event release{};
    release.type = Event::kNoteOffEvent;
    release.noteOff = {0, 62, 0.0f, 0, -1};
    for (int i = 0; i < 512; ++i) assert(dense.addEvent(release) == kResultOk);
    std::array<uint8, 512> bytes{};
    Event sysex{};
    sysex.type = Event::kDataEvent;
    sysex.data = {bytes.size(), DataEvent::kMidiSysEx, bytes.data()};
    assert(dense.addEvent(sysex) == kResultOk);
    assert(restored.renderBlock(y, frames, nullptr, &dense) == kResultOk);
    while (dense.getEventCount() < 4097) assert(dense.addEvent(release) == kResultOk);
    assert(restored.renderBlock(y, frames, nullptr, &dense) == kResultFalse);
  }
}
double cpuMicros() {
  timespec current{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &current) != 0) return -1.0;
  return current.tv_sec * 1e6 + current.tv_nsec * 1e-3;
}

bool measure(const VST3::Hosting::PluginFactory& factory, const VST3::UID& cls, double rate, int frames, int count) {
  HostApplication host;
  std::vector<std::unique_ptr<HostPlugin>> plugins;
  for (int i = 0; i < count; ++i) plugins.emplace_back(std::make_unique<HostPlugin>(factory, cls, host, rate, frames));
  const auto cutoff = findParameter(factory, *plugins[0]->component, host, u"cutoff");
  const auto res = findParameter(factory, *plugins[0]->component, host, u"res");
  const auto vol = findParameter(factory, *plugins[0]->component, host, u"volume");
  EventList midi;
  for (int pitch : {48, 53, 55, 60, 64, 67}) {
    Event note{};
    note.sampleOffset = pitch % 13;
    note.type = Event::kNoteOnEvent;
    note.noteOn = {0, static_cast<int16>(pitch), 0.f, .8f, 0, -1};
    assert(midi.addEvent(note) == kResultOk);
  }
  ParameterChanges params(3);
  int32 index{};
  auto* queueCutoff = params.addParameterData(cutoff, index);
  auto* queueRes = params.addParameterData(res, index);
  auto* queueVol = params.addParameterData(vol, index);
  constexpr int blocks = 256;
  const double deadline = frames * 1e6 / rate;
  double wallMax = 0.0, cpuMax = 0.0, peak = 0.0;
  unsigned lateWall = 0, lateCpu = 0;
  std::array<HostPlugin::Pcm, 8> pcm{};
  for (int block = 0; block < blocks; ++block) {
    const double swing = (block % 2 == 0) ? 0.7 : 0.25;
    assert(queueCutoff->addPoint(frames/2, swing, index) == kResultOk);
    assert(queueRes->addPoint(frames/2, swing, index) == kResultOk);
    assert(queueVol->addPoint(frames/2, 0.85, index) == kResultOk);
    const auto start = std::chrono::steady_clock::now();
    const auto cpuStart = cpuMicros();
    for (int i = 0; i < count; ++i) assert(plugins[i]->renderBlock(pcm[i], frames, &params, block == 0 ? &midi : nullptr) == kResultOk);
    const auto cpuStop = cpuMicros();
    const auto wall = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - start).count();
    lateWall += wall > deadline;
    wallMax = std::max(wall, wallMax);
    if (cpuStart >= 0 && cpuStop >= cpuStart) {
      const double cpu = cpuStop - cpuStart;
      lateCpu += cpu > deadline;
      cpuMax = std::max(cpu, cpuMax);
    }
    for (int i = 0; i < count; ++i)
      for (const auto& channel : pcm[i])
        for (int sample = 0; sample < frames; ++sample) {
          assert(std::isfinite(channel[sample]));
          peak = std::max(peak, std::abs(double(channel[sample])));
        }
  }
  assert(peak > 0);
  std::printf("%.0f Hz / %d samples / %d VST3 instances: max %.2f us wall, %.2f us thread CPU / %.2f us deadline, misses %u wall / %u CPU of %d\n",
              rate, frames, count, wallMax, cpuMax, deadline, lateWall, lateCpu, blocks);
  return lateWall == 0 && lateCpu == 0;
}
}

int main(int argc, char** argv) {
  const auto option = argc == 3 ? std::string_view(argv[2]) : std::string_view{};
  const bool product = option == "--product";
  if (argc != 2 && (argc != 3 || (!product && option != "--matrix"))) return 2;
  std::string error;
  auto module = VST3::Hosting::Module::create(argv[1], error);
  if (!module) { std::fprintf(stderr, "%s\n", error.c_str()); return 1; }
  const auto& factory = module->getFactory();
  for (const auto& info : factory.classInfos()) {
    if (info.category() != kVstAudioEffectClass) continue;
    for (double rate : {44100.0, 48000.0})
      for (int frames : {32, 64, 128, 256}) verify(factory, info.ID(), rate, frames, product);
    std::puts("PASS: real VST3 host offsets, MIDI onset and bounds, and component-state round trip across eight rate/buffer cells");
    if (option != "--matrix") return 0;
    bool withinDeadline = true;
    for (double rate : {44100.0, 48000.0})
      for (int frames : {32, 64, 128, 256})
        for (int instances : {1, 4, 6, 8})
          withinDeadline = measure(factory, info.ID(), rate, frames, instances) && withinDeadline;
    return withinDeadline ? 0 : 1;
  }
  return 1;
}
