#include "../../dsp/fx.hpp"
#include <array>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <memory>
#include <vector>
using Fx=sy1::ReferenceTopologyFxBus;
using Audio=std::pair<std::vector<float>,std::vector<float>>;
static std::unique_ptr<Fx> make(double rate,bool eco,bool wet=false){
 auto fx=std::make_unique<Fx>(rate);fx->setParam("revMix",wet?.5:0);fx->setParam("delayMix",wet?.5:0);fx->setParam("delayTime",.05);fx->setParam("chorusMix",0);fx->setParam("volume",.7);if(eco)fx->enableStudioEco();return fx;
}
static Audio render(double rate,bool eco,bool wet,int block,bool edits){
 auto fx=make(rate,eco,wet);const int len=int(rate*2);Audio a{std::vector<float>(len),std::vector<float>(len)};
 // Dry impulse when off, then wake on silence, second impulse, fade wet off,
 // then wake again. No hidden delay or reverb history may survive dormancy.
 for(int i:{0,28000}){a.first[i]=.4f;a.second[i]=-.3f;}
 for(int i=0;i<len;){
  if(edits&&i==16000){fx->setParam("revMix",.5);fx->setParam("delayMix",.5);}
  if(edits&&i==36000){fx->setParam("revMix",0);fx->setParam("delayMix",0);}
  if(edits&&i==72000){fx->setParam("revMix",.5);fx->setParam("delayMix",.5);}
  int n=std::min(block,len-i);if(edits)for(int b:{16000,36000,72000})if(i<b)n=std::min(n,b-i);
  fx->process(a.first.data()+i,a.second.data()+i,n);i+=n;
 }
 return a;
}
static double bench(double rate,bool eco){auto fx=make(rate,eco);std::array<float,128> l{},r{};double sum=0;auto start=std::chrono::steady_clock::now();for(int n=0;n<3750;++n){l.fill(.02);r.fill(-.03);fx->process(l.data(),r.data(),128);sum+=l[n%128];}assert(sum>0);return std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-start).count();}
int main(){for(double rate:{44100.,48000.}){
 assert(render(rate,true,false,128,false)==render(rate,false,false,128,false));
 assert(render(rate,true,true,128,false)==render(rate,false,true,128,false));
 auto a=render(rate,true,false,32,true);for(int b:{128,257})assert(a==render(rate,true,false,b,true));
 for(int i=16000;i<28000;++i)assert(std::abs(a.first[i])<1e-8&&std::abs(a.second[i])<1e-8);
 for(int i=72000;i<int(a.first.size());++i)assert(std::abs(a.first[i])<1e-8&&std::abs(a.second[i])<1e-8);
 assert(std::any_of(a.first.begin()+30000,a.first.begin()+35000,[](float x){return std::abs(x)>1e-5;}));
 double base=bench(rate,false),eco=bench(rate,true);std::printf("%.0f Hz dry FX 480k samples: legacy %.2f ms, sleep %.2f ms\n",rate,base,eco);
 }
 std::puts("PASS: inactive wet paths, active effects exact PCM, no stale tails on wake, block invariance at two rates");}
