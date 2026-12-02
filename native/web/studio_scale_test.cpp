// Actual shared C++ ABI. No browser or hardware performance claim.
#include "studio_abi.h"
#include "../rebuild/studio_playback.hpp"
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <new>
#include <limits>
#include <cstring>
#include <cstdint>
using namespace sy1::rebuild;
namespace { bool rt=false;unsigned allocs=0,frees=0; }
void* operator new(size_t n){if(rt)++allocs;if(auto p=std::malloc(n?n:1))return p;throw std::bad_alloc();}
void* operator new[](size_t n){return ::operator new(n);}
void operator delete(void*p)noexcept{if(rt&&p)++frees;std::free(p);}
void operator delete[](void*p)noexcept{::operator delete(p);}
void operator delete(void*p,size_t)noexcept{::operator delete(p);}
void operator delete[](void*p,size_t)noexcept{::operator delete(p);}
using Clip=std::pair<std::vector<float>,std::vector<float>>;
constexpr double bpm=120;
static void source(int t,double volume,double pan,int channel){
 assert(sy1_web_track(t==3?Engine::analogDrumProgram:t,volume,pan,0,0,channel));
 for(int tick=0;tick<1680;tick+=240){
  if(t==3){int note=tick%480?42:36;assert(sy1_web_event(tick,144,note,104));assert(sy1_web_event(tick+60,128,note,0));}
  else for(int k:{0,4,7}){int note=48+t*2+k;assert(sy1_web_event(tick,144,note,96));assert(sy1_web_event(tick+180,128,note,0));}
 }
 assert(sy1_web_commit_track());
}
static Clip cache(double rate,int t){
 assert(sy1_web_init(rate));source(t,1,0,0);assert(sy1_web_ready(0,0));assert(sy1_web_transport(0,bpm,1,0,0,0));
 const int frames=int(rate*2);Clip c{std::vector<float>(frames),std::vector<float>(frames)};
 for(int i=0;i<frames;i+=128){int n=std::min(128,frames-i);rt=true;assert(sy1_web_render_clocked(n,0));rt=false;std::copy_n(sy1_web_left(),n,c.first.data()+i);std::copy_n(sy1_web_right(),n,c.second.data()+i);}
 sy1_web_destroy();return c;
}
static void frozen(const Clip& c,double volume,double pan){
 assert(sy1_web_frozen_begin(int(c.first.size()),bpm,volume,pan,0,0));
 std::copy(c.first.begin(),c.first.end(),sy1_web_frozen_left());std::copy(c.second.begin(),c.second.end(),sy1_web_frozen_right());
 assert(sy1_web_frozen_commit());assert(!sy1_web_frozen_left());
}
static Clip pairRender(double rate,const Clip& c,bool useFrozen,int block){
 assert(sy1_web_init(rate));if(useFrozen)frozen(c,.6,-.3);else source(0,.6,-.3,0);assert(sy1_web_ready(0,-6));assert(sy1_web_transport(0,bpm,1,0,0,0));
 Clip a{std::vector<float>(c.first.size()),std::vector<float>(c.first.size())};
 for(int i=0;i<int(a.first.size());){
  if(i==2048){assert(sy1_web_mixer(0,.25,.4,0,0));assert(sy1_web_apply_mixer(-6,0));}
  if(i==8192){assert(sy1_web_mixer(0,.25,.4,1,0));assert(sy1_web_apply_mixer(-6,0));}
  if(i==16384){assert(sy1_web_mixer(0,.25,.4,0,0));assert(sy1_web_apply_mixer(-6,0));}
  int n=std::min(block,int(a.first.size())-i);for(int edge:{2048,8192,16384})if(i<edge)n=std::min(n,edge-i);
  rt=true;assert(sy1_web_render_clocked(n,0));rt=false;std::copy_n(sy1_web_left(),n,a.first.data()+i);std::copy_n(sy1_web_right(),n,a.second.data()+i);i+=n;
 }
 sy1_web_destroy();return a;
}
static double cpu(){timespec t{};return clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0?t.tv_sec*1e6+t.tv_nsec/1e3:-1;}
static bool scale(double rate,const std::array<Clip,4>& clips,int active,int seconds){
 assert(sy1_web_init(rate));
 for(int i=0;i<100-active;++i)frozen(clips[i%4],.0075,(i%7-3)/4.);
 for(int i=0;i<active;++i)source(i,.1,(i-1.5)/3.,i+1);
 assert(!sy1_web_track(0,.1,0,0,0,0));assert(!sy1_web_frozen_begin(10,bpm,1,0,0,0));
 assert(sy1_web_ready(100-active,-6));
 assert(!sy1_web_transport(0,121,1,1,0,4));assert(sy1_web_transport(0,bpm,1,1,0,4));
 assert(sy1_web_apply_mixer(-6,0));assert(!sy1_web_live(0,144,60,100,1));assert(sy1_web_apply_mixer(-6,100-active));
 const int length=int(rate*seconds),block=128;
 std::vector<double> times;times.reserve(length/block+1);double peak=0,cpuPeak=0,wallPeak=0;unsigned missed=0,wallMissed=0,clipped=0,blocks=0;uint64_t hash=14695981039346656037ull;
 for(int i=0;i<length;i+=block){const int n=std::min(block,length-i);const double budget=n*1e6/rate;
  const double before=cpu();const auto start=std::chrono::steady_clock::now();rt=true;
  if(blocks%64==0){assert(sy1_web_mixer(0,(blocks%128)?0:.0075,(blocks%256)?-.25:.25,0,0));assert(sy1_web_apply_mixer(-6,100-active));}
  if(i==0){assert(sy1_web_live(12,144,72,100,1));}if(i==4096){assert(sy1_web_live(12,128,72,0,1));}
  assert(sy1_web_render_clocked(n,0));rt=false;
  const auto end=std::chrono::steady_clock::now();const double used=cpu()-before,wall=std::chrono::duration<double,std::micro>(end-start).count();
  times.push_back(used);cpuPeak=std::max(cpuPeak,used);wallPeak=std::max(wallPeak,wall);missed+=used>budget;wallMissed+=wall>budget;
  for(int j=0;j<n;++j)for(float v:{sy1_web_left()[j],sy1_web_right()[j]}){assert(std::isfinite(v));uint32_t bits;std::memcpy(&bits,&v,sizeof(bits));hash=(hash^bits)*1099511628211ull;peak=std::max(peak,double(std::abs(v)));clipped+=std::abs(v)>1;}
  ++blocks;
 }
 std::sort(times.begin(),times.end());assert(peak>0);assert(!clipped);
 std::printf("%.0f Hz / 100 tracks (%d live, %d cached) / %ds: %u callbacks, CPU p99 %.2f us peak %.2f us misses %u, wall peak %.2f us misses %u, PCM peak %.5f clipped %u\n",rate,active,100-active,seconds,blocks,times[(times.size()-1)*99/100],cpuPeak,missed,wallPeak,wallMissed,peak,clipped);std::fflush(stdout);
 std::printf("SCALE_PCM %.0f %d %016llx\n",rate,active,static_cast<unsigned long long>(hash));
 sy1_web_destroy();return missed==0&&wallMissed==0;
}
static void rejection(){
 assert(sy1_web_init(48000));assert(!sy1_web_frozen_begin(16777217,bpm,1,0,0,0));assert(sy1_web_frozen_begin(16,bpm,1,0,0,0));sy1_web_frozen_left()[0]=std::numeric_limits<float>::quiet_NaN();assert(!sy1_web_frozen_commit());
 assert(sy1_web_frozen_begin(16,bpm,1,0,0,0));assert(sy1_web_frozen_commit());assert(!sy1_web_frozen_begin(16,121,1,0,0,0));
 for(int i=0;i<4;++i)source(i,.1,0,0);assert(!sy1_web_track(0,1,0,0,0,0));sy1_web_destroy();
}
int main(int argc,char**argv){const int seconds=argc>1?std::atoi(argv[1]):10;assert(seconds>0&&seconds<=1800);bool deadline=true;rejection();
 for(double rate:{44100.,48000.}){
  std::array<Clip,4> clips;for(int t=0;t<4;++t)clips[t]=cache(rate,t);
  const auto ref=pairRender(rate,clips[0],false,128);for(int b:{32,128,256})assert(pairRender(rate,clips[0],true,b)==ref);
  std::printf("PASS %.0f Hz: frozen vs live exact PCM, %zu stereo frames, 3 block sizes, fader/pan/mute edits\n",rate,ref.first.size());std::fflush(stdout);
  deadline=scale(rate,clips,1,seconds)&&deadline;deadline=scale(rate,clips,4,seconds)&&deadline;
 }
 assert(!allocs&&!frees);std::printf("PASS functional 100-track cache capacity, focus/MIDI, tempo/PCM/memory rejection, no allocations=%u frees=%u in exercised callbacks. Deadline gate: %s\n",allocs,frees,deadline?"PASS":"FAIL");return deadline?0:1;
}
