#include "../vst3_host_source.hpp"
#include "../vst3_block_scope.hpp"
#include <thread>
#include <cassert>
#include <memory>
#include <cstdio>
using namespace Steinberg;
using namespace Steinberg::Vst;
using namespace sy1::rebuild;
#define TEST_FUNKNOWN \
 tresult PLUGIN_API queryInterface(const TUID, void** p) override {*p=nullptr;return kNoInterface;} \
 uint32 PLUGIN_API addRef() override {return 1;} \
 uint32 PLUGIN_API release() override {return 1;}
struct Queue : IParamValueQueue {
 ParamID id; std::array<HostParameterPoint,2> data;
 Queue(ParamID i, std::array<HostParameterPoint,2> d):id(i),data(d){}
 TEST_FUNKNOWN
 ParamID PLUGIN_API getParameterId() override{return id;}
 int32 PLUGIN_API getPointCount() override{return 2;}
 tresult PLUGIN_API getPoint(int32 i,int32& o,ParamValue& v) override {if(i<0||i>=2)return kResultFalse;o=data[i].offset;v=data[i].value;return kResultTrue;}
 tresult PLUGIN_API addPoint(int32,ParamValue,int32&) override{return kNotImplemented;}
};
struct Changes : IParameterChanges {
 Queue cutoff{10,{{{0,.3},{13,.7}}}},res{20,{{{13,.4},{100,.6}}}},unknown{30,{{{0,0},{1,1}}}};
 int32 count=3;
 TEST_FUNKNOWN
 int32 PLUGIN_API getParameterCount() override{return count;}
 IParamValueQueue* PLUGIN_API getParameterData(int32 i) override {switch(i){case 0:return &cutoff;case 1:return &res;case 2:return &unknown;default:return nullptr;}}
 IParamValueQueue* PLUGIN_API addParameterData(const ParamID&,int32&) override{return nullptr;}
};
struct Midi {
 const uint8_t on[3]={0x90,60,100};
 unsigned midiCount()const noexcept{return 1;}
 bool midi(unsigned i,HostMidiPoint& p)const noexcept{if(i)return false;p={13,on,3};return true;}
};
int main(){
 // Owner isolation, nested host calls and independent audio threads.
 struct OwnerStorage { int unused; } one{}, two{};
 auto* first=reinterpret_cast<const juce::AudioProcessor*>(&one);
 auto* second=reinterpret_cast<const juce::AudioProcessor*>(&two);
 Changes scopedChanges;
 assert(!Vst3BlockScope::forOwner(first));
 {
   Vst3BlockScope outer({first,&scopedChanges,nullptr,nullptr});
   assert(Vst3BlockScope::forOwner(first)->changes==&scopedChanges);
   assert(!Vst3BlockScope::forOwner(second));
   std::thread thread([&]{assert(!Vst3BlockScope::forOwner(first)); Vst3BlockScope local({second,nullptr,nullptr,nullptr}); assert(Vst3BlockScope::forOwner(second));});
   thread.join();
   { Vst3BlockScope inner({second,nullptr,nullptr,nullptr}); assert(!Vst3BlockScope::forOwner(first));assert(Vst3BlockScope::forOwner(second)); }
   assert(Vst3BlockScope::forOwner(first)->changes==&scopedChanges);
 }
 assert(!Vst3BlockScope::forOwner(first));
 for(double rate:{44100.,48000.}){
  Changes changes;Midi midi;
  auto resolve=[](ParamID id) noexcept -> std::string_view {return id==10?"cutoff":id==20?"res":"";};
  Vst3HostSource<Midi> source(&changes,midi,resolve);
  assert(source.queueCount()==2&&source.unmappedQueues()==1);
  auto a=std::make_unique<Engine>(rate),b=std::make_unique<Engine>(rate);
  std::array<float,128> al{},ar{},bl{},br{};
  auto result=renderHostEvents(*a,al.data(),ar.data(),128,source);
  assert(result.appliedParameters==4&&result.appliedMidi==1&&!result.rejected&&!result.overflow);
  BlockEvents ref(*b,bl.data(),br.data(),128);
  assert(ref.normalizedParameter(0,"cutoff",.3));assert(ref.normalizedParameter(13,"cutoff",.7));assert(ref.normalizedParameter(13,"res",.4));assert(ref.midi(13,midi.on,3));assert(ref.normalizedParameter(100,"res",.6));ref.finish();
  assert(al==bl&&ar==br);
  changes.count=257;Vst3HostSource<Midi> overflow(&changes,midi,resolve);
  assert(renderHostEvents(*a,al.data(),ar.data(),128,overflow).overflow);
  changes.count=-1;Vst3HostSource<Midi> malformed(&changes,midi,resolve);
  assert(renderHostEvents(*a,al.data(),ar.data(),128,malformed).overflow);
  Vst3HostSource<Midi> empty(nullptr,midi,resolve);assert(empty.queueCount()==0);
  assert(renderHostEvents(*a,al.data(),ar.data(),128,empty).appliedMidi==1);
 }
 std::puts("PASS: actual Steinberg queue interface, ID mapping, offset parity, null and capacity gates at both rates");
}
