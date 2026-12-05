// Render every factory preset bank through the real C++ engine, one program at
// a time, and report what each one produced. The same scenario runs in
// scripts/factory-presets-check.ts against the WASM module, so the two real
// renderers can be compared per program rather than per library.
#include "studio_abi.h"
#include "../rebuild/factory_presets.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>

int main() {
  using namespace sy1::rebuild;
  for (int i = 0; i < programCount; ++i) {
    const auto& program = factoryPrograms[i];
    if (!sy1_web_init(48000)) {
      std::fprintf(stderr, "init failed for %s/%s\n", program.machineId, program.presetId);
      return 1;
    }
    if (!sy1_web_track(i, .8, 0, 0, 0, 0)) {
      std::fprintf(stderr, "track rejected program %s/%s\n", program.machineId, program.presetId);
      return 1;
    }
    for (int tick = 0; tick < 1920; tick += 240) {
      const int note = 60 + (tick / 240) % 8;
      if (!sy1_web_event(tick, 144, note, 100)) return 1;
      if (!sy1_web_event(tick + 120, 128, note, 0)) return 1;
    }
    if (!sy1_web_commit_track() || !sy1_web_ready(0, -6) ||
        !sy1_web_transport(0, 120, 1, 0, 0, 4)) {
      std::fprintf(stderr, "setup failed for %s/%s\n", program.machineId, program.presetId);
      return 1;
    }
    double peak = 0, energy = 0;
    for (int block = 0; block < 32; ++block) {
      if (!sy1_web_render_clocked(128, 0)) {
        std::fprintf(stderr, "render failed for %s/%s at block %d\n", program.machineId, program.presetId, block);
        return 1;
      }
      for (int j = 0; j < 128; ++j)
        for (const float x : {sy1_web_left()[j], sy1_web_right()[j]}) {
          if (!std::isfinite(x)) {
            std::fprintf(stderr, "non-finite sample in %s/%s\n", program.machineId, program.presetId);
            return 1;
          }
          peak = std::max(peak, double(std::fabs(x)));
          energy += double(x) * x;
        }
    }
    std::printf("PROGRAM %s/%s peak=%.6f energy=%.6f\n", program.machineId, program.presetId, peak, energy);
    sy1_web_destroy();
  }
  std::printf("PROGRAM COUNT %d\n", programCount);
  return 0;
}
