#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <ctime>
static double cpuMicros() {
  timespec ts{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts) != 0) std::abort();
  return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}
int main() {
  using Clock = std::chrono::steady_clock;
  double value = 0.1;
  double mean = 0, cpuPeak = 0, wallPeak = 0;
  unsigned cpuLate = 0, wallLate = 0;
  for (int block = 0; block < 4096; block++) {
    const auto wallStart = Clock::now();
    const auto cpuStart = cpuMicros();
    for (int i = 0; i < 65536; i++) value = value * 0.99999 + 0.000002;
    const auto cpuElapsed = cpuMicros() - cpuStart;
    const auto wallElapsed = std::chrono::duration<double, std::micro>(Clock::now() - wallStart).count();
    mean += cpuElapsed;
    cpuPeak = std::fmax(cpuPeak, cpuElapsed);
    wallPeak = std::fmax(wallPeak, wallElapsed);
    cpuLate += cpuElapsed > 666.66667;
    wallLate += wallElapsed > 666.66667;
  }
  std::printf("Fixed arithmetic, checksum %.9f, CPU mean %.2f us, CPU peak %.2f us, wall peak %.2f us, CPU late %u/4096, wall late %u/4096\n",
    value, mean/4096, cpuPeak, wallPeak, cpuLate, wallLate);
}
