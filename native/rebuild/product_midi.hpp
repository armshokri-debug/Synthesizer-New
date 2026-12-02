#pragma once
#include <array>
#include <cstdint>
#include <cmath>

namespace sy1::rebuild {
// Production MIDI output gate storage; no heap and no host calls. Reset at
// transport discontinuities before emitting new notes, so old gates cannot
// terminate a retriggered note after a seek or restored project.
template<unsigned Capacity = 2048>
class ProductDrumMidi {
  static_assert(Capacity >= 2);
  struct Event { uint64_t frame; std::array<uint8_t,3> bytes; };
  std::array<Event, Capacity> events_{};
  unsigned count_ = 0;
 public:
  void clear() noexcept { count_ = 0; }
  void reset(uint64_t frame) noexcept {
    count_ = 1;
    events_[0] = {frame,{0xb9,123,0}};
  }
  bool hit(uint64_t frame, uint64_t gate, uint8_t note, uint8_t velocity) noexcept {
    if (!velocity || note >= 128 || velocity >= 128 || count_ + 2 > Capacity) return false;
    events_[count_++] = {frame,{0x99,note,velocity}};
    events_[count_++] = {frame+gate,{0x89,note,0}};
    return true;
  }
  template<class Emit> void drain(uint64_t start, int frames, Emit&& emit) noexcept {
    if (frames <= 0) return;
    unsigned next = 0;
    for (unsigned i=0; i<count_; ++i) {
      const auto& e = events_[i];
      if (e.frame >= start+static_cast<uint64_t>(frames)) events_[next++] = e;
      else emit(e.frame > start ? static_cast<int>(e.frame-start) : 0,e.bytes);
    }
    count_ = next;
  }
};
inline bool productTransportDiscontinuity(bool previousPlaying, bool playing,
                                          double expectedPpq, double ppq) noexcept {
  return previousPlaying && (!playing || std::abs(ppq-expectedPpq) > .0001);
}
} // namespace sy1::rebuild
