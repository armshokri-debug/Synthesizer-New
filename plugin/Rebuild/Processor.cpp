#include "../../native/rebuild/block_events.hpp"
#include "../../native/rebuild/development_state.hpp"

#include <juce_audio_processors_headless/juce_audio_processors_headless.h>

#include <atomic>
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
#include "../../native/rebuild/vst3_block_scope.hpp"
#include "../../native/rebuild/vst3_host_source.hpp"
#include "../../native/rebuild/vst3_linear_events.hpp"
#endif

namespace {
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
// The host merge requests MIDI in increasing index order. Iterate the
// existing JUCE storage once; do not copy messages or repeatedly scan it.
class JuceMidiSource {
 public:
  explicit JuceMidiSource(const juce::MidiBuffer& midi) noexcept
      : next_(midi.begin()), end_(midi.end()), count_(static_cast<unsigned>(midi.getNumEvents())) {}
  unsigned midiCount() const noexcept { return count_; }
  bool midi(unsigned index, sy1::rebuild::HostMidiPoint& point) noexcept {
    if (index != index_ || next_ == end_) return false;
    const auto event = *next_++;
    ++index_;
    point = {event.samplePosition, event.data, event.numBytes};
    return true;
  }
 private:
  juce::MidiBufferIterator next_, end_;
  unsigned count_, index_ = 0;
};
#endif

class Processor final : public juce::AudioProcessor {
 public:
  Processor() : AudioProcessor(BusesProperties().withOutput("Output", juce::AudioChannelSet::stereo(), true)) {
    addParameter(instrument_ = new juce::AudioParameterChoice(
        juce::ParameterID{"instrument", 1}, "Instrument", {"Tehran", "Tabriz", "Kashan", "Shiraz", "Nishapur", "Yazd", "Baku", "Merv", "Isfahan", "Konya", "Bam", "Kerman Analog (Development)", "Bushehr (Development)", "Rasht (Development)", "Hormoz (Development)", "Kerman 909 (Development)", "Kerman 707 (Development)", "Kerman 606 (Development)", "Kerman CR78 (Development)", "Kerman LM80 (Development)"}, 0));
    addParameter(pattern_ = new juce::AudioParameterChoice(
        juce::ParameterID{"drumPattern", 1}, "Host drum pattern", {"MIDI only", "1", "2", "3", "4", "5", "6", "7", "8"}, 0));
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    for (unsigned i = 0; i < controlKeys_.size(); ++i) {
      const auto name = juce::String::fromUTF8(controlKeys_[i].data(), static_cast<int>(controlKeys_[i].size()));
      addParameter(controls_[i] = new juce::AudioParameterFloat(juce::ParameterID{name, 1}, name,
          juce::NormalisableRange<float>{0.f, 1.f}, 0.5f));
      lastControl_[i] = 0.5f;
      savedOverride_[i].store(-1.f, std::memory_order_relaxed);
      restoredOverride_[i].store(-1.f, std::memory_order_relaxed);
    }
#endif
  }

  void prepareToPlay(double rate, int) override {
    engine_ = std::make_unique<sy1::rebuild::Engine>(rate);
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    reapplyControls_ = true;
#endif
  }

  void releaseResources() override {}

  void processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
#if defined(SY1_NATIVE_RTSAN)
      [[clang::nonblocking]]
#endif
      override {
    juce::ScopedNoDenormals guard;
    if (!engine_ || buffer.getNumChannels() != 2) {
      buffer.clear();
      midi.clear();
      return;
    }
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    const auto revision = restoreRevision_.load(std::memory_order_acquire);
    const auto program = getCurrentProgram();
    const auto pattern = pattern_->getIndex();
    std::array<float, controlKeys_.size()> scalar{};
    for (unsigned i = 0; i < scalar.size(); ++i)
      scalar[i] = static_cast<juce::AudioProcessorParameter*>(controls_[i])->getValue();
    const bool stable = !(revision & 1u) && revision == restoreRevision_.load(std::memory_order_acquire);
    if (stable) {
      currentEnginePattern_ = pattern;
      if (!applyRestoredState(revision, program)) {
        if (currentEngineProgram_ >= 0 && currentEngineProgram_ != program)
          for (auto& value : savedOverride_) value.store(-1.f, std::memory_order_relaxed);
        engine_->selectProgram(program);
        currentEngineProgram_ = program;
      }
    }
#else
    engine_->selectProgram(getCurrentProgram());
#endif
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    if (reapplyControls_) {
      for (unsigned i = 0; i < controls_.size(); ++i) {
        const auto value = savedOverride_[i].load(std::memory_order_relaxed);
        if (value >= 0.f) engine_->setNormalizedLiveParameter(controlKeys_[i], value);
      }
      reapplyControls_ = false;
    }
#endif
    double bpm = 0, ppq = 0;
    bool synced = false;
    if (auto* playhead = getPlayHead()) {
      if (const auto pos = playhead->getPosition()) {
        if (const auto tempo = pos->getBpm()) bpm = *tempo;
        if (const auto beat = pos->getPpqPosition()) {
          ppq = *beat;
          synced = pos->getIsPlaying() && bpm > 0;
        }
      }
    }
    engine_->hostTempo(bpm, ppq, synced);
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    engine_->hostDrumPattern(currentEnginePattern_ - 1, bpm, ppq, synced);
#else
    engine_->hostDrumPattern(pattern_->getIndex() - 1, bpm, ppq, synced);
#endif
    auto* left = buffer.getWritePointer(0);
    auto* right = buffer.getWritePointer(1);
    const int frames = buffer.getNumSamples();
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    if (const auto* view = sy1::rebuild::Vst3BlockScope::forOwner(this); frames > 0 && view && view->lookup) {
      JuceMidiSource midiSource(midi);
      const auto resolve = [&](Steinberg::Vst::ParamID id) noexcept -> std::string_view {
        const auto* parameter = view->lookup(view->context, id);
        for (unsigned i = 0; i < controls_.size(); ++i)
          if (parameter == controls_[i]) return controlKeys_[i];
        return {};
      };
      sy1::rebuild::Vst3HostSource<JuceMidiSource> source(view->changes, midiSource, resolve);
      if (source.queueCount() > 256) {
        // An oversized or invalid parameter list must not discard valid MIDI.
        // Keep the previous control values; flag the rejected automation block.
        rejectedHostEvents_.fetch_add(1, std::memory_order_relaxed);
        sy1::rebuild::BlockEvents block(*engine_, left, right, frames);
        for (const auto event : midi) block.midi(event.samplePosition, event.data, event.numBytes);
        block.finish();
        midi.clear();
        return;
      }
      std::array<double,controlKeys_.size()> previousControl{};
      for (unsigned i=0;i<controlKeys_.size();++i)
        previousControl[i]=engine_->normalizedHostTarget(controlKeys_[i]);
      // JUCE still updates the final scalar for each queue. Apply it only
      // when no corresponding raw queue exists (e.g. a parameter flush).
      // Otherwise it would incorrectly overwrite the start of this block.
      if (stable) for (unsigned i = 0; i < controls_.size(); ++i) {
        const float value = scalar[i];
        bool queued = false;
        for (unsigned q = 0; q < source.queueCount(); ++q)
          if (source.key(q) == controlKeys_[i]) { queued = true; break; }
        if (!queued) applyScalar(i, value);
        else lastControl_[i] = value;
      }
      std::array<float,controlKeys_.size()> appliedControl;
      appliedControl.fill(-1.f);
      const auto result = sy1::rebuild::renderVst3LinearEvents<3>(*engine_, left, right, frames, source,
          [&](std::string_view key) noexcept -> double {
            for (unsigned i = 0; i < controlKeys_.size(); ++i)
              if (key == controlKeys_[i]) return previousControl[i];
            return 0.;
          }, [&](std::string_view key, double value) noexcept {
            for (unsigned i = 0; i < controls_.size(); ++i)
              if (key == controlKeys_[i]) appliedControl[i] = static_cast<float>(value);
          });
      if (result.rejected || result.overflow) rejectedHostEvents_.fetch_add(result.rejected + unsigned(result.overflow), std::memory_order_relaxed);
      for (unsigned i = 0; i < controls_.size(); ++i)
        if (appliedControl[i] >= 0.f) savedOverride_[i].store(appliedControl[i], std::memory_order_relaxed);
      midi.clear();
      return;
    }
#endif
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    // A flush or a non-VST3 caller may provide no raw queue. Apply scalar
    // changes once, without replacing unchanged factory-preset targets.
    if (stable) for (unsigned i = 0; i < scalar.size(); ++i) applyScalar(i, scalar[i]);
#endif
    sy1::rebuild::BlockEvents block(*engine_, left, right, frames);
    for (const auto event : midi)
      block.midi(event.samplePosition, event.data, event.numBytes);
    block.finish();
    midi.clear();
  }

  bool isBusesLayoutSupported(const BusesLayout& layout) const override {
    return layout.getMainInputChannelSet().isDisabled()
        && layout.getMainOutputChannelSet() == juce::AudioChannelSet::stereo();
  }
  const juce::String getName() const override { return "SY-1 Native Development"; }
  bool acceptsMidi() const override { return true; }
  bool producesMidi() const override { return false; }
  bool isMidiEffect() const override { return false; }
  double getTailLengthSeconds() const override { return 5; }
  bool hasEditor() const override { return false; }
  juce::AudioProcessorEditor* createEditor() override { return nullptr; }
  int getNumPrograms() override { return sy1::rebuild::Engine::developmentProgramCount; }
  int getCurrentProgram() override {
    const auto machine = instrument_->getIndex();
    const auto index = program_.load(std::memory_order_relaxed);
    if(machine>=sy1::rebuild::machineCount)return static_cast<int>(sy1::rebuild::Engine::programMachine(index))==machine?index:sy1::rebuild::programCount+machine-sy1::rebuild::machineCount;
    return static_cast<int>(sy1::rebuild::Engine::programMachine(index)) == machine ? index : machine;
  }
  void setCurrentProgram(int index) override {
    if (index < 0 || index >= getNumPrograms()) return;
    const auto machine = sy1::rebuild::Engine::programMachine(index);
    static_cast<juce::AudioProcessorParameter*>(instrument_)->setValue(
        static_cast<float>(machine) / (sy1::rebuild::Engine::developmentMachineCount - 1));
    program_.store(index, std::memory_order_relaxed);
  }
  const juce::String getProgramName(int index) override {
    if (index < 0 || index >= getNumPrograms()) return {};
    if(index>=sy1::rebuild::Engine::firstDrumStyleProgram)return juce::String::fromUTF8(sy1::rebuild::drumStyles[index-sy1::rebuild::Engine::firstDrumStyleProgram].name);
    if(index>=sy1::rebuild::programCount){constexpr const char* names[]={"Kerman / Analog Development","Bushehr / Persian Development","Rasht / Acoustic Development","Hormoz / Minimal Development","Kerman / 909 Development","Kerman / 707 Development","Kerman / 606 Development","Kerman / CR78 Development","Kerman / LM80 Development"};return names[index-sy1::rebuild::programCount];}
    return juce::String::fromUTF8(sy1::rebuild::factoryPrograms[index].name);
  }
  void changeProgramName(int, const juce::String&) override {}

  void getStateInformation(juce::MemoryBlock& dest) override {
    sy1::rebuild::DevelopmentState state;
    state.program = getCurrentProgram();
    state.pattern = pattern_->getIndex();
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    const bool pending = restoreRevision_.load(std::memory_order_acquire) != appliedRevision_.load(std::memory_order_acquire);
    for (unsigned i = 0; i < controls_.size(); ++i)
      state.controls[i] = (pending ? restoredOverride_[i] : savedOverride_[i]).load(std::memory_order_relaxed);
#endif
    const auto bytes = state.encode();
    dest.replaceAll(bytes.data(), bytes.size());
  }

  void setStateInformation(const void* data, int size) override {
    sy1::rebuild::DevelopmentState state;
    if (!sy1::rebuild::DevelopmentState::decode(data, size, getNumPrograms(), state)) return;
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    restoreRevision_.fetch_add(1, std::memory_order_acq_rel);
    for (unsigned i = 0; i < controls_.size(); ++i) {
      restoredOverride_[i].store(state.controls[i], std::memory_order_relaxed);
      static_cast<juce::AudioProcessorParameter*>(controls_[i])->setValue(
          state.controls[i] >= 0.f ? state.controls[i] : 0.5f);
    }
#endif
    setCurrentProgram(state.program);
    static_cast<juce::AudioProcessorParameter*>(pattern_)->setValue(float(state.pattern)/8.f);
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
    restoreRevision_.fetch_add(1, std::memory_order_release);
#endif
  }

 private:
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
  void applyScalar(unsigned i, float value) noexcept {
    if (value != lastControl_[i] && engine_->setNormalizedLiveParameter(controlKeys_[i], value))
      savedOverride_[i].store(value, std::memory_order_relaxed);
    lastControl_[i] = value;
  }

  bool applyRestoredState(unsigned revision, int program) noexcept {
    if (revision == appliedRevision_.load(std::memory_order_relaxed)) return false;
    std::array<float, controlKeys_.size()> values;
    for (unsigned i = 0; i < values.size(); ++i)
      values[i] = restoredOverride_[i].load(std::memory_order_relaxed);
    if (revision != restoreRevision_.load(std::memory_order_acquire)) return true;

    // Force the factory patch even when restoring the same program; an older
    // state has no override and must clear earlier automation.
    engine_->reloadProgram(program);
    currentEngineProgram_ = program;
    for (unsigned i = 0; i < values.size(); ++i) {
      savedOverride_[i].store(values[i], std::memory_order_relaxed);
      lastControl_[i] = values[i] >= 0.f ? values[i] : 0.5f;
      if (values[i] >= 0.f) engine_->setNormalizedLiveParameter(controlKeys_[i], values[i]);
    }
    appliedRevision_.store(revision, std::memory_order_release);
    return true;
  }
#endif
  static_assert(std::atomic<int>::is_always_lock_free);
  std::atomic<int> program_{0};
  juce::AudioParameterChoice* instrument_ = nullptr;
  juce::AudioParameterChoice* pattern_ = nullptr;
#if defined(SY1_NATIVE_VST3_QUEUE_BRIDGE)
  inline static constexpr std::array<std::string_view, 3> controlKeys_ = {"cutoff", "res", "volume"};
  std::array<juce::AudioParameterFloat*, controlKeys_.size()> controls_{};
  std::array<float, controlKeys_.size()> lastControl_{};
  std::array<std::atomic<float>, controlKeys_.size()> savedOverride_{}, restoredOverride_{};
  std::atomic<unsigned> restoreRevision_{0}, appliedRevision_{0};
  int currentEngineProgram_ = -1, currentEnginePattern_ = 0;
  bool reapplyControls_ = false;
  static_assert(std::atomic<float>::is_always_lock_free);
  std::atomic<unsigned> rejectedHostEvents_{0};
  static_assert(std::atomic<unsigned>::is_always_lock_free);
#endif
  std::unique_ptr<sy1::rebuild::Engine> engine_;
};

}  // namespace

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new Processor; }
