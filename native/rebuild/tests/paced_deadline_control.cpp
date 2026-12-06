#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <thread>
static double cpuMicros(){
 timespec t{};if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)!=0)std::abort();
 return t.tv_sec*1e6+t.tv_nsec/1e3;
}
int main(){
 using Clock=std::chrono::steady_clock;
 constexpr int blocks=4096;
 for(int frames:{32,64,128,256})for(int rate:{44100,48000}){
  const double budget=frames*1e6/rate;
  double value=.1,maxCpu=0,maxWall=0,maxWake=0,maxCompletion=0;
  unsigned cpuLate=0,wallLate=0,wakeLate=0,completionLate=0;
  const auto origin=Clock::now()+std::chrono::milliseconds(20);
  for(int b=0;b<blocks;++b){
   const auto due=origin+std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double,std::micro>(b*budget));
   std::this_thread::sleep_until(due);
   const auto wallStart=Clock::now();
   const double start=cpuMicros();
   // Fixed computation identical to the earlier 32-frame control. No DSP,
   // dynamic calibration, workload-dependent shortcuts or clock adjustment.
   for(int i=0;i<65536;++i)value=value*.99999+.000002;
   const double cpu=cpuMicros()-start;
   const auto end=Clock::now();
   const double wall=std::chrono::duration<double,std::micro>(end-wallStart).count();
   const double wake=std::max(0.,std::chrono::duration<double,std::micro>(wallStart-due).count());
   const double completion=std::chrono::duration<double,std::micro>(end-due).count();
   cpuLate+=cpu>budget;wallLate+=wall>budget;wakeLate+=wake>budget;completionLate+=completion>budget;
   maxCpu=std::max(maxCpu,cpu);maxWall=std::max(maxWall,wall);maxWake=std::max(maxWake,wake);maxCompletion=std::max(maxCompletion,completion);
  }
  std::printf("CONTROL %d %d cpuMisses=%u wallMisses=%u wakeMisses=%u completionMisses=%u/%d cpuMax=%.2f wallMax=%.2f wakeMax=%.2f completionMax=%.2f checksum=%.9f\n",rate,frames,cpuLate,wallLate,wakeLate,completionLate,blocks,maxCpu,maxWall,maxWake,maxCompletion,value);
  if(!std::isfinite(value)||std::abs(value-.2)>1e-7)return 1;
 }
}
