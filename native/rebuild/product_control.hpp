#pragma once
#include <algorithm>
#include <cmath>
#include <cstddef>

namespace sy1::rebuild {
// Match V12's param normalization and setSynthParam rules (including JS
// Math.round for negative half steps). Discrete choice banks use equal-width
// bins, not rounding to an index: cc-map.ts::applyNorm is authoritative.
inline std::size_t productChoiceIndex(double n, std::size_t count) noexcept {
  if (!count || !std::isfinite(n)) return 0;
  return std::min(count - 1, static_cast<std::size_t>(std::clamp(n, 0., 1.) * count));
}
inline double productNumericValue(double n, double lo, double hi, double step, bool log) noexcept {
  n = std::clamp(n, 0., 1.);
  const double value = log && lo > 0 && hi > 0 ? lo * std::pow(hi / lo, n) : lo + n * (hi - lo);
  const double bounded = std::clamp(value, lo, hi);
  return step > 0 ? std::floor(bounded / step + .5) * step : bounded;
}
// 'custom' is the UI's edit marker, not an instruction to load the first
// factory program. Only a real selection, machine change or restore reloads.
template<class MachineOf>
inline int productProgramForSnapshot(int active, int decoded, bool explicitPreset,
                                     bool forceReload, MachineOf&& machineOf) noexcept {
  if (!forceReload && !explicitPreset && active >= 0 && decoded >= 0 &&
      machineOf(active) == machineOf(decoded)) return active;
  return decoded;
}
} // namespace sy1::rebuild
