#include "../product_ui_midi.hpp"
#include "../product_parameter_cache.hpp"
#include <cassert>
#include <cstdio>
#include <vector>
using namespace sy1::rebuild;
int main(){
  ProductUiMidi<> out;using B=std::array<uint8_t,3>;std::vector<B> result;
  const auto drain=[&]{result.clear();out.drain([&](B b){result.push_back(b);});};
  out.event({0x90,60,100});drain();assert(result.empty());
  out.enable(true);out.event({0x90,60,100});out.event({0x90,64,90});drain();assert((result==std::vector<B>{{0x90,60,100},{0x90,64,90}}));
  out.event({0x90,60,80});out.event({0x80,64,0});out.event({0xb0,64,127});out.event({0xe0,0,64});drain();assert((result==std::vector<B>{{0x80,60,0},{0x90,60,80},{0x80,64,0},{0xb0,64,127},{0xe0,0,64}}));
  out.enable(false);drain();assert((result==std::vector<B>{{0xb0,64,0},{0x80,60,0}}));
  out.enable(true);out.event({0x90,61,100});drain();out.event({0x90,61,0});drain();assert((result==std::vector<B>{{0x80,61,0}}));
  out.event({0x90,65,127});drain();out.reset();drain();assert((result==std::vector<B>{{0x80,65,0}}));
  ProductUiMidi<160> small;small.enable(true);for(int i=0;i<1000;++i)small.event({0x90,uint8_t(i%128),100});small.reset();small.drain([](B b){assert(b[1]<128&&b[2]<128);});
  out.event({0x90,60,100},7);
  out.event({0x80,60,0},19);
  int timed=0;
  out.drainTimed([&](int offset,B b){assert(offset==(timed==0?7:19)&&b[0]==(timed==0?0x90:0x80));++timed;});
  assert(timed==2);
  ProductParameterCache<4,8> cache;
  assert(cache.update(0,"cutoff",1000,{},false));assert(!cache.update(0,"cutoff",1000,{},false));assert(cache.update(0,"cutoff",1001,{},false));
  assert(cache.update(0,"res",1001,{},false));assert(cache.update(0,"res",1001,{},false,true));assert(cache.update(0,"res",1001,{},false));
  assert(cache.update(1,"mode",0,"on",true));assert(!cache.update(1,"mode",0,"on",true));assert(cache.update(1,"mode",0,"off",true));
  assert(cache.update(2,"too-long-key",0,{},false));assert(cache.update(2,"too-long-key",0,{},false));cache.reset();assert(cache.update(1,"mode",0,"off",true));
  std::puts("PASS: UI MIDI note ownership, velocity zero, sustain, bend, retrigger, reset and bounded overflow; exact snapshot cache");
}
