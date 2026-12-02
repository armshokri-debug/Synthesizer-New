#pragma once
#include "block_events.hpp"
#include <array>
#include <limits>

namespace sy1::rebuild {
// Merge sorted host parameter queues with the MIDI stream without copying
// events or allocating. The caller retains ownership of both streams.
// Parameters are applied before MIDI at the same offset; queue order is
// preserved for simultaneous parameters. The adapter never calls UI code.
struct HostParameterPoint { int offset = -1; double value = 0; };
struct HostMidiPoint { int offset = -1; const uint8_t* bytes = nullptr; int size = 0; };
struct HostEventResult { unsigned appliedParameters = 0, appliedMidi = 0, rejected = 0; bool overflow = false; };
// Source contract: queueCount(), pointCount(q), key(q), point(q,i,out),
// midiCount(), midi(i,out). Normalized parameters are in [0,1].
// A false return from point()/midi() reports a malformed host event.
// A queue limit is checked BEFORE touching audio/engine state.
template<unsigned MaxQueues = 256, class Source>
HostEventResult renderHostEvents(Engine& engine, float* l, float* r, int frames, Source& source) noexcept {
  HostEventResult result{};
  BlockEvents block(engine,l,r,frames);
  const auto count=source.queueCount();
  if(count>MaxQueues) { result.overflow=true; block.finish(); return result; }
  struct Cursor { unsigned next=0, size=0; int last=-1; HostParameterPoint point{}; bool valid=false; };
  std::array<Cursor,MaxQueues> cursors{};
  auto advance=[&](unsigned q) {
    auto& c=cursors[q]; c.valid=false;
    while(c.next<c.size) {
      HostParameterPoint p{};
      if(!source.point(q,c.next++,p) || p.offset<0 || p.offset>=frames || p.offset<c.last || !std::isfinite(p.value) || p.value<0 || p.value>1) {++result.rejected;continue;}
      c.point=p;c.last=p.offset;c.valid=true;return;
    }
  };
  for(unsigned q=0;q<count;++q){cursors[q].size=source.pointCount(q);advance(q);}
  unsigned nextMidi=0; int lastMidi=-1; HostMidiPoint midi{}; bool midiValid=false;
  auto advanceMidi=[&] {
    midiValid=false;
    while(nextMidi<source.midiCount()) {
      HostMidiPoint p{};
      if(!source.midi(nextMidi++,p)||p.offset<0||p.offset>=frames||p.offset<lastMidi||!p.bytes||p.size!=3||p.bytes[1]>=128||p.bytes[2]>=128){++result.rejected;continue;}
      midi=p;lastMidi=p.offset;midiValid=true;return;
    }
  };
  advanceMidi();
  for(;;) {
    int earliest=midiValid?midi.offset:std::numeric_limits<int>::max();
    unsigned winner=count;
    for(unsigned q=0;q<count;++q) if(cursors[q].valid && (cursors[q].point.offset<earliest || (winner==count && cursors[q].point.offset==earliest))) {
      earliest=cursors[q].point.offset;winner=q;
    }
    if(winner<count){
      const auto p=cursors[winner].point;
      if(block.normalizedParameter(p.offset,source.key(winner),p.value))++result.appliedParameters;else ++result.rejected;
      advance(winner);
    }else if(midiValid){
      if(block.midi(midi.offset,midi.bytes,midi.size))++result.appliedMidi;else ++result.rejected;
      advanceMidi();
    }else break;
  }
  block.finish();return result;
}
} // namespace sy1::rebuild
