#pragma once
#include "host_events.hpp"

namespace sy1::rebuild {
// VST3 continuous parameter curves use the last value at sample -1 and
// linear interpolation in normalized coordinates. Only continuous controls
// use interpolation; discrete controls change only at explicit host points.
// No heap, locks or ownership of host data. Bounded by frames * MaxQueues
// plus the number of incoming points. Constant spans do not call DSP setters.
struct IgnoreAppliedVst3Parameter {
  void operator()(std::string_view, double) const noexcept {}
};

struct ApplyNormalizedParameter {
  bool operator()(BlockEvents& block, int offset, std::string_view key, double value) const noexcept {
    return block.normalizedParameter(offset,key,value);
  }
};

struct EveryVst3Sample { int operator()(std::string_view) const noexcept { return -1; } };

struct ContinuousVst3Parameter { bool operator()(std::string_view) const noexcept { return false; } };

template<unsigned MaxQueues = 3, class Source, class Initial, class Applied = IgnoreAppliedVst3Parameter,
         class Apply = ApplyNormalizedParameter, class Discrete = ContinuousVst3Parameter,
         class TickPhase = EveryVst3Sample>
HostEventResult renderVst3LinearEvents(Engine& engine, float* l, float* r, int frames,
                                      Source& source, Initial&& initial, Applied&& applied = {}, Apply&& apply = {}, Discrete&& discrete = {}, TickPhase&& tickPhase = {}) noexcept {
  HostEventResult result{};
  BlockEvents block(engine,l,r,frames);
  const auto count=source.queueCount();
  if(count==0) return renderHostEvents<MaxQueues>(engine,l,r,frames,source);
  const bool overflow=count>MaxQueues;
  result.overflow=overflow;
  struct Cursor { unsigned next=0, size=0; int last=-1, origin=-1; double start=0, applied=0; bool pending=false;
    HostParameterPoint target{}; bool valid=false, discrete=false; int phase=-1; };
  std::array<Cursor,MaxQueues> cursors{};
  auto advance=[&](unsigned q) {
    auto& c=cursors[q]; c.valid=false;
    while(c.next<c.size) {
      HostParameterPoint p{};
      if(!source.point(q,c.next++,p)||p.offset<0||p.offset>=frames||p.offset<c.last||!std::isfinite(p.value)||p.value<0||p.value>1){++result.rejected;continue;}
      c.target=p;c.last=p.offset;c.valid=true;return;
    }
  };
  if(!overflow) for(unsigned q=0;q<count;++q){
    auto& c=cursors[q];c.start=c.applied=std::clamp(initial(source.key(q)),0.,1.);
    c.discrete=discrete(source.key(q));
    c.phase=c.discrete ? -1 : tickPhase(source.key(q));
    c.size=source.pointCount(q);advance(q);
  }
  unsigned nextMidi=0;int lastMidi=-1;HostMidiPoint midi{};bool midiValid=false;
  auto advanceMidi=[&]{
    midiValid=false;
    while(nextMidi<source.midiCount()){
      HostMidiPoint p{};
      if(!source.midi(nextMidi++,p)||p.offset<0||p.offset>=frames||p.offset<lastMidi||!p.bytes||p.size!=3||p.bytes[1]>=128||p.bytes[2]>=128){++result.rejected;continue;}
      midi=p;lastMidi=p.offset;midiValid=true;return;
    }
  };
  advanceMidi();
  for(int frame=0;frame<frames;++frame){
    if(!overflow) for(unsigned q=0;q<count;++q){
      auto& c=cursors[q];if(!c.valid)continue;
      const bool explicitPoint=c.target.offset==frame;
      if(c.discrete&&!explicitPoint)continue;
      double value;
      if(explicitPoint){
        // Last value wins for duplicate offsets. Earlier duplicate values
        // have no sample duration and therefore should not drive the DSP.
        do {c.origin=frame;c.start=c.target.value;advance(q);} while(c.valid&&c.target.offset==frame);
        value=c.start;
      }else{
        value=c.start+(c.target.value-c.start)*double(frame-c.origin)/double(c.target.offset-c.origin);
      }
      // For proven tick-smoothed targets, intermediate setters are inaudible.
      // Preserve every tick, MIDI ordering (including CC74/71), last point
      // and last sample so state and the next host ramp remain exact.
      c.pending |= explicitPoint || value!=c.applied;
      c.applied=value; // logical curve advances even when a setter is elided
      if(c.phase>=0 && (c.phase+frame)%sy1::ControlClock::framesPerTick!=0 &&
         !(midiValid&&midi.offset==frame) && frame!=frames-1 && c.valid) continue;
      if(c.pending){
        const auto key = source.key(q);
        if (apply(block,frame,key,value)) {
          ++result.appliedParameters;
          applied(key,value);
        } else ++result.rejected;
        c.pending=false;
      }
    }
    while(midiValid&&midi.offset==frame){
      if(block.midi(frame,midi.bytes,midi.size))++result.appliedMidi;else ++result.rejected;
      advanceMidi();
    }
  }
  block.finish();return result;
}
} // namespace sy1::rebuild
