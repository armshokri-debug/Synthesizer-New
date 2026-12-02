// Prepared native render path. Ownership and topology changes belong to the control thread.
#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

#include "worklets.hpp"
#include "../dsp/bus.hpp"
#include "../dsp/fm.hpp"
#include "../dsp/strings.hpp"
#include "../dsp/vector.hpp"

namespace sy1::realtime {

template <class T, uint32_t Capacity>
class Ring {
  static_assert(Capacity && !(Capacity & (Capacity - 1)));
  static_assert(std::atomic<uint32_t>::is_always_lock_free);
  static_assert(std::is_trivially_copyable_v<T>);
 public:
  bool push(const T& value) noexcept {
    const auto h = head_.load(std::memory_order_relaxed);
    if (h - tail_.load(std::memory_order_acquire) == Capacity) return false;
    storage_[h & (Capacity - 1)] = value;
    head_.store(h + 1, std::memory_order_release);
    return true;
  }
  bool peek(T& result) const noexcept {
    const auto t = tail_.load(std::memory_order_relaxed);
    if (t == head_.load(std::memory_order_acquire)) return false;
    result = storage_[t & (Capacity - 1)];
    return true;
  }
  void advance() noexcept {
    tail_.store(tail_.load(std::memory_order_relaxed) + 1, std::memory_order_release);
  }
  bool pop(T& result) noexcept {
    if (!peek(result)) return false;
    advance();
    return true;
  }

 private:
  std::array<T, Capacity> storage_{};
  alignas(64) std::atomic<uint32_t> head_{0};
  alignas(64) std::atomic<uint32_t> tail_{0};
};

enum class Engine { HQ, Analog, FM, Strings, Vector, PreparedDrums };
enum class Action { NoteOn, NoteOff, Drum, Gain, RecordStart, RecordStop };
struct Event {
  uint64_t frame;
  Action action;
  uint8_t track = 0;
  int32_t voice = 0;
  uint8_t note = 60;
  float value = 1;
  double cents = 0;
};
struct CaptureFrame { uint64_t frame; float left, right; };
struct StereoFrame { float left, right; };
using DrumBank = std::vector<std::vector<StereoFrame>>;
inline constexpr uint32_t eventCapacity = 512;

class DrumSource : public wa::Node {
 public:
  DrumSource(wa::Context* ctx, DrumBank bank)
      : wa::Node(ctx, 0), bank_(std::move(bank)) {}
  int outputChannels() const override { return 2; }
  bool validAsset(int asset) const noexcept {
    return asset >= 0 && static_cast<size_t>(asset) < bank_.size() && !bank_[asset].empty();
  }
  void schedule(int asset, uint64_t frame, float gain) noexcept {
    // One hit per core command. The core consumes at most eventCapacity per quantum.
    hits_[hitCount_++] = {&bank_[asset], frame, gain};
  }
  uint32_t droppedHits() const noexcept { return droppedHits_; }

 protected:
  void process() override {
    out.channels = 2;
    out.zero();
    auto frame = ctx->frame;
    for (size_t i = 0; i < hitCount_; ++i) {
      const auto& hit = hits_[i];
      mix(frame, hit.start);
      frame = hit.start;
      auto slot = std::find_if(voices_.begin(), voices_.end(),
                               [](const Voice& voice) { return !voice.samples; });
      if (slot == voices_.end()) ++droppedHits_;
      else *slot = hit;
    }
    mix(frame, ctx->frame + wa::RQ);
    hitCount_ = 0;
  }

 private:
  struct Voice {
    const std::vector<StereoFrame>* samples = nullptr;
    uint64_t start = 0;
    float gain = 1;
  };
  const DrumBank bank_;
  std::array<Voice, 64> voices_{};
  std::array<Voice, eventCapacity> hits_{};
  size_t hitCount_ = 0;
  uint32_t droppedHits_ = 0;

  void mix(uint64_t first, uint64_t end) noexcept {
    if (first == end) return;
    for (auto& voice : voices_) {
      if (!voice.samples) continue;
      const auto voiceEnd = voice.start + voice.samples->size();
      const auto limit = std::min(end, voiceEnd);
      for (auto frame = first; frame < limit; ++frame) {
        const auto& sample = (*voice.samples)[frame - voice.start];
        out.ch[0][frame - ctx->frame] += sample.left * voice.gain;
        out.ch[1][frame - ctx->frame] += sample.right * voice.gain;
      }
      if (limit == voiceEnd) voice.samples = nullptr;
    }
  }
};

struct Track {
  Engine engine;
  FxBus::Patch effects{};
  bool wet = false;
  DrumBank drums;
};

class Core {
 public:
  static constexpr unsigned latencyFrames = wa::RQ;
  static constexpr size_t maxTracks = 4;
  struct Faults { uint32_t late, drumPool, captureOverflow; };

  Core(double rate, std::vector<Track> tracks) : graph_(rate), trackCount_(tracks.size()) {
    if (!std::isfinite(rate) || rate <= 0 || tracks.empty() || tracks.size() > maxTracks)
      throw std::invalid_argument("Invalid realtime graph configuration");
    output_ = graph_.make<wa::Gain>();
    for (size_t i = 0; i < trackCount_; ++i) {
      auto& track = tracks[i];
      auto& voice = voices_[i];
      switch (track.engine) {
        case Engine::HQ: voice = graph_.make<HQWorklet>(); break;
        case Engine::Analog: voice = graph_.make<AnalogWorklet>(); break;
        case Engine::FM: voice = graph_.make<FmWorklet>(); break;
        case Engine::Strings: voice = graph_.make<StringsWorklet>(); break;
        case Engine::Vector: voice = graph_.make<VectorWorklet>(); break;
        case Engine::PreparedDrums:
          drums_[i] = graph_.make<DrumSource>(std::move(track.drums));
          break;
      }
      wa::Node* source = voice ? static_cast<wa::Node*>(voice) : drums_[i];
      if (!source) throw std::invalid_argument("Unsupported track engine");
      if (track.wet) {
        effects_[i] = std::make_unique<FxBus>(graph_, track.effects);
        source->connect(effects_[i]->input);
        effects_[i]->output->connect(output_);
      } else source->connect(output_);
    }
    graph_.prepareRenderStorage();
  }

  // Single producer, chronologically ordered. Equal frames preserve publication order.
  // Rejection does not consume a slot or change the last accepted timestamp.
  bool enqueue(const Event& event) noexcept {
    if (event.frame < lastSubmitted_ || !std::isfinite(event.value) || !std::isfinite(event.cents))
      return false;
    switch (event.action) {
      case Action::NoteOn:
      case Action::NoteOff:
        if (event.track >= trackCount_ || !voices_[event.track] || event.note == 0 || event.note > 127 ||
            event.voice <= 0 || event.value < 0 || event.value > 1) return false;
        break;
      case Action::Drum:
        if (event.track >= trackCount_ || !drums_[event.track] || event.value < 0 || event.value > 1 ||
            !drums_[event.track]->validAsset(event.voice)) return false;
        break;
      case Action::Gain:
        if (event.value < 0 || event.value > 4) return false;
        break;
      case Action::RecordStart: case Action::RecordStop: break;
      default: return false;
    }
    if (!events_.push(event)) return false;
    lastSubmitted_ = event.frame;
    return true;
  }

  // Audio thread. First quantum is silence, retaining one quantum of host lookahead.
  void render(float* left, float* right, size_t frames) {
    size_t written = 0;
    while (written < frames) {
      if (read_ == wa::RQ) {
        renderQuantum();
        read_ = 0;
      }
      const auto n = std::min(frames - written, static_cast<size_t>(wa::RQ) - read_);
      std::memcpy(left + written, left_.data() + read_, n * sizeof(float));
      std::memcpy(right + written, right_.data() + read_, n * sizeof(float));
      read_ += n;
      written += n;
    }
  }

  // Single control-side consumer. Poll counters without touching DSP state.
  bool takeRecorded(CaptureFrame& frame) noexcept { return capture_.pop(frame); }
  Faults faults() const noexcept {
    return {late_.load(std::memory_order_relaxed), drumPool_.load(std::memory_order_relaxed),
            captureOverflow_.load(std::memory_order_relaxed)};
  }

 private:
  wa::Graph graph_;
  const size_t trackCount_;
  wa::Gain* output_;
  std::array<WorkletNode*, maxTracks> voices_{};
  std::array<DrumSource*, maxTracks> drums_{};
  std::array<std::unique_ptr<FxBus>, maxTracks> effects_{};
  Ring<Event, eventCapacity> events_;
  Ring<CaptureFrame, 8192> capture_;
  uint64_t lastSubmitted_ = 0;
  std::atomic<uint32_t> late_{0}, drumPool_{0}, captureOverflow_{0};
  std::string on_ = "on", off_ = "off";
  std::array<float, wa::RQ> left_{}, right_{};
  size_t read_ = 0;
  float gain_ = 1;
  bool recording_ = false;

  std::array<Event, eventCapacity> controls_{};

  void renderQuantum() {
    size_t controlCount = 0;
    const uint64_t begin = graph_.ctx.frame, end = begin + wa::RQ;
    Event event{};
    for (uint32_t i = 0; i < eventCapacity && events_.peek(event) && event.frame < end; ++i) {
      events_.advance();
      if (event.frame < begin) {
        late_.fetch_add(1, std::memory_order_relaxed);
        event.frame = begin;  // Deliver late releases instead of leaving active voices stuck.
      }
      if (event.action == Action::NoteOn || event.action == Action::NoteOff)
        voices_[event.track]->message(event.action == Action::NoteOn ? on_ : off_, event.voice,
            event.note, event.cents, event.value, event.frame / graph_.ctx.sampleRate, 0, 0, 0);
      else if (event.action == Action::Drum)
        drums_[event.track]->schedule(event.voice, event.frame, event.value);
      else controls_[controlCount++] = event;
    }

    graph_.render(output_, left_.data(), right_.data());
    uint32_t drops = 0;
    for (size_t track = 0; track < trackCount_; ++track)
      if (drums_[track]) drops += drums_[track]->droppedHits();
    if (drops != drumPool_.load(std::memory_order_relaxed))
      drumPool_.store(drops, std::memory_order_relaxed);

    size_t control = 0;
    for (size_t i = 0; i < wa::RQ; ++i) {
      const auto frame = begin + i;
      while (control < controlCount && controls_[control].frame == frame) {
        const auto& change = controls_[control++];
        if (change.action == Action::Gain) gain_ = change.value;
        else recording_ = change.action == Action::RecordStart;
      }
      left_[i] *= gain_;
      right_[i] *= gain_;
      if (recording_ && !capture_.push({frame, left_[i], right_[i]}))
        captureOverflow_.fetch_add(1, std::memory_order_relaxed);
    }
  }
};

}  // namespace sy1::realtime
