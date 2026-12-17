// Offline callback budget probe, NOT browser or real-device acceptance.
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
#if defined(__linux__)
#include <sys/resource.h>
#include <sched.h>
#endif
using sy1::rebuild::Engine;
static void require(bool v){if(!v){std::fprintf(stderr,"Invalid render/setup\n");std::exit(2);}}
static double cpu(){
#if defined(CLOCK_THREAD_CPUTIME_ID)
 timespec t{};if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0)return t.tv_sec*1e6+t.tv_nsec/1e3;
#endif
 return -1;
}
int main(int argc,char**argv){const int seconds=argc>1?std::atoi(argv[1]):10;require(seconds>0&&seconds<=1800);
 bool strict=false,forensics=false,automation=false;
 int block=128;
 for(int arg=2;arg<argc;++arg){
  if(std::strcmp(argv[arg],"--require-deadlines")==0)strict=true;
  else if(std::strcmp(argv[arg],"--automation")==0)automation=true;
#if defined(__linux__)
  else if(std::strcmp(argv[arg],"--forensics")==0)forensics=true;
#endif
  else if(std::strcmp(argv[arg],"--block")==0&&arg+1<argc){
   char* end=nullptr;
   const auto parsed=std::strtol(argv[++arg],&end,10);
   require(*end=='\0'&&(parsed==32||parsed==64||parsed==128||parsed==256));
   block=static_cast<int>(parsed);
  }else require(false);
 }
 std::printf("WORKLOAD automation=%d\n",automation?1:0);
 bool passed=true;
 for(double rate:{44100.,48000.}){
  constexpr double bpm=120,beats=4;const int length=int(rate*seconds);
  require(sy1_web_init(rate));
  for(int t=0;t<4;++t){
   require(sy1_web_track(t==3?Engine::analogDrumProgram:t,.35,(t-1.5)/3,0,0,t+1));
   if(t<3){for(int tick=0;tick<1920;tick+=240)for(int k:{0,4,7,12,16,19}){
    require(sy1_web_event(tick,144,48+t*2+k,96));require(sy1_web_event(tick+180,128,48+t*2+k,0));
   }}else{for(int tick=0;tick<1920;tick+=120){int note=tick%480==0?36:42;require(sy1_web_event(tick,144,note,104));require(sy1_web_event(tick+60,128,note,0));}}
   require(sy1_web_commit_track());
   if(automation){
    // Dense linear and stepped lanes spanning the loop, including a final
    // endpoint. Keep the same voices, score and mixer changes as the control.
    for(int tick=0;tick<=1920;tick+=30){
     const int p=tick/30;
     require(sy1_web_automation_point(t,0,tick,.18+.18*((p+t*3)%9)/8.,p%5==0));
     require(sy1_web_automation_point(t,1,tick,-.8+1.6*((p+t*5)%17)/16.,p%7==0));
    }
   }
  }
  require(sy1_web_ready(0,-9));require(sy1_web_transport(0,bpm,1,1,0,beats));
  double budget=block*1e6/rate,wallPeak=0,cpuPeak=0,peak=0;uint64_t hash=14695981039346656037ull;unsigned wallMiss=0,cpuMiss=0,clipped=0,blocks=0,cpuCount=0;std::vector<double> times,cpuTimes;times.reserve(length/block+1);cpuTimes.reserve(length/block+1);
  struct Late {
   int frame, frames; unsigned callback; double wall, thread, budget;
   long voluntary=0,involuntary=0,minor=0,major=0;
   int coreStart=-1,coreEnd=-1;
  };
  std::vector<Late> late;late.reserve(length/block+1);
  for(int i=0;i<length;i+=block){int n=std::min(block,length-i);double limit=n*1e6/rate;
#if defined(__linux__)
   rusage prior{};int priorCore=-1;
   if(forensics){priorCore=sched_getcpu();require(getrusage(RUSAGE_THREAD,&prior)==0);}
#endif
   double cs=cpu();auto start=std::chrono::steady_clock::now();
   if(blocks%8==0){require(sy1_web_mixer(0,.25+.1*std::sin(blocks*.1),-.2,0,0));require(sy1_web_apply_mixer(-9,0));}
   require(sy1_web_render_clocked(n,0));auto end=std::chrono::steady_clock::now();double ce=cpu();double us=std::chrono::duration<double,std::micro>(end-start).count();times.push_back(us);wallPeak=std::max(wallPeak,us);wallMiss+=us>limit;
   if(cs>=0&&ce>=cs){++cpuCount;cpuTimes.push_back(ce-cs);cpuPeak=std::max(cpuPeak,ce-cs);cpuMiss+=ce-cs>limit;}
   if(us>limit||(cs>=0&&ce>=cs&&ce-cs>limit)){
    Late entry{i,n,blocks,us,cs>=0&&ce>=cs?ce-cs:-1.,limit};
#if defined(__linux__)
    if(forensics){
     rusage after{};require(getrusage(RUSAGE_THREAD,&after)==0);
     entry.voluntary=after.ru_nvcsw-prior.ru_nvcsw;entry.involuntary=after.ru_nivcsw-prior.ru_nivcsw;
     entry.minor=after.ru_minflt-prior.ru_minflt;entry.major=after.ru_majflt-prior.ru_majflt;
     entry.coreStart=priorCore;entry.coreEnd=sched_getcpu();
    }
#endif
    late.push_back(entry);
   }
   for(int j=0;j<n;++j)for(float x:{sy1_web_left()[j],sy1_web_right()[j]}){require(std::isfinite(x));uint32_t bits;std::memcpy(&bits,&x,sizeof(bits));hash=(hash^bits)*1099511628211ull;peak=std::max(peak,double(std::abs(x)));clipped+=std::abs(x)>1;}
   ++blocks;
  }
  for(const auto& x:late){
   std::printf("LATE rate=%.0f block=%d callback=%u frame=%d frames=%d mixer=%d wall_us=%.2f cpu_us=%.2f budget_us=%.2f",rate,block,x.callback,x.frame,x.frames,x.callback%8==0,x.wall,x.thread,x.budget);
   if(forensics)std::printf(" context_switches=%ld/%ld faults=%ld/%ld cpu=%d/%d",
     x.voluntary,x.involuntary,x.minor,x.major,x.coreStart,x.coreEnd);
   std::putchar('\n');
  }
  std::sort(times.begin(),times.end());std::sort(cpuTimes.begin(),cpuTimes.end());require(peak>0);
  const auto cpuP99=cpuTimes.empty()?-1.:cpuTimes[(cpuTimes.size()-1)*99/100];std::printf("%.0f Hz / %d samples / %ds simulated / 4 tracks: callbacks=%u, budget=%.2f us, wall p99=%.2f us peak=%.2f us misses=%u, thread CPU p99=%.2f us peak=%.2f us misses=%u/%u, PCM peak=%.6f clipped=%u\n",rate,block,seconds,blocks,budget,times[(times.size()-1)*99/100],wallPeak,wallMiss,cpuP99,cpuPeak,cpuMiss,cpuCount,peak,clipped);
  passed=passed&&wallMiss==0&&cpuCount==blocks&&cpuMiss==0&&clipped==0;
  std::printf("PCM hash=%016llx\n",static_cast<unsigned long long>(hash));sy1_web_destroy();
 }
 if(strict&&!passed){std::fflush(stdout);std::fprintf(stderr,"FAIL: callback deadline or clipping gate; do not promote candidate.\n");return 1;}
 return 0;
}
