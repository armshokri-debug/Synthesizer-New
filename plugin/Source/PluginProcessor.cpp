#include "PluginProcessor.h"

#include <BinaryData.h>
#include <algorithm>

#if !SY1_HEADLESS_TEST
 #include "PluginEditor.h"
#endif

static std::string num(double v) {
  char b[64];
  std::snprintf(b, sizeof b, "%.10g", v);
  return b;
}

static std::string resource(const char* name) {
  int size = 0;
  if (const char* d = BinaryData::getNamedResource(name, size)) return std::string(d, static_cast<size_t>(size));
  return {};
}

SY1Processor::SY1Processor()
    : AudioProcessor(BusesProperties().withOutput("Output", juce::AudioChannelSet::stereo(), true)) {
  // 16 DAW automation parameters: map any knob to one with LEARN (click a knob, move the macro)
  for (int i = 0; i < kMacros; i++) {
    auto* p = new juce::AudioParameterFloat(juce::ParameterID{"macro" + juce::String(i + 1), 1}, "Macro " + juce::String(i + 1),
                                            juce::NormalisableRange<float>(0.0f, 1.0f), 0.0f);
    macros_[static_cast<size_t>(i)] = p;
    addParameter(p);
    feedback_[static_cast<size_t>(i)].store(-1);
    echo_[static_cast<size_t>(i)].store(-1);
  }
  startTimerHz(60);
}

SY1Processor::~SY1Processor() {
  stopTimer();
  for (int i = 0; i < kMacros; i++) macroGesture(i, false);
}

void SY1Processor::macroGesture(int slot, bool begin) {
  if (slot < 0 || slot >= kMacros) return;
  const auto i = static_cast<size_t>(slot);
  if (gesturing_[i] == begin) return;
  gesturing_[i] = begin;
  if (begin) macros_[i]->beginChangeGesture(); else macros_[i]->endChangeGesture();
}

void SY1Processor::setMacroFromUi(int slot, float value) {
  if (slot < 0 || slot >= kMacros || !std::isfinite(value)) return;
  const auto i = static_cast<size_t>(slot);
  value = std::clamp(value, 0.0f, 1.0f);
  const bool oneShot = !gesturing_[i];
  if (oneShot) macroGesture(slot, true);
  echo_[i].store(value, std::memory_order_release);
  macros_[i]->setValueNotifyingHost(value);
  if (oneShot) macroGesture(slot, false);
}

void SY1Processor::timerCallback() {
  for (int i = 0; i < kMacros; i++) {
    const float value = feedback_[static_cast<size_t>(i)].exchange(-1, std::memory_order_acq_rel);
    if (value >= 0) setMacroFromUi(i, value);
  }
}

/** Host parameters are exposed by JUCE as callback-level values, not VST3
 * sample-offset queues. Preserve each observed change at the host callback's
 * sample boundary. The legacy engine applies it at the first quantum start
 * at or after that boundary (never early). This is NOT sample-accurate ramps. */
void SY1Processor::captureHostMacros(int64_t sample) {
  MacroSnapshot snapshot;
  snapshot.sample = sample;
  for (size_t i = 0; i < kMacros; ++i) {
    const float v = macros_[i]->get();
    if (!std::isfinite(v)) continue;
    const float echo = echo_[i].load(std::memory_order_acquire);
    float& last = lastMacro_[i];
    if (!std::isfinite(last)) { last = v; continue; }
    const bool changed = std::fabs(v - last) >= 1e-6f;
    if (!changed && std::fabs(v - echo) >= 1e-6f) continue;
    // Consume a matching UI echo, including a same-value edit; do not leave
    // it armed to swallow an unrelated later host automation value.
    float expected = echo;
    if (echo >= 0) echo_[i].compare_exchange_strong(expected, -1.0f, std::memory_order_acq_rel);
    if (!changed) continue;
    last = v;
    if (std::fabs(v - echo) < 1e-6f) continue;
    snapshot.changed |= uint32_t{1} << i;
    snapshot.values[i] = v;
  }
  if (!snapshot.changed) return;
  // The queue covers more callbacks than can fit in the 128-sample horizon,
  // even at a one-sample host block. Defensive saturation retains latest
  // values without allocating or discarding unrelated slots.
  if (macroCount_ == kMacroQueueCapacity) {
    auto& tail = macroQueue_[(macroWrite_ + kMacroQueueCapacity - 1) % kMacroQueueCapacity];
    for (size_t i = 0; i < kMacros; ++i)
      if (snapshot.changed & (uint32_t{1} << i)) tail.values[i] = snapshot.values[i];
    tail.changed |= snapshot.changed;
    tail.sample = snapshot.sample;
    return;
  }
  macroQueue_[macroWrite_] = snapshot;
  macroWrite_ = (macroWrite_ + 1) % kMacroQueueCapacity;
  ++macroCount_;
}

void SY1Processor::macrosToEngine(int64_t quantumStart) {
  // Changes within one quantum are consolidated by slot: the legacy patch
  // engine cannot represent their sub-quantum trajectory.
  MacroSnapshot due;
  while (macroCount_ && macroQueue_[macroRead_].sample <= quantumStart) {
    const auto& next = macroQueue_[macroRead_];
    for (size_t i = 0; i < kMacros; ++i)
      if (next.changed & (uint32_t{1} << i)) due.values[i] = next.values[i];
    due.changed |= next.changed;
    macroRead_ = (macroRead_ + 1) % kMacroQueueCapacity;
    --macroCount_;
  }
  for (size_t i = 0; i < kMacros; ++i)
    if (due.changed & (uint32_t{1} << i))
      engine_.hostCall("hostMacro", "[" + num(i) + ", " + num(due.values[i]) + "]");
}

void SY1Processor::resetMacroTimeline() {
  macroRead_ = macroWrite_ = macroCount_ = 0;
  for (size_t i = 0; i < kMacros; ++i) {
    lastMacro_[i] = macros_[i]->get();
    echo_[i].store(-1, std::memory_order_release);
    feedback_[i].store(-1, std::memory_order_release);
  }
}

bool SY1Processor::isBusesLayoutSupported(const BusesLayout& layouts) const {
  return layouts.getMainOutputChannelSet() == juce::AudioChannelSet::stereo();
}

bool SY1Processor::startEngine(double sampleRate, const std::string& state) {
  std::string err;
  const bool ok = engine_.init(sampleRate, resource("washim_js"), resource("engine_js"), state, err);
  error_ = ok ? juce::String() : juce::String(err);
  if (ok) rate_ = sampleRate;
  return ok;
}

void SY1Processor::prepareToPlay(double sampleRate, int) {
  std::lock_guard<std::mutex> lock(lifecycle_);
  std::lock_guard<std::mutex> stateLock(pendingStateMu_);
  // The engine renders in 128-frame blocks, one block behind the DAW: every DAW event of a block is
  // known before the block renders, so each one sounds at its exact sample. The DAW is told about
  // these 128 samples and moves the recorded audio back by them.
  setLatencySamples(wa::RQ);
  hostPrepared_ = false;
  if (!std::isfinite(sampleRate) || sampleRate <= 0) return;
  // Every prepare establishes a new sample-clock epoch. Reusing a partial
  // render FIFO or sounding voices with dawPos_=0 could replay stale audio.
  if (pendingState_.empty() && engine_.ready()) engine_.saveForRestart();
  const std::string state = !pendingState_.empty() ? pendingState_ : (engine_.ready() ? engine_.state() : std::string());
  if (!startEngine(sampleRate, state)) return;
  pendingState_.clear();
  lastBpm_ = -1;
  wasPlaying_ = false;
  dawPos_ = 0;
  pending_.clear();
  outPending_.clear();
  outPending_.reserve(kOutputCapacity);
  pending_.reserve(kInputCapacity);
  outOrder_ = 0;
  inputRecoveryPending_ = false;
  outputRecoveryPending_ = true; // release any notes delivered in the previous epoch
  hostPrepared_ = true;
  resetMacroTimeline();
}

void SY1Processor::releaseResources() {
  std::lock_guard<std::mutex> lock(lifecycle_);
  if (hostPrepared_ && engine_.ready()) engine_.saveForRestart();
  hostPrepared_ = false;
  pending_.clear();
  outPending_.clear();
  inputRecoveryPending_ = false;
  outputRecoveryPending_ = true;
  uiPlaying_.store(false, std::memory_order_relaxed);
  resetMacroTimeline();
}

void SY1Processor::flushOutputNotes(juce::MidiBuffer& midi) {
  for (size_t ch = 0; ch < deliveredNotes_.size(); ++ch) {
    auto& notes = deliveredNotes_[ch];
    if (std::any_of(notes.begin(), notes.end(), [](bool down) { return down; })) {
      midi.addEvent(juce::MidiMessage::allNotesOff(static_cast<int>(ch) + 1), 0);
      notes.fill(false);
    }
  }
  outputRecoveryPending_ = false;
}

void SY1Processor::trackDeliveredMidi(const juce::MidiMessage& message) {
  const int channel = message.getChannel();
  if (channel < 1 || channel > 16) return;
  auto& notes = deliveredNotes_[static_cast<size_t>(channel - 1)];
  if (message.isAllNotesOff() || message.isAllSoundOff()) notes.fill(false);
  else if (message.isNoteOn()) notes[static_cast<size_t>(message.getNoteNumber())] = true;
  else if (message.isNoteOff()) notes[static_cast<size_t>(message.getNoteNumber())] = false;
}

void SY1Processor::handleMidi(const juce::MidiMessage& m, double at) {
  if (m.isNoteOn()) engine_.hostCall("midiNoteOn", "[" + num(m.getNoteNumber()) + ", " + num(m.getFloatVelocity()) + ", " + num(m.getChannel()) + "]", at);
  else if (m.isNoteOff()) engine_.hostCall("midiNoteOff", "[" + num(m.getNoteNumber()) + ", " + num(m.getChannel()) + "]", at);
  else if (m.isPitchWheel()) engine_.hostCall("midiPitchBend", "[" + num((m.getPitchWheelValue() - 8192) / 8192.0) + ", " + num(m.getChannel()) + "]", at);
  else if (m.isAllNotesOff() || m.isAllSoundOff()) engine_.hostCall("midiPanic", "[" + num(m.getChannel()) + "]", at);
  // every other controller (mod wheel and sustain too): MIDI Learn mappings first, then the built-ins
  else if (m.isController())
    engine_.hostCall("hostCC", "[" + num(m.getChannel()) + ", " + num(m.getControllerNumber()) + ", " + num(m.getControllerValue()) + "]", at);
}

void SY1Processor::readPlayHead() {
  host_ = {};
  auto* ph = getPlayHead();
  if (!ph) return;
  const auto pos = ph->getPosition();
  if (!pos) return;
  if (const auto bpm = pos->getBpm(); bpm && std::isfinite(*bpm) && *bpm > 0 && *bpm <= 10000) host_.bpm = *bpm;
  host_.playing = pos->getIsPlaying();
  if (const auto ppq = pos->getPpqPosition(); ppq && std::isfinite(*ppq) && std::fabs(*ppq) < 1e9) { host_.ppq = *ppq; host_.hasPpq = true; }
  host_.looping = pos->getIsLooping();
  if (const auto loop = pos->getLoopPoints(); loop && std::isfinite(loop->ppqStart) && std::isfinite(loop->ppqEnd) && std::fabs(loop->ppqStart) < 1e9 && std::fabs(loop->ppqEnd) < 1e9) { host_.loopStart = loop->ppqStart; host_.loopEnd = loop->ppqEnd; }
  else host_.looping = false;
}

/** Before the engine block that covers DAW samples [q0, q0 + 128): the DAW's tempo, Play/Stop and,
 *  while it plays, every 16th note of the song that falls in (or just after) the block. */
void SY1Processor::hostClockFor(int64_t q0) {
  if (host_.bpm > 0 && std::fabs(host_.bpm - lastBpm_) > 1e-6) {
    lastBpm_ = host_.bpm;
    engine_.hostCall("setHostTempo", "[" + num(host_.bpm) + "]");
    uiBpm_.store(host_.bpm, std::memory_order_relaxed);
  }
  const bool playing = host_.playing && host_.hasPpq && host_.bpm > 0;
  if (playing != wasPlaying_) {
    wasPlaying_ = playing;
    engine_.hostCall("hostTransport", playing ? "[true]" : "[false]");
    uiPlaying_.store(playing, std::memory_order_relaxed);
    nextAllowed_ = std::numeric_limits<int64_t>::min();
  }
  if (!playing) { engine_.setHostClock(false, 0, host_.bpm); return; }
  const double sr = rate_, bps = host_.bpm / 60.0;
  const double ppqQ = host_.ppq + static_cast<double>(q0 - dawPos_) / sr * bps;  // beats at the block start
  engine_.setHostClock(true, ppqQ, host_.bpm);
  // 16ths from the block start to 30 ms past its end (flams sound just before their step);
  // in a DAW loop the steps after the loop end come from the loop start
  const double look = (wa::RQ / sr + 0.03) * bps;
  const int64_t stepSamples = static_cast<int64_t>(sr * 60.0 / host_.bpm / 4);
  auto segment = [&](double b0, double b1, double secOffset) {
    for (int64_t k = static_cast<int64_t>(std::ceil(b0 * 4 - 1e-9)); k / 4.0 < b1; k++) {
      if (k < 0) continue;  // count-in / pre-roll: nothing before the song start
      const double dt = (k / 4.0 - b0) / bps + secOffset;
      const int64_t t = q0 + static_cast<int64_t>(std::llround(dt * sr));
      if (t < nextAllowed_) continue;  // already played (blocks look ahead into each other)
      nextAllowed_ = t + stepSamples / 2;
      engine_.hostCall("hostStep", "[" + num(static_cast<double>(k)) + ", " + num(dt) + "]");
    }
  };
  const double end = ppqQ + look;
  if (host_.looping && host_.loopEnd > host_.loopStart && ppqQ < host_.loopEnd && end > host_.loopEnd) {
    segment(ppqQ, host_.loopEnd, 0);
    segment(host_.loopStart, host_.loopStart + (end - host_.loopEnd), (host_.loopEnd - ppqQ) / bps);
  } else {
    segment(ppqQ, end, 0);
  }
}

void SY1Processor::processBlock(juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi) {
  juce::ScopedNoDenormals noDenormals;
  std::unique_lock<std::mutex> lock(lifecycle_, std::try_to_lock);
  if (!lock.owns_lock()) { buffer.clear(); midi.clear(); return; }
  const int n = buffer.getNumSamples();
  if (!hostPrepared_ || !engine_.ready() || buffer.getNumChannels() < 2) { buffer.clear(); midi.clear(); return; }
  if (n <= 0) return;
  readPlayHead();
  captureHostMacros(dawPos_);
  for (const auto meta : midi) {
    // The existing engine bridge supports only these three-byte channel messages.
    // Skip unsupported messages before constructing MidiMessage (SysEx may allocate).
    if (meta.numBytes != 3 || meta.samplePosition < 0 || meta.samplePosition >= n) continue;
    const auto kind = meta.data[0] & 0xf0;
    if (kind != 0x80 && kind != 0x90 && kind != 0xb0 && kind != 0xe0) continue;
    if (pending_.size() >= kInputCapacity) {
      // Losing an arbitrary note-off can leave a voice or sustain latched.
      // Abandon the overloaded batch and recover at the next engine boundary.
      pending_.clear();
      inputRecoveryPending_ = true;
      break;
    }
    pending_.push_back({dawPos_ + meta.samplePosition, meta.getMessage()});
  }
  float* L = buffer.getWritePointer(0);
  float* R = buffer.getWritePointer(1);
  double outBase = 0, outT0 = 0;
  bool rendered = false;
  engine_.process(L, R, n, [&](int i) {
    // this engine block covers DAW samples [q0, q0 + 128) and is heard 128 samples later
    const int64_t q0 = dawPos_ + i - wa::RQ;
    // its audio starts at buffer position i: engine time t sounds at output sample dawPos_ + i + (t - T0) * sr
    outBase = static_cast<double>(dawPos_ + i);
    outT0 = engine_.time();
    rendered = true;
    hostClockFor(q0);
    macrosToEngine(q0);
    if (inputRecoveryPending_) {
      engine_.hostCall("allNotesOff", "[]");
      inputRecoveryPending_ = false;
    }
    size_t k = 0;
    for (; k < pending_.size() && pending_[k].t < q0 + wa::RQ; k++)
      handleMidi(pending_[k].m, std::max<int64_t>(0, pending_[k].t - q0) / rate_);
    if (k) pending_.erase(pending_.begin(), pending_.begin() + static_cast<long>(k));
  });
  for (size_t i = 0; i < kMacros; i++) {
    double& value = engine_.js()->macroOut[i];
    if (std::isfinite(value)) {
      feedback_[i].store(static_cast<float>(value), std::memory_order_release);
      value = std::numeric_limits<double>::quiet_NaN();
    }
  }
  // MIDI out (drum hits as GM notes): each event goes where its sound is in the output, so a MIDI
  // track recording SY-1 lines up with SY-1's audio
  midi.clear();
  if (outputRecoveryPending_) flushOutputNotes(midi);
  bool outputOverflow = rendered && engine_.takeMidiOutOverflow();
  if (rendered)
    engine_.takeMidiOut([&](uint8_t b0, uint8_t b1, uint8_t b2, double t) {
      if (outputOverflow) return;
      if (b0 == 0xb9 && b1 == 123) {
        outPending_.erase(std::remove_if(outPending_.begin(), outPending_.end(), [](const Pending& p) { return p.m.isNoteOn(); }), outPending_.end());
      }
      if (outPending_.size() >= kOutputCapacity || !std::isfinite(t)) { outputOverflow = true; return; }
      // (an event already in the past goes at the start of this buffer)
      const double at = std::max(static_cast<double>(dawPos_), outBase + (t - outT0) * rate_);
      if (at >= static_cast<double>(std::numeric_limits<int64_t>::max())) { outputOverflow = true; return; }
      outPending_.push_back({static_cast<int64_t>(std::llround(at)), juce::MidiMessage(b0, b1, b2), outOrder_++});
    });
  if (outputOverflow) {
    outPending_.clear();
    flushOutputNotes(midi);
  }
  if (!outPending_.empty()) {
    // Explicit insertion order retains the previous stable ordering of simultaneous MIDI events.
    // Unlike stable_sort, the usual introsort implementation needs no temporary heap buffer.
    std::sort(outPending_.begin(), outPending_.end(), [](const Pending& a, const Pending& b) {
      return a.t < b.t || (a.t == b.t && a.order < b.order);
    });
    size_t k = 0;
    for (; k < outPending_.size() && outPending_[k].t < dawPos_ + n; k++) {
      midi.addEvent(outPending_[k].m, static_cast<int>(std::clamp<int64_t>(outPending_[k].t - dawPos_, 0, n - 1)));
      trackDeliveredMidi(outPending_[k].m);
    }
    if (k) outPending_.erase(outPending_.begin(), outPending_.begin() + static_cast<long>(k));
  }
  dawPos_ += n;
}

std::string SY1Processor::currentState() {
  {
    std::lock_guard<std::mutex> lock(pendingStateMu_);
    if (!pendingState_.empty()) return pendingState_;
  }
  // the newest state: the audio thread saves it at its next block (if audio is running)
  return engine_.freshState(150);
}

void SY1Processor::getStateInformation(juce::MemoryBlock& destData) {
  auto state = juce::JSON::parse(juce::String(currentState()));
  if (!state.isObject()) state = juce::var(new juce::DynamicObject());
  juce::Array<juce::var> values;
  for (auto* macro : macros_) values.add(macro->get());
  state.getDynamicObject()->setProperty("sy1.host.macros", juce::JSON::toString(juce::var(values), true));
  const std::string s = juce::JSON::toString(state, true).toStdString();
  juce::MemoryOutputStream out(destData, false);
  out.writeString("SY1STATE1");
  out.writeString(juce::String::fromUTF8(s.c_str(), static_cast<int>(s.size())));
}

void SY1Processor::setStateInformation(const void* data, int sizeInBytes) {
  if (!data || sizeInBytes < 10) return;
  juce::MemoryInputStream in(data, static_cast<size_t>(sizeInBytes), false);
  if (in.readString() != "SY1STATE1") return;
  const std::string s = in.readString().toStdString();
  const auto state = juce::JSON::parse(juce::String(s));
  if (!state.isObject()) return;
  const auto values = juce::JSON::parse(state.getProperty("sy1.host.macros", "").toString());
  std::lock_guard<std::mutex> lock(lifecycle_);
  // Validate/construct the replacement first. Failed recall must not mutate
  // macro values or clear the previous working engine and its pending events.
  const bool replaceLive = hostPrepared_ && rate_ > 0;
  if (replaceLive && !startEngine(rate_, s)) return;
  for (size_t i = 0; i < kMacros; i++) {
    if (values.isArray() && values.size() == kMacros && (values[static_cast<int>(i)].isDouble() || values[static_cast<int>(i)].isInt())) {
      const float value = static_cast<float>(values[static_cast<int>(i)]);
      if (std::isfinite(value)) static_cast<juce::AudioProcessorParameter*>(macros_[i])->setValue(std::clamp(value, 0.0f, 1.0f));
    }
  }
  resetMacroTimeline();
  if (replaceLive) {
    pending_.clear();
    outPending_.clear();
    outOrder_ = 0;
    inputRecoveryPending_ = false;
    outputRecoveryPending_ = true;
    // the new engine has not heard the DAW's tempo or Play state yet: send them again at the next block
    lastBpm_ = -1;
    wasPlaying_ = false;
    uiPlaying_.store(false, std::memory_order_relaxed);
    // the window is rebuilt on the message thread (hosts may load a state from any thread)
    std::weak_ptr<int> alive = alive_;
    juce::MessageManager::callAsync([this, alive] {
      if (alive.expired()) return;
     #if !SY1_HEADLESS_TEST
      if (auto* ed = dynamic_cast<SY1Editor*>(getActiveEditor())) ed->reloadUi();
     #endif
    });
  } else {
    std::lock_guard<std::mutex> stateLock(pendingStateMu_);
    pendingState_ = s;
  }
}

juce::AudioProcessorEditor* SY1Processor::createEditor() {
 #if SY1_HEADLESS_TEST
  return nullptr;
 #else
  return new SY1Editor(*this);
 #endif
}

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new SY1Processor(); }
