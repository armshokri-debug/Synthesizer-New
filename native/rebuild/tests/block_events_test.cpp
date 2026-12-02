#include "../block_events.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>
#include <cstring>
using namespace sy1::rebuild;
int main(int argc,char** argv){
 bool invariant=true;
 for(double rate:{44100.,48000.}){
  auto run=[&](int blockSize,bool manual,int program){
   const bool drum = program == Engine::firstDrumStyleProgram;
   auto e=std::make_unique<Engine>(rate);
   e->selectProgram(program);
   std::vector<float> l(4096),r(4096);
   const uint8_t on[]={0x90,uint8_t(drum?36:60),100}, off[]={0x80,uint8_t(drum?36:60),0};
   const uint8_t second[]={0x90,67,96}, secondOff[]={0x80,67,0};
   const uint8_t mod[]={0xb0,1,99}, bend[]={0xe0,0,85};
   for(int start=0;start<4096;start+=blockSize){
    int n=std::min(blockSize,4096-start),pos=0;
    BlockEvents b(*e,l.data()+start,r.data()+start,n);
    assert(!b.midi(-1,on,3)); assert(!b.midi(n,on,3));
    auto advance=[&](int i){e->render(l.data()+start+pos,r.data()+start+pos,i-pos);pos=i;};
    auto midi=[&](int i,const uint8_t* data){if(manual){advance(i);e->midi(data,3);}else assert(b.midi(i,data,3));};
    auto param=[&](int i,std::string_view k,double v){if(manual){advance(i);assert(e->setLiveParameter(k,v));}else assert(b.parameter(i,k,v));};
    auto event=[&](int t,auto action){if(t>=start&&t<start+n)action(t-start);};
    event(13,[&](int i){midi(i,on);});
    if(!drum)event(31,[&](int i){midi(i,second);});
    event(111,[&](int i){param(i,drum?"kickLevel":"cutoff",drum?.6:700);param(i,drum?"kickPan":"res",drum?.2:4);});
    if(!drum) {
     event(535,[&](int i){midi(i,mod);});
     event(697,[&](int i){midi(i,bend);});
    }
    event(743,[&](int i){param(i,"delayMix",.6);});
    event(819,[&](int i){
      constexpr const char* controls[]={"oscMix","osc3Level","fmTone","strTone","vecX"};
      const char* key=drum?"snareDecay":controls[program];
      if(manual){advance(i);assert(e->setNormalizedLiveParameter(key,.31));}
      else assert(b.normalizedParameter(i,key,.31));
    });
    event(1567,[&](int i){midi(i,off);});
    if(!drum)event(2599,[&](int i){midi(i,secondOff);});
    if(manual)advance(n);else{b.finish();b.finish();assert(!b.midi(0,on,3));}
   }
   for(int i=0;i<13;++i)assert(l[i]==0&&r[i]==0);
   assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>1e-4f;}));
   return std::make_pair(l,r);
  };
  for(int program:{0,1,2,3,4,Engine::firstDrumStyleProgram}){
   auto ref=run(4096,false,program);
   for(int n:{32,64,128,256,257,4096}){
    auto candidate=run(n,false,program);
    assert(candidate==run(n,true,program));
    if(candidate!=ref){
      invariant=false;
      double signal=0,error=0;
      for(int i=0;i<4096;++i){for(auto pair:{std::make_pair(ref.first[i],candidate.first[i]),std::make_pair(ref.second[i],candidate.second[i])}){signal+=double(pair.first)*pair.first;double d=double(pair.first)-pair.second;error+=d*d;}}
      std::printf("BLOCK PARITY FAIL: program %d %.0f Hz / %d samples SNR %.2f dB\n",program,rate,n,10*std::log10(signal/error));
    }
   }
  }
 }
 std::puts("PASS: event cursor equals direct splitting for all five synth engines and the representative drum style");
 // Separate acceptance mode must fail on any observed core block dependence.
 if(invariant)std::puts("PASS: bit-exact host partition invariance for all five synth engines and the representative drum style");
 if(argc>1&&std::strcmp(argv[1],"--require-invariance")==0&&!invariant)return 1;
 return 0;
}
