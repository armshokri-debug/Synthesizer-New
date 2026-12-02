#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
namespace sy1::audit {
// A transport-independent, deterministic four-note reference sequence.
// Start/stop are controlled by a single native JUCE parameter, not WebView.
class ReferenceSequence {
 public:
  void prepare(double rate) noexcept { period_=std::max<int64_t>(2,std::llround(rate*.5)); gate_=std::max<int64_t>(1,period_/2); position_=0; note_=-1; index_=0; }
  template<class Emit,class Render>
  void process(int frames,bool run,Emit&& emit,Render&& render) noexcept {
    if(frames<=0)return;
    if(!run){if(note_>=0){emit(0,note_,false);note_=-1;}position_=0;index_=0;render(0,frames,-1);return;}
    for(int offset=0;offset<frames;){
      if(position_==0){constexpr int notes[]{60,64,67,72};note_=notes[index_++%4];emit(offset,note_,true);}
      else if(position_==gate_&&note_>=0){emit(offset,note_,false);note_=-1;}
      auto next=position_<gate_?gate_:period_;
      int span=static_cast<int>(std::min<int64_t>(frames-offset,next-position_));
      render(offset,span,note_);offset+=span;position_+=span;
      if(position_==period_)position_=0;
    }
  }
 private:
  int64_t period_=24000,gate_=12000,position_=0;int note_=-1;unsigned index_=0;
};
}
