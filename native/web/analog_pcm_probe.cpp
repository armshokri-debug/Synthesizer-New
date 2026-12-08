// Compare with a protected native DSP revision using identical compiler flags.
#include "../dsp/analog.hpp"
#include <algorithm>
#include <cstdio>
#include <cmath>
#include <cstdlib>
int main(int argc,char** argv){
 if(argc!=2)return 2;auto* out=std::fopen(argv[1],"wb");if(!out)return 3;
 for(double rate:{44100.,48000.,96000.})for(const char* mode:{"ladder","lowpass","bandpass","highpass"})for(int block:{32,128,257})for(bool continuous:{false,true}){
  sy1::AnalogEngine e(rate);e.setParam("filterType",mode);e.setParam("osc1Wave","sawtooth");e.setParam("osc2Wave","square");e.setParam("osc3Wave","sine");e.setParam("osc3Level",.3);e.setParam("cutoff",500.);e.setParam("res",12.);e.snapParams();
  float l[257],r[257];
  for(int i=0;i<16384;){
   if(i==0)for(int j=0;j<12;++j)e.noteOn(j+1,40+j*3,j*2,.9,j,0,0);
   if(i==2048)e.setParam("cutoff",15000.);
   if(i==4096){e.setParam("res",17.);e.setMod(.6);}
   if(i==6144){e.setBend(.5);e.glideTo(1,65,-30,.15);}
   if(i==8192){e.setParam("lfoTarget","filter");e.setParam("osc1Wave","sine");}
   if(i==10240)for(int j=1;j<=12;++j)e.noteOff(j,j*2,false);
   int n=std::min(block,2048-i%2048);std::fill_n(l,n,0.f);std::fill_n(r,n,0.f);
   if(continuous)e.renderContinuous(l,r,n);else e.render(l,r,n);
   for(int j=0;j<n;++j)if(!std::isfinite(l[j])||!std::isfinite(r[j]))return 4;
   if(std::fwrite(l,sizeof(float),n,out)!=size_t(n)||std::fwrite(r,sizeof(float),n,out)!=size_t(n))return 5;
   i+=n;
  }
 }
 return std::fclose(out)?6:0;
}
