#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <new>
#include <vector>
namespace { bool scoped=false; unsigned allocs=0,frees=0; }
void* operator new(std::size_t n){if(scoped)++allocs;if(auto p=std::malloc(n?n:1))return p;throw std::bad_alloc{};}
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&scoped)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,std::size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,std::size_t) noexcept{::operator delete(p);}
using sy1::rebuild::Engine;
static void clean(Engine& e){
 e.setProductChoice("osc1Wave","sine");e.setProductChoice("osc2Wave","sine");
 e.setProductChoice("oriental","off");e.setProductChoice("arpOn","off");e.setProductChoice("polyMode","poly");e.setProductChoice("hold","off");e.setProductChoice("filterType","lowpass");
 for(auto k:{"osc1Oct","osc2Oct","oscMix","osc2Detune","sub","noise","drift","lfoDepth","vibDepth","scoop","tahrir","glide","envAmt","drive","delayMix","revMix","chorusMix","eqLow","eqMid","eqHigh"})e.setProductNumber(k,0);
 e.setProductNumber("unison",1);e.setProductNumber("cutoff",18000);e.setProductNumber("res",.7);e.setProductNumber("aA",.001);e.setProductNumber("aD",.01);e.setProductNumber("aS",1);e.setProductNumber("volume",.5);
}
static void render(Engine& e,std::vector<float>& l,std::vector<float>& r){std::fill(l.begin(),l.end(),0.f);std::fill(r.begin(),r.end(),0.f);scoped=true;for(size_t i=0;i<l.size();i+=128)e.render(l.data()+i,r.data()+i,int(std::min<size_t>(128,l.size()-i)));scoped=false;}
static double measure(const std::vector<float>& l,double rate){double first=0,last=0;int n=0;for(size_t i=l.size()/2+1;i<l.size();++i)if(l[i-1]<=0&&l[i]>0){double x=i-1-l[i-1]/double(l[i]-l[i-1]);if(!n)first=x;last=x;++n;}assert(n>4);return rate*(n-1)/(last-first);}
static void pitch(const std::vector<float>& l,double rate,int note,double cents){double expected=440*std::pow(2.,(note-69)/12.+cents/1200.);double actual=measure(l,rate);double err=1200*std::log2(actual/expected);if(std::abs(err)>1)std::fprintf(stderr,"note=%d expected=%f actual=%f cents error=%f\n",note,expected,actual,err);assert(std::abs(err)<1);}
int main(){for(double rate:{44100.,48000.}){
 std::vector<float> l(size_t(rate/2)),r(l.size());std::array<double,128> standard{},quarter{};quarter[62]=-50;
 auto e=std::make_unique<Engine>(rate);clean(*e);e->setProductTuning(standard);render(*e,l,r);
 for(int note=48;note<84;++note){const uint8_t on[]{0x90,uint8_t(note),100},off[]{0x80,uint8_t(note),0};e->midi(on,3);render(*e,l,r);pitch(l,rate,note,0);e->midi(off,3);e->productPanic();render(*e,l,r);}
 // Re-tune a held poly and mono voice without retriggering its attack.
 for(auto mode:{"poly","mono"}){e->setProductChoice("polyMode",mode);const uint8_t on[]{0x90,62,100};e->midi(on,3);render(*e,l,r);pitch(l,rate,62,0);scoped=true;e->setProductTuning(quarter);scoped=false;render(*e,l,r);pitch(l,rate,62,-50);scoped=true;e->setProductTuning(standard);scoped=false;render(*e,l,r);pitch(l,rate,62,0);e->productPanic();render(*e,l,r);}
 // Intentional pitch-bend must still work and center correctly.
 const uint8_t on[]{0x90,62,100}, bend[]{0xe0,0,80},center[]{0xe0,0,64};e->setProductChoice("polyMode","poly");e->setProductNumber("bendRange",2);e->midi(on,3);e->midi(bend,3);render(*e,l,r);pitch(l,rate,62,50);e->midi(center,3);render(*e,l,r);pitch(l,rate,62,0);
 std::printf("PASS: %.0f Hz: measured 36 chromatic notes within 1 cent, live poly/mono tuning reset, pitch bend and center\n",rate);
 }assert(allocs==0&&frees==0);std::puts("PASS: no scoped C++ allocations/frees in tuning updates and render");}
