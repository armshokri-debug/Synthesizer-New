#pragma once
#include "engine.hpp"

namespace sy1::rebuild {
// Audio-thread-only span cursor. The caller owns sorted, block-relative event
// offsets and their payloads. No buffering, sorting, allocation, or UI calls.
// Reject invalid offsets without changing the render position. Equal offsets
// retain caller order. Events at frames belong to the next callback.
class BlockEvents {
 public:
  BlockEvents(Engine& engine, float* left, float* right, int frames) noexcept
      : engine_(engine), left_(left), right_(right), frames_(std::max(0, frames)) {}
  bool midi(int offset, const uint8_t* bytes, int size) noexcept {
    if (!bytes || size != 3 || bytes[1] >= 128 || bytes[2] >= 128 || !advance(offset)) return false;
    engine_.midi(bytes, size); return true;
  }
  // An unsupported key returns false; its valid timestamp still advances the span.
  bool parameter(int offset, std::string_view key, double value) noexcept {
    if (!std::isfinite(value) || !advance(offset)) return false;
    return engine_.setLiveParameter(key, value);
  }
  bool normalizedParameter(int offset, std::string_view key, double value) noexcept {
    if (!std::isfinite(value) || !advance(offset)) return false;
    return engine_.setNormalizedLiveParameter(key, value);
  }
  template<class Apply>
  bool action(int offset, Apply&& apply) noexcept {
    if (!advance(offset)) return false;
    apply(engine_);
    return true;
  }
  void finish() noexcept {
    if (position_ < frames_) engine_.render(left_ + position_, right_ + position_, frames_ - position_);
    position_ = frames_;
  }
 private:
  bool advance(int offset) noexcept {
    if (offset < position_ || offset >= frames_) return false;
    if (offset > position_) engine_.render(left_ + position_, right_ + position_, offset - position_);
    position_ = offset;
    return true;
  }
  Engine& engine_;
  float* left_; float* right_;
  int frames_, position_ = 0;
};
} // namespace sy1::rebuild
