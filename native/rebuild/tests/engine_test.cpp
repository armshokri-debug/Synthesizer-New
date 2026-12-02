#include "../engine.hpp"

#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <new>

namespace {
bool inRender = false;
unsigned allocations = 0;
unsigned deallocations = 0;
}

void* operator new(std::size_t size) {
  if (inRender) ++allocations;
  if (auto* p = std::malloc(size ? size : 1)) return p;
  throw std::bad_alloc{};
}
void* operator new[](std::size_t size) { return ::operator new(size); }
void operator delete(void* p) noexcept {
  if (p && inRender) ++deallocations;
  std::free(p);
}
void operator delete[](void* p) noexcept { ::operator delete(p); }
void operator delete(void* p, std::size_t) noexcept { ::operator delete(p); }
void operator delete[](void* p, std::size_t) noexcept { ::operator delete(p); }

int main() {
  for (double rate : {44100., 48000.}) {
    auto engine = std::make_unique<sy1::rebuild::Engine>(rate);
    std::array<float, 257> left{}, right{};
    const uint8_t note[] = {0x90, 60, 96}, off[] = {0x80, 60, 0};
    const uint8_t cc[] = {0xb0, 74, 60};
    inRender = true;
    engine->render(left.data(), right.data(), 13);
    for (int i = 0; i < 13; ++i) assert(left[i] == 0 && right[i] == 0);
    engine->midi(note, 3);
    assert(engine->setNormalizedLiveParameter("oscMix",.25));
    assert(engine->setNormalizedLiveParameter("lfoRate",.5));
    engine->render(left.data() + 13, right.data() + 13, 19);
    engine->midi(cc, 3);
    engine->render(left.data() + 32, right.data() + 32, 225);
    auto audible = [](const auto& samples) {
      return std::any_of(samples.begin(), samples.end(), [](float x) { return std::abs(x) > 0.0001f; });
    };
    assert(audible(left));
    engine->midi(off, 3);
    for (auto instrument : {sy1::rebuild::Instrument::Tabriz, sy1::rebuild::Instrument::Kashan,
                            sy1::rebuild::Instrument::Shiraz, sy1::rebuild::Instrument::Nishapur}) {
      engine->select(instrument);
      for (int i = 0; i < 200; ++i) engine->render(left.data(), right.data(), 257);
      engine->midi(note, 3);
      engine->render(left.data(), right.data(), 257);
      assert(audible(left));
      engine->midi(off, 3);
    }
    assert(std::all_of(left.begin(), left.end(), [](float x) { return std::isfinite(x); }));
    for (int preset = 0; preset < sy1::rebuild::programCount; ++preset) {
      engine->selectProgram(preset);
      engine->midi(note, 3);
      engine->render(left.data(), right.data(), 257);
      assert(std::all_of(left.begin(), left.end(), [](float x) { return std::isfinite(x); }));
      assert(std::all_of(right.begin(), right.end(), [](float x) { return std::isfinite(x); }));
      engine->midi(off, 3);
    }
    // Exercise real scheduled note starts and ends, not only the first silent span.
    for (int preset : {6, 9}) {
      engine->selectProgram(preset);
      engine->midi(note, 3);
      for (int i = 0; i < 400; ++i) engine->render(left.data(), right.data(), 257);
      engine->midi(off, 3);
      engine->render(left.data(), right.data(), 257);
    }
    inRender = false;
  }
  assert(allocations == 0 && deallocations == 0);
  std::puts("PASS: five native kernels, 280 factory programs, event boundaries, both rates, zero observed C++ allocations/frees");
}
