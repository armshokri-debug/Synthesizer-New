#pragma once

#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace sy1::rebuild {

// A negative value leaves the engine's factory target in control.
struct DevelopmentState {
  static constexpr unsigned controlCount = 3;
  static constexpr unsigned size = 7 + 4 * controlCount;
  int program = 0;
  int pattern = 0;
  std::array<float, controlCount> controls{{-1.f, -1.f, -1.f}};

  std::array<uint8_t, size> encode() const noexcept {
    std::array<uint8_t, size> bytes{'S', 'Y', 'N', 4, static_cast<uint8_t>(program),
                                    static_cast<uint8_t>(program >> 8), static_cast<uint8_t>(pattern)};
    static_assert(sizeof(float) == sizeof(uint32_t));
    for (unsigned i = 0; i < controls.size(); ++i) {
      uint32_t bits;
      std::memcpy(&bits, &controls[i], sizeof bits);
      for (unsigned j = 0; j < 4; ++j) bytes[7 + 4*i + j] = static_cast<uint8_t>(bits >> (8*j));
    }
    return bytes;
  }

  static bool decode(const void* data, int bytes, int programCount, DevelopmentState& out) noexcept {
    if (!data || bytes < 5) return false;
    const auto* raw = static_cast<const uint8_t*>(data);
    if (raw[0] != 'S' || raw[1] != 'Y' || raw[2] != 'N') return false;
    DevelopmentState state;
    switch (raw[3]) {
      case 1:
        if (bytes != 5 || raw[4] > 4) return false;
        state.program = raw[4];
        break;
      case 2:
        if (bytes != 6) return false;
        state.program = raw[4] | raw[5] << 8;
        break;
      case 3:
      case 4:
        if (bytes != (raw[3] == 3 ? 7 : static_cast<int>(size)) || raw[6] > 8) return false;
        state.program = raw[4] | raw[5] << 8;
        state.pattern = raw[6];
        break;
      default: return false;
    }
    if (state.program >= programCount) return false;
    if (raw[3] == 4) {
      for (unsigned i = 0; i < state.controls.size(); ++i) {
        uint32_t bits = 0;
        for (unsigned j = 0; j < 4; ++j) bits |= uint32_t(raw[7 + 4*i + j]) << (8*j);
        auto& value = state.controls[i];
        std::memcpy(&value, &bits, sizeof value);
        if (value != -1.f && (!std::isfinite(value) || value < 0.f || value > 1.f)) return false;
      }
    }
    out = state;
    return true;
  }
};

}  // namespace sy1::rebuild
