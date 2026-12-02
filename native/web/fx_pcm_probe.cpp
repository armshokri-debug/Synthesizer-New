// Exact before/after comparison of reference-topology reverb and FX.
#include "../dsp/fx.hpp"
#include <array>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <cmath>
#include <algorithm>
int main(int argc,char** argv) {
 if(argc!=2)return 2;
 auto* output=std::fopen(argv[1],"wb");if(!output)return 2;
 double processing=0; std::size_t samples=0;
 for(double rate:{44100.,48000.,96000.})for(int block:{32,128,257}){
   auto fx=std::make_unique<sy1::ReferenceTopologyFxBus>(rate);
   fx->setParam("revMix",.7);fx->setParam("delayMix",.4);fx->setParam("chorusMix",.3);
   std::array<float,257> l{},r{},sl{},sr{};
   const int length=int(rate*4);
   for(int frame=0;frame<length;){
     if(frame==int(rate)){fx->setParam("revSize",4.);fx->setParam("revMix",.3);fx->setParam("drive",.4);}
     if(frame==int(rate*2)){fx->setParam("revSize",.6);fx->setParam("delayMix",0.);fx->setParam("chorusMix",0.);}
     int end=std::min(length,frame+block);
     for(int boundary:{int(rate),int(rate*2)})if(frame<boundary)end=std::min(end,boundary);
     const int n=end-frame;
     for(int i=0;i<n;++i){double t=(frame+i)/rate; l[i]=t<2?float(.3*std::sin(t*387)+.09*std::sin(t*1234)):0; r[i]=t<1.5?float(.25*std::cos(t*651)+.11*std::sin(t*762)):0;sl[i]=l[i]*.4f;sr[i]=r[i]*.8f;}
     auto start=std::chrono::steady_clock::now();
     fx->process(l.data(),r.data(),n,block==32?sl.data():nullptr,block==32?sr.data():nullptr);
     processing+=std::chrono::duration<double>(std::chrono::steady_clock::now()-start).count();
     for(int i=0;i<n;++i)if(!std::isfinite(l[i])||!std::isfinite(r[i]))return 3;
     if(std::fwrite(l.data(),sizeof(float),n,output)!=std::size_t(n)||std::fwrite(r.data(),sizeof(float),n,output)!=std::size_t(n))return 4;
     samples+=2*n;frame=end;
   }
 }
 if(std::fclose(output))return 4;
 std::printf("samples=%zu, timed FX processing=%.6fs\n",samples,processing);
}
