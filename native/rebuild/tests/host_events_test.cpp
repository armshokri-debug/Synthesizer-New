#include "../host_events.hpp"
#include <cassert>
#include <memory>
#include <vector>
#include <cstdio>
using namespace sy1::rebuild;
struct Source {
  std::vector<std::pair<std::string_view,std::vector<HostParameterPoint>>> queues;
  std::vector<HostMidiPoint> events;
  unsigned queueCount()const{return queues.size();}
  unsigned pointCount(unsigned q)const{return queues[q].second.size();}
  std::string_view key(unsigned q)const{return queues[q].first;}
  bool point(unsigned q,unsigned i,HostParameterPoint& out)const{out=queues[q].second[i];return true;}
  unsigned midiCount()const{return events.size();}
  bool midi(unsigned i,HostMidiPoint& out)const{out=events[i];return true;}
};
int main(){
 const uint8_t on[]={0x90,60,100},off[]={0x80,60,0};
 for(double rate:{44100.,48000.}){
  auto a=std::make_unique<Engine>(rate),b=std::make_unique<Engine>(rate);
  std::array<float,256> al{},ar{},bl{},br{};
  Source s{{{"cutoff",{{0,.3},{13,.6},{13,.4},{90,.7}}},{"res",{{13,.2},{127,.3}}},{"volume",{{13,.6}}}},{{13,on,3},{180,off,3}}};
  auto result=renderHostEvents(*a,al.data(),ar.data(),256,s);
  assert(result.appliedParameters==7&&result.appliedMidi==2&&!result.rejected&&!result.overflow);
  BlockEvents ref(*b,bl.data(),br.data(),256);
  assert(ref.normalizedParameter(0,"cutoff",.3));
  assert(ref.normalizedParameter(13,"cutoff",.6));assert(ref.normalizedParameter(13,"cutoff",.4));
  assert(ref.normalizedParameter(13,"res",.2));assert(ref.normalizedParameter(13,"volume",.6));assert(ref.midi(13,on,3));
  assert(ref.normalizedParameter(90,"cutoff",.7));assert(ref.normalizedParameter(127,"res",.3));assert(ref.midi(180,off,3));ref.finish();
  assert(al==bl&&ar==br);
  Source malformed{{{"cutoff",{{-1,.3},{20,.5},{10,.5},{256,.5},{30,2}}},{"not-supported",{{24,.3}}}},{{-1,on,3},{50,on,3},{40,off,3},{100,nullptr,3}}};
  result=renderHostEvents(*a,al.data(),ar.data(),256,malformed);
  assert(result.appliedParameters==1&&result.appliedMidi==1&&result.rejected==8);
  result=renderHostEvents<2>(*a,al.data(),ar.data(),256,s);assert(result.overflow&&!result.appliedParameters&&!result.appliedMidi);
 }
 std::puts("PASS: host queue merge, simultaneous-event order, malformed offsets, queue-capacity gate at both rates");
}
