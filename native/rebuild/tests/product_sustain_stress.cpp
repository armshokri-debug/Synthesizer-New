#include "../engine.hpp"
#include <chrono>
#include <cstring>
#include <memory>
#include <cstdio>
#include <cassert>
#include <ctime>
#include <vector>
#include <new>
#include <cstdlib>
namespace {bool scoped=false;unsigned allocs=0,frees=0;}
void* operator new(std::size_t n){if(scoped)++allocs;if(auto p=std::malloc(n?n:1))return p;throw std::bad_alloc{};}
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&scoped)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,std::size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,std::size_t) noexcept{::operator delete(p);}
using namespace sy1::rebuild;
static double micros(){timespec t{};return clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0?t.tv_sec*1e6+t.tv_nsec/1e3:0;}
int main(int argc,char** argv){
 const bool matrix=argc==2&&std::strcmp(argv[1],"--matrix")==0;
 if(argc!=1&&!matrix)return 2;
 for(int frames:{32,64,128,256}){
 if(!matrix&&frames!=32)continue;
 for(double rate:{44100.,48000.})for(int count:{1,4,6,8}){
   if(!matrix&&count!=1&&count!=8)continue;
   std::vector<std::unique_ptr<Engine>> engines;
   for(int i=0;i<count;++i){auto e=std::make_unique<Engine>(rate);e->selectProgram(i%2);e->setProductChoice("oriental","off");e->setProductChoice("arpOn","off");e->setProductChoice("polyMode","poly");std::array<double,128> standard{};e->setProductTuning(standard);for(uint8_t n:{48,55,60,64,67,72}){const uint8_t msg[]{0x90,n,100};e->midi(msg,3);}engines.push_back(std::move(e));}
   uint64_t hash=1469598103934665603ULL;double peak=0,maximum=0,wallMaximum=0,total=0;unsigned late=0,wallLate=0;constexpr int blocks=4096;const double deadline=frames*1e6/rate;
   std::array<std::array<float,256>,8> left{},right{};
   for(int b=0;b<blocks;++b) {
      const auto wallStart=std::chrono::steady_clock::now();
      const double start=micros();
      scoped=true;
      for(int i=0;i<count;++i) {
        auto& e=engines[i];
        if(b<1024||b>=3072){const double x=(b%128)/127.;e->setProductNumber("cutoff",40*std::pow(450.,x));e->setProductNumber("res",.1+17.9*(1-x));}
        e->render(left[i].data(),right[i].data(),frames);
      }
      scoped=false;
      const double elapsed=micros()-start;
      const auto wall=std::chrono::duration<double,std::micro>(std::chrono::steady_clock::now()-wallStart).count();
      maximum=std::max(maximum,elapsed);total+=elapsed;late+=elapsed>deadline;
      wallMaximum=std::max(wallMaximum,wall);wallLate+=wall>deadline;
      // Preserve the deterministic PCM hash without charging verification to DSP.
      for(int i=0;i<count;++i)for(int j=0;j<frames;++j)for(float sample:{left[i][j],right[i][j]}) {
        assert(std::isfinite(sample));peak=std::max(peak,double(std::abs(sample)));
        uint32_t bits;std::memcpy(&bits,&sample,sizeof(bits));hash=(hash^bits)*1099511628211ULL;
      }
   }
   assert(peak>1e-6&&allocs==0&&frees==0);
   std::printf("PCM %.0f %d %016llx\n",rate,count,static_cast<unsigned long long>(hash));
   std::printf("STRESS %.0f Hz %d instances / %d frames: mean %.2f us, peak %.2f us, deadline %.2f us, CPU misses %u/%d, wall misses %u/%d, wall peak %.2f us (excludes PCM verification)\n",rate,count,frames,total/blocks,maximum,deadline,late,blocks,wallLate,blocks,wallMaximum);
 }
 }
 std::puts("PASS: held six-note chords, full cutoff/res sweeps, finite PCM and zero scoped C++ allocations/frees");
}
