#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <string_view>

namespace sy1::rebuild {
// Fixed-capacity port of src/engine/arp.ts. The engine sample clock, rather
// than a timer/lookahead queue, drives steps and gates. No heap work in tick.
class Arpeggiator {
 public:
  explicit Arpeggiator(double sampleRate) : rate_(sampleRate) {}
  bool enabled() const noexcept { return enabled_; }
  template<class F> void visitActiveVoices(F visit) const noexcept {
    for (const auto& v : voices_) if (v.id) visit(v.id, v.note);
  }
  using Observer = void (*)(void*,uint64_t,int,double,bool) noexcept;
  void observe(void* context,Observer observer) noexcept {context_=context;observer_=observer;}

  void reset() noexcept {
    count_=0; step_=0; pos_=-1; dir_=1; running_=false;
    for(auto& v: voices_) v={};
  }
  void defaults() noexcept {
    reset(); enabled_=false; latch_=false; mode_=Mode::Up; division_=eucDivision_=6;
    octaves_=1; gate_=.6; swing_=0; rings_={{{16,5,0,0,true},{12,4,0,0,true},{7,3,0,1,true}}};
  }
  bool set(std::string_view key, std::string_view value) noexcept {
    if(key=="arpOn") enabled_=value=="on";
    else if(key=="hold") latch_=value=="on";
    else if(key=="arpMode") mode_=value=="down"?Mode::Down:value=="updown"?Mode::UpDown:value=="played"?Mode::Played:value=="random"?Mode::Random:value=="euclid"?Mode::Euclid:Mode::Up;
    else if(key.size()==6 && key.substr(0,3)=="euc" && key[3]>='1' && key[3]<='3' && key.substr(4)=="On") rings_[key[3]-'1'].on=value!="off";
    else return false;
    return true;
  }
  bool set(std::string_view key, double value) noexcept {
    if(!std::isfinite(value)) return false;
    auto integer=[&](int lo,int hi){return static_cast<int>(std::round(std::clamp(value,double(lo),double(hi))));};
    if(key=="arpRate") division_=integer(1,8);
    else if(key=="eucRate") eucDivision_=integer(1,8);
    else if(key=="arpOct") octaves_=integer(1,4);
    else if(key=="arpGate") gate_=std::clamp(value,.05,1.);
    else if(key=="arpSwing") swing_=std::clamp(value,0.,.6);
    else if(key.size()>4 && key.substr(0,3)=="euc" && key[3]>='1' && key[3]<='3') {
      auto& r=rings_[key[3]-'1']; const auto field=key.substr(4);
      if(field=="Steps") r.steps=integer(1,16);
      else if(field=="Pulses") r.pulses=integer(0,16);
      else if(field=="Rot") r.rot=integer(0,15);
      else if(field=="Oct") r.oct=integer(-2,2);
      else return false;
    } else return false;
    return true;
  }
  void tempo(double bpm) noexcept { if(std::isfinite(bpm)&&bpm>=10&&bpm<=1000) bpm_=bpm; }
  // PPQ is block-start position. Use it only to align a newly started phrase.
  void hostPosition(double ppq, bool playing, uint64_t frame) noexcept {
    hostSynced_=playing&&std::isfinite(ppq); hostPpq_=ppq; hostFrame_=frame;
  }
  void noteOn(int note, double vel, uint64_t frame) noexcept {
    for(unsigned i=0;i<count_;++i) if(held_[i].note==note) {
      if(latch_&&!held_[i].physical) { erase(i); if(!count_) running_=false; }
      else held_[i].physical=true;
      return;
    }
    if(count_==held_.size()) return;
    held_[count_++]={note,vel,true};
    if(!running_) {
      beginPhrase(frame);
    }
  }
  void noteOff(int note) noexcept {
    for(unsigned i=0;i<count_;++i) if(held_[i].note==note) {
      held_[i].physical=false; if(!latch_) erase(i); break;
    }
    if(!count_) running_=false;
  }
  template<class Off> void clear(Off off,uint64_t frame=0) noexcept {
    for(auto& v:voices_) if(v.id) {off(v.id);if(observer_)observer_(context_,frame,v.note,0,false);}
    reset();
  }
  // A loop/start boundary resets generated gates, not the held chord.
  template<class Off> void restartAt(double ppq,uint64_t frame,Off off) noexcept {
    for(auto& v:voices_)if(v.id){off(v.id);v={};}
    hostPosition(ppq,true,frame);
    running_=false;
    if(count_)beginPhrase(frame);
  }
  // First sample offset with any scheduled event, or the end of this span.
  uint64_t nextEvent(uint64_t frame,uint64_t end) const noexcept {
    if(!running_ && anyVoice()) return frame;
    if(running_) end=std::min(end,eventFrame());
    for(const auto& v:voices_) if(v.id) end=std::min(end,v.off);
    return std::max(frame,end);
  }
  template<class On,class Off> void tick(uint64_t frame,On on,Off off) noexcept {
    for(auto& v:voices_) if(v.id && (!running_||v.off<=frame)) {off(v.id);if(observer_)observer_(context_,frame,v.note,0,false);v={};}
    if(!running_||eventFrame()>frame) return;
    const double dur=60*rate_/bpm_*division();
    const uint64_t offFrame=frame+std::max<uint64_t>(1,static_cast<uint64_t>(std::llround(dur*gate_*.98)));
    auto play=[&](int note,double vel){
      if(note<0||note>127) return;
      auto it=std::find_if(voices_.begin(),voices_.end(),[](const Voice& v){return !v.id;});
      if(it==voices_.end()){it=std::min_element(voices_.begin(),voices_.end(),[](const Voice& a,const Voice& b){return a.off<b.off;});off(it->id);if(observer_)observer_(context_,frame,it->note,0,false);}
      *it={on(note,vel),offFrame,note};
      if(it->id&&observer_)observer_(context_,frame,note,vel,true);
    };
    std::array<int,128> chord{};
    for(unsigned i=0;i<count_;++i) chord[i]=held_[i].note;
    if(mode_!=Mode::Played) std::sort(chord.begin(),chord.begin()+count_);
    if(mode_==Mode::Euclid) {
      for(unsigned r=0;r<rings_.size();++r){const auto& ring=rings_[r];const int local=step_%ring.steps;
        if(!ring.on||!hit(ring,local)) continue;
        int first=0;while(first<ring.steps&&!hit(ring,first))++first;
        const int note=chord[r%count_];play(note+12*ring.oct,velocity(note)*(first==local?1.:.78));}
    } else {
      const int n=count_*octaves_;
      if(mode_==Mode::Random){random_^=random_<<13;random_^=random_>>17;random_^=random_<<5;pos_=random_%n;}
      else if(mode_==Mode::Down) pos_=pos_<=0||pos_>=n?n-1:pos_-1;
      else if(mode_==Mode::UpDown){if(n==1)pos_=0;else{pos_+=dir_;if(pos_>=n){dir_=-1;pos_=n-2;}if(pos_<0){dir_=1;pos_=1;}}}
      else pos_=(pos_+1)%n;
      const int note=chord[pos_%count_]+12*(pos_/count_);play(note,velocity(note));
    }
    ++step_; nextBase_+=dur;
    // A tempo change may place a pending swung step in the past. Never spin.
    if(eventFrame()<=frame) nextBase_=double(frame)+dur;
  }
 private:
  enum class Mode {Up,Down,UpDown,Random,Played,Euclid};
  struct Held {int note=0;double vel=0;bool physical=false;};
  struct Voice {int id=0;uint64_t off=0;int note=0;};
  void* context_=nullptr;Observer observer_=nullptr;
  struct Ring {int steps,pulses,rot,oct;bool on;};
  std::array<Held,128> held_{}; unsigned count_=0;
  std::array<Voice,8> voices_{};
  std::array<Ring,3> rings_{{{16,5,0,0,true},{12,4,0,0,true},{7,3,0,1,true}}};
  double rate_,bpm_=120,gate_=.6,swing_=0,nextBase_=0,hostPpq_=0;
  uint64_t step_=0,hostFrame_=0; uint32_t random_=0x39a7d27b;
  int division_=6,eucDivision_=6,octaves_=1,pos_=-1,dir_=1;
  Mode mode_=Mode::Up; bool enabled_=false,latch_=false,running_=false,hostSynced_=false;
  void beginPhrase(uint64_t frame) noexcept {
      running_=true; pos_=-1; dir_=1; step_=0;
      nextBase_=double(frame)+.02*rate_;
      if(hostSynced_ && frame>=hostFrame_) {
        const double beat=division();
        const double now=hostPpq_+double(frame-hostFrame_)*bpm_/(60*rate_);
        const double grid=std::ceil(now/beat-1e-9);
        if(std::isfinite(grid) && grid>=0 && grid<1e12) {
          nextBase_=double(frame)+std::max(0.,(grid*beat-now)*60*rate_/bpm_);
          step_=static_cast<uint64_t>(grid);
        }
      }
  }
  double division() const noexcept {constexpr double d[]={4,2,1,.5,1./3,.25,1./6,.125};return d[(mode_==Mode::Euclid?eucDivision_:division_)-1];}
  uint64_t eventFrame() const noexcept {return static_cast<uint64_t>(std::llround(nextBase_+(step_%2?swing_*60*rate_/bpm_*division():0)));}
  bool anyVoice() const noexcept {for(const auto& v:voices_)if(v.id)return true;return false;}
  void erase(unsigned i) noexcept {for(;i+1<count_;++i)held_[i]=held_[i+1];--count_;}
  double velocity(int note) const noexcept {for(unsigned i=0;i<count_;++i)if(held_[i].note%12==note%12)return held_[i].vel;return .8;}
  static bool hit(const Ring& r,int step) noexcept {const int p=std::min(r.steps,r.pulses);const int j=((step-r.rot)%r.steps+r.steps)%r.steps;return (j*p)%r.steps<p;}
};
}
