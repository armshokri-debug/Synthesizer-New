// Linux linker-wrap instrumentation for the prepared native path.
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <new>
#include <pthread.h>

#include "../host/realtime_core.hpp"

static thread_local bool watch = false;
static unsigned heap = 0, locks = 0;
extern "C" void* __real_malloc(size_t);
extern "C" void* __real_calloc(size_t, size_t);
extern "C" void* __real_realloc(void*, size_t);
extern "C" void __real_free(void*);
extern "C" int __real_pthread_mutex_lock(pthread_mutex_t*);
extern "C" int __real_pthread_mutex_trylock(pthread_mutex_t*);

extern "C" void* __wrap_malloc(size_t n) { if (watch) ++heap; return __real_malloc(n); }
extern "C" void* __wrap_calloc(size_t n, size_t s) { if (watch) ++heap; return __real_calloc(n, s); }
extern "C" void* __wrap_realloc(void* p, size_t n) { if (watch) ++heap; return __real_realloc(p, n); }
extern "C" void __wrap_free(void* p) { if (watch && p) ++heap; __real_free(p); }
extern "C" int __wrap_pthread_mutex_lock(pthread_mutex_t* p) {
  if (watch) ++locks;
  return __real_pthread_mutex_lock(p);
}
extern "C" int __wrap_pthread_mutex_trylock(pthread_mutex_t* p) {
  if (watch) ++locks;
  return __real_pthread_mutex_trylock(p);
}
void* operator new(size_t n) {
  if (auto* p = __wrap_malloc(n ? n : 1)) return p;
  throw std::bad_alloc();
}
void* operator new[](size_t n) { return ::operator new(n); }
void operator delete(void* p) noexcept { __wrap_free(p); }
void operator delete[](void* p) noexcept { ::operator delete(p); }
void operator delete(void* p, size_t) noexcept { ::operator delete(p); }
void operator delete[](void* p, size_t) noexcept { ::operator delete(p); }

using namespace sy1;
using namespace sy1::realtime;

static double threadUs() {
  timespec t{};
  assert(clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t) == 0);
  return t.tv_sec * 1e6 + t.tv_nsec / 1000.0;
}

static void drumTiming() {
  Track drums{Engine::PreparedDrums};
  drums.drums = {{{.125f, -.125f}, {.25f, -.25f}, {.375f, -.375f}}};
  Core core(48000, {drums});
  assert(core.enqueue({2, Action::RecordStart}));
  assert(core.enqueue({2, Action::Drum}));
  assert(core.enqueue({3, Action::Gain, 0, 0, 0, .5f}));
  // Two non-overlapping hits in the same quantum must both survive scheduling.
  assert(core.enqueue({6, Action::Drum}));
  assert(core.enqueue({9, Action::RecordStop}));
  assert(!core.enqueue({8, Action::RecordStart}));
  assert(!core.enqueue({9, Action::Drum, 0, 1}));
  std::array<float, 256> left{}, right{};
  watch = true;
  core.render(left.data(), right.data(), left.size());
  watch = false;
  for (size_t i = 0; i < Core::latencyFrames; ++i) assert(left[i] == 0 && right[i] == 0);
  const float expected[] = {0, 0, .125f, .125f, .1875f, 0, .0625f, .125f, .1875f, 0};
  for (size_t i = 0; i < 10; ++i) {
    assert(left[i + Core::latencyFrames] == expected[i]);
    assert(right[i + Core::latencyFrames] == -expected[i]);
  }
  CaptureFrame captured{};
  for (uint64_t i = 2; i < 9; ++i) {
    assert(core.takeRecorded(captured));
    assert(captured.frame == i && captured.left == expected[i] && captured.right == -expected[i]);
  }
  assert(!core.takeRecorded(captured));
  assert(core.enqueue({10, Action::RecordStart}));
  watch = true;
  core.render(left.data(), right.data(), left.size());
  watch = false;
  assert(core.faults().late == 1);
  assert(core.takeRecorded(captured) && captured.frame == 128);
}

static void drumVoiceReuse() {
  Core core(48000, {Track{Engine::PreparedDrums, {}, false, {{{1, 1}}}}});
  for (unsigned frame = 0; frame < 100; ++frame) assert(core.enqueue({frame, Action::Drum}));
  std::array<float, 256> left{}, right{};
  watch = true;
  core.render(left.data(), right.data(), left.size());
  watch = false;
  for (unsigned frame = 0; frame < 128; ++frame) {
    assert(left[128 + frame] == (frame < 100 ? 1.0f : 0.0f));
    assert(right[128 + frame] == left[128 + frame]);
  }
  assert(core.faults().drumPool == 0);
}

static void bounds() {
  Core core(48000, {Track{Engine::PreparedDrums, {}, false, {{{1, 1}}}}});
  for (int i = 0; i < 512; ++i) assert(core.enqueue({0, Action::Drum}));
  assert(!core.enqueue({0, Action::Drum}));
  std::array<float, 256> left{}, right{};
  watch = true;
  core.render(left.data(), right.data(), left.size());
  watch = false;
  assert(core.faults().drumPool == 448 && left[128] == 64);
  assert(core.enqueue({128, Action::RecordStart}));
  watch = true;
  for (int i = 0; i < 40; ++i) core.render(left.data(), right.data(), left.size());
  watch = false;
  assert(core.faults().captureOverflow == 10240 - 8192);
}

static void wetParity(double rate, int buffer) {
  FxBus::Patch fx;
  fx.revMix = .22; fx.delayMix = .17; fx.chorusMix = .13; fx.drive = .24;
  Core core(rate, {{Engine::HQ, fx, true}, {Engine::FM, fx, true},
                   {Engine::Strings, fx, true}, {Engine::Vector, fx, true}});
  wa::Graph reference(rate);
  auto* mix = reference.make<wa::Gain>();
  std::array<WorkletNode*, 4> voices = {reference.make<HQWorklet>(), reference.make<FmWorklet>(),
                                      reference.make<StringsWorklet>(), reference.make<VectorWorklet>()};
  std::array<std::unique_ptr<FxBus>, 4> buses;
  for (size_t i = 0; i < voices.size(); ++i) {
    buses[i] = std::make_unique<FxBus>(reference, fx);
    voices[i]->connect(buses[i]->input);
    buses[i]->output->connect(mix);
  }
  std::vector<Event> score;
  for (unsigned f = 17; f < 5000; f += 512)
    for (const auto action : {Action::NoteOn, Action::NoteOff})
      for (uint8_t t = 0; t < 4; ++t)
        score.push_back({f + (action == Action::NoteOff ? 241 : 0), action, t,
                         static_cast<int32_t>(f), static_cast<uint8_t>(57 + t), .7f, t * 11.0});
  for (const auto& e : score) assert(core.enqueue(e));
  constexpr int frames = 8192;
  std::vector<float> actualL(frames), actualR(frames), expectedL(frames), expectedR(frames);
  size_t next = 0;
  for (int f = wa::RQ; f < frames; f += wa::RQ) {
    while (next < score.size() && score[next].frame < reference.ctx.frame + wa::RQ) {
      const auto& e = score[next++];
      voices[e.track]->message(e.action == Action::NoteOn ? "on" : "off", e.voice,
                              e.note, e.cents, e.value, e.frame / rate, 0, 0, 0);
    }
    reference.render(mix, expectedL.data() + f, expectedR.data() + f);
  }
  unsigned lateWall = 0, lateCpu = 0;
  double maxWall = 0, maxCpu = 0, cpuTotal = 0;
  const double budget = 1e6 * buffer / rate;
  for (int f = 0; f < frames; f += buffer) {
    const auto start = std::chrono::steady_clock::now();
    const auto cpu = threadUs();
    watch = true;
    core.render(actualL.data() + f, actualR.data() + f, buffer);
    watch = false;
    const auto elapsedCpu = threadUs() - cpu;
    const auto elapsedWall = std::chrono::duration<double, std::micro>(
        std::chrono::steady_clock::now() - start).count();
    cpuTotal += elapsedCpu;
    maxCpu = std::max(maxCpu, elapsedCpu);
    maxWall = std::max(maxWall, elapsedWall);
    lateWall += elapsedWall > budget;
    lateCpu += elapsedCpu > budget;
  }
  assert(std::memcmp(actualL.data(), expectedL.data(), frames * sizeof(float)) == 0);
  assert(std::memcmp(actualR.data(), expectedR.data(), frames * sizeof(float)) == 0);
  assert(std::any_of(actualL.begin(), actualL.end(), [](float x) { return std::abs(x) > .001f; }));
  assert(core.faults().late == 0);
  std::printf("Wet parity %.0f/%d: %d stereo frames exact, wall overruns %u, CPU overruns %u, max wall %.2f us, max CPU %.2f us, mean CPU %.1f%% of budget\n",
              rate, buffer, frames, lateWall, lateCpu, maxWall, maxCpu,
              100 * cpuTotal / (frames / buffer) / budget);
}

static void analogSmoke() {
  Core core(48000, {{Engine::Analog, {}, true}});
  assert(core.enqueue({33, Action::NoteOn, 0, 1, 60, .7f, -25}));
  std::array<float, 1024> left{}, right{};
  watch = true;
  core.render(left.data(), right.data(), left.size());
  watch = false;
  assert(std::any_of(left.begin(), left.end(), [](float x) { return std::abs(x) > .001f; }));
}

int main() {
  drumTiming();
  drumVoiceReuse();
  bounds();
  analogSmoke();
  for (double rate : {44100, 48000}) for (int buffer : {32, 64, 128, 256}) wetParity(rate, buffer);
  std::puts("PASS: drum offsets and voice reuse, gain, capture, and queue diagnostics");
  std::printf("Callback heap/free operations: %u; observed pthread mutex calls: %u\n", heap, locks);
  assert(heap == 0 && locks == 0);
}
