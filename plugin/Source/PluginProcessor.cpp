#include "PluginProcessor.h"

#include <BinaryData.h>
#include <optional>
#include <iterator>
#include <utility>
#include <type_traits>
#include "host/sy1_engine.hpp"
#include "rebuild/vst3_linear_events.hpp"

#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
#include "rebuild/vst3_block_scope.hpp"
#include "rebuild/vst3_host_source.hpp"
#include "rebuild/vst3_midi_output.hpp"
#endif
#if !SY1_HEADLESS_TEST
#include "PluginEditor.h"
#endif

namespace {
sy1::rebuild::IacKeyboardLease keyboardRecordingLease;
// JUCE releases differ in whether immediate MIDI send reports an error.
// In either case this only reports dispatch, never host clip acceptance.
template<class Output> bool sendKeyboardMidi(Output& output,const juce::MidiMessage& message) {
  if constexpr(std::is_void_v<decltype(output.sendMessageNow(message))>) {
    output.sendMessageNow(message);return true;
  } else return static_cast<bool>(output.sendMessageNow(message));
}
constexpr std::array<std::string_view, 16> macroIds{
    "0","1","2","3","4","5","6","7","8","9","10","11","12","13","14","15"};

unsigned slotOf(std::string_view id) noexcept {
  return static_cast<unsigned>(std::find(macroIds.begin(), macroIds.end(), id) - macroIds.begin());
}

std::string resource(const char* name) {
  int size = 0;
  if (auto* data = BinaryData::getNamedResource(name, size)) return std::string(data, size);
  return {};
}

class HostMidi {
 public:
  HostMidi(const sy1::rebuild::StudioLiveEvent* events,unsigned count,unsigned channel=0) noexcept
      : events_(events), count_(count), channel_(channel) {}
  unsigned midiCount() const noexcept { return count_; }
  bool midi(unsigned index, sy1::rebuild::HostMidiPoint& point) noexcept {
    if (index >= count_) return false;
    const auto& event=events_[index];
    if(channel_&&(event.midi[0]&0xf)+1u!=channel_)return false;
    point={event.offset,event.midi.data(),3};
    return true;
  }
 private:
  const sy1::rebuild::StudioLiveEvent* events_;
  unsigned count_, channel_;
};
} // namespace

SY1Processor::SY1Processor()
    : AudioProcessor(BusesProperties().withOutput("Output", juce::AudioChannelSet::stereo(), true)) {
  for (unsigned i = 0; i < macros_.size(); ++i) {
    auto* parameter = new juce::AudioParameterFloat(juce::ParameterID{"macro" + juce::String(i+1), 1},
        "Macro " + juce::String(i+1), juce::NormalisableRange<float>{0,1}, 0);
    addParameter(parameter);
    macros_[i] = parameter;
    changedByHost_[i].store(-1, std::memory_order_relaxed);
  }
}

SY1Processor::~SY1Processor() {
  studioDiskWorker_.stop();
  const std::lock_guard<std::mutex> lock(controlMutex_);
  stopKeyboardRecordingLocked(true);
}

bool SY1Processor::isBusesLayoutSupported(const BusesLayout& layout) const {
  return layout.getMainInputChannelSet().isDisabled() &&
         layout.getMainOutputChannelSet() == juce::AudioChannelSet::stereo();
}

void SY1Processor::macroGesture(int slot, bool begin) {
  if (slot < 0 || slot >= static_cast<int>(macros_.size()) || gestures_[slot] == begin) return;
  gestures_[slot] = begin;
  if (begin) macros_[slot]->beginChangeGesture();
  else macros_[slot]->endChangeGesture();
}

void SY1Processor::setMacroFromUi(int slot, float value) {
  if (slot < 0 || slot >= static_cast<int>(macros_.size()) || !std::isfinite(value)) return;
  value = std::clamp(value, 0.0f, 1.0f);
  if (macros_[slot]->get() == value) return; // no duplicate host notification
  const bool oneShot = !gestures_[slot];
  if (oneShot) macroGesture(slot,true);
  macros_[slot]->setValueNotifyingHost(value);
  if (oneShot) macroGesture(slot,false);
}

void SY1Processor::prepareToPlay(double rate, int) {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  stopKeyboardRecordingLocked(true);
  keyboardRecordingStudio_=false;
  if (controlModel_) {
    syncHostEdits();
    controlModel_->flushPatchSave();
    pendingStorage_ = controlModel_->dumpStorage();
  }
  if(studioRequestedTake_&&studioCaptureCompleted_.load(std::memory_order_acquire)==studioRequestedTake_)
    serviceStudioRecordingLocked();
  measureCallbacks_=juce::SystemStats::getEnvironmentVariable("SY1_MEASURE_CALLBACK",{})=="1";
  syncStudioMacroState();
  studioMacroState_.reset();studioMacroPublishedGeneration_=0;studioMacroTouched_=0;
  for(auto& slot:studioSlots_) slot.reset();
  studioRetired_.store(1,std::memory_order_relaxed);
  studioPublishSlot_=0; studioPlaySlot_=2; studioSpareSlot_=3; studioWasActive_=false;
  ++studioGeneration_; studioMixer_.reset();studioTransport_.reset();
  studioLocalControl_=false;studioTransportApplied_=0;
  studioLiveWav_.cancel(); // a host rate/reprepare invalidates any unfinished take
  studioCapture_.invalidate(studioCaptureTake_);studioAudio_->invalidate(studioCaptureTake_);
  if(studioRequestedTake_) {
    studioTakeOverflow_=true;
    studioCaptureCompleted_.store(studioRequestedTake_,std::memory_order_release);
  }
  studioCaptureTake_=0;studioCaptureMask_=0;studioCaptureActive_.store(0,std::memory_order_release);studioCaptureGeneration_=0;
  studioUiPlaying_.store(false,std::memory_order_relaxed);
  studioUiCountIn_.store(0,std::memory_order_relaxed);
  studioUiPreview_.store(false,std::memory_order_relaxed);
  renderer_ = std::make_unique<sy1::rebuild::Engine>(rate);
  rate_.store(rate, std::memory_order_release);
  masterSmoothing_ = static_cast<float>(1.0 - std::exp(-1.0 / (0.02 * rate)));
  arpOutput_.clear();arpGates_.fill(0);arpRouting_=false;arpBlockStart_=0;
  midiGateFrames_ = static_cast<uint64_t>(std::llround(rate*.06));
  drumMidi_.clear();
  uiOutput_.clear();patchCache_.reset();
  activeMidiChannel_ = 0;
  midiResetPending_ = false;
  sendingDrums_ = false;
  renderer_->observeProductDrums(this,+[](void* context, uint64_t frame, unsigned pad, double velocity) noexcept {
    constexpr uint8_t notes[]{36,38,39,42,46,45,37,56};
    static_cast<SY1Processor*>(context)->captureDrum(frame,notes[pad],
        static_cast<uint8_t>(std::clamp(std::lround(velocity*127),1l,127l)));
  });
  renderer_->observeProductArp(this,+[](void* context,uint64_t frame,int note,double velocity,bool on) noexcept {
    static_cast<SY1Processor*>(context)->captureArpMidi(frame,note,velocity,on);
  });
  midiReleases_.releaseOnNextBlock();
  editorHeld_.reset();editorSustain_=false;
  panicPending_.store(false,std::memory_order_relaxed);
  write_.store(0, std::memory_order_relaxed);
  read_.store(0, std::memory_order_relaxed);
  programChange_ = true;
  sequenceRunning_ = false;
  previousHostPlay_ = false;
  previousBpm_ = 0;
  expectedPpq_ = 0;
  for (unsigned i = 0; i < macros_.size(); ++i) lastScalar_[i] = macros_[i]->get();
  setLatencySamples(0);
  if(loadControlModel(rate, pendingStorage_) && sy1::product::studioSessionActive(studioSession_)) {
    auto next=sy1::product::prepareStudioPlayback(rate,studioSession_);
    if(next)publishStudio(std::move(next));
    else error_="Native Studio project could not be prepared at this sample rate";
  }
}

bool SY1Processor::loadControlModel(double rate, const std::string& state) {
  std::string error;
  auto prepared = sy1::Sy1Engine::prepare(rate, resource("washim_js"), resource("engine_js"), state, error, true);
  if (!prepared.runtime) {
    error_ = juce::String(error);
    return false;
  }
  sy1::product::Patch next;
  if (!readSnapshot(*prepared.runtime,next)) return false;
  // The old graph exists solely to resolve state using V12 rules. No render
  // call, runtime pointer or JS callback enters processBlock.
  stopKeyboardRecordingLocked(true);
  controlModel_ = std::move(prepared.runtime);
  keyboardRecordingChanged();
  hostCcEdits_.clear();
  editorHeld_.reset();editorSustain_=false;
  controlDiscardThrough_ = write_.load(std::memory_order_acquire);
  ++patchEpoch_;
  publish(std::move(next));
  return true;
}

bool SY1Processor::readSnapshot(sy1::WaJs& model, sy1::product::Patch& next) {
  const auto json = model.evalString("JSON.stringify(SY1E.nativeProductSnapshot())");
  if (sy1::product::decodePatch(juce::JSON::parse(juce::String(json)),next)) return true;
  error_ = "V12 state could not be decoded for native rendering";
  return false;
}

void SY1Processor::publish(sy1::product::Patch next) {
  const unsigned channel=next.midiChannel?next.midiChannel:1;
  const bool changed=next.drum!=keyboardRecordingDrum_||channel!=keyboardRecordingChannel_||next.machine!=keyboardRecordingMachine_;
  if(keyboardRecording_.active()&&changed)stopKeyboardRecordingLocked(true);
  keyboardRecordingDrum_=next.drum;
  keyboardRecordingChannel_=channel;
  keyboardRecordingMachine_=next.machine;
  if(changed)keyboardRecordingChanged();
  uiOutputEnabled_.store(next.midiOut,std::memory_order_release);
  hostCcEnabled_=next.usesHostCc();
  const bool workerFailed=hostCcEnabled_&&!startControlWorkerLocked();
  if(workerFailed) {
    hostCcEnabled_=false;
    next.hostCcRoutes.fill(false);
    next.hostCcLearn=false;
  }
  next.epoch = patchEpoch_;
  next.discardUiThrough = controlDiscardThrough_;
  patches_[publishSlot_] = std::move(next);
  publishSlot_ = retired_.exchange(publishSlot_ | dirty, std::memory_order_acq_rel) & indexMask;
  if(workerFailed)error_="Cannot start MIDI control worker";
  else error_.clear();
}

void SY1Processor::publishSnapshot() {
  sy1::product::Patch next;
  if (readSnapshot(*controlModel_,next)) publish(std::move(next));
}

bool SY1Processor::sendKeyboardRecording(sy1::rebuild::IacKeyboardRoute::Bytes bytes) {
  const bool ok=keyboardRecordingPort_&&sendKeyboardMidi(*keyboardRecordingPort_,juce::MidiMessage(bytes.data(),3));
  (ok?keyboardRecordingDispatched_:keyboardRecordingFailed_).fetch_add(1,std::memory_order_relaxed);
  return ok;
}
bool SY1Processor::stopKeyboardRecordingLocked(bool force) {
  const bool wasActive=keyboardRecording_.active();
  const bool ok=keyboardRecording_.disable([this](auto b){return sendKeyboardRecording(b);},force);
  if(!ok)keyboardRecordingError_="MIDI release could not be dispatched. Check the IAC bus and stop/panic Live if necessary.";
  if(!keyboardRecording_.active()) {
    keyboardRecordingPort_.reset();
    keyboardRecordingLease.release(this);
  }
  if(wasActive)keyboardRecordingChanged();
  return ok;
}
void SY1Processor::releaseKeyboardRecordingNotesLocked() {
  if(!keyboardRecording_.release([this](auto b){return sendKeyboardRecording(b);})) {
    keyboardRecordingError_="MIDI release could not be dispatched. Check the IAC bus.";
    keyboardRecordingChanged();
  }
}
void SY1Processor::releaseKeyboardRecordingNotes() {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  releaseKeyboardRecordingNotesLocked();
}
juce::var SY1Processor::keyboardRecordingStateLocked() const {
  auto state=juce::var(new juce::DynamicObject());
  auto* o=state.getDynamicObject();
#if JUCE_MAC
  o->setProperty("supported",true);
#else
  o->setProperty("supported",false);
#endif
  o->setProperty("available",bool(controlModel_)&&!keyboardRecordingDrum_&&!keyboardRecordingStudio_);
  o->setProperty("enabled",keyboardRecording_.active());
  o->setProperty("port",keyboardRecordingPort_?keyboardRecordingPort_->getName():juce::String("IAC Driver SY1 Record"));
  o->setProperty("channel",int(keyboardRecordingChannel_));
  o->setProperty("error",keyboardRecordingError_);
  return state;
}
juce::var SY1Processor::keyboardRecordingState() {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  return keyboardRecordingStateLocked();
}
juce::var SY1Processor::setKeyboardRecording(bool enabled) {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  keyboardRecordingError_.clear();
  if(!enabled)stopKeyboardRecordingLocked(false);
  else if(!keyboardRecording_.active()) {
#if JUCE_MAC
    if(!controlModel_||keyboardRecordingDrum_||keyboardRecordingStudio_)
      keyboardRecordingError_="Open an instrument keyboard, not Studio or drums.";
    else if(editorHeld_.any()||editorSustain_||read_.load(std::memory_order_acquire)!=write_.load(std::memory_order_acquire))
      keyboardRecordingError_="Release the keys and sustain before enabling keyboard recording.";
    else if(!keyboardRecordingLease.acquire(this))
      keyboardRecordingError_="Turn off keyboard recording on the other SY-1 instance first.";
    else {
      juce::String identifier;
      unsigned matches=0;
      for(const auto& device:juce::MidiOutput::getAvailableDevices()) {
        if(device.name=="IAC Driver SY1 Record"||device.name=="SY1 Record") {
          identifier=device.identifier;++matches;
        }
      }
      if(matches==1)keyboardRecordingPort_=juce::MidiOutput::openDevice(identifier);
      if(!keyboardRecordingPort_) {
        keyboardRecordingLease.release(this);
        keyboardRecordingError_="Create and enable exactly one IAC bus named SY1 Record in Audio MIDI Setup.";
      } else keyboardRecording_.enable(keyboardRecordingChannel_);
    }
#else
    keyboardRecordingError_="Same-track IAC keyboard recording is supported on macOS only.";
#endif
  }
  keyboardRecordingChanged();
  return keyboardRecordingStateLocked();
}

void SY1Processor::queueMidi(UiMidi event) {
  auto send=[this](auto b){return sendKeyboardRecording(b);};
  if(event.allOff&&keyboardRecording_.active()) {
    releaseKeyboardRecordingNotesLocked();
    return;
  }
  if(!event.allOff&&event.origin==sy1::rebuild::MidiOrigin::keyboard) {
    bool ok=true;
    if(keyboardRecording_.route(event.bytes,send,ok)) {
      if(!ok){keyboardRecordingError_="MIDI send failed. Check the SY1 Record IAC bus and Live routing.";keyboardRecordingChanged();}
      return;
    }
  }
  const auto write = write_.load(std::memory_order_relaxed);
  if (write - read_.load(std::memory_order_acquire) >= eventCapacity) {
    droppedEvents_.fetch_add(1, std::memory_order_relaxed);
    panicCutoff_.store(write,std::memory_order_relaxed);
    editorHeld_.reset();editorSustain_=false;
    panicPending_.store(true,std::memory_order_release);
    return;
  }
  if(event.allOff){editorHeld_.reset();editorSustain_=false;}
  else {
    const auto& b=event.bytes;
    if((b[0]&0xf0)==0x90||(b[0]&0xf0)==0x80)
      editorHeld_.set(b[1],(b[0]&0xf0)==0x90&&b[2]!=0);
    if((b[0]&0xf0)==0xb0&&b[1]==64)editorSustain_=b[2]>=64;
  }
  uiMidi_[write % eventCapacity] = event;
  write_.store(write + 1, std::memory_order_release);
}

void SY1Processor::releaseEditorKeys() {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  // Closing/hiding the editor must release its notes, not turn off the
  // processor-owned mode when Live opens the same plugin editor again.
  releaseKeyboardRecordingNotesLocked();
  if(editorSustain_)queueMidi({{0xb0,64,0}});
  for(unsigned note=0;note<128;++note)
    if(editorHeld_.test(note))queueMidi({{0x80,static_cast<uint8_t>(note),0}});
}

void SY1Processor::publishStudio(std::unique_ptr<sy1::rebuild::StudioPlayback> next,bool preview,bool continuous) {
  if(keyboardRecordingStudio_!=bool(next)){keyboardRecordingStudio_=bool(next);keyboardRecordingChanged();}
  if(keyboardRecordingStudio_&&keyboardRecording_.active())stopKeyboardRecordingLocked(true);
  if(!continuous){editorHeld_.reset();editorSustain_=false;}
  studioLocalControl_=next&&next->localEnabled()&&!preview;
  studioPreviewSlots_[studioPublishSlot_]=preview;
  studioContinueSlots_[studioPublishSlot_]=continuous;
  studioSlotGenerations_[studioPublishSlot_]=++studioGeneration_;
  studioSlotMidiCutoffs_[studioPublishSlot_]=write_.load(std::memory_order_relaxed);
  studioSlots_[studioPublishSlot_]=std::move(next);
  studioPublishSlot_=studioRetired_.exchange(studioPublishSlot_|dirty,std::memory_order_acq_rel)&indexMask;
}

juce::String SY1Processor::postStudioCommand(const std::string& name, const std::string& arguments) {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  if (!controlModel_) return "Native control model unavailable";
  syncStudioMacroState();
  if(name=="nativeStudioAck"||name=="nativeStudioEndTake") {
    if(arguments.size()>32)return "Invalid native take identifier";
    // JUCE JSON::parse only accepts arrays and objects.
    const auto id=juce::JSON::fromString(juce::String(arguments));
    if(!id.isInt()&&!id.isInt64())return "Invalid native take identifier";
    const auto value=static_cast<juce::int64>(id);
    if(value<=0||value>9007199254740991LL)return "Invalid native take identifier";
    const auto take=static_cast<uint64_t>(value);
    if(name=="nativeStudioAck") {
      if(take==studioReceiptId_&&!studioReceipt_.isVoid()) {
        studioReceipt_=juce::var{};
        studioTakeEvents_.clear();
      }
      return {};
    }
    if(take!=studioRequestedTake_&&take!=studioReceiptId_)return "Native take is no longer active";
    if(take==studioRequestedTake_)studioStopTake_.store(take,std::memory_order_release);
    return {};
  }
  if(studioRequestedTake_&&name!="nativeStudioMixer")return "Finish the native take first";
  if(!studioReceipt_.isVoid()&&name!="nativeStudioMixer")return "Acknowledge the native take first";
  if(name=="nativeStudioPlayback"||name=="nativeStudioLocalPlayback"||name=="nativeStudioPreview"||name=="nativeStudioStore") {
    if(arguments.size()>sy1::product::maxStudioSessionBytes) {error_="Studio playback payload too large";return error_;}
    auto session=juce::JSON::parse(juce::String(arguments));
    if(size_t(juce::JSON::toString(session,true).getNumBytesAsUTF8())>sy1::product::maxStudioSessionBytes) {error_="Studio playback payload too large";return error_;}
    const auto continuation=session.getProperty("continuePlayback",false);
    if(!continuation.isBool()){error_="Invalid Studio graph continuation";return error_;}
    const bool continuous=name=="nativeStudioLocalPlayback"&&bool(continuation);
    auto next=sy1::product::prepareStudioPlayback(engineRate(),session,&studioTrackKeys_);
    if(!next) {error_="Invalid native Studio playback payload";return error_;}
    const bool preview=name=="nativeStudioPreview";
    const bool local=name=="nativeStudioLocalPlayback"||preview;
    const bool store=name=="nativeStudioStore";
    if(store&&!session.getProperty("editableProject",{}).isObject()) {error_="Missing editable Studio project";return error_;}
    if(local) {
      sy1::rebuild::StudioTransportState transport;
      if(!sy1::product::decodeStudioTransport(session,session.getProperty("transport",{}),engineRate(),transport)||
         transport.take!=0||!next->configureLocal(transport.beat,transport.bpm,transport.playing,transport.loop,transport.first,transport.last,transport.end,transport.countInBeats,transport.metronome,transport.clickVolume)) {
        error_="Invalid native Studio local transport";return error_;
      }
      // Local transport is deliberately not resumed on DAW restore or rate change.
      session.getDynamicObject()->removeProperty("transport");
    }
    if(preview){publishStudio(std::move(next),true);error_.clear();return error_;}
    session.getDynamicObject()->removeProperty("continuePlayback");
    session.getDynamicObject()->setProperty("active",!local&&!store);
    studioSession_=std::move(session);
    if(store)next.reset();
    publishStudio(std::move(next),false,continuous);error_.clear();return error_;
  }
  if(name=="nativeStudioTransport") {
    sy1::rebuild::StudioTransportState command;
    if(!studioLocalControl_||arguments.size()>8192||
       !sy1::product::decodeStudioTransport(studioSession_,juce::JSON::parse(juce::String(arguments)),engineRate(),command)) {
      error_="Invalid or inactive native Studio local transport";return error_;
    }
    if(command.take) {
      if(command.take<=studioReceiptId_)return "Native take identifier must increase";
      if(!startControlWorkerLocked())return "Cannot start native recording worker";
      studioTakeEvents_.clear();
      studioTakeOverflow_=false;
      studioTakeConfig_=command;
      studioTakeAudio_=command.recordAudio;
      studioRequestedTake_=command.take;
      studioCaptureCompleted_.store(0,std::memory_order_relaxed);
      studioStopTake_.store(0,std::memory_order_release);
    }
    if(command.take&&command.recordAudio) {
      // WAV setup is optional. A failed disk start must retain the MIDI take.
      if (!studioLiveWav_.begin(command.take,unsigned(engineRate()))) {
        command.recordAudio=false;
      }
    }
    command.generation=studioGeneration_;command.revision=++studioTransportRevision_;
    studioTransport_.publish(command);error_.clear();return error_;
  }
  if(name=="nativeStudioStop") {studioLiveWav_.cancel();studioSession_=juce::var{};publishStudio(nullptr);error_.clear();return error_;}
  if(name=="nativeStudioDeactivate") {
    if(!sy1::product::deactivateStudioSession(studioSession_)) {error_="No editable native Studio project to deactivate";return error_;}
    studioLiveWav_.cancel();publishStudio(nullptr);error_.clear();return error_;
  }
  if(name=="nativeStudioMixer") {
    sy1::rebuild::StudioMixerState mix;
    if(arguments.size()>8192||!sy1::product::updateStudioSessionMixer(studioSession_,juce::JSON::parse(juce::String(arguments)),mix)) {
      error_="Invalid native Studio mixer payload";return error_;
    }
    mix.generation=studioGeneration_;studioMixer_.publish(mix);error_.clear();return error_;
  }
  return "Unknown native Studio command";
}

void SY1Processor::post(const std::string& name, const std::string& arguments) {
  if(name=="nativeStudioPlayback"||name=="nativeStudioLocalPlayback"||name=="nativeStudioPreview"||name=="nativeStudioStore"||
     name=="nativeStudioTransport"||name=="nativeStudioEndTake"||name=="nativeStudioAck"||name=="nativeStudioStop"||name=="nativeStudioDeactivate"||name=="nativeStudioMixer") {
    (void)postStudioCommand(name,arguments);return;
  }
  sy1::rebuild::ProductHostDiagnostics::ControlTimer timer{hostDiagnostics_};
  const std::lock_guard<std::mutex> lock(controlMutex_);
  if(!controlModel_)return;
  if (name == "noteOn" || name == "noteOff" || name == "playDrum" || name == "nativeStudioPad" ||
      name == "setPitchBend" || name == "setModWheel" || name == "setSustainPedal") {
    const auto args = juce::JSON::parse(juce::String(arguments));
    if (!args.isArray() || args.size() < 1) return;
    if (name == "setPitchBend") {
      const auto bend = double(args[0]);
      if (!std::isfinite(bend)) return;
      const auto value = static_cast<int>(std::lround(std::clamp(bend,-1.,1.) * 8191 + 8192));
      queueMidi({{0xe0, static_cast<uint8_t>(value&127), static_cast<uint8_t>(value>>7)}});
    } else if (name == "setModWheel" || name == "setSustainPedal") {
      const bool sustain = name == "setSustainPedal";
      const auto mod = double(args[0]);
      if (!sustain && !std::isfinite(mod)) return;
      queueMidi({{0xb0, static_cast<uint8_t>(sustain ? 64 : 1),
          static_cast<uint8_t>(sustain ? (bool(args[0]) ? 127 : 0) : std::lround(std::clamp(mod,0.,1.)*127))}});
    } else {
      int note = static_cast<int>(args[0]);
      if (name == "playDrum") {
        const juce::StringArray pads{"kick","snare","clap","ch","oh","tom","rim","bell"};
        constexpr int notes[]{36,38,39,42,46,45,37,56};
        const auto pad = pads.indexOf(args[0].toString());
        if (pad < 0) return;
        note = notes[pad];
      }
      if (note < 0 || note > 127) return;
      // Old WebViews serialized an omitted optional velocity as JSON null.
      // Treat only missing/null as the default; preserve explicit zero.
      if (args.size() > 1 && !args[1].isVoid() && !args[1].isInt() && !args[1].isInt64() && !args[1].isDouble()) return;
      const auto velocity = args.size() > 1 && !args[1].isVoid() ? std::clamp(double(args[1]),0.,1.) : 1.0;
      if (!std::isfinite(velocity)) return;
      if((name=="noteOn"||name=="nativeStudioPad")&&velocity>0)hostDiagnostics_.uiNotes.fetch_add(1,std::memory_order_relaxed);
      queueMidi({{static_cast<uint8_t>(name == "noteOff" ? 0x80 : 0x90), static_cast<uint8_t>(note),
          static_cast<uint8_t>(name == "noteOff" ? 0 : std::lround(velocity * 127.0))},
          false,name=="playDrum"||name=="nativeStudioPad"?sy1::rebuild::MidiOrigin::drumPad:sy1::rebuild::MidiOrigin::keyboard});
    }
    return;
  }
  if (name == "allNotesOff" || name == "releasePhysicalNotes") {
    queueMidi({{},true});
    return;
  }
  syncHostEdits();
  serviceHostCcLocked();
  const auto error = controlModel_->callEngine(name, arguments.c_str());
  if (!error.empty()) {
    error_ = juce::String(error);
    return;
  }
  publishSnapshot();
}

bool SY1Processor::applySnapshot() noexcept {
  if (!(retired_.load(std::memory_order_acquire) & dirty)) return false;
  playSlot_ = retired_.exchange(playSlot_, std::memory_order_acq_rel) & indexMask;
  const auto& patch = patches_[playSlot_];
  if (activeEpoch_ != patch.epoch) {
    const auto read = read_.load(std::memory_order_relaxed);
    if (patch.discardUiThrough - read <= eventCapacity)
      read_.store(patch.discardUiThrough,std::memory_order_release);
    sequenceRunning_ = false;
    for (unsigned i = 0; i < macros_.size(); ++i) lastScalar_[i] = macros_[i]->get();
  }
  const bool forceReload = programChange_ || activeEpoch_ != patch.epoch;
  // The old channel note-offs will no longer pass the host filter.
  if (activeMidiChannel_ != patch.midiChannel || forceReload) {
    renderer_->productPanic();
    uiOutput_.reset();
    midiResetPending_ = true;
  }
  activeMidiChannel_ = patch.midiChannel;
  const int targetProgram = sy1::rebuild::productProgramForSnapshot(activeProgram_, patch.program,
      patch.explicitPreset, forceReload, [](int program) noexcept { return sy1::rebuild::Engine::programMachine(program); });
  if (forceReload || activeProgram_ != targetProgram) {
    midiResetPending_ = true;
    uiOutput_.reset();patchCache_.reset();
    renderer_->reloadProgram(targetProgram);
    activeProgram_ = targetProgram;
    activeEpoch_ = patch.epoch;
    programChange_ = false;
  }
  renderer_->setProductTuning(patch.tuning);
  if (!patch.vectorPath.empty()) renderer_->setProductVectorPath(patch.vectorPath);
  size_t parameterIndex=0;
  for (const auto& [key, value] : patch.parameters) {
    // Host macros and direct MIDI CC74/71 can mutate targets outside patch
    // publication; keep their original restore semantics. Other identical
    // fields need no DSP setter or side effect on every UI knob movement.
    const bool externallyMutable=parameterIndex>=patch.externallyMutable.size()||patch.externallyMutable[parameterIndex];
    if (const auto* numeric = std::get_if<double>(&value)) {
      if(patchCache_.update(parameterIndex,key,*numeric,{},false,externallyMutable))renderer_->setProductNumber(key,*numeric);
    } else if (const auto* choice = std::get_if<std::string>(&value)) {
      if(patchCache_.update(parameterIndex,key,0,*choice,true,externallyMutable))renderer_->setProductChoice(key,*choice);
    }
    ++parameterIndex;
  }
  for (unsigned i = 0; i < macros_.size(); ++i) lastNormalized_[i] = patch.macros[i].seed;
  return true;
}

bool SY1Processor::collectLiveMidi(const juce::MidiBuffer& midi,int frames,size_t& uiCount,size_t& total,bool& lost,const sy1::product::Patch* ccRouting) noexcept {
  lost=panicPending_.exchange(false,std::memory_order_acq_rel);
  bool reset=lost;
  auto read=read_.load(std::memory_order_relaxed);
  if(lost){
    const auto cutoff=panicCutoff_.load(std::memory_order_acquire);
    if(cutoff-read<=eventCapacity)read=cutoff;
  }
  const auto write=write_.load(std::memory_order_acquire);
  total=0;
  for(;read!=write;++read) {
    const auto& event=uiMidi_[read%eventCapacity];
    if(event.allOff){reset=true;total=0;continue;}
    liveMidi_[total++]={0,event.bytes,event.origin};
  }
  read_.store(write,std::memory_order_release);
  uiCount=total;
  for(const auto event:midi) {
    if(event.numBytes!=3||event.samplePosition<0||event.samplePosition>=frames||
        event.data[1]>127||event.data[2]>127)continue;
    const auto type=event.data[0]&0xf0;
    if(type!=0x80&&type!=0x90&&type!=0xb0&&type!=0xe0)continue;
    if(ccRouting&&type==0xb0&&event.data[1]!=120&&event.data[1]!=123&&
       (!ccRouting->midiChannel||((event.data[0]&0xf)+1u==ccRouting->midiChannel))&&
       (ccRouting->hostCcLearn||ccRouting->hostCcRoutes[event.data[1]])) {
      enqueueHostCc({event.data[0],event.data[1],event.data[2]},ccRouting->epoch);
      continue;
    }
    if(total==liveMidi_.size()) {
      droppedEvents_.fetch_add(1,std::memory_order_relaxed);
      uiCount=total=0;
      lost=true;
      return true;
    }
    liveMidi_[total++]={event.samplePosition,{event.data[0],event.data[1],event.data[2]},sy1::rebuild::MidiOrigin::host};
  }
  return reset;
}

void SY1Processor::applyUiMidi(size_t count,bool reset) noexcept {
  if(reset){renderer_->productPanic();uiOutput_.reset();}
  for(size_t i=0;i<count;++i) {
    const auto& bytes=liveMidi_[i].midi;
    renderer_->productUiInput(bytes.data());
    const auto type=bytes[0]&0xf0;
    if(!arpRouting_||(type!=0x80&&type!=0x90))uiOutput_.event(bytes);
    constexpr uint8_t gm[]{36,38,39,42,46,45,37,56};
    if(sendingDrums_&&type==0x90&&std::find(std::begin(gm),std::end(gm),bytes[1])!=std::end(gm))
      captureDrum(renderer_->productFrame(),bytes[1],bytes[2]);
  }
}

void SY1Processor::captureDrum(uint64_t frame, uint8_t note, uint8_t velocity) noexcept {
  if (!sendingDrums_ || velocity == 0) return;
  if (!drumMidi_.hit(frame,midiGateFrames_,note,velocity))
    droppedEvents_.fetch_add(2,std::memory_order_relaxed);
}

void SY1Processor::resetArpMidi() noexcept {
  arpOutput_.reset();
  arpGates_.fill(0);
}

void SY1Processor::captureArpMidi(uint64_t frame,int note,double velocity,bool on) noexcept {
  if(!arpRouting_||note<0||note>=128)return;
  auto& gate=arpGates_[size_t(note)];
  const auto offset=frame>arpBlockStart_ ? static_cast<int>(frame-arpBlockStart_) : 0;
  if(on){
    if(gate++==0)arpOutput_.event({0x90,static_cast<uint8_t>(note),
      static_cast<uint8_t>(std::clamp(std::lround(velocity*127),1l,127l))},offset);
  }else if(gate&&--gate==0)arpOutput_.event({0x80,static_cast<uint8_t>(note),0},offset);
}

void SY1Processor::writeProductMidi(juce::MidiBuffer& midi,uint64_t start,int frames,double ppq,double tempo) noexcept {
  midi.clear();
  size_t count=0;
  bool sorted=true;
  const auto append=[&](int offset,const auto& bytes) noexcept {
    if(count&&outputMidi_[count-1].offset>offset)sorted=false;
    outputMidi_[count]={offset,count,bytes};
    ++count;
  };
  drumMidi_.drain(start,frames,append);
  uiOutput_.drainTimed(append);
  arpOutput_.drainTimed(append);
  if(!sorted)std::sort(outputMidi_.begin(),outputMidi_.begin()+count,[](const auto& a,const auto& b) noexcept {
    return a.offset<b.offset||(a.offset==b.offset&&a.order<b.order);
  });
#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
  // The host supplies one output event bus per VST3 processing call.
  if(const auto* view=sy1::rebuild::Vst3BlockScope::forOwner(this)) {
    const bool available=view->output&&view->outputEnabled;
    auto deliver=[&](const auto& bytes,int offset) noexcept {
      return available&&sy1::rebuild::writeVst3Midi(*view->output,bytes.data(),3,offset,frames,ppq,tempo,engineRate());
    };
    if(available&&frames>0)midiReleases_.retry(deliver);
    size_t accepted=0;
    for(size_t i=0;i<count;++i)
      accepted+=midiReleases_.send(outputMidi_[i].bytes,outputMidi_[i].offset,deliver);
    if(available) {
      hostDiagnostics_.accepted.fetch_add(accepted,std::memory_order_relaxed);
      hostDiagnostics_.rejected.fetch_add(count-accepted,std::memory_order_relaxed);
    }else hostDiagnostics_.unavailable.fetch_add(count,std::memory_order_relaxed);
    hostDiagnostics_.queued.fetch_add(count,std::memory_order_relaxed);
    return;
  }
#endif
  // The host wrapper consumes generated events left in the JUCE buffer.
  for(size_t i=0;i<count;++i) {
    const auto& e=outputMidi_[i];
    midi.addEvent(e.bytes.data(),3,e.offset);
  }
  hostDiagnostics_.stockMidiEvents.fetch_add(count,std::memory_order_relaxed);
}

juce::String SY1Processor::diagnosticSummary() const {
  const auto& d=hostDiagnostics_;
  auto num=[](const std::atomic<uint64_t>& n){return juce::String(static_cast<juce::int64>(n.load(std::memory_order_relaxed)));};
  return "UI notes="+num(d.uiNotes)+" | VST3 queued="+num(d.queued)+" | accepted="+num(d.accepted)+" | rejected="+num(d.rejected)+" | no bus="+num(d.unavailable)+" | audio blocks="+num(d.blocks)+" | late="+num(d.late)+" | max us="+num(d.peakUs)+" | CPU sampled="+num(d.cpuSamples)+" | CPU late="+num(d.cpuLate)+" | CPU max us="+num(d.cpuPeakUs)+" | control calls="+num(d.controlCalls)+" | control max us="+num(d.controlPeakUs)+" | min frames="+(d.blocks.load(std::memory_order_relaxed)?num(d.minFrames):juce::String("0"))+" | max frames="+num(d.maxFrames)+" | rate="+num(d.lastRate)+" | max budget permille="+num(d.peakBudgetPermille)+" | stock midi events="+num(d.stockMidiEvents)+" | host queues="+num(d.hostQueues)+" | host parameter callbacks="+num(d.hostParamCallbacks)+" | IAC dispatched="+num(keyboardRecordingDispatched_)+" | IAC send failures="+num(keyboardRecordingFailed_)+" | variant="+getName();
}

void SY1Processor::processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi)
#if defined(SY1_NATIVE_RTSAN)
    [[clang::nonblocking]]
#endif
{
  juce::ScopedNoDenormals guard;
  sy1::rebuild::ProductHostDiagnostics::AudioTimer timer{hostDiagnostics_,engineRate(),buffer.getNumSamples(),measureCallbacks_};
  if (!renderer_ || buffer.getNumChannels() != 2) {
    buffer.clear();
    midi.clear();
    return;
  }
  if(buffer.getNumSamples()<=0){midi.clear();return;}
  arpBlockStart_=renderer_->productFrame();
  if(studioRetired_.load(std::memory_order_acquire)&dirty){
    // Publish the spare slot first. The outgoing graph remains audio-owned
    // during the handoff and becomes the spare for the next exchange.
    const auto outgoing=studioPlaySlot_;
    studioPlaySlot_=studioRetired_.exchange(studioSpareSlot_,std::memory_order_acq_rel)&indexMask;
    auto* before=studioSlots_[outgoing].get();
    auto* after=studioSlots_[studioPlaySlot_].get();
    const bool continued=before&&after&&!studioPreviewSlots_[outgoing]&&
      studioContinueSlots_[studioPlaySlot_]&&after->continueLocalFrom(*before);
    if(!continued)uiOutput_.reset();
    studioSpareSlot_=outgoing;
  }
  auto* studio=studioSlots_[studioPlaySlot_].get();
  if(studioCaptureTake_&&(!studio||studioCaptureGeneration_!=studioSlotGenerations_[studioPlaySlot_])) {
    studioCapture_.invalidate(studioCaptureTake_);studioAudio_->invalidate(studioCaptureTake_);
    studioCaptureCompleted_.store(studioCaptureTake_,std::memory_order_release);
    studioCaptureTake_=0;studioCaptureMask_=0;studioCaptureActive_.store(0,std::memory_order_release);
  }
  if(!studio){studioUiCountIn_.store(0,std::memory_order_relaxed);studioUiPlaying_.store(false,std::memory_order_relaxed);studioUiPreview_.store(false,std::memory_order_release);}
  if(studioWasActive_!=bool(studio)) {
    resetArpMidi();arpRouting_=false;arpOutput_.enable(false);
    renderer_->productPanic();renderer_->stopDrumPattern();sequenceRunning_=false;
    uiOutput_.reset();
    if(sendingDrums_)drumMidi_.reset(renderer_->productFrame());
    sendingDrums_=false;studioWasActive_=bool(studio);
    for(unsigned i=0;i<macros_.size();++i)studioLastScalar_[i]=macros_[i]->get();
    // Discard input addressed to the previous graph. Keep notes already
    // sent for the new graph before its first host callback.
    const auto cutoff=studioSlotMidiCutoffs_[studioPlaySlot_];
    if(cutoff-read_.load(std::memory_order_relaxed)<=eventCapacity)
      read_.store(cutoff,std::memory_order_release);
  }
  // Read even if no Studio is active; the latest state stays in its audio-owned
  // slot until replaced. Ignore snapshots for a different graph generation.
  const auto& mixer=studioMixer_.latest();
  const auto& transport=studioTransport_.latest();
  if(studio) {
    uiOutput_.enable(uiOutputEnabled_.load(std::memory_order_acquire)&&!studioPreviewSlots_[studioPlaySlot_]);
    if(mixer.generation==studioSlotGenerations_[studioPlaySlot_])studio->applyMixer(mixer);
    double position=0,tempo=120;bool play=false;
    if(auto* head=getPlayHead()) if(auto pos=head->getPosition()) {
      if(auto b=pos->getBpm())tempo=*b;
      if(auto beat=pos->getPpqPosition()){position=*beat;play=pos->getIsPlaying();}
    }
    bpm_.store(tempo,std::memory_order_relaxed);playing_.store(play,std::memory_order_relaxed);
    const auto frames=buffer.getNumSamples();
    auto* left=buffer.getWritePointer(0);auto* right=buffer.getWritePointer(1);
    size_t uiCount=0,count=0;
    bool lost=false;
    const bool resetLive=collectLiveMidi(midi,frames,uiCount,count,lost);
    if(studioPreviewSlots_[studioPlaySlot_])uiCount=count=0;
    if(resetLive)uiOutput_.reset();
    for(size_t i=0;i<uiCount;++i)uiOutput_.event(liveMidi_[i].midi);
    sy1::rebuild::StudioMacroBlock automation(studio->focusedMacros(),studio->focusedMacroValues(),frames);
    const bool automate=!studioPreviewSlots_[studioPlaySlot_];
#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
    HostMidi studioNotes(nullptr,0);
    std::optional<sy1::rebuild::Vst3HostSource<HostMidi>> studioSource;
    if(automate)if(const auto* view=sy1::rebuild::Vst3BlockScope::forOwner(this);view&&view->lookup&&view->changes){
      studioSource.emplace(view->changes,studioNotes,[&](Steinberg::Vst::ParamID id) noexcept -> std::string_view {
        auto* p=view->lookup(view->context,id);
        for(unsigned i=0;i<macros_.size();++i)if(p==macros_[i]&&studio->focusedMacros()[i].enabled())return macroIds[i];
        return {};
      });
      automation.prepare(*studioSource,slotOf);
    }
#endif
    for(unsigned i=0;i<macros_.size();++i){
      const float value=macros_[i]->get();
      if(automate&&!automation.overflow&&!automation.queued(i)&&value!=studioLastScalar_[i])automation.scalar(i,value);
      studioLastScalar_[i]=value;
    }

    if(studio->localEnabled()) {
      if(transport.generation==studioSlotGenerations_[studioPlaySlot_]&&transport.revision!=studioTransportApplied_) {
        if(studioCaptureTake_&&studioCaptureTake_!=transport.take) {
          studioCaptureCompletedBeat_.store(studio->localBeat(),std::memory_order_relaxed);
          studioCaptureCompletedCycle_.store(studio->localCycle(),std::memory_order_relaxed);
          studioAudioCompletedFrames_.store(studioAudio_->framesFor(studioCaptureTake_),std::memory_order_relaxed);
          studioCaptureCompleted_.store(studioCaptureTake_,std::memory_order_release);
        }
        const bool punchIn=transport.take&&transport.playing&&!transport.countInBeats&&
          studio->beginTakeWhilePlaying(transport.bpm,transport.loop,transport.first,transport.last,transport.end,
                                       transport.metronome,transport.clickVolume);
        if(!punchIn)
          studio->configureLocal(transport.beat,transport.bpm,transport.playing,transport.loop,transport.first,transport.last,transport.end,transport.countInBeats,transport.metronome,transport.clickVolume);
        if(transport.take)studioCaptureStartBeat_.store(studio->localBeat(),std::memory_order_relaxed);
        studioCaptureTake_=transport.take;studioCaptureMask_=transport.armedMask;studioRecordAudio_=transport.recordAudio;studioReplace_=transport.replace;
        studioCaptureGeneration_=transport.generation;
        studioTransportApplied_=transport.revision;
        studioCaptureActive_.store(studioCaptureTake_,std::memory_order_release);
      }
      if(studioCaptureTake_&&studioStopTake_.load(std::memory_order_acquire)==studioCaptureTake_) {
        const auto beat=studio->localBeat();
        finishStudioTake(beat,studio->localCycle());
        const auto cursor=transport.loop&&beat>=transport.last?transport.first:beat;
        studio->configureLocal(cursor,transport.bpm,false,transport.loop,transport.first,transport.last,transport.end);
      }
      if(lost&&studioCaptureTake_)studioCapture_.invalidate(studioCaptureTake_);
      studio->renderLocal(left,right,frames,liveMidi_.data(),count,resetLive,
          &studioCapture_,studioCaptureGeneration_,studioCaptureTake_,studioCaptureMask_,studioRecordAudio_?studioAudio_.get():nullptr,automate?&automation:nullptr,studioReplace_);
      studioUiBeat_.store(studio->localBeat(),std::memory_order_relaxed);
      studioUiPlaying_.store(studio->localPlaying(),std::memory_order_relaxed);
      studioUiCountIn_.store(studio->localCountInBeat(),std::memory_order_relaxed);
      studioUiPreview_.store(studioPreviewSlots_[studioPlaySlot_],std::memory_order_release);
      if(studioCaptureTake_&&!studio->localPlaying()) {
        finishStudioTake(studio->localBeat(),studio->localCycle());
      }
    } else studio->render(left,right,frames,position,tempo,play,liveMidi_.data(),count,resetLive,0,false,nullptr,automate?&automation:nullptr);
    if(automate){
      const auto generation=studioSlotGenerations_[studioPlaySlot_];
      if(studioMacroPublishedGeneration_!=generation){studioMacroPublishedGeneration_=generation;studioMacroTouched_=0;}
      studioMacroTouched_|=automation.touched;
      if(automation.touched)studioMacroState_.publish({generation,studioMacroTouched_,studio->focusedMacroValues()});
    }
    if(automation.rejected||automation.overflow)droppedEvents_.fetch_add(automation.rejected+unsigned(automation.overflow),std::memory_order_relaxed);
    writeProductMidi(midi,renderer_->productFrame(),frames,position,tempo);
    scope_.push(left,right,static_cast<size_t>(frames));return;
  }
  applySnapshot();
  const auto& patch = patches_[playSlot_];
  double bpm = patch.tempo, ppq = 0;
  bool hostPlay = false;
  if (auto* head = getPlayHead()) if (auto pos = head->getPosition()) {
    if (const auto tempo = pos->getBpm(); tempo && std::isfinite(*tempo) && *tempo > 0) {
      bpm_.store(*tempo,std::memory_order_relaxed);
      if (patch.sync) bpm = *tempo;
    }
    if (const auto beat = pos->getPpqPosition(); beat && *beat >= 0 && std::isfinite(*beat)) {
      ppq = *beat;
      hostPlay = patch.sync && pos->getIsPlaying();
    }
  }
  playing_.store(hostPlay,std::memory_order_relaxed);
  renderer_->hostTempo(bpm, ppq, hostPlay);
  const bool wasSequenceRunning = sequenceRunning_;
  const bool shouldSequence = patch.drum && (patch.playing || hostPlay);
  const bool patternChanged = sequencePattern_.length != patch.pattern.length ||
      sequencePattern_.cells != patch.pattern.cells || sequenceSwing_ != patch.swing ||
      sequenceAccent_ != patch.accent;
  if (shouldSequence && (patternChanged || !sequenceRunning_ || previousHostPlay_ != hostPlay ||
      previousBpm_ != bpm || (hostPlay && std::abs(ppq-expectedPpq_) > .0001))) {
    sequenceRunning_ = renderer_->startProductPattern(patch.pattern,bpm,patch.swing,patch.accent,hostPlay?ppq:0);
    sequencePattern_ = patch.pattern;
    sequenceSwing_ = patch.swing;
    sequenceAccent_ = patch.accent;
  } else if (!shouldSequence && sequenceRunning_) {
    renderer_->stopDrumPattern();
    sequenceRunning_ = false;
  }
  const bool discontinuity = sy1::rebuild::productTransportDiscontinuity(previousHostPlay_,hostPlay,expectedPpq_,ppq);
  previousHostPlay_ = hostPlay;
  previousBpm_ = bpm;
  expectedPpq_ = ppq + buffer.getNumSamples() * bpm / (engineRate() * 60);
  const auto startFrame = renderer_->productFrame();
  const bool stopOutput = sendingDrums_ && (!patch.midiOut || !patch.drum || discontinuity || midiResetPending_ ||
      (wasSequenceRunning && !sequenceRunning_));
  sendingDrums_ = patch.drum && patch.midiOut;
  if (stopOutput) drumMidi_.reset(startFrame);
  uiOutput_.enable(patch.midiOut&&!patch.drum);
  if(discontinuity)uiOutput_.reset();
  const bool nextArpRouting=patch.midiOut&&!patch.drum&&renderer_->productArpEnabled();
  if(nextArpRouting!=arpRouting_)uiOutput_.reset();
  if(discontinuity||midiResetPending_||nextArpRouting!=arpRouting_)resetArpMidi();
  arpRouting_=nextArpRouting;
  arpOutput_.enable(arpRouting_);
  midiResetPending_ = false;
  const auto frames = buffer.getNumSamples();
  size_t uiCount=0,count=0;
  bool lost=false;
  const bool resetLive=collectLiveMidi(midi,frames,uiCount,count,lost,&patch);
  applyUiMidi(uiCount,resetLive);
  HostMidi hostNotes(liveMidi_.data()+uiCount,static_cast<unsigned>(count-uiCount),patch.midiChannel);
  auto* left = buffer.getWritePointer(0);
  auto* right = buffer.getWritePointer(1);
  bool rendered = false;
  const auto scalar = [&](unsigned i) noexcept {
    const float value = macros_[i]->get();
    if (lastScalar_[i] == value) return;
    lastScalar_[i] = value;
    lastNormalized_[i] = value;
    patch.macros[i].apply(*renderer_,value);
    changedByHost_[i].store(value,std::memory_order_relaxed);
  };
#if defined(SY1_PRODUCT_VST3_QUEUE_BRIDGE)
  if (const auto* view = sy1::rebuild::Vst3BlockScope::forOwner(this); view && view->lookup && view->changes) {
    const auto resolve = [&](Steinberg::Vst::ParamID id) noexcept -> std::string_view {
      auto* parameter = view->lookup(view->context,id);
      for (unsigned i = 0; i < macros_.size(); ++i)
        if (parameter == macros_[i] && !patch.macros[i].key.empty()) return macroIds[i];
      return {};
    };
    sy1::rebuild::Vst3HostSource<HostMidi> source(view->changes,hostNotes,resolve);
    std::array<bool,16> queued{};
    if (source.queueCount() <= queued.size())
      for (unsigned q = 0; q < source.queueCount(); ++q) queued[slotOf(source.key(q))] = true;
    for (unsigned i = 0; i < macros_.size(); ++i)
      if (queued[i]) lastScalar_[i] = macros_[i]->get();
      else scalar(i);
    hostDiagnostics_.hostQueues.fetch_add(source.queueCount(),std::memory_order_relaxed);
    const auto result = sy1::rebuild::renderVst3LinearEvents<16>(*renderer_,left,right,frames,source,
        [&](std::string_view key) noexcept { return lastNormalized_[slotOf(key)]; },
        [&](std::string_view key, double value) noexcept { lastNormalized_[slotOf(key)] = value; },
        [&](sy1::rebuild::BlockEvents& block, int offset, std::string_view key, double value) noexcept {
          const auto slot = slotOf(key);
          const auto& binding = patch.macros[slot];
          // A quantized control can receive many normalized samples which all
          // resolve to the same target. Do not split audio or reapply DSP in that case.
          if ((binding.discrete() || binding.step > 0) && binding.sameTarget(lastNormalized_[slot], value)) return true;
          return block.action(offset,[&](auto& engine) noexcept { binding.apply(engine,value); });
        }, [&](std::string_view key) noexcept { return patch.macros[slotOf(key)].discrete(); },
        [&](std::string_view key) noexcept { const auto& binding=patch.macros[slotOf(key)];
          if(binding.step>0) return -1;
          // Malformed/legacy duplicate mappings retain the original order.
          for(const auto& other:patch.macros)if(&other!=&binding&&other.key==binding.key)return -1;
          return renderer_->tickSmoothedFilterPhase(binding.key); });
    hostDiagnostics_.hostParamCallbacks.fetch_add(result.appliedParameters,std::memory_order_relaxed);
    for (unsigned i = 0; i < queued.size(); ++i)
      if (queued[i] && !result.overflow) changedByHost_[i].store(static_cast<float>(lastNormalized_[i]),std::memory_order_relaxed);
    if (result.rejected || result.overflow)
      droppedEvents_.fetch_add(result.rejected + unsigned(result.overflow),std::memory_order_relaxed);
    rendered = true;
  }
#endif
  if (!rendered) {
    for (unsigned i = 0; i < macros_.size(); ++i) scalar(i);
    sy1::rebuild::BlockEvents block(*renderer_,left,right,frames);
    for(unsigned i=0;i<hostNotes.midiCount();++i) {
      sy1::rebuild::HostMidiPoint event;
      if(hostNotes.midi(i,event))block.midi(event.offset,event.bytes,event.size);
    }
    block.finish();
  }
  writeProductMidi(midi,startFrame,frames,ppq,bpm);
  const auto level = static_cast<float>(patch.master);
  for (int i = 0; i < frames; ++i) {
    master_ += (level-master_)*masterSmoothing_;
    left[i] *= master_;
    right[i] *= master_;
  }
  scope_.push(left,right,static_cast<size_t>(frames));
}

std::vector<sy1::UiEvents::Event> SY1Processor::syncHostEdits() {
  std::vector<sy1::UiEvents::Event> edits;
  if (!controlModel_) return edits;
  for (unsigned i = 0; i < macros_.size(); ++i) {
    const auto value = changedByHost_[i].exchange(-1,std::memory_order_acq_rel);
    if (value < 0) continue;
    const auto args = "[" + std::to_string(i) + "," + std::to_string(value) + "]";
    controlModel_->callEngine("hostMacro",args.c_str());
    edits.emplace_back("hostMacro",args);
  }
  return edits;
}

void SY1Processor::enqueueHostCc(const std::array<uint8_t,3>& bytes,unsigned epoch) noexcept {
  const auto write=hostCcWrite_.load(std::memory_order_relaxed);
  if(write-hostCcRead_.load(std::memory_order_acquire)>=hostCcQueue_.size()) {
    droppedEvents_.fetch_add(1,std::memory_order_relaxed);
    return;
  }
  hostCcQueue_[write%hostCcQueue_.size()]={bytes,epoch};
  hostCcWrite_.store(write+1,std::memory_order_release);
}

bool SY1Processor::startControlWorkerLocked() {
  return studioDiskWorker_.startLocked([this]{
    return hostCcEnabled_||hostCcRead_.load(std::memory_order_relaxed)!=hostCcWrite_.load(std::memory_order_acquire)||
      studioRequestedTake_!=0||studioLiveWav_.pending();
  },[this]{
    try {
      serviceHostCcLocked();
      if(studioRequestedTake_||studioLiveWav_.pending())serviceStudioRecordingLocked();
    } catch(...) {
      if(studioRequestedTake_) {
        studioTakeOverflow_=true;
        studioStopTake_.store(studioRequestedTake_,std::memory_order_release);
      }
    }
  });
}

void SY1Processor::serviceHostCcLocked() {
  auto read=hostCcRead_.load(std::memory_order_relaxed);
  const auto write=hostCcWrite_.load(std::memory_order_acquire);
  bool changed=false;
  for(;read!=write;++read) {
    const auto& event=hostCcQueue_[read%hostCcQueue_.size()];
    if(!controlModel_||event.epoch!=patchEpoch_)continue;
    const auto& b=event.bytes;
    auto args="["+std::to_string((b[0]&15)+1)+","+std::to_string(b[1])+","+std::to_string(b[2])+"]";
    if(!controlModel_->callEngine("hostCC",args.c_str()).empty())continue;
    if(hostCcEdits_.size()<1024)hostCcEdits_.emplace_back("hostCC",std::move(args));
    changed=true;
  }
  hostCcRead_.store(read,std::memory_order_release);
  if(changed)publishSnapshot();
}

std::vector<sy1::UiEvents::Event> SY1Processor::takeOutgoing() {
  std::vector<sy1::UiEvents::Event> edits;
  std::array<double,16> feedback;
  feedback.fill(std::numeric_limits<double>::quiet_NaN());
  {
    const std::lock_guard<std::mutex> lock(controlMutex_);
    edits=syncHostEdits();
    serviceHostCcLocked();
    edits.insert(edits.end(),std::make_move_iterator(hostCcEdits_.begin()),std::make_move_iterator(hostCcEdits_.end()));
    hostCcEdits_.clear();
    for(unsigned i=0;controlModel_&&i<macros_.size();++i)
      feedback[i]=std::exchange(controlModel_->macroOut[i],std::numeric_limits<double>::quiet_NaN());
  }
  for(unsigned i=0;i<macros_.size();++i) {
    if(!std::isfinite(feedback[i]))continue;
    const auto value=static_cast<float>(feedback[i]);
    if(macros_[i]->get()!=value)macros_[i]->setValueNotifyingHost(value);
  }
  return edits;
}

juce::String SY1Processor::engineError() const {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  return error_;
}

std::string SY1Processor::currentState() {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  return currentStateLocked();
}

void SY1Processor::serviceStudioAudioLocked() {
  // Completion acquired before drain ensures all final packets are visible.
  const auto completed=studioCaptureCompleted_.load(std::memory_order_acquire);
  sy1::rebuild::StudioAudioChunk chunk;
  for(size_t i=0;i<2048&&studioAudio_->pop(chunk);++i)studioLiveWav_.append(chunk);
  studioLiveWav_.complete(completed,studioAudioCompletedFrames_.load(std::memory_order_relaxed),studioAudio_->overflowTake());
}

void SY1Processor::finishStudioTake(double beat,uint64_t cycle) noexcept {
  studioCaptureCompletedBeat_.store(beat,std::memory_order_relaxed);
  studioCaptureCompletedCycle_.store(cycle,std::memory_order_relaxed);
  studioAudioCompletedFrames_.store(studioAudio_->framesFor(studioCaptureTake_),std::memory_order_relaxed);
  studioCaptureCompleted_.store(studioCaptureTake_,std::memory_order_release);
  studioCaptureTake_=0;
  studioCaptureMask_=0;
  studioCaptureActive_.store(0,std::memory_order_release);
}

void SY1Processor::retainStudioReceipt(juce::var receipt) {
  receipt.getDynamicObject()->setProperty("take",static_cast<juce::int64>(studioRequestedTake_));
  receipt.getDynamicObject()->setProperty("recordAudio",studioTakeAudio_);
  receipt.getDynamicObject()->setProperty("audioFile",studioLiveWav_.result());
  studioReceipt_=std::move(receipt);
  studioReceiptId_=studioRequestedTake_;
  studioRequestedTake_=0;
}

void SY1Processor::serviceStudioRecordingLocked() {
  // Acquire completion before consuming the queue. The producer's final
  // packet precedes the release-store of completion.
  const auto completed=studioCaptureCompleted_.load(std::memory_order_acquire);
  sy1::rebuild::StudioCapturedMidi event;
  for(size_t count=0;count<32768&&studioCapture_.pop(event);++count) {
    if(event.take!=studioRequestedTake_||studioTakeOverflow_)continue;
    if(studioTakeEvents_.size()>=100000)studioTakeOverflow_=true;
    else studioTakeEvents_.push_back(event);
  }
  serviceStudioAudioLocked();
  if(!studioRequestedTake_||completed!=studioRequestedTake_)return;

  auto receipt=juce::var(new juce::DynamicObject());
  auto* result=receipt.getDynamicObject();
  const auto beat=studioCaptureCompletedBeat_.load(std::memory_order_relaxed);
  result->setProperty("beat",beat);
  if(studioTakeOverflow_||studioCapture_.overflowTake()==completed||!controlModel_) {
    result->setProperty("error","Native MIDI take was invalidated or exceeded capture capacity");
    retainStudioReceipt(std::move(receipt));return;
  }

  auto frame=juce::var(new juce::DynamicObject());
  frame.getDynamicObject()->setProperty("completedTake",static_cast<juce::int64>(completed));
  frame.getDynamicObject()->setProperty("completedBeat",beat);
  frame.getDynamicObject()->setProperty("completedCycle",static_cast<juce::int64>(studioCaptureCompletedCycle_.load(std::memory_order_relaxed)));
  frame.getDynamicObject()->setProperty("overflowTake",0);
  juce::Array<juce::var> events;
  events.ensureStorageAllocated(static_cast<int>(studioTakeEvents_.size()));
  for(const auto& event:studioTakeEvents_) {
    auto* e=new juce::DynamicObject();
    e->setProperty("generation",static_cast<juce::int64>(event.generation));
    e->setProperty("take",static_cast<juce::int64>(event.take));
    e->setProperty("cycle",static_cast<juce::int64>(event.cycle));
    e->setProperty("tick",event.tick);e->setProperty("track",int(event.track));
    e->setProperty("patternHit",event.patternHit);
    e->setProperty("arpGenerated",event.arpGenerated);
    e->setProperty("fromUi",event.fromUi);
    e->setProperty("origin",static_cast<int>(event.origin));
    e->setProperty("frame",static_cast<juce::int64>(event.sampleFrame));
    juce::Array<juce::var> bytes;for(auto b:event.midi)bytes.add(int(b));
    e->setProperty("midi",bytes);events.add(juce::var(e));
  }
  frame.getDynamicObject()->setProperty("events",std::move(events));
  // The existing control runtime only performs the pure, shared V12 region
  // transformation. It owns neither the audio clock nor capture or receipts.
  syncStudioMacroState();
  const auto quoted=[](const juce::var& v){return juce::JSON::toString(juce::var(juce::JSON::toString(v,true)),true).toStdString();};
  const auto call="JSON.stringify(SY1E.projectRecordedStudioTake(JSON.parse("+quoted(studioSession_)+"),"+
    juce::String(studioCaptureStartBeat_.load(std::memory_order_relaxed),17).toStdString()+",JSON.parse("+quoted(frame)+"),"+"JSON.parse("+quoted(juce::Uuid().toString())+")))";
  const auto output=juce::JSON::parse(juce::String(controlModel_->evalString(call)));
  const auto error=output.getProperty("error",{}).toString();
  auto session=output.getProperty("session",{});
  if(error.isNotEmpty())result->setProperty("error",error);
  else if(!session.isObject()||!sy1::product::validStudioEditableProject(session)||
          size_t(juce::JSON::toString(session,true).getNumBytesAsUTF8())>sy1::product::maxStudioSessionBytes) {
    result->setProperty("error","The recorded project exceeded the native session limits");
  } else {
    auto playback=sy1::product::prepareStudioPlayback(engineRate(),session);
    const auto& config=studioTakeConfig_;
    const auto cursor=config.loop&&beat>=config.last?config.first:beat;
    if(!playback||!playback->configureLocal(cursor,config.bpm,false,config.loop,config.first,config.last,config.end,
                                           0,config.metronome,config.clickVolume))
      result->setProperty("error","The recorded project could not be prepared");
    else {
      const auto changed=output.getProperty("changed",{});
      const auto doc=session.getProperty("editableProject",{});
      juce::Array<juce::var> updates;
      if(const auto* ids=changed.getArray()) {
        const auto tracks=doc.getProperty("tracks",{});
        for(const auto& id:*ids) for(const auto& track:*tracks.getArray()) {
          if(track.getProperty("id",{})!=id)continue;
          auto update=juce::var(new juce::DynamicObject());
          update.getDynamicObject()->setProperty("id",id);
          update.getDynamicObject()->setProperty("regions",track.getProperty("regions",{}));
          updates.add(std::move(update));
          break;
        }
      }
      result->setProperty("projectId",doc.getProperty("id",{}));
      result->setProperty("tracks",std::move(updates));
      studioSession_=std::move(session);
      // Commit the editable document and its stopped playback graph together.
      publishStudio(std::move(playback));
    }
  }
  retainStudioReceipt(std::move(receipt));
}

juce::var SY1Processor::studioRecordingSnapshot(bool includeReceipt) {
  std::lock_guard<std::mutex> lock(controlMutex_);
  auto result=juce::var(new juce::DynamicObject());
  auto* data=result.getDynamicObject();
  data->setProperty("requestedTake",static_cast<juce::int64>(studioRequestedTake_));
  data->setProperty("activeTake",static_cast<juce::int64>(studioCaptureActive_.load(std::memory_order_acquire)));
  data->setProperty("recordAudio",studioTakeAudio_);
  if(includeReceipt&&!studioReceipt_.isVoid())data->setProperty("receipt",studioReceipt_);
  data->setProperty("preview",studioUiPreview_.load(std::memory_order_acquire));
  data->setProperty("beat",studioUiBeat_.load(std::memory_order_relaxed));
  data->setProperty("playing",studioUiPlaying_.load(std::memory_order_relaxed));
  data->setProperty("countInBeat",int(studioUiCountIn_.load(std::memory_order_relaxed)));
  return result;
}

juce::String SY1Processor::revealStudioLiveWav(uint64_t take) {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  return studioLiveWav_.reveal(take);
}

void SY1Processor::syncStudioMacroState() {
  sy1::rebuild::StudioMacroState snapshot{};
  if(studioMacroState_.take(snapshot)&&snapshot.generation==studioGeneration_)sy1::product::updateStudioSessionMacros(studioSession_,snapshot);
}

std::string SY1Processor::currentStudioProject() {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  syncStudioMacroState();
  const auto project=studioSession_.getProperty("editableProject",{});
  return project.isObject()?juce::JSON::toString(project,true).toStdString():"null";
}

std::string SY1Processor::currentStateLocked() {
  if (!controlModel_) return pendingStorage_;
  syncHostEdits();
  serviceHostCcLocked();
  controlModel_->flushPatchSave();
  return controlModel_->dumpStorage();
}

void SY1Processor::getStateInformation(juce::MemoryBlock& dest) {
  const std::lock_guard<std::mutex> lock(controlMutex_);
  if(studioRequestedTake_&&studioCaptureCompleted_.load(std::memory_order_acquire)==studioRequestedTake_)
    serviceStudioRecordingLocked();
  auto state = juce::JSON::parse(juce::String(currentStateLocked()));
  if (!state.isObject()) state = juce::var(new juce::DynamicObject());
  syncStudioMacroState();
  sy1::product::writeStudioSession(state,studioSession_);
  juce::Array<juce::var> values;
  for (auto* macro : macros_) values.add(macro->get());
  state.getDynamicObject()->setProperty("sy1.host.macros",juce::JSON::toString(juce::var(values),true));
  juce::MemoryOutputStream out(dest,false);
  out.writeString("SY1STATE1");
  out.writeString(juce::JSON::toString(state,true));
}

void SY1Processor::setStateInformation(const void* data, int size) {
  if (!data || size < 10) return;
  juce::MemoryInputStream in(data,static_cast<size_t>(size),false);
  if (in.readString() != "SY1STATE1") return;
  const auto storage = in.readString();
  auto state = juce::JSON::parse(storage);
  if (!state.isObject()) return;
  const auto values = juce::JSON::parse(state.getProperty("sy1.host.macros","").toString());
  const std::lock_guard<std::mutex> lock(controlMutex_);
  juce::var session;
  if(!sy1::product::readStudioSession(state,session)) {error_="Invalid saved native Studio session";return;}
  std::unique_ptr<sy1::rebuild::StudioPlayback> next;
  if(session.isObject()) {
    next=sy1::product::prepareStudioPlayback(engineRate()>0?engineRate():48000.,session);
    if(!next) {error_="Invalid saved native Studio project";return;}
  }
  // Keep the native session out of the legacy control-model localStorage.
  state.getDynamicObject()->removeProperty(sy1::product::studioSessionKey);
  const auto legacyStorage=juce::JSON::toString(state,true).toStdString();
  if(engineRate()>0 && !loadControlModel(engineRate(),legacyStorage))return;
  if(studioRequestedTake_) {
    studioTakeOverflow_=true;
    studioCaptureCompleted_.store(studioRequestedTake_,std::memory_order_release);
  } else {
    // A DAW state replacement establishes a new document and receipt epoch.
    studioReceipt_=juce::var{};
    studioTakeEvents_.clear();
  }
  studioSession_=std::move(session);
  if(engineRate()>0) {
    if(!sy1::product::studioSessionActive(studioSession_))next.reset();
    publishStudio(std::move(next));
  }
  pendingStorage_=legacyStorage;
  for (int i = 0; i < values.size() && i < static_cast<int>(macros_.size()); ++i) {
    const auto& value = values[i];
    if (value.isDouble() || value.isInt()) {
      const auto numeric = static_cast<float>(value);
      if (std::isfinite(numeric)) static_cast<juce::AudioProcessorParameter*>(macros_[i])->setValue(std::clamp(numeric,0.f,1.f));
    }
  }
  editorRevision_.fetch_add(1,std::memory_order_release);
}

bool SY1Processor::hasEditor() const {
#if SY1_HEADLESS_TEST
  return false;
#else
  return true;
#endif
}
juce::AudioProcessorEditor* SY1Processor::createEditor() {
#if SY1_HEADLESS_TEST
  return nullptr;
#else
  return new SY1Editor(*this);
#endif
}
juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new SY1Processor(); }
