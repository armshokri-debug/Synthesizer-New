#pragma once

#include <algorithm>

namespace sy1 {

// Match the reference's control update cadence. Audio frames are rendered
// immediately, including partial ticks at MIDI and host block boundaries.
class ControlClock {
 public:
  static constexpr int framesPerTick = 128;
  int phase() const noexcept { return phase_; }

  template <typename Render>
  void render(int frames, Render&& renderSpan) {
    for (int offset = 0; offset < frames;) {
      const int span = std::min(frames - offset, framesPerTick - phase_);
      renderSpan(offset, span, phase_);
      phase_ = (phase_ + span) % framesPerTick;
      offset += span;
    }
  }

 private:
  int phase_ = 0;
};

}  // namespace sy1
