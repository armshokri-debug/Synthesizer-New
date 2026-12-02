#pragma once
#include "host_events.hpp"
#include "product_control.hpp"
#include <vector>
#include <atomic>
namespace sy1::rebuild {
// Capability masks: HQ=1, analog=2, FM=4, strings=8, vector=16, drums=32.
struct StudioMacroCapability {std::string_view key;unsigned mask;bool discrete;};
inline constexpr StudioMacroCapability studioMacroCatalog[]={
    {"cutoff",19,false},
    {"res",19,false},
    {"drive",63,false},
    {"eqLow",63,false},
    {"eqMid",63,false},
    {"eqHigh",63,false},
    {"delayTime",63,false},
    {"delayFb",63,false},
    {"delayMix",63,false},
    {"revSize",63,false},
    {"revMix",63,false},
    {"chorusMix",63,false},
    {"chorusRate",63,false},
    {"chorusDepth",63,false},
    {"volume",63,false},
    {"aA",19,false},
    {"aD",19,false},
    {"aR",27,false},
    {"aS",19,false},
    {"arpGate",31,false},
    {"arpOct",31,false},
    {"arpRate",31,false},
    {"arpSwing",31,false},
    {"bendRange",31,false},
    {"drift",3,false},
    {"envAmt",19,false},
    {"euc1Oct",31,false},
    {"euc1Pulses",31,false},
    {"euc1Rot",31,false},
    {"euc1Steps",31,false},
    {"euc2Oct",31,false},
    {"euc2Pulses",31,false},
    {"euc2Rot",31,false},
    {"euc2Steps",31,false},
    {"euc3Oct",31,false},
    {"euc3Pulses",31,false},
    {"euc3Rot",31,false},
    {"euc3Steps",31,false},
    {"eucRate",31,false},
    {"fA",19,false},
    {"fD",19,false},
    {"fR",16,false},
    {"fS",19,false},
    {"filterDrive",3,false},
    {"fmBright",4,false},
    {"fmFeedback",4,false},
    {"fmTone",4,false},
    {"fmVelMod",4,false},
    {"keyTrack",3,false},
    {"lfoDepth",3,false},
    {"lfoRate",3,false},
    {"noise",3,false},
    {"op1A",4,false},
    {"op1D",4,false},
    {"op1Level",4,false},
    {"op1R",4,false},
    {"op1Ratio",4,false},
    {"op1S",4,false},
    {"op2A",4,false},
    {"op2D",4,false},
    {"op2Level",4,false},
    {"op2R",4,false},
    {"op2Ratio",4,false},
    {"op2S",4,false},
    {"op3A",4,false},
    {"op3D",4,false},
    {"op3Level",4,false},
    {"op3R",4,false},
    {"op3Ratio",4,false},
    {"op3S",4,false},
    {"op4A",4,false},
    {"op4D",4,false},
    {"op4Level",4,false},
    {"op4R",4,false},
    {"op4Ratio",4,false},
    {"op4S",4,false},
    {"orbitRate",16,false},
    {"orbitSize",16,false},
    {"osc1Oct",3,false},
    {"osc2Detune",3,false},
    {"osc2Oct",3,false},
    {"osc3Detune",2,false},
    {"osc3Level",2,false},
    {"osc3Oct",2,false},
    {"oscMix",3,false},
    {"rizRate",8,false},
    {"scoop",1,false},
    {"scoopTime",1,false},
    {"strBody",8,false},
    {"strBright",8,false},
    {"strBuzz",8,false},
    {"strCourses",8,false},
    {"strDamp",8,false},
    {"strDecay",8,false},
    {"strDetune",8,false},
    {"strHard",8,false},
    {"strPos",8,false},
    {"strStiff",8,false},
    {"strTone",8,false},
    {"sub",3,false},
    {"tahrir",1,false},
    {"tahrirSpeed",1,false},
    {"uniDetune",1,false},
    {"uniWidth",1,false},
    {"unison",1,false},
    {"vecALevel",16,false},
    {"vecAPw",16,false},
    {"vecBIndex",16,false},
    {"vecBLevel",16,false},
    {"vecBRatio",16,false},
    {"vecCLevel",16,false},
    {"vecCPos",16,false},
    {"vecDLevel",16,false},
    {"vecDVowel",16,false},
    {"vecX",16,false},
    {"vecY",16,false},
    {"velSens",31,false},
    {"vibDelay",1,false},
    {"vibDepth",1,false},
    {"vibRate",1,false},
    {"drumGlue",32,false},
    {"kickTune",32,false},
    {"kickDecay",32,false},
    {"kickTone",32,false},
    {"kickLevel",32,false},
    {"kickPan",32,false},
    {"kickColor",32,false},
    {"kickDrive",32,false},
    {"kickSend",32,false},
    {"snareTune",32,false},
    {"snareDecay",32,false},
    {"snareTone",32,false},
    {"snareLevel",32,false},
    {"snarePan",32,false},
    {"snareColor",32,false},
    {"snareDrive",32,false},
    {"snareSend",32,false},
    {"clapTune",32,false},
    {"clapDecay",32,false},
    {"clapTone",32,false},
    {"clapLevel",32,false},
    {"clapPan",32,false},
    {"clapColor",32,false},
    {"clapDrive",32,false},
    {"clapSend",32,false},
    {"chTune",32,false},
    {"chDecay",32,false},
    {"chTone",32,false},
    {"chLevel",32,false},
    {"chPan",32,false},
    {"chColor",32,false},
    {"chDrive",32,false},
    {"chSend",32,false},
    {"ohTune",32,false},
    {"ohDecay",32,false},
    {"ohTone",32,false},
    {"ohLevel",32,false},
    {"ohPan",32,false},
    {"ohColor",32,false},
    {"ohDrive",32,false},
    {"ohSend",32,false},
    {"tomTune",32,false},
    {"tomDecay",32,false},
    {"tomTone",32,false},
    {"tomLevel",32,false},
    {"tomPan",32,false},
    {"tomColor",32,false},
    {"tomDrive",32,false},
    {"tomSend",32,false},
    {"rimTune",32,false},
    {"rimDecay",32,false},
    {"rimTone",32,false},
    {"rimLevel",32,false},
    {"rimPan",32,false},
    {"rimColor",32,false},
    {"rimDrive",32,false},
    {"rimSend",32,false},
    {"bellTune",32,false},
    {"bellDecay",32,false},
    {"bellTone",32,false},
    {"bellLevel",32,false},
    {"bellPan",32,false},
    {"bellColor",32,false},
    {"bellDrive",32,false},
    {"bellSend",32,false},
    {"osc1Wave",3,true},
    {"osc2Wave",3,true},
    {"osc3Wave",2,true},
    {"filterType",19,true},
    {"lfoTarget",3,true},
    {"lfoShape",3,true},
    {"arpMode",31,true},
    {"euc1On",31,true},
    {"euc2On",31,true},
    {"euc3On",31,true},
    {"strModel",8,true},
    {"riz",8,true},
    {"fmAlgo",4,true},
    {"orbitMode",16,true},
};
inline bool studioMacroSupported(std::string_view key,unsigned mask,bool discrete=false) noexcept {
  for(const auto& e:studioMacroCatalog)if(e.key==key)return e.discrete==discrete&&(e.mask&mask)!=0;
  return false;
}
struct StudioMacroBinding {
  std::string key;
  double lo=0,hi=1,step=0,seed=0;
  bool log=false;
  std::vector<std::string> choices;
  bool discrete() const noexcept {return !choices.empty();}
  bool enabled() const noexcept {return !key.empty();}
  double target(double v) const noexcept {return discrete()?double(productChoiceIndex(v,choices.size())):productNumericValue(v,lo,hi,step,log);}
};
// Coherent, generation-bound audio -> control snapshot. Slots are owned by
// exactly one side; no allocations, waits or retries in the audio callback.
struct StudioMacroState {
  uint64_t generation=0;
  uint16_t mask=0;
  std::array<double,16> values{};
};
class StudioMacroStateMailbox {
 public:
  void publish(const StudioMacroState& state) noexcept {
    slots_[write_]=state;write_=exchange_.exchange(write_|4u,std::memory_order_acq_rel)&3u;
  }
  const StudioMacroState& latest() noexcept {
    if(exchange_.load(std::memory_order_acquire)&4u)read_=exchange_.exchange(read_,std::memory_order_acq_rel)&3u;
    return slots_[read_];
  }
  bool take(StudioMacroState& state) noexcept {
    if(!(exchange_.load(std::memory_order_acquire)&4u))return false;
    read_=exchange_.exchange(read_,std::memory_order_acq_rel)&3u;state=slots_[read_];return true;
  }
  void reset() noexcept {slots_={};write_=0;read_=2;exchange_.store(1,std::memory_order_relaxed);}
 private:
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  std::array<StudioMacroState,3> slots_{};
  std::atomic<unsigned> exchange_{1};unsigned write_=0,read_=2;
};
// Borrow queues for this callback only. Cursor storage is fixed; no host data
// is retained across blocks. Normalized ramps start at the preceding sample.
class StudioMacroBlock {
 public:
  using Bindings=std::array<StudioMacroBinding,16>;
  using Values=std::array<double,16>;
  StudioMacroBlock(const Bindings& bindings,Values& values,int frames) noexcept:bindings_(bindings),values_(values),frames_(frames){}
  template<class Source,class Slot> void prepare(Source& source,Slot slot) noexcept {
    if(source.queueCount()>16){overflow=true;return;}
    source_=&source;point_=+[](void* raw,unsigned q,unsigned i,HostParameterPoint& p) noexcept{return static_cast<Source*>(raw)->point(q,i,p);};
    for(unsigned q=0;q<source.queueCount();++q){
      const auto s=slot(source.key(q));if(s>=16||!bindings_[s].enabled())continue;
      auto& c=cursors_[s];if(c.present){++rejected;continue;}
      c.present=true;c.queue=q;c.size=source.pointCount(q);c.start=values_[s];advance(c);
    }
  }
  bool queued(unsigned s) const noexcept {return cursors_[s].present;}
  void scalar(unsigned s,double value) noexcept {
    if(s>=16||!bindings_[s].enabled()||queued(s)||!std::isfinite(value)||value<0||value>1)return;
    auto& c=cursors_[s];c.present=true;c.valid=true;c.start=values_[s];c.target={0,value};
  }
  // Scan only while a valid ramp/point remains. renderBefore is invoked before
  // the first changed sample, preserving automation-before-MIDI ordering.
  template<class Render> void through(Engine& engine,int end,Render renderBefore) noexcept {
    if(end>=frames_)end=frames_-1;
    for(;nextFrame_<=end;++nextFrame_){
      bool any=false;for(auto& c:cursors_)any|=c.valid;
      if(!any){nextFrame_=end+1;break;}
      for(unsigned s=0;s<16;++s){auto& c=cursors_[s];if(!c.valid)continue;
        double value;
        if(c.target.offset==nextFrame_){
          do{c.origin=nextFrame_;c.start=c.target.value;advance(c);}while(c.valid&&c.target.offset==nextFrame_);
          value=c.start;
        }else if(bindings_[s].discrete())value=c.start;
        else value=c.start+(c.target.value-c.start)*double(nextFrame_-c.origin)/double(c.target.offset-c.origin);
        const auto& b=bindings_[s];
        if(b.target(value)!=b.target(values_[s])){renderBefore(nextFrame_);if(b.discrete()){engine.setProductChoice(b.key,b.choices[productChoiceIndex(value,b.choices.size())]);++applied;}else if(!engine.setLiveParameter(b.key,b.target(value))) {++rejected;continue;}else ++applied;}
        if(values_[s]!=value)touched|=uint16_t(1u<<s);
        values_[s]=value;
      }
    }
  }
  unsigned applied=0,rejected=0;bool overflow=false;uint16_t touched=0;
 private:
  struct Cursor {unsigned queue=0,next=0,size=0;int last=-1,origin=-1;double start=0;HostParameterPoint target{};bool present=false,valid=false;};
  void advance(Cursor& c) noexcept {
    c.valid=false;
    while(c.next<c.size){HostParameterPoint p{};
      if(!point_(source_,c.queue,c.next++,p)||p.offset<0||p.offset>=frames_||p.offset<c.last||!std::isfinite(p.value)||p.value<0||p.value>1){++rejected;continue;}
      c.last=p.offset;c.target=p;c.valid=true;return;
    }
  }
  const Bindings& bindings_;Values& values_;int frames_,nextFrame_=0;
  std::array<Cursor,16> cursors_{};void* source_=nullptr;
  bool(*point_)(void*,unsigned,unsigned,HostParameterPoint&) noexcept=nullptr;
};
}
