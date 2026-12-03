#pragma once
#include "rebuild/midi_output_releases.hpp"
#include "rebuild/iac_keyboard_route.hpp"
#include <juce_audio_devices/juce_audio_devices.h>

#include <atomic>
#include <mutex>
#include <juce_audio_processors/juce_audio_processors.h>

#include "NativeProductState.h"
#include "NativeStudioPlayback.h"
#include "NativeStudioLiveWav.h"
#include "rebuild/product_midi.hpp"
#include "rebuild/product_ui_midi.hpp"
#include "rebuild/product_host_diagnostics.hpp"
#include "rebuild/product_parameter_cache.hpp"
#include "rebuild/studio_disk_worker.hpp"
#include "host/ui_scope.hpp"
#include "host/ui_events.hpp"

namespace sy1 { class WaJs; }

class SY1Processor : public juce::AudioProcessor {
 public:
  SY1Processor();
  ~SY1Processor() override;
  void setMacroFromUi(int slot, float value);
  void macroGesture(int slot, bool begin);
  void releaseEditorKeys();
  void releaseKeyboardRecordingNotes();
  juce::var keyboardRecordingState();
  unsigned keyboardRecordingRevision() const noexcept { return keyboardRecordingRevision_.load(std::memory_order_acquire); }
  juce::var setKeyboardRecording(bool enabled);
  void post(const std::string& name, const std::string& arguments);
  juce::String postStudioCommand(const std::string& name, const std::string& arguments);
  void prepareToPlay(double rate, int blockSize) override;
  void releaseResources() override {}
  bool isBusesLayoutSupported(const BusesLayout&) const override;
  void processBlock(juce::AudioBuffer<float>&, juce::MidiBuffer&) override;
  juce::AudioProcessorEditor* createEditor() override;
  bool hasEditor() const override;
  const juce::String getName() const override {
#ifdef SY1_DIAGNOSTIC_PRODUCT_NAME
    return SY1_DIAGNOSTIC_PRODUCT_NAME;
#else
    return "SY-1";
#endif
  }
  bool acceptsMidi() const override { return true; }
  bool producesMidi() const override { return true; }
  bool isMidiEffect() const override { return false; }
  double getTailLengthSeconds() const override { return 6; }
  int getNumPrograms() override { return 1; }
  int getCurrentProgram() override { return 0; }
  void setCurrentProgram(int) override {}
  const juce::String getProgramName(int index) override { return index == 0 ? "SY-1" : juce::String{}; }
  void changeProgramName(int, const juce::String&) override {}
  void getStateInformation(juce::MemoryBlock&) override;
  void setStateInformation(const void*, int) override;

  double engineRate() const noexcept { return rate_.load(std::memory_order_relaxed); }
  double hostBpmForUi() const noexcept { return bpm_.load(std::memory_order_relaxed); }
  unsigned editorRevision() const noexcept { return editorRevision_.load(std::memory_order_acquire); }
  bool hostPlayingForUi() const noexcept { return playing_.load(std::memory_order_relaxed); }
  std::string currentState();
  std::string currentStudioProject();
  juce::var studioRecordingSnapshot(bool includeReceipt=true);
  juce::String revealStudioLiveWav(uint64_t take);
  juce::String engineError() const;
  std::vector<float> takeScope() { return scope_.take(); }
  std::vector<sy1::UiEvents::Event> takeOutgoing();
  juce::String diagnosticSummary() const;

 private:
  struct UiMidi {
    std::array<uint8_t,3> bytes;
    bool allOff = false;
    sy1::rebuild::MidiOrigin origin = sy1::rebuild::MidiOrigin::keyboard;
  };
  static constexpr size_t eventCapacity = 2048;
  std::array<UiMidi, eventCapacity> uiMidi_{};
  std::atomic<size_t> read_{0}, write_{0};
  std::atomic<unsigned> droppedEvents_{0}, editorRevision_{0};
  std::atomic<bool> panicPending_{false};
  std::atomic<unsigned> retired_{1};
  sy1::product::Patch patches_[3];
  unsigned publishSlot_ = 0, playSlot_ = 2;
  static constexpr unsigned dirty = 4, indexMask = 3;
  std::unique_ptr<sy1::rebuild::Engine> renderer_;
  // Explicit prepared Studio playback bridge; not exposed in the V12 UI yet.
  // Only the control thread constructs or destroys the graphs.
  std::unique_ptr<sy1::rebuild::StudioPlayback> studioSlots_[4];
  sy1::product::StudioTrackKeys studioTrackKeys_;
  std::atomic<unsigned> studioRetired_{1};
  unsigned studioPublishSlot_=0, studioPlaySlot_=2, studioSpareSlot_=3;
  bool studioWasActive_=false;
  uint64_t studioGeneration_=0,studioSlotGenerations_[4]{};
  size_t studioSlotMidiCutoffs_[4]{};
  bool studioPreviewSlots_[4]{},studioContinueSlots_[4]{};
  juce::var studioSession_; // control-thread-only prepared project, including mixer
  std::string currentStateLocked();
  sy1::rebuild::StudioMixerMailbox studioMixer_;
  sy1::rebuild::StudioTransportMailbox studioTransport_;
  sy1::rebuild::StudioMacroStateMailbox studioMacroState_;
  void syncStudioMacroState(); // control mutex held
  uint64_t studioMacroPublishedGeneration_=0; // audio-owned
  uint16_t studioMacroTouched_=0; // audio-owned
  uint64_t studioTransportRevision_=0,studioTransportApplied_=0;
  bool studioLocalControl_=false; // control-side only
  sy1::rebuild::StudioCaptureQueue<> studioCapture_;
  std::unique_ptr<sy1::rebuild::StudioAudioCaptureQueue<>> studioAudio_=std::make_unique<sy1::rebuild::StudioAudioCaptureQueue<>>();
  bool studioRecordAudio_=false,studioReplace_=false; // audio-owned
  uint64_t studioCaptureTake_=0,studioCaptureGeneration_=0; // audio-owned
  uint32_t studioCaptureMask_=0;
  std::atomic<uint64_t> studioCaptureCompleted_{0},studioAudioCompletedFrames_{0},studioCaptureActive_{0};
  sy1::product::NativeStudioLiveWav studioLiveWav_; // control mutex held; editor or disk worker
  // The recorder and receipt outlive every instance of the editor.
  uint64_t studioRequestedTake_=0, studioReceiptId_=0;
  sy1::rebuild::StudioTransportState studioTakeConfig_{};
  bool studioTakeAudio_=false, studioTakeOverflow_=false;
  std::vector<sy1::rebuild::StudioCapturedMidi> studioTakeEvents_;
  juce::var studioReceipt_;
  std::atomic<uint64_t> studioStopTake_{0};
  void finishStudioTake(double beat,uint64_t cycle) noexcept; // audio thread
  void serviceStudioRecordingLocked();
  void retainStudioReceipt(juce::var receipt);
  std::atomic<double> studioCaptureCompletedBeat_{0},studioCaptureStartBeat_{0};
  std::atomic<uint64_t> studioCaptureCompletedCycle_{0};
  std::atomic<double> studioUiBeat_{0};
  std::atomic<unsigned> studioUiCountIn_{0};
  std::atomic<bool> studioUiPlaying_{false},studioUiPreview_{false};
  std::array<sy1::rebuild::StudioLiveEvent,eventCapacity*2> liveMidi_{};
  bool collectLiveMidi(const juce::MidiBuffer&,int frames,size_t& uiCount,size_t& total,bool& lost,const sy1::product::Patch* ccRouting=nullptr) noexcept;
  void publishStudio(std::unique_ptr<sy1::rebuild::StudioPlayback>,bool preview=false,bool continuous=false);
  std::unique_ptr<sy1::WaJs> controlModel_;
  std::string pendingStorage_ = "{}";
  mutable std::mutex controlMutex_;
  sy1::rebuild::StudioDiskWorker studioDiskWorker_{controlMutex_};
  bool startControlWorkerLocked();
  void serviceHostCcLocked();
  void enqueueHostCc(const std::array<uint8_t,3>& bytes,unsigned epoch) noexcept;
  struct HostCc { std::array<uint8_t,3> bytes; unsigned epoch; };
  std::array<HostCc,1024> hostCcQueue_{};
  std::atomic<size_t> hostCcRead_{0},hostCcWrite_{0};
  bool hostCcEnabled_=false;
  std::vector<sy1::UiEvents::Event> hostCcEdits_;
  void serviceStudioAudioLocked(); // only under controlMutex_, never audio callback
  juce::String error_;
  std::array<juce::AudioParameterFloat*, 16> macros_{};
  std::array<float, 16> lastScalar_{}, studioLastScalar_{};
  std::array<double, 16> lastNormalized_{};
  std::array<bool, 16> gestures_{};
  std::array<std::atomic<float>, 16> changedByHost_{};
  std::atomic<double> rate_{0}, bpm_{0};
  std::atomic<bool> playing_{false};
  sy1::UiScope scope_;
  unsigned patchEpoch_ = 0, activeEpoch_ = 0;
  size_t controlDiscardThrough_ = 0;
  int activeProgram_ = -1;
  bool programChange_ = true, sequenceRunning_ = false;
  bool previousHostPlay_ = false;
  double previousBpm_ = 0, expectedPpq_ = 0;
  float master_ = 1, masterSmoothing_ = 0;
  sy1::rebuild::DrumPattern sequencePattern_{};
  double sequenceSwing_ = 0, sequenceAccent_ = 0.5;
  uint64_t midiGateFrames_ = 0;
  sy1::rebuild::ProductDrumMidi<> drumMidi_;
  sy1::rebuild::ProductUiMidi<> uiOutput_;
  sy1::rebuild::ProductParameterCache<> patchCache_;
  std::atomic<bool> uiOutputEnabled_{true};
  unsigned activeMidiChannel_ = 0;
  bool midiResetPending_ = false;
  bool sendingDrums_ = false;

  void captureDrum(uint64_t frame, uint8_t note, uint8_t velocity) noexcept;
  struct OutputMidi { int offset; size_t order; std::array<uint8_t,3> bytes; };
  // Drum gates (2048), keyboard (4352), ARP (512).
  sy1::rebuild::MidiOutputReleases midiReleases_;
  std::array<OutputMidi,6912> outputMidi_{};
  void writeProductMidi(juce::MidiBuffer&,uint64_t start,int frames,double ppq,double tempo) noexcept;
  sy1::rebuild::ProductUiMidi<512> arpOutput_;
  std::array<uint8_t,128> arpGates_{};
  uint64_t arpBlockStart_ = 0;
  bool arpRouting_ = false;
  void resetArpMidi() noexcept;
  void captureArpMidi(uint64_t frame, int note, double velocity, bool on) noexcept;
  sy1::rebuild::ProductHostDiagnostics hostDiagnostics_;
  bool measureCallbacks_=false; // set only during prepareToPlay
  static_assert(std::atomic<unsigned>::is_always_lock_free && std::atomic<size_t>::is_always_lock_free &&
                std::atomic<double>::is_always_lock_free && std::atomic<float>::is_always_lock_free);

  void publishSnapshot();
  bool readSnapshot(sy1::WaJs&, sy1::product::Patch&);
  void publish(sy1::product::Patch);
  bool loadControlModel(double rate, const std::string& state);
  bool applySnapshot() noexcept;
  std::bitset<128> editorHeld_;
  bool editorSustain_=false;
  std::atomic<size_t> panicCutoff_{0};
  // Control-side only, independent of the realtime DSP and Studio recorder.
  sy1::rebuild::IacKeyboardRoute keyboardRecording_;
  std::unique_ptr<juce::MidiOutput> keyboardRecordingPort_;
  bool keyboardRecordingDrum_=false,keyboardRecordingStudio_=false;
  unsigned keyboardRecordingChannel_=1;
  juce::String keyboardRecordingError_;
  juce::String keyboardRecordingMachine_;
  std::atomic<unsigned> keyboardRecordingRevision_{0};
  std::atomic<uint64_t> keyboardRecordingDispatched_{0}, keyboardRecordingFailed_{0};
  void keyboardRecordingChanged() noexcept { keyboardRecordingRevision_.fetch_add(1,std::memory_order_release); }
  bool sendKeyboardRecording(sy1::rebuild::IacKeyboardRoute::Bytes);
  bool stopKeyboardRecordingLocked(bool force);
  void releaseKeyboardRecordingNotesLocked();
  juce::var keyboardRecordingStateLocked() const;
  void queueMidi(UiMidi);
  void applyUiMidi(size_t count,bool reset) noexcept;
  std::vector<sy1::UiEvents::Event> syncHostEdits();

  JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR(SY1Processor)
};
