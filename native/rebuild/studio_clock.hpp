#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
namespace sy1::rebuild {
// Local transport for standalone hosts; DAWs may continue supplying their own
// sample positions. No wall-clock, UI timer, allocation, or cumulative FP drift.
class StudioClock {
 public:
  explicit StudioClock(double rate):rate_(rate){}
  bool configure(double beat,double bpm,bool playing,bool loop,double first,double last,double end=2049.) noexcept {
    if(!std::isfinite(rate_)||rate_<=0||!std::isfinite(end)||end<=0||end>2049||
       !std::isfinite(beat)||beat<0||beat>end||!std::isfinite(bpm)||bpm<20||bpm>400||
       (loop&&(!std::isfinite(first)||!std::isfinite(last)||first<0||last>std::min(2048.,end)||last<=first||beat<first||beat>=last||
          (last-first)*rate_*60/bpm<1)))return false;
    end_=end;anchor_=beat;elapsed_=0;bpm_=bpm;playing_=playing;loop_=loop;first_=first;last_=last;
    boundary_=framesToBoundary(beat);
    loopFrames_=loop?framesToBoundary(first):0;
    reset_=true;cycle_=0;return true;
  }
  bool retime(double bpm) noexcept {
    if(!std::isfinite(bpm)||bpm<20||bpm>400||!playing_)return false;
    span(0);
    if(!playing_)return false;
    anchor_=beat();elapsed_=0;bpm_=bpm;
    boundary_=framesToBoundary(anchor_);loopFrames_=loop_?framesToBoundary(first_):0;
    return true;
  }
  bool beginTake(double bpm,bool loop,double first,double last,double end) noexcept {
    if(!playing_||bpm!=bpm_||loop!=loop_||end!=end_||(loop&&(first!=first_||last!=last_)))return false;
    span(0);
    if(!playing_)return false;
    cycle_=0;
    return true;
  }
  bool sameTimeline(const StudioClock& other) const noexcept {
    return rate_==other.rate_&&bpm_==other.bpm_&&end_==other.end_&&loop_==other.loop_&&
      (!loop_||(first_==other.first_&&last_==other.last_));
  }
  double beat() const noexcept {
    const auto end=loop_?last_:end_;
    if(playing_&&elapsed_>=boundary_)return end;
    return std::min(anchor_+double(elapsed_)*bpm_/(rate_*60),end);
  }
  double bpm() const noexcept {return bpm_;}
  bool playing() const noexcept {return playing_;}
  uint64_t cycle() const noexcept {return cycle_;}
  // Split at the nearest audio sample to the loop end (or project limit).
  int span(int remaining) noexcept {
    if(!playing_)return remaining;
    if(elapsed_>=boundary_){
      if(!loop_){anchor_=end_;elapsed_=0;playing_=false;reset_=true;return remaining;}
      ++cycle_;anchor_=first_;elapsed_=0;boundary_=loopFrames_;reset_=true;
    }
    return static_cast<int>(std::min<int64_t>(remaining,boundary_-elapsed_));
  }
  bool takeReset() noexcept {const bool v=reset_;reset_=false;return v;}
  void advance(int n) noexcept {if(playing_)elapsed_+=n;}
 private:
  double rate_,anchor_=0,bpm_=120,first_=0,last_=0,end_=2049.;
  int64_t framesToBoundary(double beat) const noexcept {
    return std::llround(((loop_?last_:end_)-beat)*rate_*60/bpm_);
  }
  int64_t elapsed_=0,boundary_=0,loopFrames_=0;
  uint64_t cycle_=0;
  bool playing_=false,loop_=false,reset_=false;
};
}
