#include "../vst3_linear_events.hpp"
#include <array>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <memory>
#include <vector>
using namespace sy1::rebuild;
struct Source {
  int n,b; std::array<uint8_t,3> cc{0xb0,74,70};
  unsigned queueCount()const{return 2;}
  unsigned pointCount(unsigned)const{return 3;}
  std::string_view key(unsigned q)const{return q?"res":"cutoff";}
  bool point(unsigned q,unsigned i,HostParameterPoint& p)const{
    const int offsets[]={0,n/3,n-1};
    double x=double((b*13+i*17+q*11)%101)/100.;
    p={offsets[i],x};return true;
  }
  unsigned midiCount()const{return b%5==0?1:0;}
  bool midi(unsigned,HostMidiPoint& p)const{p={n/2,cc.data(),3};return true;}
};
int main(){
 for(double rate:{44100.,48000.})for(int program:{0,1})for(int size:{32,64,127,256}){
  auto a=std::make_unique<Engine>(rate),b=std::make_unique<Engine>(rate);
  for(auto* e:{a.get(),b.get()}){e->selectProgram(program);e->setProductChoice("oriental","off");e->setProductChoice("arpOn","off");e->setProductChoice("polyMode","poly");for(uint8_t n:{48,55,60,64,67,72}){uint8_t m[]={0x90,n,100};e->midi(m,3);}}
  std::array<double,2> last{a->normalizedHostTarget("cutoff"),a->normalizedHostTarget("res")},last2=last;
  std::array<float,256> al{},ar{},bl{},br{};uint64_t oldCalls=0,newCalls=0;
  double oldUs=0,newUs=0;
  for(int k=0;k<512;++k){
    int n=k%7==0?size-1:size;Source s{n,k};
    auto run=[&](Engine& engine,auto& l,auto& r,auto& state,bool optimized){
      auto now=std::chrono::steady_clock::now();
      auto q=renderVst3LinearEvents<2>(engine,l.data(),r.data(),n,s,[&](auto key){return state[key=="res"];},[&](auto key,double v){state[key=="res"]=v;},ApplyNormalizedParameter{},ContinuousVst3Parameter{},[&](auto key){return optimized?engine.tickSmoothedFilterPhase(key):-1;});
      assert(!q.rejected&&!q.overflow); double us=std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now()-now).count();
      if(optimized){newUs+=us;newCalls+=q.appliedParameters;}else{oldUs+=us;oldCalls+=q.appliedParameters;}
    };
    run(*a,al,ar,last,false);run(*b,bl,br,last2,true);
    for(int i=0;i<n;++i){if(al[i]!=bl[i]||ar[i]!=br[i]){std::fprintf(stderr,"PCM mismatch rate=%g program=%d size=%d block=%d sample=%d %.9g %.9g\n",rate,program,size,k,i,al[i],bl[i]);return 2;}}
    assert(last==last2);
  }
  assert(newCalls<oldCalls/4);
  std::printf("PASS exact PCM %.0f Hz program %d block %d: setters %llu -> %llu, wall %.2f -> %.2f ms\n",rate,program,size,(unsigned long long)oldCalls,(unsigned long long)newCalls,oldUs/1000,newUs/1000);
 }
}
