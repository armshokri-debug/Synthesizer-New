// Exact paired reference-reverb regression: modulation, wrap, lazy reset and decay automation.
#include "../dsp/fx.hpp"
#include <cstdio>
#include <cmath>
#include <memory>
#include <cstdint>
int main(int argc,char** argv){
  if(argc!=2)return 2;
  auto* file=std::fopen(argv[1],"wb");if(!file)return 2;
  for(double rate:{44100.,48000.,96000.}){
    auto reverb=std::make_unique<sy1::ReferenceTopologyReverb>();
    reverb->init(rate);
    uint32_t seed=12345;
    for(int i=0;i<int(rate*3);++i){
      if(i==int(rate*.4))reverb->setSize(.3);
      if(i==int(rate*.9))reverb->setSize(5.5);
      if(i==int(rate*1.3))reverb->discardHistory();
      if(i==int(rate*1.7))reverb->setSize(1.7);
      seed=seed*1664525u+1013904223u;
      double l=(double(seed)/4294967296.-.5)*.4;
      seed=seed*1664525u+1013904223u;
      double r=(double(seed)/4294967296.-.5)*.4;
      if(i>int(rate*2))l=r=0;
      double out[2]{};
      reverb->process(l,r,out[0],out[1]);
      if(!std::isfinite(out[0])||!std::isfinite(out[1])||std::fwrite(out,sizeof(double),2,file)!=2){std::fclose(file);return 1;}
    }
  }
  return std::fclose(file)!=0;
}
