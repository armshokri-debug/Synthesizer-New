// Host simulation: the real plugin processor driven like a DAW drives it (play head, MIDI, odd
// block sizes, loops, a fractional tempo), checking that everything lands on the DAW's grid.
//   cmake -B build -DSY1_TESTS=ON && cmake --build build --target SY1HostTest
#include "PluginProcessor.h"
#include <cstdio>
#include <ctime>
#include <thread>
#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
#include "rebuild/vst3_block_scope.hpp"
#endif

struct FakeHead : juce::AudioPlayHead {
  double bpm = 120, ppq = 0, loopStart = 0, loopEnd = 0;
  bool playing = false, looping = false;
  juce::Optional<PositionInfo> getPosition() const override {
    PositionInfo p;
    p.setBpm(bpm);
    p.setIsPlaying(playing);
    p.setPpqPosition(ppq);
    p.setIsLooping(looping);
    if (looping) p.setLoopPoints(LoopPoints{loopStart, loopEnd});
    return p;
  }
};

static int failures = 0;
static void check(bool ok, const char* what) {
  std::printf("  %s  %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) failures++;
}

struct Run {
  SY1Processor p;
  FakeHead head;
  double sr = 48000;
  int64_t pos = 0;
  std::vector<std::pair<int64_t, juce::MidiMessage>> out;  // MIDI the plugin sent to the DAW
  explicit Run(const char* machine, double rate = 48000) : sr(rate) {
    p.setPlayHead(&head);
    p.setRateAndBufferSizeDetails(sr, 512);
    p.prepareToPlay(sr, 512);
    p.engine().post("setMachine", std::string("[\"") + machine + "\"]");
    p.engine().js()->eval(
        "globalThis.__log = []; { const oc = SY1E.call; SY1E.call = (n, a) => {"
        " const t = __wa.time() + (globalThis.__evOffset || 0);"
        " if (n === 'hostStep') __log.push([1, a[0], t + a[1]]); else if (n === 'noteOn' || n === 'midiNoteOn') __log.push([2, a[0], t]);"
        " return oc(n, a); }; }");
  }
  /** Render `samples` in DAW blocks of `block`, the play head advancing (and looping). */
  double render(int64_t samples, int block, const std::vector<std::pair<int64_t, juce::MidiMessage>>& midi = {}) {
    juce::AudioBuffer<float> buf(2, block);
    double peak = 0;
    for (int64_t done = 0; done < samples; done += block) {
      juce::MidiBuffer mb;
      for (auto& e : midi)
        if (e.first >= pos && e.first < pos + block) mb.addEvent(e.second, static_cast<int>(e.first - pos));
      buf.clear();
      p.processBlock(buf, mb);
      for (const auto meta : mb) out.push_back({pos + meta.samplePosition, meta.getMessage()});
      for (int i = 0; i < block; i++) peak = std::max(peak, static_cast<double>(std::fabs(buf.getSample(0, i))));
      pos += block;
      if (head.playing) {
        head.ppq += block / sr * head.bpm / 60.0;
        if (head.looping && head.ppq >= head.loopEnd) head.ppq = head.loopStart + (head.ppq - head.loopEnd);
      }
    }
    return peak;
  }
  juce::var log() { return juce::JSON::parse(juce::String(p.engine().js()->evalString("JSON.stringify(__log.splice(0))"))); }
  void save(juce::MemoryBlock& state) {
    std::atomic<bool> done{false};
    std::thread saver([&] { p.getStateInformation(state); done.store(true, std::memory_order_release); });
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
    // A real DAW keeps calling the processor while another thread saves. A fixed
    // burst can finish before Windows schedules that thread, testing stale-cache
    // fallback instead of a save during playback. Keep callbacks alive until done.
    while (!done.load(std::memory_order_acquire) && std::chrono::steady_clock::now() < deadline) {
      render(512,512);
      std::this_thread::yield();
    }
    check(done.load(std::memory_order_acquire), "project save completes while simulated audio remains active");
    saver.join();
  }
  /** engine time -> the DAW sample where the DAW records it (after its 128-sample compensation) */
  double dawSample(double t) const { return t * sr - wa::referenceQuantum; }
};

#ifdef __linux__
static double threadMicros() {
  timespec stamp{};
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &stamp);
  return stamp.tv_sec * 1000000.0 + stamp.tv_nsec / 1000.0;
}

// Targeted offline probe of the same processBlock implementation used by VST3.
static int probe32() {
  constexpr int block = 32, callbacks = 256, rate = 48000;
  constexpr double budget = 1e6 * block / rate;
  const char* machines[] = {"sy1", "kashan", "tabriz", "kerman"};
  for (size_t instances : {4u, 8u}) {
    struct Track {
      Run run;
      juce::AudioBuffer<float> audio{2, block};
      juce::MidiBuffer midi;
      explicit Track(const char* name) : run(name) { midi.ensureSize(4096); }
    };
    std::vector<std::unique_ptr<Track>> tracks;
    for (size_t k = 0; k < instances; ++k) {
      auto track = std::make_unique<Track>(machines[k % 4]);
      auto& run = track->run;
      run.head.playing = true;
      run.p.engine().js()->eval("let __seed=123456789; Math.random=()=>{__seed=(Math.imul(__seed,1664525)+1013904223)>>>0;return __seed/4294967296;};");
      run.p.engine().post("setMidiPickup", "[false]");
      run.p.engine().post("mapCcToParam", "[74,\"cutoff\"]");
      run.p.engine().post("mapCcToParam", "[71,\"res\"]");
      run.p.engine().post("setSynthParam", "[\"revMix\",0.22]");
      run.p.engine().post("setSynthParam", "[\"delayMix\",0.17]");
      run.render(8192, 256);
      if (k % 4 != 3) {
        std::vector<std::pair<int64_t, juce::MidiMessage>> chord;
        for (int note : {48, 55, 60, 64, 67, 72})
          chord.emplace_back(run.pos, juce::MidiMessage::noteOn(1, note, .7f));
        run.render(8192, 256, chord);
      } else {
        run.render(8192, 256);
      }
      tracks.push_back(std::move(track));
    }

    unsigned wallMisses = 0, cpuMisses = 0;
    std::array<unsigned, wa::referenceQuantum / block> missesByPhase{};
    double cpuTotal = 0, maxWall = 0, maxCpu = 0;
    uint64_t hash = 14695981039346656037ull;
    bool finite = true;
    std::FILE* pcm = nullptr;
    if (const char* prefix = std::getenv("SY1_PROBE_PCM")) {
      const auto path = std::string(prefix) + "-" + std::to_string(instances) + ".f32";
      pcm = std::fopen(path.c_str(), "wb");
      if (!pcm) return 1;
    }
    bool pcmOk = true;
    for (int i = 0; i < callbacks; ++i) {
      for (const auto& track : tracks) {
        track->midi.clear();
        track->midi.addEvent(juce::MidiMessage::controllerEvent(1, 74, i % 128), 1);
        track->midi.addEvent(juce::MidiMessage::controllerEvent(1, 71, (i * 3) % 96), 17);
      }
      const auto start = std::chrono::steady_clock::now();
      const auto cpu = threadMicros();
      for (const auto& track : tracks)
        track->run.p.processBlock(track->audio, track->midi);
      const double elapsedCpu = threadMicros() - cpu;
      const double elapsedWall = std::chrono::duration<double, std::micro>(
          std::chrono::steady_clock::now() - start).count();
      maxCpu = std::max(maxCpu, elapsedCpu);
      maxWall = std::max(maxWall, elapsedWall);
      cpuTotal += elapsedCpu;
      cpuMisses += elapsedCpu > budget;
      missesByPhase[i % missesByPhase.size()] += elapsedCpu > budget;
      wallMisses += elapsedWall > budget;
      for (const auto& track : tracks) {
        auto& run = track->run;
        run.head.ppq += block / run.sr * run.head.bpm / 60.0;
        for (int ch = 0; ch < 2; ++ch) for (int frame = 0; frame < block; ++frame) {
          const float sample = track->audio.getSample(ch, frame);
          finite &= std::isfinite(sample);
          if (pcm) pcmOk &= std::fwrite(&sample, sizeof(sample), 1, pcm) == 1;
          uint32_t bits;
          std::memcpy(&bits, &sample, sizeof bits);
          hash = (hash ^ bits) * 1099511628211ull;
        }
      }
    }
    std::printf("SY1Processor %zu instances 48000/32: %d blocks, wall=%u CPU=%u overruns, "
                "max wall=%.2f us CPU=%.2f us, mean CPU=%.1f%% of budget, PCM=%016llx, finite=%d\n",
                instances, callbacks, wallMisses, cpuMisses, maxWall, maxCpu,
                (100 * cpuTotal / callbacks) / budget, static_cast<unsigned long long>(hash), finite);
    std::printf("CPU overruns by 32-frame callback phase:");
    for (const auto misses : missesByPhase) std::printf(" %u", misses);
    std::printf("\n");
    if (pcm) pcmOk &= std::fclose(pcm) == 0;
    if (!finite || !pcmOk) return 1;
  }
  return 0;
}
#endif

static int stateHandoff() {
  Run from("sy1");
  from.p.engine().post("setSynthParam", "[\"cutoff\",900]");
  from.p.setMacroFromUi(0, 0.375f);
  from.render(1024, 128);
  juce::MemoryBlock state;
  from.save(state);

  Run to("tabriz");
  to.render(1024, 128);
  to.p.engine().post("setSynthParam", "[\"cutoff\",250]");
  to.p.setStateInformation(state.getData(), static_cast<int>(state.getSize()));
  // State and its macro values are available for a save before audio resumes.
  juce::MemoryBlock pending;
  to.p.getStateInformation(pending);
  juce::MemoryInputStream read(pending.getData(), pending.getSize(), false);
  check(read.readString() == "SY1STATE1", "original Ableton state header remains unchanged");
  const auto storage = juce::JSON::parse(read.readString());
  const auto macros = juce::JSON::parse(storage.getProperty("sy1.host.macros", "").toString());
  check(macros.isArray() && static_cast<float>(macros[0]) == 0.375f, "pending restore can be saved before audio resumes");
  to.p.engine().post("setSynthParam", "[\"cutoff\",1100]");
  const double peak = to.render(4096, 32, {{to.pos + 64, juce::MidiMessage::noteOn(1, 60, 0.8f)}});
  check(peak > 0, "restored production graph produces audio with the existing latency");
  check(to.p.engine().js()->evalString("SY1E.getMachine().id+' '+SY1E.getSynthPatch().cutoff") == "sy1 1100",
        "restore discards stale commands and preserves later editor changes");
  check(to.p.getParameters()[0]->getValue() == 0.375f, "macro values follow activation");

  // A later sample-rate change must save current edits, not reload the last
  // restore blob after it has already been consumed.
  to.p.setRateAndBufferSizeDetails(44100, 64);
  to.p.prepareToPlay(44100, 64);
  check(to.p.engine().js()->evalString("String(SY1E.getSynthPatch().cutoff)") == "1100",
        "prepare at a new sample rate retains edits made after restore");
  return failures ? 1 : 0;
}

#if defined(SY1_GRAPH_TIMING)
static int timingSourceSmoke() {
  Run run("sy1");
  run.render(2048, 32);
  juce::AudioBuffer<float> audio(2, 32);
  juce::MidiBuffer midi;
  midi.ensureSize(1024);
  constexpr double deadline = 32.0 * 1e6 / 48000.0;
  double largestWall = 0, largestCpu = 0, largestGraph = 0, largestOffCpu = 0;
  unsigned wallLate = 0, cpuLate = 0;
  for (int block = 0; block < 512; ++block) {
    midi.clear();
    if (block == 0)
      for (int key : {48, 53, 55, 60, 64, 67}) midi.addEvent(juce::MidiMessage::noteOn(1, key, 0.8f), 0);
    auto& graphCpu = run.p.engine().js()->graphCpuMicros;
    const double before = graphCpu;
    const auto wallStart = std::chrono::steady_clock::now();
    const auto cpuStart = sy1::WaJs::threadMicros();
    run.p.processBlock(audio, midi);
    const auto cpuEnd = sy1::WaJs::threadMicros();
    const double wall = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - wallStart).count();
    if (cpuStart < 0.0 || cpuEnd < cpuStart) return 2;
    const double cpu = cpuEnd - cpuStart;
    largestWall = std::max(largestWall, wall);
    largestCpu = std::max(largestCpu, cpu);
    largestGraph = std::max(largestGraph, graphCpu - before);
    largestOffCpu = std::max(largestOffCpu, wall - cpu);
    wallLate += wall > deadline;
    cpuLate += cpu > deadline;
  }
  std::printf("Production processor, 1 instance / 32 frames / 48 kHz / 512 callbacks.\n"
              "Wall peak %.2f us, audio-thread CPU peak %.2f us, C++ graph CPU peak %.2f us, wall-minus-CPU peak %.2f us.\n"
              "Deadline %.2f us; misses %u wall / %u CPU. Peaks are independent maxima.\n",
              largestWall, largestCpu, largestGraph, largestOffCpu, deadline, wallLate, cpuLate);
  return largestGraph > 0 ? 0 : 3;
}
#endif

#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
namespace {
using namespace Steinberg;
using namespace Steinberg::Vst;

#define HOST_SCOPE_FUNKNOWN \
  tresult PLUGIN_API queryInterface(const TUID, void** out) override { *out = nullptr; return kNoInterface; } \
  uint32 PLUGIN_API addRef() override { return 1; } \
  uint32 PLUGIN_API release() override { return 1; }
struct ProductQueue : IParamValueQueue {
  HOST_SCOPE_FUNKNOWN
  ParamID PLUGIN_API getParameterId() override { return 41; }
  int32 PLUGIN_API getPointCount() override { return 2; }
  tresult PLUGIN_API getPoint(int32 i, int32& offset, ParamValue& value) override {
    if (i < 0 || i >= 2) return kResultFalse;
    offset = i == 0 ? 7 : 29; value = i == 0 ? 0.25 : 0.75;
    return kResultOk;
  }
  tresult PLUGIN_API addPoint(int32, ParamValue, int32&) override { return kNotImplemented; }
};
struct ProductChanges : IParameterChanges {
  HOST_SCOPE_FUNKNOWN
  ProductQueue queue;
  int32 PLUGIN_API getParameterCount() override { return 1; }
  IParamValueQueue* PLUGIN_API getParameterData(int32 i) override { return i == 0 ? &queue : nullptr; }
  IParamValueQueue* PLUGIN_API addParameterData(const ParamID&, int32&) override { return nullptr; }
};
#undef HOST_SCOPE_FUNKNOWN
}

static int productionAutomation() {
  Run run("sy1");
  run.p.engine().post("mapCcToParam", "[128,\"volume\"]");
  run.render(1024, 32);
  run.p.engine().js()->eval(R"JS(
    globalThis.__macroLog = [];
    { const original = SY1E.call; SY1E.call = (name, args) => {
      if (name === 'hostMacro') __macroLog.push([args[1], __wa.time() + (__evOffset || 0)]);
      return original(name, args);
    }; }
  )JS");
  auto* param = run.p.getParameters()[0];
  param->setValue(0.75f); // The standard JUCE path reports the last queue point as a scalar.
  ProductChanges changes;
  {
    sy1::rebuild::Vst3BlockScope raw({&run.p, &changes, param,
        +[](void* context, ParamID id) noexcept -> juce::AudioProcessorParameter* {
          return id == 41 ? static_cast<juce::AudioProcessorParameter*>(context) : nullptr;
        }});
    run.render(32, 32);
  }
  run.render(512, 32);
  const auto log = juce::JSON::parse(run.p.engine().js()->evalString("JSON.stringify(__macroLog)"));
  check(log.isArray() && log.size() == 2, "raw VST3 macro points arrive once each without an early scalar");
  if (log.size() == 2) {
    check(static_cast<double>(log[0][0]) == 0.25 && static_cast<double>(log[1][0]) == 0.75,
          "V12 mapped macro preserves host values and order");
    const auto first = static_cast<double>(log[0][1]);
    const auto second = static_cast<double>(log[1][1]);
    check(std::fabs((second - first) * run.sr - 22.0) < 1e-6,
          "V12 dispatch preserves both host offsets through the render FIFO");
  }
  return failures ? 1 : 0;
}
#endif

int main(int argc, char** argv) {
  juce::ScopedJuceInitialiser_GUI init;
  if (argc == 2 && std::string_view(argv[1]) == "--state-handoff") return stateHandoff();
#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
  if (argc == 2 && std::string_view(argv[1]) == "--production-automation") return productionAutomation();
#endif
#if defined(SY1_GRAPH_TIMING)
  if (argc == 2 && std::string_view(argv[1]) == "--timing-source-smoke") return timingSourceSmoke();
#endif
#ifdef __linux__
  if (argc == 2 && std::string_view(argv[1]) == "--probe-32") return probe32();
#else
  juce::ignoreUnused(argc, argv);
#endif

  std::printf("1. Drum machine from the song start, 120 BPM, DAW blocks of 512\n");
  {
    Run r("kerman");
    r.render(4608, 512);  // stopped for a moment
    const int64_t start = r.pos;
    r.head.playing = true;
    r.head.ppq = 0;
    const double peak = r.render(48000 * 4, 512);
    auto log = r.log();
    int steps = 0;
    double worst = 0;
    int64_t prevK = -1;
    bool consecutive = true;
    for (auto& e : *log.getArray()) {
      if (static_cast<int>(e[0]) != 1) continue;
      const int64_t k = static_cast<int64_t>(static_cast<double>(e[1]));
      const double expect = start + k / 4.0 * 60 / 120 * r.sr;
      worst = std::max(worst, std::fabs(r.dawSample(static_cast<double>(e[2])) - expect));
      if (prevK >= 0 && k != prevK + 1) consecutive = false;
      prevK = k;
      steps++;
    }
    std::printf("     %d steps, worst timing error %.2f samples, peak %.3f\n", steps, worst, peak);
    check(steps >= 31 && steps <= 33, "every 16th of 4 s at 120 BPM (32) is played once");
    check(consecutive, "no 16th skipped or doubled");
    check(worst <= 1.0, "each step on the DAW's grid (within 1 sample)");
    check(peak > 0.05, "drums sound");
  }

  std::printf("2. Play pressed in the middle of bar 3 (ppq 9.37), odd DAW block size 441\n");
  {
    Run r("bushehr");
    const int64_t start = r.pos;
    r.head.playing = true;
    r.head.ppq = 9.37;
    r.render(48000 * 2, 441);
    auto log = r.log();
    double worst = 0;
    int64_t firstK = -1;
    for (auto& e : *log.getArray()) {
      if (static_cast<int>(e[0]) != 1) continue;
      const int64_t k = static_cast<int64_t>(static_cast<double>(e[1]));
      if (firstK < 0) firstK = k;
      const double expect = start + (k / 4.0 - 9.37) * 60 / 120 * r.sr;
      worst = std::max(worst, std::fabs(r.dawSample(static_cast<double>(e[2])) - expect));
    }
    std::printf("     first 16th %lld (expected 38), worst error %.2f samples\n", static_cast<long long>(firstK), worst);
    check(firstK == 38, "first step is the DAW's next 16th, at its place in the bar");
    check(worst <= 1.0, "on the grid with odd block sizes");
  }

  std::printf("3. DAW loop over one bar (ppq 4..8), 101.37 BPM, blocks of 256\n");
  {
    Run r("kerman");
    r.head.bpm = 101.37;
    r.head.playing = true;
    r.head.looping = true;
    r.head.loopStart = 4;
    r.head.loopEnd = 8;
    r.head.ppq = 4;
    r.render(48000 * 6, 256);
    auto log = r.log();
    std::vector<std::pair<int64_t, double>> st;
    for (auto& e : *log.getArray())
      if (static_cast<int>(e[0]) == 1) st.push_back({static_cast<int64_t>(static_cast<double>(e[1])), r.dawSample(static_cast<double>(e[2]))});
    const double stepS = 60 / 101.37 / 4 * r.sr;
    double worstGap = 0;
    bool kOk = true;
    int wraps = 0;
    for (size_t i = 1; i < st.size(); i++) {
      worstGap = std::max(worstGap, std::fabs(st[i].second - st[i - 1].second - stepS));
      if (st[i].first < st[i - 1].first) {
        wraps++;
        if (st[i].first != 16) kOk = false;
      } else if (st[i].first != st[i - 1].first + 1) {
        kOk = false;
      }
    }
    std::printf("     %zu steps, %d loop wraps, worst spacing error %.2f samples\n", st.size(), wraps, worstGap);
    check(wraps >= 2, "the pattern follows the DAW loop");
    check(kOk, "after each wrap it continues at the loop start (16th 16), nothing doubled");
    check(worstGap <= 1.5, "even spacing across the loop point");
  }

  std::printf("4. Synth notes land on their exact samples (blocks of 512)\n");
  {
    Run r("sy1");
    std::vector<std::pair<int64_t, juce::MidiMessage>> midi;
    const int64_t at[] = {1000, 1300, 5555, 9001, 20000};
    for (int64_t a : at) {
      midi.push_back({a, juce::MidiMessage::noteOn(1, 60, 0.8f)});
      midi.push_back({a + 200, juce::MidiMessage::noteOff(1, 60)});
    }
    const double peak = r.render(48000, 512, midi);
    auto log = r.log();
    double worst = 0;
    int n = 0;
    for (auto& e : *log.getArray())
      if (static_cast<int>(e[0]) == 2 && n < 5) { worst = std::max(worst, std::fabs(r.dawSample(static_cast<double>(e[2])) - at[n])); n++; }
    std::printf("     %d notes, worst error %.2f samples, peak %.3f\n", n, worst, peak);
    check(n == 5 && worst <= 0.5, "each note at its own sample (the DAW compensates the reported 128)");
    check(peak > 0.05, "synth sounds");
  }

  std::printf("5. The DAW's tempo is the tempo (fractional; the window's controls do nothing)\n");
  {
    Run r("sy1");
    r.head.bpm = 93.5;
    r.head.playing = true;
    r.render(4096, 512);
    r.p.engine().post("setTempo", "[140]");
    r.render(4096, 512);
    const std::string t = r.p.engine().js()->evalString("String(SY1E.getTempo())");
    std::printf("     engine tempo %s\n", t.c_str());
    check(t == "93.5", "93.5 exactly, and the window cannot change it");
  }

  std::printf("6. Count-in (negative song position) plays nothing\n");
  {
    Run r("kerman");
    r.head.playing = true;
    r.head.ppq = -2;
    r.render(48000 / 2, 512);
    int steps = 0;
    auto log = r.log();
    for (auto& e : *log.getArray()) if (static_cast<int>(e[0]) == 1) steps++;
    check(steps == 0, "no drum steps before the song start");
  }

  std::printf("7. State: saved during play from another thread, loaded into a new instance\n");
  {
    Run r("baku");
    r.render(4096, 512);
    r.p.engine().post("setSynthParam", "[\"cutoff\", 777]");
    r.render(1024, 512);
    juce::MemoryBlock mb;
    r.save(mb);
    Run r2("sy1");
    r2.p.setStateInformation(mb.getData(), static_cast<int>(mb.getSize()));
    r2.render(4096, 512);
    const std::string m = r2.p.engine().js()->evalString("SY1E.getMachine().id + ' ' + SY1E.getSynthPatch().cutoff");
    std::printf("     restored: %s\n", m.c_str());
    check(m == "baku 777", "machine and the knob turned right before saving come back");
  }

  std::printf("8. SYNC off: the app's own tempo and Play button, the DAW's Play ignored; SYNC on again\n");
  {
    Run r("kerman");
    r.head.bpm = 79;
    r.render(4096, 512);
    r.p.engine().post("setSync", "[false]");
    r.p.engine().post("setTempo", "[98]");
    r.head.playing = true;
    r.head.ppq = 0;
    r.render(48000, 512);
    auto js = [&](const char* e) { return r.p.engine().js()->evalString(e); };
    const std::string tFree = js("String(SY1E.getTempo())");
    const std::string playFree = js("String(SY1E.drums.isDrumPlaying())");
    int hostSteps = 0;
    auto log = r.log();
    for (auto& e : *log.getArray()) if (static_cast<int>(e[0]) == 1) hostSteps++;
    std::printf("     free: tempo %s, drums playing %s (DAW plays; %d DAW steps arrived)\n", tFree.c_str(), playFree.c_str(), hostSteps);
    check(tFree == "98", "own tempo 98 while the DAW is at 79");
    check(playFree == "false", "the DAW's Play does not start the pattern");
    r.p.engine().post("startDrums", "[]");
    const double peak = r.render(48000, 512);
    const std::string playOwn = js("String(SY1E.drums.isDrumPlaying())");
    std::printf("     own Play: drums playing %s, peak %.3f\n", playOwn.c_str(), peak);
    check(playOwn == "true" && peak > 0.05, "the app's own Play works while the DAW plays");
    r.p.engine().post("setSync", "[true]");
    r.render(48000 / 2, 512);
    const std::string tSync = js("String(SY1E.getTempo())");
    const std::string playSync = js("String(SY1E.drums.isDrumPlaying())");
    std::printf("     SYNC on: tempo %s, drums playing %s\n", tSync.c_str(), playSync.c_str());
    check(tSync == "79" && playSync == "true", "SYNC on: back to the DAW's tempo, the DAW runs the pattern");
    r.head.playing = false;
    r.render(4096, 512);
    check(js("String(SY1E.drums.isDrumPlaying())") == "false", "DAW Stop stops it");
  }

  std::printf("9. Project reload: the restored engine gets the DAW's tempo again; SYNC is saved\n");
  {
    Run r("kerman");
    r.head.bpm = 79;
    r.head.playing = true;
    r.render(4096, 512);
    r.p.engine().post("applyDrumStyle", "[\"boombap\"]");  // a style with its own tempo (90)
    r.render(4096, 512);
    juce::MemoryBlock mb;
    r.save(mb);
    r.p.setStateInformation(mb.getData(), static_cast<int>(mb.getSize()));  // same instance (Ableton reload)
    r.render(4096, 512);
    const std::string t = r.p.engine().js()->evalString("String(SY1E.getTempo()) + ' ' + SY1E.drums.isDrumPlaying()");
    std::printf("     after reload: tempo, playing = %s\n", t.c_str());
    check(t == "79 true", "79 BPM from the DAW (not the style's 90), pattern on the DAW's Play");
    r.p.engine().post("setSync", "[false]");
    r.render(4096, 512);
    juce::MemoryBlock mb2;
    r.save(mb2);
    Run r2("sy1");
    r2.head.bpm = 79;
    r2.p.setStateInformation(mb2.getData(), static_cast<int>(mb2.getSize()));
    r2.render(4096, 512);
    const std::string s2 = r2.p.engine().js()->evalString("String(SY1E.getSync()) + ' ' + SY1E.getTempo()");
    std::printf("     new instance: sync, tempo = %s\n", s2.c_str());
    check(s2 == "false 90", "SYNC off comes back with the project, with the app's own tempo");
  }

  std::printf("10. MIDI Learn from the DAW: a CC and a DAW macro, pickup, saved with the project\n");
  {
    Run r("sy1");
    auto js = [&](const char* e) { return r.p.engine().js()->evalString(e); };
    r.render(2048, 512);
    r.p.engine().post("setLearnMode", "[true]");
    r.p.engine().post("selectLearnParam", "[\"cutoff\"]");
    r.render(1024, 512);
    r.render(1024, 512, {{r.pos + 100, juce::MidiMessage::controllerEvent(1, 74, 10)}});
    r.render(1024, 512, {{r.pos + 100, juce::MidiMessage::controllerEvent(1, 74, 127)}});
    const std::string c = js("String(Math.round(SY1E.getSynthPatch().cutoff))");
    std::printf("     CC 74 learned -> cutoff %s at value 127\n", c.c_str());
    check(c == "18000", "a DAW CC moves the learned knob");
    r.p.engine().post("selectLearnParam", "[\"res\"]");
    r.render(1024, 512);
    auto* macro3 = r.p.getParameters()[2];
    macro3->setValueNotifyingHost(0.25f);
    r.render(1024, 512);
    macro3->setValueNotifyingHost(1.0f);
    r.render(1024, 512);
    r.p.engine().post("setLearnMode", "[false]");
    const std::string res = js("String(SY1E.getSynthPatch().res)");
    const std::string map = js("localStorage.getItem('musicher_synth_midi_map')");
    std::printf("     Macro 3 learned -> res %s; map %s\n", res.c_str(), map.c_str());
    check(res == "18" && map.find("\"74\":\"cutoff\"") != std::string::npos && map.find("\"130\":\"res\"") != std::string::npos,
          "a DAW automation macro moves its knob; both mappings stored");
    r.p.engine().post("setMidiPickup", "[true]");
    r.p.engine().post("setSynthParam", "[\"cutoff\", 1000]");
    r.render(1024, 512, {{r.pos + 10, juce::MidiMessage::controllerEvent(1, 74, 5)}});
    const std::string held = js("String(Math.round(SY1E.getSynthPatch().cutoff))");
    // cutoff 1000 Hz is at about 0.56 of the knob (log 40..18000): CC 60 is below, 90 above
    r.render(1024, 512, {{r.pos + 10, juce::MidiMessage::controllerEvent(1, 74, 60)},
                         {r.pos + 300, juce::MidiMessage::controllerEvent(1, 74, 90)}});
    const std::string took = js("String(Math.round(SY1E.getSynthPatch().cutoff))");
    std::printf("     pickup: far CC keeps %s Hz; after passing the knob it follows: %s Hz\n", held.c_str(), took.c_str());
    check(held == "1000" && took != "1000", "PICKUP: no jump, takes over once the controller passes the knob");
    juce::MemoryBlock mb;
    r.save(mb);
    Run r2("kerman");
    r2.p.setStateInformation(mb.getData(), static_cast<int>(mb.getSize()));
    r2.render(2048, 512);
    r2.render(1024, 512, {{r2.pos + 10, juce::MidiMessage::controllerEvent(1, 74, 0)}});
    const std::string c2 = r2.p.engine().js()->evalString("String(Math.round(SY1E.getSynthPatch().cutoff))");
    std::printf("     reloaded project: CC 74 at 0 -> cutoff %s (pickup off after reload? %s)\n", c2.c_str(),
                r2.p.engine().js()->evalString("localStorage.getItem('sy1_midi_pickup')").c_str());
    check(r2.p.engine().js()->evalString("localStorage.getItem('musicher_synth_midi_map')") == map, "mappings come back with the project");
  }

  std::printf("11. Drum machine -> MIDI out: GM drum notes where their sound is, DAW notes not echoed\n");
  {
    Run r("kerman");
    r.render(4096, 512);
    r.p.engine().post("applyDrumStyle", "[\"k808\"]");
    r.render(24000, 512);  // past the engine's start-up warm-up (hits in its first 0.3 s come 40 ms late)
    const int64_t start = r.pos;
    r.head.bpm = 120;
    r.head.playing = true;
    r.head.ppq = 0;
    r.render(48000 * 2, 441);
    r.head.playing = false;
    r.render(8192, 512);  // the last note-offs
    int ons = 0, offs = 0, onGrid = 0, ch10 = 0, gm = 0;
    for (auto& [t, m] : r.out) {
      if (m.isNoteOn()) {
        ons++;
        if (m.getChannel() == 10) ch10++;
        const int nn = m.getNoteNumber();
        if (nn == 36 || nn == 37 || nn == 38 || nn == 39 || nn == 42 || nn == 45 || nn == 46 || nn == 56) gm++;
        // the 16th grid in the output: start + RQ + k * 6000 samples (120 BPM, 48 kHz)
        const double k = (t - start - wa::referenceQuantum) / 6000.0;
        if (std::fabs(k - std::round(k)) * 6000.0 <= 1.0) onGrid++;
        else std::printf("     off grid: note %d at 16th %.4f\n", nn, k);  // (none expected)
      } else if (m.isNoteOff()) {
        offs++;
      }
    }
    std::printf("     %d note-ons (%d on channel 10, %d GM drum notes, %d on the 16th grid), %d note-offs\n", ons, ch10, gm, onGrid, offs);
    check(ons >= 8 && ch10 == ons && gm == ons, "every hit is a GM drum note on channel 10");
    check(onGrid == ons, "each note at its sound's sample (DAW grid + the reported 128)");
    check(offs == ons, "every note gets its note-off");
    r.out.clear();
    r.render(4096, 512, {{r.pos + 100, juce::MidiMessage::noteOn(10, 38, 0.9f)}, {r.pos + 2000, juce::MidiMessage::noteOff(10, 38)}});
    int echoed = 0;
    for (auto& [t, m] : r.out) if (m.isNoteOn()) echoed++;
    check(echoed == 0, "a drum played by the DAW's MIDI is not sent back (no feedback loop)");
    r.p.engine().post("playDrum", "[\"kick\", 1]");
    r.render(8192, 512);
    int pad = 0;
    for (auto& [t, m] : r.out) if (m.isNoteOn() && m.getNoteNumber() == 36) pad++;
    check(pad == 1, "a pad tapped in the window goes out as MIDI");
  }

  std::printf("12. Relative encoders, pickup by default, CC + macro coexist, project state\n");
  {
    Run r("sy1");
    auto js = [&](const char* e) { return r.p.engine().js()->evalString(e); };
    r.render(2048, 512);
    r.p.engine().post("mapCcToParam", "[74,\"cutoff\"]");
    r.p.engine().post("mapCcToParam", "[128,\"cutoff\"]");
    r.p.engine().post("setSynthParam", "[\"cutoff\",1000]");
    r.render(1024, 512, {{r.pos + 10, juce::MidiMessage::controllerEvent(1, 74, 0)}});
    check(js("String(SY1E.getSynthPatch().cutoff)") == "1000", "default pickup prevents a jump");
    const auto map = js("localStorage.getItem('musicher_synth_midi_map')");
    check(map.find("\"74\":\"cutoff\"") != std::string::npos && map.find("\"128\":\"cutoff\"") != std::string::npos,
          "hardware CC and DAW macro coexist on the same knob");
    for (const auto mode : {"twos-complement", "signed-bit", "offset-binary"}) {
      r.p.engine().post("setMidiMode", std::string("[\"") + mode + "\"]");
      r.p.engine().post("setSynthParam", "[\"cutoff\",1000]");
      r.render(1024, 512);
      const int up = std::string(mode) == "offset-binary" ? 65 : 1;
      const int down = std::string(mode) == "twos-complement" ? 127 : (std::string(mode) == "signed-bit" ? 65 : 63);
      r.render(1024, 512, {{r.pos + 10, juce::MidiMessage::controllerEvent(1, 74, up)}});
      const double higher = std::stod(js("String(SY1E.getSynthPatch().cutoff)"));
      r.render(1024, 512, {{r.pos + 10, juce::MidiMessage::controllerEvent(1, 74, down)}});
      const double lower = std::stod(js("String(SY1E.getSynthPatch().cutoff)"));
      check(higher > 1000 && std::fabs(lower - 1000) < 1, "relative encoder moves up and down from current value");
    }
    r.p.setMacroFromUi(0, 0.37f);
    r.p.getParameters()[5]->setValueNotifyingHost(0.71f);
    r.render(1024, 512);
    juce::MemoryBlock state;
    r.save(state);
    Run other("sy1");
    other.p.setStateInformation(state.getData(), static_cast<int>(state.getSize()));
    other.render(2048, 512);
    check(std::fabs(other.p.getParameters()[0]->getValue() - 0.37f) < 1e-6f
          && std::fabs(other.p.getParameters()[5]->getValue() - 0.71f) < 1e-6f,
          "all macro values restore with the project");
    check(other.p.engine().js()->evalString("localStorage.getItem('sy1_midi_cc_mode')") == "offset-binary", "relative encoder mode is saved");
    other.p.engine().post("removeParamMapping", "[\"cutoff\"]");
    other.render(1024, 512);
    check(r.p.engine().js()->evalString("localStorage.getItem('musicher_synth_midi_map')") == map, "instances keep independent mapping tables");
  }

  std::printf("13. Host notification and gestures; UI edits are not echoed into the engine\n");
  {
    struct Listener : juce::AudioProcessorParameter::Listener {
      int values = 0, begins = 0, ends = 0;
      void parameterValueChanged(int, float) override { values++; }
      void parameterGestureChanged(int, bool begin) override { if (begin) begins++; else ends++; }
    } listener;
    Run r("sy1");
    r.render(2048, 512);
    auto* macro = r.p.getParameters()[2];
    macro->addListener(&listener);
    r.p.macroGesture(2, true);
    r.p.setMacroFromUi(2, 0.25f);
    r.p.setMacroFromUi(2, 0.75f);
    r.p.macroGesture(2, false);
    check(listener.values == 2 && listener.begins == 1 && listener.ends == 1, "one balanced host gesture surrounds the drag");
    r.render(2048, 512);
    auto calls = r.p.engine().takeOutgoing();
    int echoes = 0;
    for (const auto& call : calls) if (call.first == "hostMacro") echoes++;
    check(echoes == 0, "UI macro changes do not echo as DAW playback");
    macro->setValueNotifyingHost(0.5f);
    r.render(2048, 512);
    calls = r.p.engine().takeOutgoing();
    int playback = 0;
    for (const auto& call : calls) if (call.first == "hostMacro") playback++;
    check(playback == 1, "a subsequent host automation edit reaches the engine once");
    macro->removeListener(&listener);
  }

  std::printf("14. MIDI output switch does not change audio or echo input\n");
  {
    Run r("kerman");
    r.render(24000, 512);
    r.p.engine().post("setPluginMidiOut", "[false]");
    r.p.engine().post("playDrum", "[\"kick\",0.8]");
    const double peak = r.render(8192, 512);
    int ons = 0;
    for (const auto& event : r.out) if (event.second.isNoteOn()) ons++;
    check(ons == 0 && peak > 0.01, "output OFF suppresses MIDI notes while the drum still sounds");
    r.p.engine().post("setPluginMidiOut", "[true]");
    r.p.engine().post("playDrum", "[\"kick\",0.8]");
    r.render(8192, 512);
    for (const auto& event : r.out) if (event.second.isNoteOn()) ons++;
    check(ons == 1, "output ON resumes MIDI");
  }

  std::printf("15. Three sustained instruments, dense filter CCs and concurrent UI reads\n");
  {
    std::array<std::unique_ptr<Run>, 3> runs;
    const char* machines[] = {"sy1", "tabriz", "kashan"};
    for (size_t i = 0; i < runs.size(); ++i) {
      runs[i] = std::make_unique<Run>(machines[i]);
      runs[i]->p.engine().post("setMidiPickup", "[false]");
      runs[i]->p.engine().post("mapCcToParam", "[74,\"cutoff\"]");
      runs[i]->p.engine().post("mapCcToParam", "[71,\"res\"]");
      runs[i]->render(2048, 256);
    }
    std::atomic<bool> reading{true};
    std::thread ui([&] {
      while (reading.load()) {
        for (auto& run : runs) { run->p.engine().takeOutgoing(); run->p.engine().scope(); }
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
      }
    });
    bool finite = true, noEcho = true;
    double peak = 0, elapsed = 0;
    const int sizes[] = {64, 128, 256, 512, 257};
    int frames = 0, blocks = 0;
    for (; frames < 48000 * 4; ++blocks) {
      const int size = sizes[blocks % 5];
      for (auto& run : runs) {
        juce::AudioBuffer<float> audio(2, size);
        juce::MidiBuffer midi;
        if (blocks == 0) for (int note : {48, 55, 60, 64, 67, 72})
          midi.addEvent(juce::MidiMessage::noteOn(1, note, 0.7f), 0);
        for (int sample = 1; sample < size; sample += 32) {
          midi.addEvent(juce::MidiMessage::controllerEvent(1, 74, (blocks + sample) % 128), sample);
          midi.addEvent(juce::MidiMessage::controllerEvent(1, 71, (blocks * 3 + sample) % 96), sample);
        }
        const auto start = std::chrono::steady_clock::now();
        run->p.processBlock(audio, midi);
        elapsed += std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
        for (int c = 0; c < 2; ++c) for (int sample = 0; sample < size; ++sample) {
          const float value = audio.getSample(c, sample);
          finite &= std::isfinite(value);
          peak = std::max(peak, static_cast<double>(std::fabs(value)));
        }
        for (const auto event : midi) noEcho &= !event.getMessage().isNoteOn();
      }
      frames += size;
    }
    reading.store(false);
    ui.join();
    check(finite && peak > 0.01 && peak <= 1.001, "held notes and dense CCs remain finite within the existing output ceiling");
    check(noEcho, "input notes are not echoed while three instances play");
    for (auto& run : runs) check(run->p.getLatencySamples() == 128, "audio latency remains 128 samples");
    std::printf("     3 instances, 6 held notes each, Cutoff/Resonance every 32 samples, %.1f%% serial callback CPU\n", elapsed / (frames / 48000.0) * 100);
  }
  std::printf("16. Editor scope polling and stalled display do not alter held-note audio\n");
  {
    Run closed("sy1"), visible("sy1");
    for (auto* run : {&closed, &visible}) {
      run->p.engine().js()->eval("{ let seed=123456; Math.random=()=>{ seed^=seed<<13; seed^=seed>>>17; seed^=seed<<5; return (seed>>>0)/4294967296; }; }");
      run->p.engine().post("setMidiPickup", "[false]");
      run->p.engine().post("mapCcToParam", "[74,\"cutoff\"]");
    }
    bool identical = true;
    for (int block = 0; block < 400; ++block) {
      juce::AudioBuffer<float> a(2, 257), b(2, 257);
      juce::MidiBuffer ma;
      if (!block) for (int note : {48,55,60,64,67,72}) ma.addEvent(juce::MidiMessage::noteOn(1,note,0.7f),0);
      ma.addEvent(juce::MidiMessage::controllerEvent(1,74,block % 128),101);
      if (block == 300) for (int note : {48,55,60,64,67,72}) ma.addEvent(juce::MidiMessage::noteOff(1,note),128);
      auto mb = ma;
      closed.p.processBlock(a,ma);
      visible.p.processBlock(b,mb);
      for (int ch = 0; ch < 2; ++ch) for (int i = 0; i < 257; ++i)
        identical &= a.getSample(ch,i) == b.getSample(ch,i);
      // Open, stall for half a second, resume, close: UI consumer is not the audio clock.
      if (block < 100 || block > 200) { visible.p.engine().takeOutgoing(); visible.p.engine().scope(); }
    }
    check(identical, "every output sample matches with editor reads active, stalled and resumed");
  }
  std::printf("17. Ignored MIDI messages do not displace playable notes\n");
  {
    Run r("sy1");
    juce::MidiBuffer midi;
    const std::array<uint8_t, 16> sysex = {0xf0, 0x7d, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 0xf7};
    for (int i = 0; i < 8192; ++i) midi.addEvent(sysex.data(), static_cast<int>(sysex.size()), 1);
    midi.addEvent(juce::MidiMessage::noteOn(1, 60, .8f), 7);
    juce::AudioBuffer<float> audio(2, 32);
    r.p.processBlock(audio, midi);
    r.pos += 32;
    r.render(512, 32);
    const auto log = r.log();
    bool atSeven = false;
    for (const auto& item : *log.getArray())
      if (static_cast<int>(item[0]) == 2)
        atSeven |= std::fabs(r.dawSample(static_cast<double>(item[2])) - 7.0) <= .5;
    check(atSeven, "note following 8192 SysEx messages is received at its original DAW sample");
    check(r.p.droppedHostMidi() == 0, "ignored SysEx does not consume bounded MIDI input slots");
    midi.clear();
    const uint8_t cc[] = {0xb0, 74, 64};
    for (int i = 0; i < 8193; ++i) midi.addEvent(cc, 3, 31);
    r.p.processBlock(audio, midi);
    check(r.p.droppedHostMidi() == 1, "overflow counts rejected supported MIDI messages");
  }
  std::printf("18. Shared drum noise is generated and uploaded before processing\n");
  for (const double rate : {44100.0, 48000.0}) {
    Run run("kerman", rate);
    auto* js = run.p.engine().js();
    check(js->evalString(
        "String(SY1E.bus.getSharedNoiseBuffer(__ctx)._id > 0 && "
        "SY1E.bus.getSharedNoiseBuffer(__ctx).length === 2 * __ctx.sampleRate)") == "true",
        "prepared context already has two seconds of native drum noise");
    js->eval(
        "globalThis.__drumNoiseAllocs=0; globalThis.__drumNoiseUploads=0;"
        "{ const create=__ctx.createBuffer.bind(__ctx), upload=__wa.buffer;"
        " __ctx.createBuffer=(ch,n,rate)=>{ if(n===rate*2) ++__drumNoiseAllocs; return create(ch,n,rate); };"
        " __wa.buffer=(data,rate)=>{ if(data.byteLength===rate*2*4) ++__drumNoiseUploads; return upload(data,rate); }; }");
    run.render(16384, 256);
    run.head.playing = true;
    run.head.ppq = 0;
    const auto peak = run.render(65536, 128);
    check(peak > .01, "procedural drum playback still produces audio");
    check(js->evalString("String(__drumNoiseAllocs + __drumNoiseUploads)") == "0",
          "transport and drum hits do not create or upload the shared noise buffer");
  }
  std::printf(failures ? "\n%d FAILED\n" : "\nall passed\n", failures);
  return failures ? 1 : 0;
}
