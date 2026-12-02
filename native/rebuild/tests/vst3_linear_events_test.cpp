#include "../vst3_linear_events.hpp"
#include <cassert>
#include <memory>
#include <vector>
#include <cstdio>
using namespace sy1::rebuild;
struct Source {
  std::vector<HostParameterPoint> points;
  const uint8_t on[3]={0x90,60,100};
  unsigned count=1;
  unsigned queueCount()const{return count;}
  unsigned pointCount(unsigned)const{return points.size();}
  std::string_view key(unsigned)const{return "volume";}
  bool point(unsigned,unsigned i,HostParameterPoint& p)const{p=points[i];return true;}
  unsigned midiCount()const{return 1;}
  bool midi(unsigned i,HostMidiPoint& p)const{if(i)return false;p={0,on,3};return true;}
};
int main(){
 for(double rate:{44100.,48000.}){
  auto a=std::make_unique<Engine>(rate),b=std::make_unique<Engine>(rate);
  std::array<float,128> al{},ar{},bl{},br{};
  Source s{{{63,.5},{127,1.}}};
  auto result=renderVst3LinearEvents(*a,al.data(),ar.data(),128,s,[](auto){return 0.;});
  assert(result.appliedParameters==128&&result.appliedMidi==1&&!result.rejected&&!result.overflow);
  BlockEvents ref(*b,bl.data(),br.data(),128);
  for(int i=0;i<128;++i){assert(ref.normalizedParameter(i,"volume",double(i+1)/128));if(!i)assert(ref.midi(i,s.on,3));}
  ref.finish();assert(al==bl&&ar==br);
  Source bad{{{-1,.2},{0,.4},{0,.5},{10,.5},{128,.5},{12,2.}}};
  result=renderVst3LinearEvents(*a,al.data(),ar.data(),128,bad,[](auto){return 1.;});
  assert(result.appliedParameters==2&&result.appliedMidi==1&&result.rejected==3);
  // A choice parameter must not switch before the host's discrete point.
  auto choice=std::make_unique<Engine>(rate), choiceRef=std::make_unique<Engine>(rate);
  Source discrete{{{63,.5},{127,1.}}};
  std::array<int,2> offsets{}; unsigned changes=0;
  result=renderVst3LinearEvents(*choice,al.data(),ar.data(),128,discrete,[](auto){return 0.;},
    IgnoreAppliedVst3Parameter{},[&](BlockEvents& block,int offset,std::string_view,double v){
      assert(changes<2);offsets[changes++]=offset;
      return block.action(offset,[&](Engine& e){e.setProductChoice("osc1Wave",v<.75?"square":"triangle");});
    },[](auto){return true;});
  assert(changes==2&&offsets[0]==63&&offsets[1]==127&&result.appliedParameters==2);
  BlockEvents choiceBlock(*choiceRef,bl.data(),br.data(),128);
  choiceBlock.midi(0,discrete.on,3);
  choiceBlock.action(63,[](Engine& e){e.setProductChoice("osc1Wave","square");});
  choiceBlock.action(127,[](Engine& e){e.setProductChoice("osc1Wave","triangle");});
  choiceBlock.finish();assert(al==bl&&ar==br);
  s.count=4;result=renderVst3LinearEvents(*a,al.data(),ar.data(),128,s,[](auto){return 0.;});
  assert(result.overflow&&result.appliedMidi==1&&result.appliedParameters==0);
 }
 std::puts("PASS: VST3 linear normalized ramps, same-sample MIDI, duplicate offsets, malformed points, MIDI survives overflow at both rates");
}
