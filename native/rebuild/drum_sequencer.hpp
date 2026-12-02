#pragma once
#include "drum_patterns.hpp"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <array>

namespace sy1::rebuild {
// Opt-in core pattern playback. MIDI clip playback remains independent. Build
// a bounded schedule on explicit start; no heap operations in the audio path.
class DrumSequencer {
 public:
  explicit DrumSequencer(double rate) noexcept : rate_(rate) {}
  bool start(const DrumPattern& p, double bpm, double swing, double accent,
             uint64_t frame, uint32_t seed=1, double ppq=0) noexcept {
    stop();
    if ((p.length!=12 && p.length!=16)||!std::isfinite(bpm)||bpm<40||bpm>240||
        !std::isfinite(swing)||!std::isfinite(accent)||!std::isfinite(ppq)||ppq<0||ppq>1e9) return false;
    swing=std::clamp(swing,0.,.6);accent=std::clamp(accent,0.,1.);
    const double step=60*rate_/bpm/4.;period_=p.length*step;
    origin_=double(frame)-ppq*4*step;seed_=seed;cycle_=static_cast<uint64_t>(std::floor(ppq*4/p.length));cursor_=0;
    for(unsigned pad=0;pad<8;++pad) for(int i=0;i<p.length;++i){
      const unsigned c=p.cells[pad*16+i], state=c&3, roll=1+((c>>2)&3), probability=25*(1+((c>>5)&3));
      if(!state)continue;
      const double at=(i+(i%2?swing:0))*step;
      const double velocity=state==2?1.:state==3?.3:1-.5*accent;
      auto add=[&](double t,double vel){
        // Match the studio MIDI clip seam policy: clamp grace before start,
        // wrap rolled hits past the last step. Share chance across all hits.
        t=std::max(0.,t);const unsigned wrap=t>=period_;if(wrap)t-=period_;
        events_[count_++]={t,vel,pad,unsigned(i),probability,wrap};
      };
      if(c&16)add(at-.022*rate_,velocity*.45);
      for(unsigned j=0;j<roll;++j)add(at+j*step/roll,velocity*(j?.82:1.));
    }
    std::sort(events_.begin(),events_.begin()+count_,[](const Event& a,const Event& b){
      if(a.offset!=b.offset)return a.offset<b.offset;
      if(a.pad!=b.pad)return a.pad<b.pad;
      return a.step<b.step;
    });
    running_=count_!=0;
    // Ignore elapsed events on a host seek. At most one cycle is skipped.
    if(running_) {
      while(cursor_<count_ && rawFrame()<double(frame)-.5) ++cursor_;
      if(cursor_==count_){cursor_=0;++cycle_;}
    }
    return true;
  }
  void stop() noexcept {running_=false;count_=cursor_=0;}
  bool running() const noexcept{return running_;}
  uint64_t next(uint64_t end) const noexcept {return running_?std::min(end,eventFrame()):end;}
  template<class Trigger> void tick(uint64_t frame,Trigger trigger) noexcept {
    // Caller advances only to next(). At most the fixed schedule's capacity
    // can share one sample, including rounded offsets at the loop seam.
    while(running_&&eventFrame()<=frame){
      const auto& e=events_[cursor_];
      if(cycle_>=e.wrap && accepted(e,cycle_-e.wrap))trigger(e.pad,e.velocity);
      if(++cursor_==count_){cursor_=0;++cycle_;}
    }
  }
 private:
  struct Event {double offset,velocity;unsigned pad,step,probability,wrap;};
  std::array<Event,8*16*5> events_{};
  unsigned count_=0,cursor_=0;double origin_=0;uint64_t cycle_=0;uint32_t seed_=1;
  double rate_,period_=1;bool running_=false;
  double rawFrame() const noexcept {return origin_+double(cycle_)*period_+events_[cursor_].offset;}
  uint64_t eventFrame() const noexcept {
    return static_cast<uint64_t>(std::llround(std::max(0.,rawFrame())));
  }
  bool accepted(const Event& e,uint64_t cycle) const noexcept {
    if(e.probability==100)return true;
    uint64_t x=cycle*0x9e3779b97f4a7c15ULL+seed_+e.pad*16+e.step;
    x=(x^(x>>30))*0xbf58476d1ce4e5b9ULL;x=(x^(x>>27))*0x94d049bb133111ebULL;x^=x>>31;
    return x%100<e.probability;
  }
};
}
