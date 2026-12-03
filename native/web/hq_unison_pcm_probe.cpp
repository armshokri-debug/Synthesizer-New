// Paired HQ cache regression: same compiler/fixture for both revisions.
// Tests steady and automated unison width/detune/count, host span splits and
// note/release behavior. No performance or physical-device claim.
#include "../dsp/hq.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>
int main(int argc,char** argv){
 if(argc!=2)return 2;
 auto* f=std::fopen(argv[1],"wb");if(!f)return 3;
 for(double rate:{44100.,48000.,96000.})for(int block:{32,128,257})for(bool continuous:{false,true}){
  sy1::hq::Engine e(rate);
  e.setParam("osc1Wave","sawtooth");e.setParam("osc2Wave","square");
  e.setParam("unison",5.);e.setParam("uniDetune",25.);e.setParam("uniWidth",.7);
  e.setParam("filterType","lp24");e.setParam("res",9.);e.setParam("cutoff",2000.);
  e.snapParams();
  float l[257],r[257];
  for(int i=0;i<16384;){
   if(i==0)for(int j=0;j<6;++j)e.noteOn(j+1,48+j*3,0,.8,0,0,0);
   if(i==2048){e.setParam("uniDetune",4.);e.setParam("uniWidth",.1);}
   if(i==4096)e.setParam("unison",1.);
   if(i==6144){e.setParam("unison",3.);e.setParam("uniWidth",.85);}
   if(i==8192){e.setParam("uniDetune",37.);e.snapParams();}
   if(i==10240){e.setParam("unison",5.);e.setParam("uniWidth",.4);}
   if(i==12288)for(int j=1;j<=6;++j)e.noteOff(j,0,false);
   if(i==14336)e.noteOn(12,72,0,.6,0,0,0);
   const int n=std::min(block,2048-i%2048);std::fill_n(l,n,0.f);std::fill_n(r,n,0.f);
   if(continuous)e.renderContinuous(l,r,n);else e.render(l,r,n);
   for(int j=0;j<n;++j)if(!std::isfinite(l[j])||!std::isfinite(r[j]))return 4;
   if(std::fwrite(l,sizeof(float),n,f)!=size_t(n)||std::fwrite(r,sizeof(float),n,f)!=size_t(n))return 5;
   i+=n;
  }
 }
 return std::fclose(f)?6:0;
}
