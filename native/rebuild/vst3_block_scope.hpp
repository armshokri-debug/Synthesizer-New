#pragma once
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstevents.h"

namespace juce { class AudioProcessor; class AudioProcessorParameter; }
namespace sy1::rebuild {
// A borrowed view of the host's queues, valid only during this wrapper call.
// No ownership, heap allocation or locking. Nested calls restore the previous
// scope, and a different instance cannot accidentally see another's data.
struct Vst3BlockView {
  using Lookup = juce::AudioProcessorParameter* (*)(void*, Steinberg::Vst::ParamID) noexcept;
  const juce::AudioProcessor* owner = nullptr;
  Steinberg::Vst::IParameterChanges* changes = nullptr;
  void* context = nullptr;
  Lookup lookup = nullptr;
  Steinberg::Vst::IEventList* output = nullptr;
  bool outputEnabled = false;
};
inline thread_local const Vst3BlockView* activeVst3Block = nullptr;
class Vst3BlockScope {
 public:
  explicit Vst3BlockScope(Vst3BlockView view) noexcept : view_(view), previous_(activeVst3Block) { activeVst3Block = &view_; }
  ~Vst3BlockScope() { activeVst3Block = previous_; }
  Vst3BlockScope(const Vst3BlockScope&) = delete;
  Vst3BlockScope& operator=(const Vst3BlockScope&) = delete;
  static const Vst3BlockView* forOwner(const juce::AudioProcessor* owner) noexcept {
    return activeVst3Block && activeVst3Block->owner == owner ? activeVst3Block : nullptr;
  }
 private:
  Vst3BlockView view_;
  const Vst3BlockView* previous_;
};
} // namespace sy1::rebuild
