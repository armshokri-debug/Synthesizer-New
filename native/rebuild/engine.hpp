#pragma once

#include "../dsp/analog.hpp"
#include "../dsp/hq.hpp"
#include "../dsp/fx.hpp"
#include "../dsp/fm.hpp"
#include "../dsp/strings.hpp"
#include "../dsp/vector.hpp"
#include "factory_presets.hpp"
#include "factory_patch_texts.hpp"
#include "arpeggiator.hpp"
#include "drum_analog.hpp"
#include "drum_styles.hpp"
#include "drum_sequencer.hpp"
#include "drum_glue.hpp"
#include "live_numeric.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <string>
#include <string_view>
#include <map>

namespace sy1::rebuild {

enum class Instrument { Tehran, Tabriz, Kashan, Shiraz, Nishapur };

template <class Voice>
class CompiledVoice : public Voice {
 public:
  explicit CompiledVoice(wa::Context* clock) : Voice(clock) {}
  void setParam(const std::string& key, double value) { Voice::param(key, value); }
  void setParam(const std::string& key, const std::string& value) { Voice::param(key, value); }
  void noteOn(int id, int note, double cents, double vel, int, double from, double glide) {
    Voice::nativeNoteOn(id, note, cents, vel, from, glide);
  }
  void noteOff(int id, int, bool fast) { Voice::nativeNoteOff(id, fast); }
  void glideTo(int id, int note, double cents, double glide) { Voice::nativeGlideTo(id, note, cents, glide); }
  void allOff() { send(allOff_, 0, 0, 0, 0, 0, 0, 0); }
  void setBend(double value) { send(bend_, 0, 0, 0, 0, 0, 0, value); }
  void setMod(double value) { send(mod_, 0, 0, 0, 0, 0, 0, value); }

 private:
  void send(const std::string& type, int id, int note, double cents, double velocity,
            double from, double glide, double value) {
    Voice::message(type, id, note, cents, velocity, this->ctx->currentTime(), from, glide, value);
  }
  const std::string allOff_ = "alloff", bend_ = "bend", mod_ = "mod";
};

class Engine {
 public:
  explicit Engine(double rate) : clock_{rate}, tehran_(rate), tabriz_(rate), kashan_(&clock_), shiraz_(&clock_), nishapur_(&clock_), effects_(rate), arp_(rate), drums_(rate), drumSeq_(rate), drumGlue_(rate) {
    for (std::size_t i = 0; i < keys_.size(); ++i) keys_[i] = patchKeys[i];
    // Generated unique strings preserve the complete factory vocabulary without
    // repeatedly walking all preset entries during worklet construction.
    for (const auto* value : factoryPatchTexts) texts_.try_emplace(value, value);
    selectProgram(0);
  }

  void render(float* left, float* right, int frames) noexcept
#if defined(SY1_NATIVE_RTSAN)
      [[clang::nonblocking]]
#endif
  {
    if (frames <= 0) return;
    if (drumMode_) {
      constexpr int capacity = 256;
      std::array<float,capacity> sendL{},sendR{},dryL{},dryR{};
      for(int start=0;start<frames;){
        drumSeq_.tick(clock_.frame,[&](unsigned pad,double vel){
          if (drumFilter_ && !drumFilter_(drumFilterContext_,clock_.frame,pad)) return;
          if (drums_.trigger(static_cast<AnalogDrums::Pad>(pad),vel) && drumObserver_)
            drumObserver_(drumContext_,clock_.frame,pad,vel);
        });
        const int n=static_cast<int>(drumSeq_.next(clock_.frame+std::min(capacity,frames-start))-clock_.frame);
        if(n<=0)break;
        renderSynthSpan(left+start,right+start,n);
        std::fill_n(sendL.data(),n,0.f);std::fill_n(sendR.data(),n,0.f);
        std::fill_n(dryL.data(),n,0.f);std::fill_n(dryR.data(),n,0.f);
        drums_.render(dryL.data(),dryR.data(),sendL.data(),sendR.data(),n);
        drumGlue_.process(dryL.data(),dryR.data(),n);
        for(int i=0;i<n;++i){left[start+i]+=dryL[i];right[start+i]+=dryR[i];}
        effects_.process(left+start,right+start,n,sendL.data(),sendR.data());
        start+=n;
      }
      return;
    }
    if (arp_.enabled()) {
      int done = 0;
      while (done < frames) {
        arp_.tick(clock_.frame,
                  [&](int note, double velocity) { return startNote(note, velocity); },
                  [&](int id) { active([&](auto& synth) { synth.noteOff(id, 0, false); }); });
        const auto stop = arp_.nextEvent(clock_.frame, clock_.frame + frames - done);
        const auto n = static_cast<int>(stop - clock_.frame);
        if (n <= 0) break; // defensive; tick must always advance or remove due events
        renderSpan(left + done, right + done, n);
        done += n;
      }
      if (done < frames) renderSpan(left + done, right + done, frames - done);
    } else renderSpan(left, right, frames);
  }

  void enableStudioFxEco() noexcept {effects_.enableStudioEco();}
  // Retiring voice output fades at the effect input, while the existing delay
  // and reverb keep their history. No timeline or arpeggiator events enter.
  void renderRetiring(float* left,float* right,int frames,int fadeAt,int fadeLength) noexcept {
    const int dry=std::min(frames,std::max(0,fadeLength-fadeAt));
    std::array<float,256> sendL{},sendR{},drumL{},drumR{};
    if(dry){
      renderSynthSpan(left,right,dry);
      if(drumMode_){
        drums_.render(drumL.data(),drumR.data(),sendL.data(),sendR.data(),dry);
        drumGlue_.process(drumL.data(),drumR.data(),dry);
      }
      for(int i=0;i<dry;++i){
        const auto gain=float(fadeLength-fadeAt-i)/float(fadeLength);
        left[i]=(left[i]+drumL[i])*gain;right[i]=(right[i]+drumR[i])*gain;
        sendL[i]*=gain;sendR[i]*=gain;
      }
    }
    std::fill_n(left+dry,frames-dry,0.f);std::fill_n(right+dry,frames-dry,0.f);
    if(drumMode_)effects_.process(left,right,frames,sendL.data(),sendR.data());
    else effects_.process(left,right,frames);
  }
  void hostTempo(double bpm, double ppq, bool playing) noexcept {
    arp_.tempo(bpm); arp_.hostPosition(ppq, playing, clock_.frame);
  }

 private:
  void renderSpan(float* left, float* right, int frames) noexcept {
    renderSynthSpan(left,right,frames);
    effects_.process(left,right,frames);
  }
  void renderSynthSpan(float* left, float* right, int frames) noexcept {
    std::fill_n(left, frames, 0.0f);
    std::fill_n(right, frames, 0.0f);
    // Isolate each instrument's final filter stage from other voices and tails.
    constexpr int capacity = 256;
    std::array<float, capacity> workL, workR;
    for (int start = 0; start < frames;) {
      const auto count = std::min(capacity, frames - start);
      auto mix = [&](auto& synth, Instrument id) {
        if (!used_[static_cast<unsigned>(id)]) return;
        std::fill_n(workL.data(), count, 0.0f);
        std::fill_n(workR.data(), count, 0.0f);
        synth.renderContinuous(workL.data(), workR.data(), count);
        for (int i = 0; i < count; ++i) {
          left[start + i] += workL[i];
          right[start + i] += workR[i];
        }
      };
      mix(tehran_, Instrument::Tehran);
      mix(tabriz_, Instrument::Tabriz);
      mix(kashan_, Instrument::Kashan);
      mix(shiraz_, Instrument::Shiraz);
      mix(nishapur_, Instrument::Nishapur);
      clock_.frame += count;
      start += count;
    }
  }

 public:
  // Explicit separate development drum program, preserving all existing indices.
  static constexpr int analogDrumProgram = programCount;
  static constexpr int persianDrumProgram = programCount+1;
  static constexpr int drumModelCount = 9;
  static constexpr int firstDrumStyleProgram = programCount+drumModelCount;
  static constexpr int developmentProgramCount = firstDrumStyleProgram+drumStyleCount;
  static constexpr int developmentMachineCount = machineCount+drumModelCount;
  static unsigned programMachine(int i) noexcept {return i>=firstDrumStyleProgram?machineCount+drumStyles[i-firstDrumStyleProgram].machine:i>=programCount?machineCount+i-programCount:factoryPrograms[i].machine;}
  void selectDrums(AnalogDrums::Model model) noexcept {
    const auto j=static_cast<unsigned>(model);if(j>=drumModelCount)return;
    const int target=programCount+static_cast<int>(model);
    if(drumMode_&&program_==target)return;
    arpOwners_.fill(0);
    arp_.clear([&](int id){active([&](auto& synth){synth.noteOff(id,0,true);});});
    active([](auto& synth){synth.allOff();});
    for(auto& channel:channels_)channel={};
    stopDrumPattern();drumGlue_.reset();drumGlue_.set(.35);drums_.clear();drums_.setModel(model);drumMode_=true;program_=target;
    // Development default kits from the reference machines; style-specific patches still pending.
    constexpr double pan[][8]={{0,0,-.1,.15,.2,-.2,.25,-.3},{0,0,-.25,.4,-.35,0,.15,.3},{0,0,0,-.3,.35,.25,0,.45},{0,0,0,0,0,0,0,0}};
    constexpr double level[][8]={{.9,.7,.65,.45,.4,.6,.5,.4},{.85,.7,.7,.35,.5,.85,.55,.4},{.9,.7,.55,.4,.4,.7,.55,.35},{.9,.6,.55,.4,.35,.6,.45,.45},{.95,.62,.6,.36,.34,.6,.5,.3},{.92,.62,.58,.4,.36,.6,.5,.42},{.95,.58,.55,.36,.32,.6,.4,.3},{.95,.6,.5,.4,.34,.6,.45,.4},{.95,.62,.55,.4,.34,.62,.5,.4}};
    constexpr double tone[][8]={{.5,.5,.5,.5,.5,.5,.5,.5},{.4,.5,.5,.5,.5,.5,.5,.5},{.4,.55,.5,.5,.4,.4,.4,.5},{.3,.5,.4,.5,.4,.3,.6,.3},{.55,.55,.5,.5,.5,.4,.5,.5},{.5,.5,.5,.5,.5,.4,.5,.5},{.5,.5,.5,.5,.5,.4,.5,.5},{.4,.5,.5,.5,.5,.5,.5,.5},{.5,.5,.5,.5,.5,.5,.5,.5}};
    constexpr double send[][8]={{.1,1,1,.4,1,1,1,1},{.25,1,1,1,1,.6,1,1},{.15,1,1,.5,.8,.8,1,.7},{1,1,1,1,1,1,1,1}};
    const auto k=j<4?j:0;
    for(unsigned i=0;i<AnalogDrums::Count;++i){AnalogDrums::Patch p{};p.level=level[j][i];p.tone=tone[j][i];p.pan=pan[k][i];p.send=send[k][i];drums_.setPatch(static_cast<AnalogDrums::Pad>(i),p);}
    constexpr double reverbSize[]={1.2,1.6,1.4,2.4,1.2,1.2,1.2,1.2,1.6};
    constexpr double reverbMix[]={.1,.16,.18,.28,.12,.1,.1,.14,.16};
    constexpr double volumes[]={.8,.82,1,.82,.8,1,1,1,1};
    effects_.setParam("drive",j==1?.05:j==2||j==3?0:.1);effects_.setParam("eqLow",j==3?1:0);effects_.setParam("eqMid",0);effects_.setParam("eqHigh",0);
    effects_.setParam("delayMix",j==3?.18:0);effects_.setParam("delayTime",j==3?.375:.32);effects_.setParam("delayFb",.35);
    effects_.setParam("revSize",reverbSize[j]);effects_.setParam("revMix",reverbMix[j]);effects_.setParam("chorusMix",0);effects_.setParam("volume",volumes[j]);
    controlTargets_[2]=volumes[j];
  }
  const std::array<std::string,13> drumFxKeys_{{"drive","eqLow","eqMid","eqHigh","delayTime","delayFb","delayMix","revSize","revMix","chorusMix","chorusRate","chorusDepth","volume"}};
  AnalogDrums& developmentDrums() noexcept {return drums_;}
  // Apply between render spans. Instrument changes release the outgoing notes.
  void select(Instrument next) noexcept {
    if(drumMode_){stopDrumPattern();drums_.clear();drumMode_=false;program_=-1;}
    if (next == instrument_) return;
    arpOwners_.fill(0);
    arp_.defaults();
    active([](auto& synth) { synth.allOff(); });
    for (auto& channel : channels_) channel = {};
    instrument_ = next;
  }

  void reloadProgram(int index) noexcept {
    resetMono();
    if (index == program_) {
      if (!drumMode_) {
        active([](auto& synth) { synth.allOff(); });
        for (auto& channel : channels_) channel = {};
      }
      program_ = -1;
    }
    selectProgram(index);
  }

  void selectProgram(int index) noexcept {
    if(index>=firstDrumStyleProgram&&index<developmentProgramCount){
      if(program_==index&&drumMode_)return;
      const auto& style=drumStyles[index-firstDrumStyleProgram];
      selectDrums(static_cast<AnalogDrums::Model>(style.machine));
      stopDrumPattern();drumGlue_.reset();drumGlue_.set(style.glue);drums_.clear();
      for(unsigned i=0;i<AnalogDrums::Count;++i){
        const auto& p=style.pads[i]; const auto pad=static_cast<AnalogDrums::Pad>(i);
        drums_.setPatch(pad,{p.tune,p.decay,p.tone,p.level,p.pan,p.color,p.drive,p.send});
        drums_.setPadModel(pad,static_cast<AnalogDrums::Model>(p.model));
      }
      for(unsigned i=0;i<drumFxKeys_.size();++i)effects_.setParam(drumFxKeys_[i],style.fx[i]);
      controlTargets_[2]=style.fx[12];
      program_=index;return;
    }
    if(index>=programCount&&index<firstDrumStyleProgram){selectDrums(static_cast<AnalogDrums::Model>(index-programCount));return;}
    if (index == program_ || index < 0 || index >= programCount) return;
    const auto& program = factoryPrograms[index];
    static constexpr Instrument engines[] = {
        Instrument::Tehran, Instrument::Tabriz, Instrument::Kashan,
        Instrument::Shiraz, Instrument::Nishapur, Instrument::Tehran,
        Instrument::Tehran, Instrument::Tehran, Instrument::Tehran,
        Instrument::Tehran, Instrument::Tehran};
    if (program_ >= 0 && instrument_ == engines[program.machine]) {
      active([](auto& synth) { synth.allOff(); });
      for (auto& channel : channels_) channel = {};
    }
    select(engines[program.machine]);
    arpOwners_.fill(0);
    arp_.defaults();
    for (auto i = program.start; i < program.start + program.count; ++i) {
      const auto& entry = patchValues[i];
      const auto& key = keys_[entry.key];
      if (entry.text) {
        const auto& value = texts_.find(entry.text)->second;
        arp_.set(key, std::string_view(value));
        active([&](auto& synth) { synth.setParam(key, value); });
      } else {
        if (key=="cutoff") controlTargets_[0]=entry.number;
        if (key=="res") controlTargets_[1]=entry.number;
        if (key=="volume") controlTargets_[2]=entry.number;
        if (!arp_.set(key, entry.number) && !effects_.setParam(key, entry.number))
          active([&](auto& synth) { synth.setParam(key, entry.number); });
      }
    }
    cents_ = program.cents;
    program_ = index;
  }

  using DrumObserver = void (*)(void*, uint64_t, unsigned, double) noexcept;
  void observeProductDrums(void* context, DrumObserver observer) noexcept {
    drumContext_ = context;
    drumObserver_ = observer;
  }
  using DrumFilter = bool (*)(void*, uint64_t, unsigned) noexcept;
  void filterProductDrums(void* context, DrumFilter filter) noexcept {
    drumFilterContext_=context;drumFilter_=filter;
  }
  uint64_t productFrame() const noexcept { return clock_.frame; }
  // Only these two controls in the HQ/Analog kernels are proven to read
  // their targets exclusively at the existing 128-frame control tick.
  int tickSmoothedFilterPhase(std::string_view key) const noexcept {
    if (drumMode_ || !used_[static_cast<unsigned>(instrument_)] ||
        (key != "cutoff" && key != "res")) return -1;
    if (instrument_ == Instrument::Tehran) return tehran_.controlPhase();
    if (instrument_ == Instrument::Tabriz) return tabriz_.controlPhase();
    return -1;
  }
  unsigned studioMacroMask() const noexcept {return drumMode_?32u:1u<<static_cast<unsigned>(instrument_);}
  bool productArpEnabled() const noexcept { return !drumMode_&&arp_.enabled(); }
  void observeProductArp(void* context,Arpeggiator::Observer observer) noexcept {arp_.observe(context,observer);}
  // V12 regions contain sounding notes, not the keys that generated them.
  // Keep live ARP enabled, but do not feed the arrangement back into it.
  void studioTimelineMidi(const uint8_t* bytes) noexcept {
    if(productArpEnabled()&&bytes[1]<128&&bytes[2]<128){
      const auto type=bytes[0]&0xf0;
      if(type==0x90||type==0x80){
        auto& note=channels_[0].keys[bytes[1]];
        release(note);
        if(type==0x90&&bytes[2])note={startNote(bytes[1],bytes[2]/127.),true};
        return;
      }
    }
    midi(bytes,3);
  }

  void setProductVectorPath(const std::vector<double>& coordinates) noexcept {
    nishapur_.path(coordinates);
  }

  void setProductTuning(const std::array<double, 128>& cents) noexcept {
    // Snapshot publication also happens for unrelated knob edits. Do not
    // disturb a running voice or its intentional glide unless its tuning changes.
    std::array<bool,128> changed{};
    bool any = false;
    for (size_t i = 0; i < cents.size(); ++i) {
      changed[i] = cents[i] != centsFor(static_cast<int>(i));
      any |= changed[i];
    }
    productTuning_ = cents;
    useProductTuning_ = true;
    if (!any || drumMode_) return;
    auto retune = [&](int id, int note) noexcept {
      if (id && changed[static_cast<size_t>(note)])
        active([&](auto& synth) { synth.glideTo(id, note, cents[note], .005); });
    };
    for (const auto& channel : channels_)
      for (size_t note = 0; note < channel.keys.size(); ++note)
        retune(channel.keys[note].id, static_cast<int>(note));
    if (monoVoice_ && monoCount_) {
      const int note = static_cast<int>(monoNotes_[monoCount_-1].note);
      retune(monoVoice_, note);
      monoFrom_ = 440 * std::pow(2.0, (note - 69) / 12.0 + cents[note] / 1200.0);
    } else monoFrom_ = 0;
    arp_.visitActiveVoices(retune);
  }

  void setProductChoice(const std::string& key, const std::string& value) noexcept {
    if (key == "polyMode") {
      const bool mono = value == "mono";
      if (mono != productMono_) productPanic();
      productMono_ = mono;
    } else if (key == "legato") productLegato_ = value == "on";
    else if (key == "hold") {
      const bool hold = value == "on";
      if (productHold_ && !hold) releaseLatched();
      productHold_ = hold;
    }
    if (drumMode_) {
      constexpr std::string_view pads[] = {"kick","snare","clap","ch","oh","tom","rim","bell"};
      constexpr std::string_view models[] = {"analog","persian","acoustic","minimal","tr909","tr707","tr606","cr78","lm80"};
      for (unsigned pad = 0; pad < std::size(pads); ++pad) {
        if (key.size() != pads[pad].size() + 5 || key.compare(0, pads[pad].size(), pads[pad]) != 0 ||
            key.compare(pads[pad].size(), 5, "Model") != 0) continue;
        for (unsigned model = 0; model < std::size(models); ++model)
          if (value == models[model])
            drums_.setPadModel(static_cast<AnalogDrums::Pad>(pad), static_cast<AnalogDrums::Model>(model));
      }
    } else if (!arp_.set(key, std::string_view(value))) {
      active([&](auto& synth) { synth.setParam(key, value); });
    }
  }

  void setProductNumber(const std::string& key, double value) noexcept {
    if (key == "glide" && std::isfinite(value)) productGlide_ = std::clamp(value,0.0,1.0);
    if (setLiveParameter(key, value) || !std::isfinite(value) || drumMode_) return;
    active([&](auto& synth) { synth.setParam(key, value); });
  }

  bool startProductPattern(const DrumPattern& pattern, double bpm, double swing,
                           double accent, double ppq) noexcept {
    return drumMode_ && drumSeq_.start(pattern, bpm, swing, accent, clock_.frame, 1, ppq);
  }

  // Only the Web transport calls this at a musical loop/start boundary.
  // Retain ARP input ownership, but never carry a generated gate into the
  // next pass. Existing effects decay naturally.
  void studioArpBoundary(double bpm,double ppq) noexcept {
    if(!productArpEnabled()){productPanic();return;}
    resetMono();
    arp_.tempo(bpm);
    arp_.restartAt(ppq,clock_.frame,[&](int id){active([&](auto& synth){synth.noteOff(id,0,true);});});
    active([](auto& synth){synth.allOff();});
    for(auto& channel:channels_)channel={};
  }
  void productPanic() noexcept {
    resetMono();
    arpOwners_.fill(0);
    arp_.clear([&](int id) { active([&](auto& synth) { synth.noteOff(id, 0, true); }); },clock_.frame);
    active([](auto& synth) { synth.allOff(); });
    for (auto& channel : channels_) channel = {};
    if (drumMode_) drums_.clear();
  }

  // Explicit opt-in; selecting a style never starts a second MIDI source.
  bool startDrumPattern(unsigned slot,double bpm=0,uint32_t seed=1) noexcept {
    if(!drumMode_||program_<firstDrumStyleProgram||slot>=8)return false;
    const int index=program_-firstDrumStyleProgram;const auto& style=drumStyles[index];
    hostDrumActive_=false;
    return drumSeq_.start(factoryDrumPatterns[index][slot],bpm==0?style.bpm:bpm,style.swing,style.accent,clock_.frame,seed);
  }
  void stopDrumPattern() noexcept {drumSeq_.stop();hostDrumActive_=false;}
  // Called at host block boundaries. Slot -1 is MIDI-only. Never retrigger
  // a pattern on every block; rebuild on start, seek, tempo or slot change.
  void hostDrumPattern(int slot,double bpm,double ppq,bool playing) noexcept {
    if(!playing||slot<0||slot>=8||!drumMode_||program_<firstDrumStyleProgram||
       !std::isfinite(bpm)||bpm<40||bpm>240||!std::isfinite(ppq)||ppq<0||ppq>1e9){
      if(hostDrumActive_)stopDrumPattern();
      return;
    }
    const double expected=hostDrumPpq_+double(clock_.frame-hostDrumFrame_)*hostDrumBpm_/(60*clock_.sampleRate);
    const bool changed=!hostDrumActive_||slot!=hostDrumSlot_||program_!=hostDrumProgram_||
        std::abs(bpm-hostDrumBpm_)>1e-7||std::abs(ppq-expected)>2*bpm/(60*clock_.sampleRate);
    if(changed){
      const int index=program_-firstDrumStyleProgram;const auto& style=drumStyles[index];
      hostDrumActive_=drumSeq_.start(factoryDrumPatterns[index][slot],bpm,style.swing,style.accent,clock_.frame,1,ppq);
      hostDrumSlot_=slot;hostDrumProgram_=program_;
    }
    hostDrumPpq_=ppq;hostDrumBpm_=bpm;hostDrumFrame_=clock_.frame;
  }
  // Typed control boundary for the V12 bridge. Only implemented controls are
  // accepted; unsupported keys remain explicit rather than silently succeeding.
  bool setLiveParameter(std::string_view key, double value) noexcept {
    if (!std::isfinite(value)) return false;
    struct Range { std::string_view key; double lo, hi; };
    static constexpr Range fx[] = {{"drive",0,1},{"eqLow",-12,12},{"eqMid",-12,12},
        {"eqHigh",-12,12},{"delayTime",.05,1.2},{"delayFb",0,.85},{"delayMix",0,1},
        {"revSize",.3,6},{"revMix",0,1},{"chorusMix",0,1},{"chorusRate",.1,6},
        {"chorusDepth",0,1},{"volume",0,1}};
    for (unsigned i=0;i<std::size(fx);++i)
      if (key==fx[i].key) {
        const auto v=std::clamp(value,fx[i].lo,fx[i].hi);
        const bool accepted=effects_.setParam(drumFxKeys_[i],v);
        if (accepted && key=="volume") controlTargets_[2]=v;
        return accepted;
      }
    if (!drumMode_) {
      if (key=="cutoff") { cutoff(static_cast<float>(std::clamp(value,40.,18000.))); return true; }
      if (key=="res") { resonance(static_cast<float>(std::clamp(value,.1,18.))); return true; }
      for (const auto& control : liveNumeric) {
        if (key != control.key) continue;
        const auto v = std::clamp(value, control.lo, control.hi);
        if (control.mask & 32) return arp_.set(key, v);
        if (!(control.mask & (1u << static_cast<unsigned>(instrument_)))) return false;
        for (const auto& known : keys_) if (known == key) {
          active([&](auto& synth) { synth.setParam(known, v); });
          return true;
        }
        return false;
      }
      return false;
    }
    if (key=="drumGlue") { drumGlue_.set(value); return true; }
    static constexpr std::string_view names[]={"kick","snare","clap","ch","oh","tom","rim","bell"};
    for (unsigned i=0;i<std::size(names);++i) {
      if (key.substr(0,names[i].size())!=names[i]) continue;
      const auto field=key.substr(names[i].size());
      const auto pad=static_cast<AnalogDrums::Pad>(i); auto p=drums_.patch(pad);
      if (field=="Tune") p.tune=value;
      else if (field=="Decay") p.decay=value;
      else if (field=="Tone") p.tone=value;
      else if (field=="Level") p.level=value;
      else if (field=="Pan") p.pan=value;
      else if (field=="Color") p.color=value;
      else if (field=="Drive") p.drive=value;
      else if (field=="Send") p.send=value;
      else continue;
      drums_.setPatch(pad,p); return true;
    }
    return false;
  }
  // V12's macro normalization is logarithmic for frequency/time parameters.
  // Numeric controls only; unsupported choice/mode/engine combinations fail explicitly.
  bool setNormalizedLiveParameter(std::string_view key, double n) noexcept {
    if (!std::isfinite(n)) return false;
    n = std::clamp(n, 0., 1.);
    auto apply = [&](double lo, double hi, bool log) {
      return setLiveParameter(key, log ? lo * std::pow(hi / lo, n) : lo + n * (hi - lo));
    };
    if (key == "cutoff" || key == "res") {
      if (drumMode_ || instrument_ == Instrument::Kashan || instrument_ == Instrument::Shiraz) return false;
      return key == "cutoff" ? apply(40, 18000, true) : apply(.1, 18, true);
    }
    struct Range { std::string_view key; double lo, hi; bool log; };
    static constexpr Range fx[] = {{"drive",0,1,false},{"eqLow",-12,12,false},{"eqMid",-12,12,false},
        {"eqHigh",-12,12,false},{"delayTime",.05,1.2,true},{"delayFb",0,.85,false},
        {"delayMix",0,1,false},{"revSize",.3,6,true},{"revMix",0,1,false},
        {"chorusMix",0,1,false},{"chorusRate",.1,6,true},{"chorusDepth",0,1,false},{"volume",0,1,false}};
    for (const auto& control : fx) if (key == control.key) return apply(control.lo, control.hi, control.log);
    if (!drumMode_) {
      for (const auto& control : liveNumeric) if (key == control.key) return apply(control.lo,control.hi,control.logarithmic);
      return false;
    }
    if (key == "drumGlue") return apply(0,1,false);
    static constexpr std::string_view pads[] = {"kick","snare","clap","ch","oh","tom","rim","bell"};
    for (auto pad : pads) {
      if (key.substr(0,pad.size()) != pad) continue;
      const auto field = key.substr(pad.size());
      if (field == "Tune") return apply(-12,12,false);
      if (field == "Decay") return apply(.25,3,true);
      if (field == "Pan" || field == "Color") return apply(-1,1,false);
      if (field == "Tone" || field == "Level" || field == "Drive" || field == "Send") return apply(0,1,false);
    }
    return false;
  }
  // Actual DSP targets, not the generic host parameter defaults. The host
  // curve's implicit preceding sample must start from the last accepted target.
  double normalizedHostTarget(std::string_view key) const noexcept {
    const auto normalize=[](double v,double lo,double hi) noexcept {
      return std::log(std::clamp(v,lo,hi)/lo)/std::log(hi/lo);
    };
    if(key=="cutoff") return normalize(controlTargets_[0],40.,18000.);
    if(key=="res") return normalize(controlTargets_[1],.1,18.);
    if(key=="volume") return std::clamp(controlTargets_[2],0.,1.);
    return 0.;
  }
  void cutoff(float hz) noexcept {
    if(std::isfinite(hz)) controlTargets_[0]=std::clamp(hz,20.f,18000.f);
    parameter(cutoff_, hz, 20, 18000);
  }
  void resonance(float value) noexcept {
    if(std::isfinite(value)) controlTargets_[1]=std::clamp(value,.1f,24.f);
    parameter(resonance_, value, 0.1f, 24);
  }

  void midi(const uint8_t* bytes, int size) noexcept
#if defined(SY1_NATIVE_RTSAN)
      [[clang::nonblocking]]
#endif
  {
    if (size == 3) dispatchMidi(bytes, bytes[0] & 0x0f);
  }

  // Reserve a source for the WebView, independent of all 16 host channels.
  void productUiInput(const uint8_t* bytes) noexcept { dispatchMidi(bytes, uiSource); }

 private:
  static constexpr unsigned uiSource=16;
  static constexpr unsigned midiSourceCount=uiSource+1;

  void dispatchMidi(const uint8_t* bytes, unsigned source) noexcept {
    if (bytes[1] >= 128 || bytes[2] >= 128) return;
    const unsigned type = bytes[0] & 0xf0;
    auto& channel = channels_[source];
    const unsigned key = bytes[1];
    const unsigned value = bytes[2];
    if(drumMode_){
      if(type==0x90&&value) drums_.midi(key,value/127.);
      else if(type==0xb0&&key==120)drums_.clear();
      return;
    }
    if (arp_.enabled()) {
      if (type == 0x80 || type == 0x90) {
        const auto owner=uint32_t(1)<<source;
        auto& owners=arpOwners_[key];
        if (type == 0x90 && value != 0) {
          if (!owners || (owners&owner)) arp_.noteOn(key, value / 127., clock_.frame);
          owners|=owner;
        } else if (owners&owner) {
          owners&=~owner;
          if (!owners) arp_.noteOff(key);
        }
        return;
      }
      if (type == 0xb0 && (key == 120 || key == 123)) {
        arpOwners_.fill(0);
        arp_.clear([&](int id) { active([&](auto& synth) { synth.noteOff(id, 0, key == 120); }); },clock_.frame);
        return;
      }
    }
    if (productMono_ && (type == 0x80 || type == 0x90)) {
      monoInput(source, key, type == 0x90 ? value : 0);
      return;
    }
    if (type == 0x90 && value != 0) {
      if (productHold_ && channel.keys[key].id && !channel.keys[key].held) {
        release(channel.keys[key]);
        return;
      }
      release(channel.keys[key]);
      auto& note = channel.keys[key];
      note = {startNote(static_cast<int>(key), value / 127.0), true};
    } else if (type == 0x80 || (type == 0x90 && value == 0)) {
      auto& note = channel.keys[key];
      note.held = false;
      if (!channel.sustain && !productHold_) release(note);
    } else if (type == 0xe0) {
      const auto bend = (static_cast<int>(key + (value << 7)) - 8192) / 8192.0;
      active([&](auto& synth) { synth.setBend(bend); });
    } else if (type == 0xb0) {
      if (key == 64) {
        channel.sustain = value >= 64;
        if (!channel.sustain && !productHold_) {
          for (auto& note : channel.keys) if (!note.held) release(note);
          if (productMono_) releaseLatched();
        }
      } else if (key == 123 || key == 120) {
        if (productMono_) productPanic();
        for (auto& note : channel.keys) release(note, key == 120);
        channel.sustain = false;
      } else if (key == 1) active([&](auto& synth) { synth.setMod(value / 127.0); });
      else if (key == 74) cutoff(20.0f * std::exp(value * (std::log(900.0f) / 127.0f)));
      else if (key == 71) resonance(0.1f + 23.9f * value / 127.0f);
    }
  }

  struct Note { int id = 0; bool held = false; };
  struct Channel { std::array<Note, 128> keys{}; bool sustain = false; };

  struct MonoEntry { unsigned channel, note, velocity; bool held; };
  std::array<MonoEntry, midiSourceCount*128> monoNotes_{};
  size_t monoCount_ = 0;
  int monoVoice_ = 0;
  double monoFrom_ = 0, productGlide_ = 0;
  bool productMono_ = false, productLegato_ = false, productHold_ = false;

  void resetMono() noexcept {
    monoCount_ = 0;
    monoVoice_ = 0;
    monoFrom_ = 0;
  }

  double centsFor(int key) const noexcept {
    return useProductTuning_ ? productTuning_[key] : cents_[key%12];
  }

  void monoTrigger() noexcept {
    if (!monoCount_) {
      if (monoVoice_) active([&](auto& synth) { synth.noteOff(monoVoice_,0,false); });
      monoVoice_ = 0;
      return;
    }
    const auto note = monoNotes_[monoCount_-1];
    const auto cents = centsFor(note.note);
    if (monoVoice_ && productLegato_) {
      active([&](auto& synth) { synth.glideTo(monoVoice_,note.note,cents,std::max(.003,productGlide_)); });
    } else {
      if (monoVoice_) active([&](auto& synth) { synth.noteOff(monoVoice_,0,true); });
      monoVoice_ = startNote(note.note,note.velocity/127.,productGlide_ > .004 ? monoFrom_ : 0,productGlide_);
    }
    monoFrom_ = 440 * std::pow(2.0,(double(note.note)-69)/12 + cents/1200);
  }

  void monoInput(unsigned channel, unsigned note, unsigned value) noexcept {
    auto begin = monoNotes_.begin(), end = begin + static_cast<std::ptrdiff_t>(monoCount_);
    const auto found = std::find_if(begin,end,[&](const MonoEntry& entry) {
      return entry.channel == channel && entry.note == note;
    });
    if (found != end) {
      const bool wasTop = found + 1 == end;
      if (!value && (productHold_ || channels_[channel].sustain)) {
        found->held = false;
        return;
      }
      const bool toggle = value && productHold_ && !found->held;
      std::move(found+1,end,found);
      --monoCount_;
      if (!value || toggle) {
        if (wasTop) monoTrigger();
        return;
      }
    } else if (!value) return;
    if (monoCount_ < monoNotes_.size()) {
      monoNotes_[monoCount_++] = {channel,note,value,true};
      monoTrigger();
    }
  }

  void releaseLatched() noexcept {
    for (auto& channel : channels_)
      if (!channel.sustain) for (auto& note : channel.keys) if (!note.held) release(note);
    if (monoCount_) {
      const auto top = monoNotes_[monoCount_-1];
      const bool topRemoved = !top.held && !channels_[top.channel].sustain;
      auto end = monoNotes_.begin() + static_cast<std::ptrdiff_t>(monoCount_);
      monoCount_ = static_cast<size_t>(std::remove_if(monoNotes_.begin(),end,[&](const MonoEntry& entry) {
        return !entry.held && !channels_[entry.channel].sustain;
      }) - monoNotes_.begin());
      if (topRemoved) monoTrigger();
    }
  }

  wa::Context clock_;
  hq::Engine tehran_;
  AnalogEngine tabriz_;
  CompiledVoice<FmWorklet> kashan_;
  CompiledVoice<StringsWorklet> shiraz_;
  CompiledVoice<VectorWorklet> nishapur_;
  ReferenceTopologyFxBus effects_;
  Arpeggiator arp_;
  AnalogDrums drums_;
  DrumSequencer drumSeq_;
  DrumGlue drumGlue_;
  void* drumContext_ = nullptr;
  DrumObserver drumObserver_ = nullptr;
  void* drumFilterContext_ = nullptr;
  DrumFilter drumFilter_ = nullptr;
  bool drumMode_=false,hostDrumActive_=false;
  int hostDrumSlot_=-1,hostDrumProgram_=-1;
  double hostDrumPpq_=0,hostDrumBpm_=0;
  uint64_t hostDrumFrame_=0;
  std::array<bool, 5> used_{};
  Instrument instrument_ = Instrument::Tehran;
  std::array<Channel, midiSourceCount> channels_{};
  std::array<uint32_t,128> arpOwners_{};
  int nextId_ = 0;
  int program_ = -1;
  std::array<double,3> controlTargets_{{2200.,2.,.7}};
  std::array<double, 12> cents_{};
  std::array<double,128> productTuning_{};
  bool useProductTuning_ = false;
  std::array<std::string, std::size(patchKeys)> keys_;
  std::map<std::string_view, std::string, std::less<>> texts_;
  const std::string cutoff_ = "cutoff";
  const std::string resonance_ = "res";

  template <class F>
  void active(F fn) noexcept {
    switch (instrument_) {
      case Instrument::Tehran: fn(tehran_); break;
      case Instrument::Tabriz: fn(tabriz_); break;
      case Instrument::Kashan: fn(kashan_); break;
      case Instrument::Shiraz: fn(shiraz_); break;
      case Instrument::Nishapur: fn(nishapur_); break;
    }
  }

  int startNote(int key, double velocity, double from = 0, double glide = 0) noexcept {
    if (nextId_ == 2147483647) {
      active([](auto& synth) { synth.allOff(); });
      for (auto& slot : channels_) slot = {};
      nextId_ = 0;
    }
    const int id = ++nextId_;
    used_[static_cast<unsigned>(instrument_)] = true;
    active([&](auto& synth) { synth.noteOn(id, key, centsFor(key), velocity, 0, from, glide); });
    return id;
  }

  void release(Note& note, bool fast = false) noexcept {
    if (note.id != 0) active([&](auto& synth) { synth.noteOff(note.id, 0, fast); });
    note = {};
  }

  void parameter(const std::string& key, float value, float lo, float hi) noexcept {
    if (std::isfinite(value))
      active([&](auto& synth) { synth.setParam(key, std::clamp(value, lo, hi)); });
  }
};

}  // namespace sy1::rebuild
