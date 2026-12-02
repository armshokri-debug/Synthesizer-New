#pragma once
#include "host_events.hpp"
#include "pluginterfaces/vst/ivstparameterchanges.h"

namespace sy1::rebuild {
// Borrow the real Steinberg queues for the duration of one process call.
// The caller supplies a precomputed parameter-ID mapping and an ordered MIDI
// source. No JUCE callbacks, parameter notifications, or heap copies here.
// This transports discrete points only; continuous VST3 ramp interpolation
// and integration into the JUCE wrapper are separate acceptance requirements.
template<class MidiSource, unsigned MaxQueues = 256>
class Vst3HostSource {
 public:
  template<class Resolve>
  Vst3HostSource(Steinberg::Vst::IParameterChanges* changes, MidiSource& midi, Resolve&& resolve) noexcept
      : midi_(midi) {
    if (!changes) return;
    const auto total = changes->getParameterCount();
    if (total < 0 || static_cast<unsigned>(total) > MaxQueues) { invalid_ = true; return; }
    for (Steinberg::int32 i = 0; i < total; ++i) {
      auto* q = changes->getParameterData(i);
      if (!q) { ++unmapped_; continue; }
      const auto name = resolve(q->getParameterId());
      const auto points = q->getPointCount();
      if (name.empty() || points < 0) { ++unmapped_; continue; }
      queues_[count_++] = {q, name, static_cast<unsigned>(points)};
    }
  }
  unsigned queueCount() const noexcept { return invalid_ ? MaxQueues + 1 : count_; }
  unsigned pointCount(unsigned q) const noexcept { return queues_[q].count; }
  std::string_view key(unsigned q) const noexcept { return queues_[q].key; }
  unsigned unmappedQueues() const noexcept { return unmapped_; }
  bool point(unsigned q, unsigned i, HostParameterPoint& out) const noexcept {
    Steinberg::int32 offset{};
    Steinberg::Vst::ParamValue value{};
    if (i >= queues_[q].count || queues_[q].queue->getPoint(static_cast<Steinberg::int32>(i), offset, value) != Steinberg::kResultTrue) return false;
    out = {offset, value};
    return true;
  }
  unsigned midiCount() const noexcept { return midi_.midiCount(); }
  bool midi(unsigned i, HostMidiPoint& out) const noexcept { return midi_.midi(i, out); }
 private:
  struct Queue { Steinberg::Vst::IParamValueQueue* queue = nullptr; std::string_view key{}; unsigned count = 0; };
  std::array<Queue, MaxQueues> queues_{};
  MidiSource& midi_;
  unsigned count_ = 0, unmapped_ = 0;
  bool invalid_ = false;
};
} // namespace sy1::rebuild
