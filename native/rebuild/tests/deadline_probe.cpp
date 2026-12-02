#include "../engine.hpp"

#include <array>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <memory>
#include <vector>

static double threadMicros() {
#if defined(CLOCK_THREAD_CPUTIME_ID)
  timespec now{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now) == 0)
    return now.tv_sec * 1e6 + now.tv_nsec / 1e3;
#endif
  return -1;
}

int main() {
  for (double rate : {44100., 48000.}) {
    for (int frames : {32, 64, 128, 256}) {
      for (int count : {1, 4, 6, 8}) {
        std::vector<std::unique_ptr<sy1::rebuild::Engine>> engines;
        for (int instance = 0; instance < count; ++instance) {
          auto engine = std::make_unique<sy1::rebuild::Engine>(rate);
          if (instance % 2) engine->select(sy1::rebuild::Instrument::Tabriz);
          engines.push_back(std::move(engine));
        }
        for (auto& engine : engines)
          for (uint8_t key : {48, 53, 55, 60, 64, 67}) {
            const uint8_t note[] = {0x90, key, 96};
            engine->midi(note, 3);
          }
        std::array<float, 256> left{}, right{};
        float peakLevel = 0;
        double peakMicros = 0;
        double peakCpu = 0;
        unsigned cpuMisses = 0, cpuMeasurements = 0;
        unsigned misses = 0;
        const double deadline = frames * 1e6 / rate;
        for (int callback = 0; callback < 256; ++callback) {
          const uint8_t cutoff[] = {0xb0, 74, static_cast<uint8_t>(callback % 128)};
          const uint8_t resonance[] = {0xb0, 71, static_cast<uint8_t>(callback % 30)};
          const auto cpuStart = threadMicros();
          const auto start = std::chrono::steady_clock::now();
          for (auto& engine : engines) {
            const auto offset = frames / 2;
            engine->render(left.data(), right.data(), offset);
            engine->midi(cutoff, 3);
            engine->midi(resonance, 3);
            engine->render(left.data() + offset, right.data() + offset, frames - offset);
          }
          const auto elapsed = std::chrono::duration<double, std::micro>(
              std::chrono::steady_clock::now() - start).count();
          peakMicros = std::max(peakMicros, elapsed);
          const auto cpuEnd = threadMicros();
          if (cpuStart >= 0 && cpuEnd >= cpuStart) {
            const double cpuElapsed = cpuEnd - cpuStart;
            ++cpuMeasurements;
            cpuMisses += cpuElapsed > deadline;
            peakCpu = std::max(peakCpu, cpuElapsed);
          }
          misses += elapsed > deadline;
          for (int frame = 0; frame < frames; ++frame) {
            if (!std::isfinite(left[frame]) || !std::isfinite(right[frame])) return 2;
            peakLevel = std::max({peakLevel, std::abs(left[frame]), std::abs(right[frame])});
          }
        }
        if (peakLevel <= 0) return 3;
        std::printf("%.0f Hz, %d frames, %d instances: peak %.2f us / %.2f us, wall misses %u/256, thread CPU peak %.2f us, CPU misses %u/%u\n",
                    rate, frames, count, peakMicros, deadline, misses, peakCpu, cpuMisses, cpuMeasurements);
      }
    }
  }
}
