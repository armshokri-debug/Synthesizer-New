#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <new>
#include <vector>
using namespace sy1::rebuild;
namespace { bool scoped=false; unsigned allocs=0,frees=0; }
void* operator new(std::size_t n){if(scoped)++allocs;if(void* p=std::malloc(n?n:1))return p;throw std::bad_alloc();}
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&scoped)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,std::size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,std::size_t) noexcept{::operator delete(p);}
using Buffers=std::array<std::vector<float>,4>;
Buffers render(double rate,int block,unsigned pad,bool choke=false,double send=0.25,double pan=0,AnalogDrums::Model model=AnalogDrums::Model::Analog){
  auto kit=std::make_unique<AnalogDrums>(rate);kit->setModel(model);const int end=static_cast<int>(rate*.5),offset=137,chokeAt=static_cast<int>(rate*.10);
  Buffers x;for(auto& b:x)b.resize(end);
  auto p=kit->patch(static_cast<AnalogDrums::Pad>(pad));p.send=send;p.pan=pan;kit->setPatch(static_cast<AnalogDrums::Pad>(pad),p);
  // Choke test closes a silent hat to isolate open-hat attenuation.
  auto h=kit->patch(AnalogDrums::ClosedHat);h.level=0; if(choke)kit->setPatch(AnalogDrums::ClosedHat,h);
  scoped=true;
  for(int frame=0;frame<end;){
    if(frame==offset)assert(kit->trigger(static_cast<AnalogDrums::Pad>(pad),.85));
    if(choke&&frame==chokeAt)assert(kit->trigger(AnalogDrums::ClosedHat,1));
    int limit=std::min(end,frame+block);if(frame<offset)limit=std::min(limit,offset);if(choke&&frame<chokeAt)limit=std::min(limit,chokeAt);
    kit->render(x[0].data()+frame,x[1].data()+frame,x[2].data()+frame,x[3].data()+frame,limit-frame);frame=limit;
  }
  scoped=false;assert(kit->overflow()==0);return x;
}
int main(){
 // Reference FEEL and pan bypass: do not attenuate centred mono hits by 3 dB.
 constexpr double feel[]={.6,1.,1.,.8,.6,.4,.5,.5,.45};
 for(unsigned m=0;m<9;++m)assert(AnalogDrums::velocityFeel(static_cast<AnalogDrums::Model>(m))==feel[m]);
 for(double p:{-.01,0.,.01}){auto g=AnalogDrums::panGains(p);assert(g[0]==1&&g[1]==1);}
 for(double p:{-.8,-.02,.02,.8}){auto g=AnalogDrums::panGains(p);assert(std::abs(g[0]*g[0]+g[1]*g[1]-1)<1e-12);}

 for(double rate:{44100.,48000.}){
  for(unsigned p=0;p<AnalogDrums::Count;++p){auto a=render(rate,32,p);for(int b:{64,128,256,257})assert(a==render(rate,b,p));
   double peak=0;for(std::size_t i=0;i<a[0].size();++i){for(auto& x:a)assert(std::isfinite(x[i]));if(i<137)for(auto& x:a)assert(x[i]==0);peak=std::max(peak,std::abs(double(a[0][i])));assert(a[2][i]==a[0][i]*.25f);assert(a[3][i]==a[1][i]*.25f);}assert(peak>1e-4);}
  for(unsigned m=1;m<Engine::drumModelCount;++m)for(unsigned p=0;p<AnalogDrums::Count;++p){auto model=static_cast<AnalogDrums::Model>(m);auto a=render(rate,32,p,false,.25,0,model);for(int b:{64,128,256,257})assert(a==render(rate,b,p,false,.25,0,model));double peak=0;for(auto& x:a)for(auto y:x){assert(std::isfinite(y));peak=std::max(peak,std::abs(double(y)));}assert(peak>1e-4);}
  auto centre=render(rate,64,AnalogDrums::Kick,false,.001,0);auto near=render(rate,64,AnalogDrums::Kick,false,.001,.01);assert(centre==near);for(auto x:centre[2])assert(x==0);for(auto x:centre[3])assert(x==0);
  auto dry=render(rate,64,AnalogDrums::Kick,false,0,-1);for(auto x:dry[1])assert(x==0);for(auto x:dry[2])assert(x==0);for(auto x:dry[3])assert(x==0);
  auto open=render(rate,64,AnalogDrums::OpenHat),closed=render(rate,64,AnalogDrums::OpenHat,true);
  double a=0,b=0;for(int i=int(rate*.15);i<int(rate*.25);++i){a+=open[0][i]*open[0][i];b+=closed[0][i]*closed[0][i];}assert(a>0&&b<a*.001);
  auto e=std::make_unique<Engine>(rate);std::array<float,256> l{},r{};scoped=true;e->selectProgram(Engine::analogDrumProgram);
  const uint8_t kick[]={0x90,36,127};e->midi(kick,3);e->render(l.data(),r.data(),256);assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>.001f;}));
  for(int program=Engine::persianDrumProgram;program<Engine::firstDrumStyleProgram;++program){e->selectProgram(program);e->midi(kick,3);e->render(l.data(),r.data(),256);assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>.001f;}));}
  e->selectProgram(0);const uint8_t note[]={0x90,60,100};e->midi(note,3);e->render(l.data(),r.data(),256);assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>.001f;}));scoped=false;
 }
 assert(allocs==0&&frees==0);std::puts("PASS: 72 pads across nine drum models, five block partitions, two rates, MIDI, send/pan, choke, native engine routing, zero observed scoped C++ allocations/frees");
}
