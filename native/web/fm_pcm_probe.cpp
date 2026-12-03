#include "../dsp/fm.hpp"
#include <cstdio>
#include <cmath>
#include <algorithm>
int main(int argc,char** argv){
 if(argc!=2)return 2;auto* out=std::fopen(argv[1],"wb");if(!out)return 3;
 for(double rate:{44100.,48000.,96000.})for(int algo=1;algo<=8;++algo)for(int block:{32,128,257}){
  wa::Context c;c.sampleRate=rate;sy1::FmWorklet e(&c);
  e.param("fmAlgo",double(algo));e.param("fmFeedback",.7);e.param("fmTone",.6);e.snap();
  float l[257],r[257];
  for(int i=0;i<8192;){
   if(i==0)for(int j=0;j<8;++j)e.nativeNoteOn(j+1,44+j*3,j*2,.9,0,0);
   if(i==1024){e.param("op2Ratio",2.7);e.param("op1A",.04);e.param("op2D",.15);e.param("op3R",.08);}
   if(i==2048)e.nativeGlideTo(1,65,-30,.15);
   if(i==3072)e.message("mod",0,0,0,0,0,0,0,.7);
   if(i==4096)e.message("bend",0,0,0,0,0,0,0,.5);
   if(i==5120){e.param("fmAlgo",double(9-algo));e.param("fmTone",.95);e.param("op1D",.25);e.param("op2R",.12);}
   if(i==6144)for(int j=1;j<=8;++j)e.nativeNoteOff(j,j%2==0);
   int n=std::min(block,1024-i%1024);std::fill_n(l,n,0.f);std::fill_n(r,n,0.f);e.renderContinuous(l,r,n);
   for(int j=0;j<n;++j)if(!std::isfinite(l[j])||!std::isfinite(r[j]))return 4;
   if(std::fwrite(l,sizeof(float),n,out)!=size_t(n)||std::fwrite(r,sizeof(float),n,out)!=size_t(n))return 5;i+=n;
  }
 }
 return std::fclose(out)?6:0;
}
