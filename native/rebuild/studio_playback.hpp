#pragma once
#include "engine.hpp"
#include "studio_clock.hpp"
#include "studio_capture.hpp"
#include "studio_macro.hpp"
#include "studio_automation.hpp"
#include <memory>
#include <atomic>
#include <vector>

namespace sy1::rebuild {
// Native Studio playback boundary. Track events use the existing V12 Studio
// 480 PPQ coordinate system; flattenRegions remains the source of truth for
// editing and looped region expansion. Build and sort only on the control thread.
struct StudioEvent {
  int64_t tick = 0;
  std::array<uint8_t,3> midi{};
};
// Immutable, pre-fader stereo cache rendered off the audio thread. The
// editable MIDI/patch remains owned by the project, not by this cache.
struct StudioFrozenAudio {
  double rate=0, bpm=0;
  std::vector<float> left, right;
  // Four resident pages are independent of arrangement duration. The web
  // worklet publishes a page only after both channels have been copied.
  static constexpr int pageFrames = 16384, slots = 4;
  static constexpr int banks = 2, bankSlots = slots+1, residentSlots = bankSlots*banks;
  int duration = 0;
  std::unique_ptr<float[]> pagedLeft,pagedRight;
  std::array<int,residentSlots> pages{{-1,-1,-1,-1,-1,-1,-1,-1,-1,-1}};
  size_t frames() const noexcept { return duration ? size_t(duration) : left.size(); }
  const float* channel(bool rightChannel) const noexcept {
    if(duration)return (rightChannel?pagedRight:pagedLeft).get();
    return (rightChannel?right:left).data();
  }
  int offset(int frame,int bank=0) const noexcept {
    if (!duration) return frame;
    const int page=frame/pageFrames;
    for(int slot=bank*bankSlots;slot<(bank+1)*bankSlots;++slot) if(pages[slot]==page)
      return slot*pageFrames + frame%pageFrames;
    return -1;
  }
};
struct StudioPlaybackTrack {
  std::unique_ptr<Engine> engine;
  // Interned on the control thread. The callback compares identity only.
  std::shared_ptr<const std::string> continuity;
  std::vector<StudioEvent> events;
  std::shared_ptr<StudioFrozenAudio> frozen;
  double volume = 1, pan = 0;
  bool mute = false, solo = false;
  unsigned midiChannel = 0; // 0 = focused fallback, 1..16 = explicit DAW channel
  bool livePattern=false, patternOverdub=false, patternRunning=false;
  // Control-side index: callback lookup is logarithmic even for dense chords.
  std::array<std::vector<int64_t>,AnalogDrums::Count> overdubPadTicks;
  StudioMacroBlock::Bindings macros{};
  StudioMacroBlock::Values macroValues{};
  DrumPattern pattern{};
  double swing=0, accent=.5;
  StudioAutomationLane volumeAutomation,panAutomation;
};
struct StudioLiveEvent {
  int offset=0;
  std::array<uint8_t,3> midi{};
  MidiOrigin origin=MidiOrigin::host;
  int targetTrack=-1;
  bool fromUi() const noexcept { return origin==MidiOrigin::keyboard||origin==MidiOrigin::drumPad; }
};
struct StudioMixerState {
  struct Track { double volume=1, pan=0; bool mute=false, solo=false; };
  static constexpr size_t capacity=100;
  std::array<Track,capacity> tracks{};
  size_t count=0;
  double masterGain=1;
  uint64_t generation=0;
  bool valid() const noexcept {
    if(count<1 || count>capacity || !std::isfinite(masterGain) || masterGain<0 || masterGain>1) return false;
    for(size_t i=0;i<count;++i) {
      const auto& t=tracks[i];
      if(!std::isfinite(t.volume)||!std::isfinite(t.pan)||t.volume<0||t.volume>1||t.pan< -1||t.pan>1) return false;
    }
    return true;
  }
};
// Single control-side producer, single audio-side consumer. Each side owns
// its slot until exchange; no retries, allocation, or lock in the reader.
class StudioMixerMailbox {
 public:
  void publish(const StudioMixerState& state) noexcept {
    slots_[write_]=state;
    write_=exchange_.exchange(write_|dirty,std::memory_order_acq_rel)&mask;
  }
  const StudioMixerState& latest() noexcept {
    if(exchange_.load(std::memory_order_acquire)&dirty)
      read_=exchange_.exchange(read_,std::memory_order_acq_rel)&mask;
    return slots_[read_];
  }
  // Only while processing is suspended.
  void reset() noexcept { slots_={};write_=0;read_=2;exchange_.store(1,std::memory_order_relaxed); }
 private:
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  static constexpr unsigned dirty=4,mask=3;
  std::array<StudioMixerState,3> slots_{};
  std::atomic<unsigned> exchange_{1};
  unsigned write_=0,read_=2;
};
// Transport commands are coherent, generation-bound control-side snapshots.
struct StudioTransportState {
  double beat=0,bpm=120,first=0,last=0,end=2049;
  bool playing=false,loop=false;
  uint64_t generation=0,revision=0,take=0;
  uint32_t armedMask=0;
  unsigned countInBeats=0;
  bool metronome=false,recordAudio=false,replace=false;
  double clickVolume=.25;
};
class StudioTransportMailbox {
 public:
  void publish(const StudioTransportState& state) noexcept {
    slots_[write_]=state;
    write_=exchange_.exchange(write_|4u,std::memory_order_acq_rel)&3u;
  }
  const StudioTransportState& latest() noexcept {
    if(exchange_.load(std::memory_order_acquire)&4u)
      read_=exchange_.exchange(read_,std::memory_order_acq_rel)&3u;
    return slots_[read_];
  }
  void reset() noexcept {slots_={};write_=0;read_=2;exchange_.store(1,std::memory_order_relaxed);}
 private:
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  std::array<StudioTransportState,3> slots_{};
  std::atomic<unsigned> exchange_{1};
  unsigned write_=0,read_=2;
};
class StudioPlayback {
 public:
  static constexpr size_t maxTracks = StudioMixerState::capacity, maxLiveTracks = 4, maxEventsPerTrack = 100000;
  // Bounded RAM for the experimental in-memory cache. Longer projects need
  // paged/disk-backed playback; never silently truncate a prepared clip.
  static constexpr size_t maxFrozenSamples = 128ull*1024*1024/sizeof(float);
  static constexpr int ppq = 480, scratchFrames = 256;
  explicit StudioPlayback(double rate, size_t liveBudget=maxLiveTracks)
      : rate_(rate), liveBudget_(std::clamp(liveBudget, size_t(1), maxTracks)), localClock_(rate),
        smooth_(static_cast<float>(1-std::exp(-1/(rate*.012)))) {}
  bool addTrack(StudioPlaybackTrack track) {
    if (count_ >= maxTracks || bool(track.engine)==bool(track.frozen) || track.events.size()>maxEventsPerTrack ||
        !std::isfinite(track.volume) || !std::isfinite(track.pan) ||
        track.volume<0 || track.volume>1 || track.pan< -1 || track.pan>1 || track.midiChannel>16) return false;
    const auto automationPoints=track.volumeAutomation.size()+track.panAutomation.size();
    if(!validStudioAutomation(track.volumeAutomation,0,1)||!validStudioAutomation(track.panAutomation,-1,1)||
       automationPoints>studioAutomationProjectLimit-automationPoints_)return false;
    if((track.livePattern||track.patternOverdub) && (!track.engine || (track.pattern.length!=12&&track.pattern.length!=16) || !std::isfinite(track.swing)||!std::isfinite(track.accent))) return false;
    if((track.livePattern&&!track.events.empty()) || (track.patternOverdub&&(track.livePattern||track.events.empty())))return false;
    if(track.frozen) {
      const auto& f=*track.frozen;
      if(track.midiChannel!=0 || !track.events.empty() || f.rate!=rate_ ||
         !std::isfinite(f.bpm)||f.bpm<20||f.bpm>400||
         (f.duration ? (f.duration<0||!f.pagedLeft||!f.pagedRight) : (f.left.empty()||f.left.size()!=f.right.size()))||
         (frozenCount_&&f.bpm!=frozenBpm_)) return false;
      const bool alreadyResident=std::any_of(tracks_.begin(),tracks_.begin()+count_,
        [&](const auto& existing){return existing.frozen.get()==&f;});
      if(!alreadyResident){
        const auto leftSize=f.duration?size_t(f.residentSlots)*f.pageFrames:f.left.capacity();
        const auto rightSize=f.duration?leftSize:f.right.capacity();
        if(leftSize>maxFrozenSamples-frozenSamples_ ||
           rightSize>maxFrozenSamples-frozenSamples_-leftSize)return false;
        for(size_t i=0;i<f.left.size();++i)
          if(!std::isfinite(f.left[i])||!std::isfinite(f.right[i])||std::abs(f.left[i])>1||std::abs(f.right[i])>1)return false;
        frozenSamples_+=leftSize+rightSize;
      }
      frozenBpm_=f.bpm;++frozenCount_;
    } else if(liveCount_>=liveBudget_) return false;
    for (auto& event : track.events)
      if (event.tick < 0 || event.tick > 512*4*ppq || event.midi[1]>=128 || event.midi[2]>=128 ||
          (event.midi[0]!=0x80 && event.midi[0]!=0x90 && event.midi[0]!=0xb0 && event.midi[0]!=0xe0)) return false;
    // Keep the V12 export's ordering at equal ticks (note-offs before note-ons).
    std::stable_sort(track.events.begin(),track.events.end(),[](auto& a,auto& b){return a.tick<b.tick;});
    if(track.patternOverdub) {
      for(const auto& e:track.events)if((e.midi[0]&0xf0)==0x90&&e.midi[2]) {
        const auto pad=AnalogDrums::midiPad(e.midi[1]);
        if(pad>=0){auto& ticks=track.overdubPadTicks[size_t(pad)];if(ticks.empty()||ticks.back()!=e.tick)ticks.push_back(e.tick);}
      }
    }
    for(size_t m=0;m<track.macros.size();++m)track.macroValues[m]=track.macros[m].seed;
    if(track.engine){track.engine->enableStudioFxEco();++liveCount_;liveChannels_[track.midiChannel]=true;}
    // Panning coefficients are independent of sample position and gain.
    // Prime the cache outside the audio callback; refresh only when pan changes.
    panCoefficients_[count_].set(track.pan);
    automationPoints_+=automationPoints;
    tracks_[count_++]=std::move(track);
    return true;
  }
  bool reserveScore(size_t index, size_t capacity) {
    auto& track=tracks_[index];
    if(!track.engine||track.livePattern||track.patternOverdub||track.events.size()>capacity)return false;
    track.events.reserve(capacity);
    return true;
  }
  bool canReplaceScore(size_t index,const std::vector<StudioEvent>& score) const noexcept {
    const auto& events=tracks_[index].events;
    if(!playing_)return true;
    size_t common=0;
    while(common<events.size()&&common<score.size()&&
          events[common].tick==score[common].tick&&events[common].midi==score[common].midi)++common;
    if(common==events.size()&&common==score.size())return true;
    if(cursors_[index]>common)return false;
    const auto oldTick=common<events.size()?events[common].tick:INT64_MAX;
    const auto newTick=common<score.size()?score[common].tick:INT64_MAX;
    const auto tick=std::min(oldTick,newTick);
    const double samplesPerTick=rate_*60/(bpm_*ppq);
    const auto sample=std::llround((double(tick)-anchor_*ppq)*samplesPerTick);
    if(sample<elapsed_)return false;
    // Leave the release of a timeline voice and the sustain pedal with its
    // original score when an edit diverges partway through the gesture.
    std::array<bool,128> held{};
    bool sustain=false;
    for(size_t i=0;i<common;++i){
      const auto& m=events[i].midi;
      if(m[0]==0x90||m[0]==0x80)held[m[1]]=m[0]==0x90&&m[2]!=0;
      else if(m[0]==0xb0&&m[1]==64)sustain=m[2]>=64;
    }
    return !sustain&&std::none_of(held.begin(),held.end(),[](bool note){return note;});
  }
  void replaceScore(size_t index,std::vector<StudioEvent>& score) noexcept {
    tracks_[index].events.swap(score);
  }
  // Setup only: ABI callers populate committed tracks before publication.
  // Never call from the renderer or modify a published lane.
  bool appendAutomationPoint(size_t index,bool pan,StudioAutomationPoint point) {
    if(index>=count_||playing_||automationPoints_>=studioAutomationProjectLimit)return false;
    auto& lane=pan?tracks_[index].panAutomation:tracks_[index].volumeAutomation;
    if(lane.size()>=studioAutomationLaneLimit||point.tick<0||point.tick>512*4*ppq||
       (!lane.empty()&&point.tick<=lane.back().tick)||!std::isfinite(point.value)||
       point.value<(pan?-1.:0.)||point.value>1.)return false;
    lane.push_back(point);++automationPoints_;return true;
  }
  // Setup-only experimental device automation. Existing volume/pan ABI is
  // unchanged. Frozen audio cannot accept a post-render instrument target.
  bool appendDeviceAutomationPoint(size_t index,size_t param,double base,StudioAutomationPoint point) {
    if(index>=count_||playing_||param>=studioDeviceAutomationDefs.size()||
       automationPoints_>=studioAutomationProjectLimit)return false;
    const auto& def=studioDeviceAutomationDefs[param];
    if(!supportsNumericParameter(index,def.key)||!std::isfinite(base)||base<def.lo||base>def.hi||
       !std::isfinite(point.value)||point.value<def.lo||point.value>def.hi||
       point.tick<0||point.tick>512*4*ppq)return false;
    auto& lane=deviceAutomation_[index][param];
    if(lane.points.size()>=studioAutomationLaneLimit||
       (!lane.points.empty()&&(point.tick<=lane.points.back().tick||base!=lane.base)))return false;
    lane.points.push_back(point);lane.base=base;++automationPoints_;
    return true;
  }
  size_t trackCount() const noexcept { return count_; }
  size_t liveTrackCount() const noexcept { return liveCount_; }
  size_t liveBudget() const noexcept { return liveBudget_; }
  StudioFrozenAudio* frozenTrack(size_t i) noexcept { return i<count_?tracks_[i].frozen.get():nullptr; }
  std::shared_ptr<StudioFrozenAudio> pageBacking(size_t i) const {
    return i<count_&&tracks_[i].frozen&&tracks_[i].frozen->duration?tracks_[i].frozen:nullptr;
  }
  bool takePageMiss() noexcept { const auto miss=pageMiss_;pageMiss_=false;return miss; }
  bool selectPageBank(int bank) noexcept {
    if(bank<0||bank>=StudioFrozenAudio::banks)return false;
    pageBank_=bank;return true;
  }
  size_t frozenSamples() const noexcept { return frozenSamples_; }
  bool acceptsTempo(double bpm) const noexcept {return !frozenCount_||bpm==frozenBpm_;}
  bool acceptsLive(const StudioLiveEvent& event) const noexcept {
    for(size_t i=0;i<count_;++i)if(tracks_[i].engine&&routesTo(i,event))return true;
    return false;
  }
  void setMasterTrim(double db) noexcept {
    if (std::isfinite(db)) master_=std::pow(10.,std::clamp(db,-24.,0.)/20.);
  }
  // Audio-thread only (or before publication). A complete coherent mixer state
  // never rebuilds engines or discards their current voices or timeline cursors.
  bool applyMixer(const StudioMixerState& mix) noexcept {
    if(mix.count!=count_||!mix.valid())return false;
    master_=mix.masterGain;
    for(size_t i=0;i<count_;++i){
      auto& t=tracks_[i];const auto& m=mix.tracks[i];
      t.volume=m.volume;t.pan=m.pan;t.mute=m.mute;t.solo=m.solo;
    }
    return true;
  }
  bool setFocusedTrack(size_t index) noexcept { if(index>=count_)return false;focus_=index;return true; }
  bool supportsNumericParameter(size_t track,std::string_view key) const noexcept {
    return track<count_&&tracks_[track].engine&&
      studioMacroSupported(key,tracks_[track].engine->studioMacroMask());
  }
  bool setNumericParameter(size_t track,std::string_view key,double value) noexcept {
    if(!supportsNumericParameter(track,key))return false;
    for(size_t p=0;p<studioDeviceAutomationDefs.size();++p)
      if(key==studioDeviceAutomationDefs[p].key&&!deviceAutomation_[track][p].points.empty())return false;
    return tracks_[track].engine->setLiveParameter(key,value);
  }
  void setContinuityProject(std::shared_ptr<const std::string> project) {
    continuityProject_=std::move(project);
  }
  // Both graphs belong exclusively to the callback during the handoff.
  // Leave the displaced engines in the outgoing graph for control-side disposal.
  bool continueLocalFrom(StudioPlayback& old) noexcept {
    if(!continuityProject_||continuityProject_!=old.continuityProject_||
       !localEnabled_||!old.localEnabled_||!localClock_.playing()||!old.localClock_.playing()||
       !old.playing_||countInElapsed_<countInFrames_||old.countInElapsed_<old.countInFrames_||
       !localClock_.sameTimeline(old.localClock_))return false;
    localClock_=old.localClock_;localSampleFrame_=old.localSampleFrame_;
    anchor_=old.anchor_;elapsed_=old.elapsed_;playing_=old.playing_;bpm_=old.bpm_;
    if(clickEnabled_&&old.clickEnabled_){clickAge_=old.clickAge_;clickAccent_=old.clickAccent_;}
    const double first=(localClock_.beat()-.5*bpm_/(rate_*60))*ppq;
    std::array<bool,maxTracks> reused{};
    for(size_t i=0;i<count_;++i){
      auto& track=tracks_[i];
      const auto match=std::find_if(old.tracks_.begin(),old.tracks_.begin()+old.count_,[&](const auto& candidate){
        const auto j=static_cast<size_t>(&candidate-old.tracks_.data());
        return track.engine&&track.continuity&&candidate.engine&&track.continuity==candidate.continuity&&
          ((i==focus_)==(j==old.focus_));
      });
      if(match==old.tracks_.begin()+old.count_){
        cursors_[i]=static_cast<size_t>(std::lower_bound(track.events.begin(),track.events.end(),first,
          [](const StudioEvent& event,double tick){return event.tick<tick;})-track.events.begin());
        mixReady_[i]=true;
        continue;
      }
      const auto j=static_cast<size_t>(match-old.tracks_.begin());
      reused[j]=true;
      track.engine.swap(match->engine);
      track.patternRunning=match->patternRunning;
      track.macroValues=match->macroValues;
      mixReady_[i]=old.mixReady_[j];mixCurrent_[i]=old.mixCurrent_[j];
      cursors_[i]=old.cursors_[j];
    }
    size_t slots=0;
    for(auto& tail:old.tails_)if(tail.remaining>0&&slots<tails_.size()){
      auto& target=tails_[slots++];
      target.engine.swap(tail.engine);
      target.mix=tail.mix;target.elapsed=tail.elapsed;target.remaining=tail.remaining;
      tail.remaining=0;
    }
    for(size_t j=0;j<old.count_&&slots<tails_.size();++j){
      auto& track=old.tracks_[j];
      if(reused[j]||!track.engine||!old.mixReady_[j]||old.mixCurrent_[j]==MixMatrix{})continue;
      auto& target=tails_[slots++];
      target.engine.swap(track.engine);
      target.mix=old.mixCurrent_[j];target.elapsed=0;target.remaining=static_cast<int>(rate_*3);
    }
    return true;
  }
  void mixRetiringEffects(float* left,float* right,int frames) noexcept {
    const int fade=std::max(1,int(rate_*.012));
    const int endFade=std::max(1,int(rate_*.1));
    for(auto& tail:tails_)for(int start=0;start<frames&&tail.remaining>0;){
      const auto count=std::min({frames-start,tail.remaining,scratchFrames});
      tail.engine->renderRetiring(scratchL_.data(),scratchR_.data(),count,tail.elapsed,fade);
      for(int i=0;i<count;++i){
        const float gain=std::min(1.f,float(tail.remaining-i)/endFade);
        left[start+i]+=gain*(tail.mix.ll*scratchL_[i]+tail.mix.lr*scratchR_[i]);
        right[start+i]+=gain*(tail.mix.rl*scratchL_[i]+tail.mix.rr*scratchR_[i]);
      }
      tail.elapsed+=count;tail.remaining-=count;start+=count;
    }
  }
  // An outgoing Web arena keeps its own engines. Render their existing voices
  // and effects without scheduling any more events or touching frozen pages.
  void renderOutgoingEffects(float* left,float* right,int frames,int elapsed) noexcept {
    std::fill_n(left,frames,0.f);std::fill_n(right,frames,0.f);
    const int fade=std::max(1,int(rate_*.012));
    const int end=int(rate_*3);
    const int n=std::min(frames,std::max(0,end-elapsed));
    for(size_t i=0;i<count_&&n>0;++i){
      auto& track=tracks_[i];
      const auto m=mixCurrent_[i];
      if(!track.engine||!mixReady_[i]||m==MixMatrix{})continue;
      track.engine->renderRetiring(scratchL_.data(),scratchR_.data(),n,elapsed,fade);
      for(int j=0;j<n;++j){
        const auto gain=std::min(1.f,float(end-elapsed-j)/std::max(1,int(rate_*.1)));
        left[j]+=gain*(m.ll*scratchL_[j]+m.lr*scratchR_[j]);
        right[j]+=gain*(m.rl*scratchL_[j]+m.rr*scratchR_[j]);
      }
    }
  }
  StudioMacroBlock::Bindings& focusedMacros() noexcept {return tracks_[focus_].macros;}
  StudioMacroBlock::Values& focusedMacroValues() noexcept {return tracks_[focus_].macroValues;}
  void panic() noexcept {for(size_t i=0;i<count_;++i)if(tracks_[i].engine)tracks_[i].engine->productPanic();}
  struct PatternCapture {
    StudioCaptureQueue<>* queue=nullptr;
    uint64_t generation=0,take=0,cycle=0;
    uint32_t mask=0;
    bool replace=false;
    uint64_t frameBase=0;
    bool webTrace=false;
    bool preserveArpBoundary=false;
  };
  // Host/UI live input is supplied sorted by sample offset, from bounded
  // processor-owned storage. Timeline events and live events share the audio
  // clock, with timeline events dispatched first at equal offsets.
  void render(float* left,float* right,int frames,double position,double bpm,bool playing,
              const StudioLiveEvent* live=nullptr,size_t liveCount=0,bool resetLive=false,
              int liveOffset=0,bool forceSeek=false,const PatternCapture* recording=nullptr,StudioMacroBlock* automation=nullptr) noexcept {
    if (frames<=0) return;
    std::fill_n(left,frames,0.f); std::fill_n(right,frames,0.f);
    if (!std::isfinite(position) || position<0 || !std::isfinite(bpm) || bpm<20 || bpm>400 || position>512*4+1 || !std::isfinite(rate_) || rate_<=0) playing=false;
    if(playing&&!acceptsTempo(bpm))return; // callers must reject tempo changes until re-render
    bool restartPattern=false;
    bool resetAtSeek=false;
    const bool preserveArp=playing&&recording&&recording->preserveArpBoundary;
    const auto resetTrack=[&](Engine& engine) noexcept {
      if(preserveArp&&engine.productArpEnabled())engine.studioArpBoundary(bpm,position);
      else engine.productPanic();
    };
    if (playing) {
      const double framesPerBeat=rate_*60/bpm;
      const double expected=anchor_+double(elapsed_)*(bpm_>0?bpm_:bpm)/(rate_*60);
      const bool seek=forceSeek || !playing_ || std::abs(position-expected)*framesPerBeat>.5;
      restartPattern=seek || bpm!=bpm_;
      if (restartPattern) {
        if (seek) {
          for(size_t i=0;i<count_;++i) if(tracks_[i].engine)resetTrack(*tracks_[i].engine);
          resetAtSeek=true;
        }
        anchor_=position; elapsed_=0; bpm_=bpm;
        if(seek) for(size_t i=0;i<count_;++i) {
          const auto& events=tracks_[i].events;
          // nearest-sample rounding: retain a tick that maps onto this first sample
          const double first=(position-.5/framesPerBeat)*ppq;
          cursors_[i]=static_cast<size_t>(std::lower_bound(events.begin(),events.end(),first,
              [](const StudioEvent& e,double t){return e.tick<t;})-events.begin());
        }
      }
    } else if (playing_) {
      for(size_t i=0;i<count_;++i) if(tracks_[i].engine)tracks_[i].engine->productPanic();
    }
    playing_=playing;
    if(resetLive) {
      if(!preserveArp)panic();
      else if(!resetAtSeek)for(size_t i=0;i<count_;++i)if(tracks_[i].engine)resetTrack(*tracks_[i].engine);
    }
    const auto recordingMask = playing && recording && recording->take ? recording->mask : 0u;
    // Shared frozen tracks use one sample anchor per span, not one conversion per track.
    const int64_t frozenFirst=(playing&&frozenCount_)?std::llround(anchor_*rate_*60/bpm_)+elapsed_:int64_t(-1);
    bool solo=false;
    for(size_t i=0;i<count_;++i) solo|=tracks_[i].solo;
    for(size_t i=0;i<count_;++i) {
      auto& track=tracks_[i];
      const bool replacing=recordingMask&&recording->replace&&i<32&&(recordingMask&(uint32_t(1)<<i));
      if(track.engine) {
        if (playing) track.engine->hostTempo(bpm,position,true);
        else track.engine->hostTempo(bpm_>0?bpm_:120,0,false);
        // Explicit overdub is armed only for the current take. Existing MIDI
        // remains audible; matching pad/tick sequencer hits are filtered below.
        const bool overdubbing=track.patternOverdub&&recording&&recording->queue&&recording->take&&i<32&&(recording->mask&(uint32_t(1)<<i));
        const bool runPattern=playing&&(track.livePattern||overdubbing);
        if(runPattern&&(restartPattern||!track.patternRunning))
          track.engine->startProductPattern(track.pattern,bpm,track.swing,track.accent,position);
        else if(!runPattern&&track.patternRunning)track.engine->stopDrumPattern();
        track.patternRunning=runPattern;
      }
      const auto pan=track.pan;
      const float gain=static_cast<float>((solo?!track.solo:track.mute)?0:track.volume*master_);
      // Web Audio stereo equal-power panner, not mono constant-power balance.
      auto& coefficients=panCoefficients_[i];
      if(coefficients.pan!=pan)coefficients.set(pan);
      const float c=coefficients.c,s=coefficients.s;
      const MixMatrix target{gain*(pan>0?c:1.f),gain*(pan<0?c:0.f),
                             gain*(pan>0?s:0.f),gain*(pan<0?s:1.f)};
      if(!mixReady_[i]){mixCurrent_[i]=target;mixReady_[i]=true;}
      auto& current=mixCurrent_[i];
      const bool automated=playing&&(!track.volumeAutomation.empty()||!track.panAutomation.empty());
      const double ticksPerFrame=playing?bpm_*ppq/(rate_*60):0.;
      const double startTick=anchor_*ppq+double(elapsed_)*ticksPerFrame;
      StudioAutomationCursor volumeLane(track.volumeAutomation,startTick,track.volume);
      StudioAutomationCursor panLane(track.panAutomation,startTick,track.pan);
      const float audibleTarget=(solo?!track.solo:track.mute)?0.f:1.f;
      auto& gate=automationGate_[i];
      if(!automationGateReady_[i]){gate=audibleTarget;automationGateReady_[i]=true;}
      PanCoefficients dynamicPan=coefficients;
      const auto mixAutomated=[&](int offset,float l,float r) noexcept {
        // Use the same clock anchor as timeline MIDI, independent of callback
        // partitioning. Preserve static mix arithmetic and pan law.
        const double tick=anchor_*ppq+double(elapsed_+offset)*ticksPerFrame;
        const double p=panLane.value(tick);
        if(dynamicPan.pan!=p)dynamicPan.set(p);
        if(gate!=audibleTarget){
          const auto next=gate+(audibleTarget-gate)*smooth_;
          gate=std::abs(gate-audibleTarget)<1e-6f||next==gate?audibleTarget:next;
        }
        const float g=static_cast<float>(volumeLane.value(tick)*master_)*gate;
        const auto dc=dynamicPan.c,ds=dynamicPan.s;
        current={g*(p>0?dc:1.f),g*(p<0?dc:0.f),g*(p>0?ds:0.f),g*(p<0?ds:1.f)};
        left[offset]+=g*(p<0?l+r*dc:p>0?l*dc:l);
        right[offset]+=g*(p<0?r*ds:p>0?r+l*ds:r);
      };
      // Cached tracks consume neither synth voices nor effect processing.
      // Use the same anchored sample clock as live tracks, including seeks.
      if(track.frozen) {
        if(!playing && current==target)continue;
        if(!automated&&current==target&&gain==0)continue;
        const auto& f=*track.frozen;
        const auto* frozenLeft=f.channel(false);
        const auto* frozenRight=f.channel(true);
        const auto first=frozenFirst;
        if(automated){
          for(int j=0;j<frames;++j){
            const auto at=first+j;
            if(at<0||uint64_t(at)>=f.frames()){mixAutomated(j,0,0);continue;}
            const auto offset=f.offset(int(at),pageBank_);
            if(offset<0){pageMiss_=true;break;}
            mixAutomated(j,frozenLeft[offset],frozenRight[offset]);
          }
          continue;
        }
        if(playing&&current==target&&first>=0){
          if(uint64_t(first)>=f.frames())continue;
          const int length=int(std::min<size_t>(frames,f.frames()-size_t(first)));
          for(int start=0;start<length;){
          const int frame=int(first)+start, offset=f.offset(frame,pageBank_);
          if(offset<0){pageMiss_=true;break;}
          const int n=f.duration?std::min(length-start,f.pageFrames-frame%f.pageFrames):length;
          auto* outL=left+start;auto* outR=right+start;
          const float* l=frozenLeft+offset;const float* r=frozenRight+offset;
          if(pan<0)for(int j=0;j<n;++j){outL[j]+=gain*(l[j]+r[j]*c);outR[j]+=gain*(r[j]*s);}
          else if(pan>0)for(int j=0;j<n;++j){outL[j]+=gain*(l[j]*c);outR[j]+=gain*(r[j]+l[j]*s);}
          else for(int j=0;j<n;++j){outL[j]+=gain*l[j];outR[j]+=gain*r[j];}
          start+=n;
          }
          continue;
        }
        for(int j=0;j<frames;++j){
          const auto at=first+j;
          const bool steady=current==target;
          if(!steady)current.approach(target,smooth_);
          if(!playing||at<0||uint64_t(at)>=f.frames())continue;
          const auto offset=f.offset(int(at),pageBank_);if(offset<0){pageMiss_=true;break;}
          const float l=frozenLeft[offset],r=frozenRight[offset];
          if(steady){
            left[j]+=gain*(pan<0?l+r*c:pan>0?l*c:l);
            right[j]+=gain*(pan<0?r*s:pan>0?r+l*s:r);
          }else{
            left[j]+=current.ll*l+current.lr*r;right[j]+=current.rl*l+current.rr*r;
          }
        }
        continue;
      }
      // Capture real sequencer hits only, translating the engine frame to the local song clock.
      struct HitContext { const PatternCapture* capture; const StudioPlaybackTrack* trackData; uint64_t frame; double tick, ticksPerFrame; unsigned track; };
      HitContext hits{recording,&track,track.engine->productFrame(),position*ppq,bpm*ppq/(rate_*60),static_cast<unsigned>(i)};
      const bool observe=playing&&track.patternRunning&&recording&&recording->queue&&recording->take&&i<32&&(recording->mask&(uint32_t(1)<<i));
      const bool filter=observe&&track.patternOverdub&&!replacing;
      if(filter)track.engine->filterProductDrums(&hits,+[](void* raw,uint64_t frame,unsigned pad) noexcept {
        const auto& h=*static_cast<HitContext*>(raw);
        if(frame<h.frame)return false;
        // Match the very same 480-PPQ quantization used to persist the take.
        const auto tick=std::llround(h.tick+double(frame-h.frame)*h.ticksPerFrame);
        if(pad>=AnalogDrums::Count)return false;
        const auto& ticks=h.trackData->overdubPadTicks[pad];
        return !std::binary_search(ticks.begin(),ticks.end(),tick);
      });
      if(observe)track.engine->observeProductDrums(&hits,+[](void* raw,uint64_t frame,unsigned pad,double vel) noexcept {
        auto& h=*static_cast<HitContext*>(raw);
        constexpr uint8_t notes[]{36,38,39,42,46,45,37,56};
        if(pad>=8||frame<h.frame)return;
        h.capture->queue->push({h.capture->generation,h.capture->take,h.tick+double(frame-h.frame)*h.ticksPerFrame,
          h.track,{0x90,notes[pad],static_cast<uint8_t>(std::clamp(std::lround(vel*127),1l,127l))},h.capture->cycle,true,false,false,MidiOrigin::sequencer,h.capture->frameBase+frame-h.frame});
      });
      const bool observeArp=playing&&track.engine->productArpEnabled()&&recording&&recording->queue&&recording->take&&
        (recording->webTrace||(i<32&&(recording->mask&(uint32_t(1)<<i))));
      if(observeArp)track.engine->observeProductArp(&hits,+[](void* raw,uint64_t frame,int note,double vel,bool on) noexcept {
        auto& h=*static_cast<HitContext*>(raw);
        if(frame<h.frame||note<0||note>127){h.capture->queue->invalidate(h.capture->take);return;}
        h.capture->queue->push({h.capture->generation,h.capture->take,h.tick+double(frame-h.frame)*h.ticksPerFrame,
          h.track,{static_cast<uint8_t>(on?0x90:0x80),static_cast<uint8_t>(note),static_cast<uint8_t>(on?std::clamp(std::lround(vel*127),1l,127l):0)},h.capture->cycle,false,true,false,MidiOrigin::arpeggiator,h.capture->frameBase+frame-h.frame});
      });
      auto& deviceLanes=deviceAutomation_[i];
      bool deviceActive=false;
      for(size_t p=0;p<deviceLanes.size();++p){
        auto& lane=deviceLanes[p];
        if(lane.points.empty())continue;
        if(!playing&&lane.active){
          track.engine->setLiveParameter(studioDeviceAutomationDefs[p].key,lane.base);
          lane.active=false;
        }
        deviceActive|=playing;
      }
      const auto applyDeviceAt=[&](int64_t frame)noexcept{
        int64_t next=std::numeric_limits<int64_t>::max();
        for(size_t p=0;p<deviceLanes.size();++p){
          auto& lane=deviceLanes[p];if(lane.points.empty())continue;
          StudioDeviceAutomationCursor cursor(lane.points,anchor_*ppq,rate_*60/(bpm_*ppq));
          const auto sample=cursor.at(frame);
          if(!lane.active||lane.last!=sample.value){
            track.engine->setLiveParameter(studioDeviceAutomationDefs[p].key,sample.value);
            lane.last=sample.value;lane.active=true;
          }
          next=std::min(next,sample.next);
        }
        return next;
      };
      size_t liveCursor=0;
      for(int start=0;start<frames;) {
        const int n=std::min(scratchFrames,frames-start);
        int done=0;
        auto renderBefore=[&](int offset) noexcept {
          if(!deviceActive){
            if(offset>done)track.engine->render(scratchL_.data()+done,scratchR_.data()+done,offset-done);
            done=offset;return;
          }
          while(done<offset){
            const auto frame=elapsed_+start+done;
            const auto next=applyDeviceAt(frame);
            const int length=int(std::min<int64_t>(offset-done,next-frame));
            track.engine->render(scratchL_.data()+done,scratchR_.data()+done,length);
            done+=length;
          }
          // The target at a note boundary belongs to that note, not the
          // preceding sample. Do not apply a target beyond this scratch span.
          if(offset<n)applyDeviceAt(elapsed_+start+offset);
        };
        auto applyThrough=[&](int offset) noexcept {
          if(automation&&i==focus_)automation->through(*track.engine,liveOffset+start+offset,[&](int at){renderBefore(at-liveOffset-start);});
        };
        auto dispatchUntil=[&](int limit) noexcept {
          while(liveCursor<liveCount) {
            const auto& e=live[liveCursor];
            if(e.offset-liveOffset>=start+limit)break;
            ++liveCursor;
            if(e.offset-liveOffset<start||!routesTo(i,e,recordingMask))continue;
            const int offset=e.offset-liveOffset-start;
            applyThrough(offset);renderBefore(offset);
            // In Web Studio, capture the actual accepted event at its sample
            // position. ARP input gates are not sounding notes; the observer
            // above supplies their real output instead. Never trace timeline.
            if(playing&&recording&&recording->webTrace&&recording->queue&&recording->take){
              const auto type=e.midi[0]&0xf0;
              if(!(track.engine->productArpEnabled()&&(type==0x90||type==0x80)))
                recording->queue->push({recording->generation,recording->take,
                  (position+double(start+offset)*bpm/(rate_*60))*ppq,
                  static_cast<unsigned>(i),e.midi,recording->cycle,false,false,e.fromUi(),e.origin,
                  recording->frameBase+static_cast<uint64_t>(start+offset)});
            }
            // Separate the timeline, host performance and WebView gates.
            if (e.fromUi()) track.engine->productUiInput(e.midi.data());
            else {
              auto bytes=e.midi;bytes[0]=uint8_t((bytes[0]&0xf0)|1);
              track.engine->midi(bytes.data(),3);
            }
          }
        };
        if(playing&&!replacing) {
          auto& cursor=cursors_[i];
          const double samplesPerTick=rate_*60/(bpm_*ppq);
          while(cursor<track.events.size()) {
            const auto& e=track.events[cursor];
            const auto at=std::llround((double(e.tick)-anchor_*ppq)*samplesPerTick)-elapsed_-start;
            if(at>=n) break;
            const int offset=static_cast<int>(std::max<int64_t>(0,at));
            dispatchUntil(offset);
            applyThrough(offset);renderBefore(offset);
            track.engine->studioTimelineMidi(e.midi.data());
            ++cursor;
          }
        }
        dispatchUntil(n);
        applyThrough(n-1);renderBefore(n);
        if(automated){
          for(int j=0;j<n;++j)mixAutomated(start+j,scratchL_[j],scratchR_[j]);
        } else if(current==target) {
          // Keep the previous static mixing arithmetic exactly.
          if(gain!=0)for(int j=0;j<n;++j){
            const float l=scratchL_[j],r=scratchR_[j];
            left[start+j]+=gain*(pan<0?l+r*c:pan>0?l*c:l);
            right[start+j]+=gain*(pan<0?r*s:pan>0?r+l*s:r);
          }
        } else for(int j=0;j<n;++j) {
          const float l=scratchL_[j],r=scratchR_[j];
          if(current==target){
            if(gain!=0){left[start+j]+=gain*(pan<0?l+r*c:pan>0?l*c:l);
              right[start+j]+=gain*(pan<0?r*s:pan>0?r+l*s:r);}
          } else {
            // Smooth coefficient changes using the V12 12 ms time constant.
            // Matrix interpolation avoids a pan-sign discontinuity at centre.
            current.approach(target,smooth_);
            left[start+j]+=current.ll*l+current.lr*r;
            right[start+j]+=current.rl*l+current.rr*r;
          }
        }
        start+=n;
      }
      if(observeArp)track.engine->observeProductArp(nullptr,nullptr);
      if(observe)track.engine->observeProductDrums(nullptr,nullptr);
      if(filter)track.engine->filterProductDrums(nullptr,nullptr);
    }
    if(playing) elapsed_+=frames;
  }
  // Private local transport, with explicit project length and sample-domain loop
  // boundaries. No host PPQ dependency, no graph replacement for transport.
  bool configureLocal(double beat,double bpm,bool playing,bool loop,double first,double last,double end,
                      unsigned countInBeats=0,bool metronome=false,double clickVolume=.25) noexcept {
    if((countInBeats!=0&&countInBeats!=4)||(countInBeats&&!playing)||!std::isfinite(clickVolume)||clickVolume<0||clickVolume>1||
       !acceptsTempo(bpm)||!localClock_.configure(beat,bpm,playing,loop,first,last,end))return false;
    countInFrames_=std::llround(countInBeats*rate_*60/bpm);countInElapsed_=0;
    clickEnabled_=metronome;clickVolume_=static_cast<float>(clickVolume);clickAge_=-1;
    for(auto& tail:tails_)tail.remaining=0;
    localSampleFrame_=0;localEnabled_=true;return true;
  }
  bool beginTakeWhilePlaying(double bpm,bool loop,double first,double last,double end,
                             bool metronome,double clickVolume) noexcept {
    if(!localEnabled_||countInElapsed_<countInFrames_||
       !localClock_.beginTake(bpm,loop,first,last,end))return false;
    localSampleFrame_=0;
    clickEnabled_=metronome;clickVolume_=static_cast<float>(clickVolume);
    return true;
  }
  unsigned localCountInBeat() const noexcept {
    if(countInElapsed_>=countInFrames_)return 0;
    return static_cast<unsigned>(std::clamp<int64_t>(1+static_cast<int64_t>(std::floor(countInElapsed_*localClock_.bpm()/(rate_*60))),1,4));
  }
  bool localEnabled() const noexcept {return localEnabled_;}
  bool localPlaying() const noexcept {return localClock_.playing();}
  double localBeat() const noexcept {return localClock_.beat();}
  double localBpm() const noexcept {return localClock_.bpm();}
  uint64_t localCycle() const noexcept {return localClock_.cycle();}
  void renderLocal(float* left,float* right,int frames,const StudioLiveEvent* live=nullptr,
                   size_t liveCount=0,bool resetLive=false,
                   StudioCaptureQueue<>* capture=nullptr,uint64_t generation=0,
                   uint64_t take=0,uint32_t armedMask=0,StudioAudioCaptureQueue<>* audio=nullptr,StudioMacroBlock* automation=nullptr,bool replace=false) noexcept {
    size_t cursor=0;
    for(int start=0;start<frames;) {
      // Count-in holds the song clock at the requested start. Discard pre-roll
      // MIDI (including held notes) rather than create a false recorded onset.
      if(countInElapsed_<countInFrames_) {
        const int n=static_cast<int>(std::min<int64_t>(frames-start,countInFrames_-countInElapsed_));
        while(cursor<liveCount&&live[cursor].offset<start+n)++cursor;
        if(countInElapsed_==0)panic();
        if(automation&&tracks_[focus_].engine)automation->through(*tracks_[focus_].engine,start+n-1,[](int) noexcept{});
        std::fill_n(left+start,n,0.f);std::fill_n(right+start,n,0.f);
        renderClick(left+start,right+start,n,countInElapsed_*localClock_.bpm()/(rate_*60),true);
        countInElapsed_+=n;start+=n;
        if(countInElapsed_==countInFrames_)clickAge_=-1;
        continue;
      }
      const int n=localClock_.span(frames-start);
      const size_t begin=cursor;
      while(cursor<liveCount&&live[cursor].offset<start+n)++cursor;
      const bool reset=localClock_.takeReset();
      // Record only direct accepted input, not already-rendered timeline events.
      // Timestamps use the very same local sample span as the DSP (including loops).
      if(capture&&take&&armedMask&&localClock_.playing()) {
        if(resetLive&&start==0) {
          for(size_t t=0;t<std::min(count_,size_t(32));++t)
            if(armedMask&(uint32_t(1)<<t))
              capture->push({generation,take,localClock_.beat()*ppq,static_cast<unsigned>(t),
                {0xb0,123,0},localClock_.cycle(),false,false,false,MidiOrigin::reset,localSampleFrame_});
        }
        for(size_t j=begin;j<cursor;++j) {
          const auto& e=live[j];
          if(e.offset<start)continue;
          const double tick=(localClock_.beat()+(e.offset-start)*localClock_.bpm()/(rate_*60))*ppq;
          for(size_t t=0;t<std::min(count_,size_t(32));++t)
            if(routesTo(t,e,armedMask)&&
                !(tracks_[t].engine->productArpEnabled()&&((e.midi[0]&0xf0)==0x90||(e.midi[0]&0xf0)==0x80)))
              capture->push({generation,take,tick,static_cast<unsigned>(t),e.midi,localClock_.cycle(),false,false,e.fromUi(),e.origin,localSampleFrame_+static_cast<uint64_t>(e.offset)});
        }
      }
      const PatternCapture recording{capture,generation,take,localClock_.cycle(),armedMask,replace,localSampleFrame_+static_cast<uint64_t>(start)};
      render(left+start,right+start,n,localClock_.beat(),localClock_.bpm(),localClock_.playing(),
             live?live+begin:nullptr,cursor-begin,reset||(resetLive&&start==0),start,reset,&recording,automation);
      mixRetiringEffects(left+start,right+start,n);
      if(audio&&take&&localClock_.playing())audio->push(take,left+start,right+start,n);
      if(reset)clickAge_=-1;
      if(localClock_.playing()&&clickEnabled_)renderClick(left+start,right+start,n,localClock_.beat(),true);
      else clickAge_=-1;
      localClock_.advance(n);start+=n;
    }
    localSampleFrame_+=static_cast<uint64_t>(std::max(0,frames));
    // Settle exact end-of-block boundaries without generating another sample.
    if(countInElapsed_>=countInFrames_)localClock_.span(0);
  }
 private:
  // Monitor-only click, after the arrangement mix. No allocation, locking,
  // browser clock, or insertion of synthetic events into the MIDI take.
  void renderClick(float* left,float* right,int n,double beat,bool enabled) noexcept {
    if(!enabled||clickVolume_==0)return;
    const double spb=rate_*60/localClock_.bpm();
    int64_t nextBeat=static_cast<int64_t>(std::ceil(beat-.5/spb+1e-10));
    int64_t offset=std::llround((nextBeat-beat)*spb);
    const auto length=static_cast<int64_t>(std::ceil(.035*rate_));
    for(int i=0;i<n;++i){
      if(i==offset){clickAge_=0;clickAccent_=nextBeat%4==0;++nextBeat;offset=std::llround((nextBeat-beat)*spb);}
      if(clickAge_>=0&&clickAge_<length){
        const double t=double(clickAge_++)/rate_;
        const double envelope=std::min(1.,t/.002)*std::exp(-t*180.);
        const float v=clickVolume_*static_cast<float>((clickAccent_?.7:.45)*envelope*std::sin(6.283185307179586*(clickAccent_?1320.:880.)*t));
        left[i]+=v;right[i]+=v;
      }
    }
  }
  bool routesTo(size_t index, const StudioLiveEvent& e, uint32_t recordingMask = 0) const noexcept {
    const auto type=e.midi[0]&0xf0;
    if(e.midi[1]>=128||e.midi[2]>=128||(type!=0x80&&type!=0x90&&type!=0xb0&&type!=0xe0))return false;
    if(!tracks_[index].engine)return false;
    if(e.targetTrack>=0)return index==size_t(e.targetTrack);
    const unsigned channel=(e.midi[0]&0xf)+1;
    if (recordingMask) {
      if (index >= 32 || !(recordingMask & (uint32_t(1) << index))) return false;
      if (e.fromUi()) {
        const bool focusArmed = focus_ < 32 && (recordingMask & (uint32_t(1) << focus_));
        return !focusArmed || index == focus_;
      }
      return tracks_[index].midiChannel == 0 || tracks_[index].midiChannel == channel;
    }
    if(e.fromUi())return index==focus_;
    const bool matched=liveChannels_[channel];
    return matched?tracks_[index].midiChannel==channel:index==focus_;
  }
  struct PanCoefficients {
    double pan=0;
    float c=0,s=1;
    void set(double value) noexcept {
      constexpr double halfPi=1.57079632679489661923;
      pan=value;
      const double angle=(pan<=0?pan+1:pan)*halfPi;
      c=static_cast<float>(std::cos(angle));
      s=static_cast<float>(std::sin(angle));
    }
  };
  struct MixMatrix {
    float ll=0,lr=0,rl=0,rr=0;
    bool operator==(const MixMatrix& o) const noexcept {return ll==o.ll&&lr==o.lr&&rl==o.rl&&rr==o.rr;}
    void approach(const MixMatrix& t,float step) noexcept {
      const auto next=[step](float v,float target){
        const float updated=v+(target-v)*step;
        return std::abs(v-target)<1e-6f||updated==v?target:updated;
      };
      ll=next(ll,t.ll);lr=next(lr,t.lr);rl=next(rl,t.rl);rr=next(rr,t.rr);
    }
  };
  struct RetiredEffects {
    std::unique_ptr<Engine> engine;
    MixMatrix mix;
    int elapsed=0,remaining=0;
  };
  std::array<RetiredEffects,maxLiveTracks> tails_{};
  double rate_,master_=1,anchor_=0,bpm_=0;
  const size_t liveBudget_;
  StudioClock localClock_;
  std::shared_ptr<const std::string> continuityProject_;
  uint64_t localSampleFrame_=0;
  bool localEnabled_=false,clickEnabled_=false,clickAccent_=false;
  int64_t countInFrames_=0,countInElapsed_=0,clickAge_=-1;
  float clickVolume_=.25f;
  float smooth_;
  std::array<PanCoefficients,maxTracks> panCoefficients_{};
  std::array<MixMatrix,maxTracks> mixCurrent_{};
  std::array<bool,maxTracks> mixReady_{};
  std::array<float,maxTracks> automationGate_{};
  std::array<bool,maxTracks> automationGateReady_{};
  size_t automationPoints_=0;
  std::array<std::array<StudioDeviceAutomationLane,studioDeviceAutomationDefs.size()>,maxTracks> deviceAutomation_{};
  std::array<bool,17> liveChannels_{};
  int64_t elapsed_=0;
  bool playing_=false;
  size_t count_=0,focus_=0,liveCount_=0,frozenCount_=0,frozenSamples_=0;
  bool pageMiss_=false;
  int pageBank_=0;
  double frozenBpm_=0;
  std::array<StudioPlaybackTrack,maxTracks> tracks_{};
  std::array<size_t,maxTracks> cursors_{};
  std::array<float,scratchFrames> scratchL_{},scratchR_{};
};
} // namespace sy1::rebuild
