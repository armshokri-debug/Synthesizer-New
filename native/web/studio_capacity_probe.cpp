// Isolated native capacity characterization, NOT browser or hardware acceptance.
// The diagnostic supplies its own budget independently of the host policy.
#include "studio_abi.h"
#include "../rebuild/engine.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <cstring>
#include <cstdint>
#include <vector>
using sy1::rebuild::Engine;
static void require(bool v){if(!v){std::fprintf(stderr,"Invalid render/setup\n");std::exit(2);}}
static double cpu(){
#if defined(CLOCK_THREAD_CPUTIME_ID)
 timespec t{};if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0)return t.tv_sec*1e6+t.tv_nsec/1e3;
#endif
 return -1;
}
int main(int argc,char**argv){const int seconds=argc>1?std::atoi(argv[1]):10;require(seconds>0&&seconds<=1800);
 bool strict=false;
 int block=128, tracks=4, selectedRate=0;
 for(int arg=2;arg<argc;++arg){
  if(std::strcmp(argv[arg],"--require-deadlines")==0)strict=true;
  else if(std::strcmp(argv[arg],"--block")==0&&arg+1<argc){
   char* end=nullptr;
   const auto parsed=std::strtol(argv[++arg],&end,10);
   require(*end=='\0'&&(parsed==32||parsed==64||parsed==128||parsed==256));
   block=static_cast<int>(parsed);
  }else if((std::strcmp(argv[arg],"--tracks")==0||std::strcmp(argv[arg],"--rate")==0)&&arg+1<argc){
   const bool isTracks=std::strcmp(argv[arg],"--tracks")==0;
   char* end=nullptr;const auto parsed=std::strtol(argv[++arg],&end,10);
   require(*end=='\0'&&(isTracks?(parsed>=1&&parsed<=100):(parsed==44100||parsed==48000)));
   if(isTracks)tracks=static_cast<int>(parsed);else selectedRate=static_cast<int>(parsed);
  }else require(false);
 }
 bool passed=true;
 for(double rate:{44100.,48000.}){
  if(selectedRate&&rate!=selectedRate)continue;
  constexpr double bpm=120,beats=4;const int length=int(rate*seconds);
  require(sy1_web_init_budget(rate,tracks));
  const double gainScale=4.0/std::max(4,tracks);
  for(int t=0;t<tracks;++t){
   const int kind=t%4;
   require(sy1_web_track(kind==3?Engine::analogDrumProgram:kind,.35*gainScale,(kind-1.5)/3,0,0,t%16+1));
   if(kind<3){for(int tick=0;tick<1920;tick+=240)for(int k:{0,4,7,12,16,19}){
    const int note=48+kind*2+k+(t/4)%5;
    require(sy1_web_event(tick,144,note,96));require(sy1_web_event(tick+180,128,note,0));
   }}else{for(int tick=0;tick<1920;tick+=120){int note=tick%480==0?36:42;require(sy1_web_event(tick,144,note,104));require(sy1_web_event(tick+60,128,note,0));}}
   require(sy1_web_commit_track());
  }
  require(sy1_web_ready(0,-9));require(sy1_web_transport(0,bpm,1,1,0,beats));
  double budget=block*1e6/rate,wallPeak=0,cpuPeak=0,peak=0;uint64_t hash=14695981039346656037ull;unsigned wallMiss=0,cpuMiss=0,clipped=0,blocks=0,cpuCount=0;std::vector<double> times,cpuTimes;times.reserve(length/block+1);cpuTimes.reserve(length/block+1);
  struct Late { int frame, frames; unsigned callback; double wall, thread, budget; };
  std::vector<Late> late;late.reserve(length/block+1);
  for(int i=0;i<length;i+=block){int n=std::min(block,length-i);double limit=n*1e6/rate;double cs=cpu();auto start=std::chrono::steady_clock::now();
   if(blocks%8==0){require(sy1_web_mixer(0,(.25+.1*std::sin(blocks*.1))*gainScale,-.2,0,0));require(sy1_web_apply_mixer(-9,0));}
   require(sy1_web_render_clocked(n,0));auto end=std::chrono::steady_clock::now();double ce=cpu();double us=std::chrono::duration<double,std::micro>(end-start).count();times.push_back(us);wallPeak=std::max(wallPeak,us);wallMiss+=us>limit;
   if(cs>=0&&ce>=cs){++cpuCount;cpuTimes.push_back(ce-cs);cpuPeak=std::max(cpuPeak,ce-cs);cpuMiss+=ce-cs>limit;}
   if(us>limit||(cs>=0&&ce>=cs&&ce-cs>limit))late.push_back({i,n,blocks,us,cs>=0&&ce>=cs?ce-cs:-1.,limit});
   for(int j=0;j<n;++j)for(float x:{sy1_web_left()[j],sy1_web_right()[j]}){require(std::isfinite(x));uint32_t bits;std::memcpy(&bits,&x,sizeof(bits));hash=(hash^bits)*1099511628211ull;peak=std::max(peak,double(std::abs(x)));clipped+=std::abs(x)>1;}
   ++blocks;
  }
  for(const auto& x:late)std::printf("LATE rate=%.0f block=%d callback=%u frame=%d frames=%d mixer=%d wall_us=%.2f cpu_us=%.2f budget_us=%.2f\n",rate,block,x.callback,x.frame,x.frames,x.callback%8==0,x.wall,x.thread,x.budget);
  std::sort(times.begin(),times.end());std::sort(cpuTimes.begin(),cpuTimes.end());require(peak>0);
  const auto cpuP99=cpuTimes.empty()?-1.:cpuTimes[(cpuTimes.size()-1)*99/100];std::printf("%.0f Hz / %d samples / %ds simulated / %d tracks: callbacks=%u, budget=%.2f us, wall p99=%.2f us peak=%.2f us misses=%u, thread CPU p99=%.2f us peak=%.2f us misses=%u/%u, PCM peak=%.6f clipped=%u\n",rate,block,seconds,tracks,blocks,budget,times[(times.size()-1)*99/100],wallPeak,wallMiss,cpuP99,cpuPeak,cpuMiss,cpuCount,peak,clipped);
  passed=passed&&wallMiss==0&&cpuCount==blocks&&cpuMiss==0&&clipped==0;
  std::printf("PCM hash=%016llx\n",static_cast<unsigned long long>(hash));sy1_web_destroy();
 }
 if(strict&&!passed){std::fprintf(stderr,"FAIL: callback deadline or clipping gate; do not promote candidate.\n");return 1;}
 return 0;
}
