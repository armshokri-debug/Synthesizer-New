#pragma once
#include "product_host_diagnostics.hpp"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include <cstdint>
#include <cmath>
namespace sy1::rebuild {
// Explicit short MIDI -> VST3 output. No JUCE conversion or hidden truncation.
// The host owns bus activation and the event list. Ordinary MIDI notes use
// the SDK sentinel -1, as JUCE does; channel and pitch identify their gates.
inline bool writeVst3Midi(Steinberg::Vst::IEventList& out,const uint8_t* b,int size,int offset,int frames,double ppq,double tempo,double rate) noexcept {
  using namespace Steinberg; using namespace Steinberg::Vst;
  if(!b||size!=3||offset<0||offset>=frames||b[1]>127||b[2]>127)return false;
  Event e{};e.busIndex=0;e.sampleOffset=offset;
  if(std::isfinite(ppq)&&std::isfinite(tempo)&&std::isfinite(rate)&&rate>0)
    e.ppqPosition=ppq+offset*tempo/(60*rate);
  const auto channel=int16(b[0]&15);const auto type=b[0]&0xf0;
  // VST3 note IDs are optional; negative values other than -1 are not
  // the documented sentinel. No note-expression IDs are generated here.
  constexpr int32 id=-1;
  if(type==0x90&&b[2]) {
    e.type=Event::kNoteOnEvent;e.noteOn.channel=channel;e.noteOn.pitch=int16(b[1]);
    e.noteOn.velocity=float(b[2])/127.f;e.noteOn.noteId=id;e.noteOn.length=0;e.noteOn.tuning=0;
  } else if(type==0x80||(type==0x90&&!b[2])) {
    e.type=Event::kNoteOffEvent;e.noteOff.channel=channel;e.noteOff.pitch=int16(b[1]);
    e.noteOff.velocity=type==0x80?float(b[2])/127.f:0.f;e.noteOff.noteId=id;e.noteOff.tuning=0;
  } else if(type==0xb0||type==0xe0) {
    e.type=Event::kLegacyMIDICCOutEvent;e.midiCCOut.channel=int8(channel);
    e.midiCCOut.controlNumber=type==0xb0?b[1]:uint8(kPitchBend);
    e.midiCCOut.value=int8(type==0xb0?b[2]:b[1]);e.midiCCOut.value2=int8(type==0xe0?b[2]:0);
  } else return false;
  return out.addEvent(e)==kResultOk;
}
template<class Midi> void forwardVst3Midi(Steinberg::Vst::IEventList* out,bool enabled,const Midi& midi,int frames,double ppq,double tempo,double rate,ProductHostDiagnostics& stats) noexcept {
  for(const auto m:midi){
    stats.queued.fetch_add(1,std::memory_order_relaxed);
    if(!out||!enabled){stats.unavailable.fetch_add(1,std::memory_order_relaxed);continue;}
    auto& counter=writeVst3Midi(*out,m.data,m.numBytes,m.samplePosition,frames,ppq,tempo,rate)?stats.accepted:stats.rejected;
    counter.fetch_add(1,std::memory_order_relaxed);
  }
}
}
