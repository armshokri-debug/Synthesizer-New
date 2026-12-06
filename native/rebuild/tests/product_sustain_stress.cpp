#include "../engine.hpp"
#include <algorithm>
#include <chrono>
#include <sys/resource.h>
#include <cstring>
#include <memory>
#include <cstdio>
#include <cassert>
#include <ctime>
#include <vector>
#include <new>
#include <cstdlib>
#include <fstream>
#include <string>
#include <cstdint>
#include <thread>
namespace {bool scoped=false;unsigned allocs=0,frees=0;}
void* operator new(std::size_t n){if(scoped)++allocs;if(auto p=std::malloc(n?n:1))return p;throw std::bad_alloc{};}
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&scoped)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,std::size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,std::size_t) noexcept{::operator delete(p);}
using namespace sy1::rebuild;
static double micros(){
  timespec timestamp{};
  if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&timestamp)!=0){
    std::perror("CLOCK_THREAD_CPUTIME_ID");
    std::abort();
  }
  return timestamp.tv_sec*1e6+timestamp.tv_nsec/1e3;
}
int main(int argc,char** argv){
 const bool paced=argc==2&&std::strcmp(argv[1],"--paced")==0;
 const bool profile=argc==2&&std::strcmp(argv[1],"--profile")==0;
 const bool capture=argc==3&&std::strcmp(argv[1],"--pcm-dir")==0;
 const bool matrix=paced||profile||capture||(argc==2&&std::strcmp(argv[1],"--matrix")==0);
 if(argc!=1&&!matrix)return 2;
 for(int frames:{32,64,128,256}){
 if(!matrix&&frames!=32)continue;
 for(double rate:{44100.,48000.})for(int count:{1,4,6,8}){
   if(!matrix&&count!=1&&count!=8)continue;
   std::vector<std::unique_ptr<Engine>> engines;
   for(int i=0;i<count;++i){auto e=std::make_unique<Engine>(rate);e->selectProgram(i%2);e->setProductChoice("oriental","off");e->setProductChoice("arpOn","off");e->setProductChoice("polyMode","poly");std::array<double,128> standard{};e->setProductTuning(standard);for(uint8_t n:{48,55,60,64,67,72}){const uint8_t msg[]{0x90,n,100};e->midi(msg,3);}engines.push_back(std::move(e));}
   uint64_t hash=1469598103934665603ULL;double peak=0,maximum=0,wallMaximum=0,total=0;unsigned late=0,wallLate=0;constexpr int blocks=4096;const double deadline=frames*1e6/rate;
   // Capture only the nine historical ARM/Linux mismatches and one exact
   // control, but retain the full original 32-case workload and hashes.
   // Files preserve the original callback/instance/frame/channel order.
   const bool save=capture&&((frames==128&&count>1)||(frames==256&&rate==44100&&count>1)||
     (frames==128&&rate==44100&&count==1));
   std::vector<float> pcm;
   if(save)pcm.reserve(size_t(blocks)*count*frames*2);
   std::array<std::array<float,256>,8> left{},right{};
   std::array<double,blocks> cpuTimes{}, wallTimes{};
   rusage meterBefore{},meterAfter{};
#if defined(RUSAGE_THREAD)
   const bool haveUsage=getrusage(RUSAGE_THREAD,&meterBefore)==0;
#else
   const bool haveUsage=false;
#endif
   double automationTotal=0,renderTotal=0;
   using Clock=std::chrono::steady_clock;
   const auto origin=Clock::now()+std::chrono::milliseconds(20);
   double maxWake=0,maxCompletion=0;
   unsigned wakeLate=0,completionLate=0;
   std::array<double,blocks> wakeTimes{},completionTimes{};
   // The synthetic periodic host uses absolute deadlines. No spin waiting,
   // no realtime priority or modified clock policy, no skipped callbacks.
   // Preserve the exact existing DSP input sequence and PCM verification.
   for(int b=0;b<blocks;++b) {
      double automationCpu=0,renderCpu=0;
      const auto due=origin+std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double,std::micro>(b*deadline));
      if(paced)std::this_thread::sleep_until(due);
      const auto wallStart=Clock::now();
      if(paced){
        const auto wake=std::max(0.,std::chrono::duration<double,std::micro>(wallStart-due).count());
        wakeTimes[b]=wake;maxWake=std::max(maxWake,wake);wakeLate+=wake>deadline;
      }
      const double start=micros();
      scoped=true;
      for(int i=0;i<count;++i) {
        auto& e=engines[i];
        const double beforeAutomation=profile?micros():0;
        if(b<1024||b>=3072){const double x=(b%128)/127.;e->setProductNumber("cutoff",40*std::pow(450.,x));e->setProductNumber("res",.1+17.9*(1-x));}
        const double beforeRender=profile?micros():0;
        e->render(left[i].data(),right[i].data(),frames);
        if(profile){
          automationCpu+=beforeRender-beforeAutomation;
          renderCpu+=micros()-beforeRender;
        }
      }
      scoped=false;
      const double elapsed=micros()-start;
      const auto finished=Clock::now();
      const auto wall=std::chrono::duration<double,std::micro>(finished-wallStart).count();
      if(paced){
        const double completion=std::chrono::duration<double,std::micro>(finished-due).count();
        completionTimes[b]=completion;maxCompletion=std::max(maxCompletion,completion);
        completionLate+=completion>deadline;
      }
      maximum=std::max(maximum,elapsed);total+=elapsed;late+=elapsed>deadline;
      wallMaximum=std::max(wallMaximum,wall);wallLate+=wall>deadline;
      if(profile){
        cpuTimes[b]=elapsed;wallTimes[b]=wall;
        automationTotal+=automationCpu;renderTotal+=renderCpu;
        if(elapsed>deadline||wall>deadline)
          std::printf("LATE %.0f %d %d block=%d cpu=%.2f wall=%.2f automation=%.2f render=%.2f\n",
            rate,frames,count,b,elapsed,wall,automationCpu,renderCpu);
      }
      // Preserve the deterministic PCM hash without charging verification to DSP.
      for(int i=0;i<count;++i)for(int j=0;j<frames;++j)for(float sample:{left[i][j],right[i][j]}) {
        assert(std::isfinite(sample));peak=std::max(peak,double(std::abs(sample)));
        uint32_t bits;std::memcpy(&bits,&sample,sizeof(bits));hash=(hash^bits)*1099511628211ULL;
        if(save)pcm.push_back(sample);
      }
   }
   if(profile){
#if defined(RUSAGE_THREAD)
     if(haveUsage&&getrusage(RUSAGE_THREAD,&meterAfter)==0)
       std::printf("THREAD %.0f %d %d voluntary=%ld involuntary=%ld minorFaults=%ld majorFaults=%ld\n",
         rate,frames,count,meterAfter.ru_nvcsw-meterBefore.ru_nvcsw,
         meterAfter.ru_nivcsw-meterBefore.ru_nivcsw,meterAfter.ru_minflt-meterBefore.ru_minflt,
         meterAfter.ru_majflt-meterBefore.ru_majflt);
#endif
     std::sort(cpuTimes.begin(),cpuTimes.end());
     std::sort(wallTimes.begin(),wallTimes.end());
     std::printf("PROFILE %.0f %d %d cpuP50=%.2f cpuP99=%.2f wallP99=%.2f automationMean=%.2f renderMean=%.2f\n",
       rate,frames,count,cpuTimes[blocks/2],cpuTimes[(blocks*99)/100],wallTimes[(blocks*99)/100],
       automationTotal/blocks,renderTotal/blocks);
   }
   if(paced){
     std::sort(wakeTimes.begin(),wakeTimes.end());
     std::sort(completionTimes.begin(),completionTimes.end());
     std::printf("PACED %.0f %d %d wakeP99=%.2f wakeMax=%.2f wakeMisses=%u completionP99=%.2f completionMax=%.2f completionMisses=%u/%d\n",
       rate,frames,count,wakeTimes[(blocks*99)/100],maxWake,wakeLate,
       completionTimes[(blocks*99)/100],maxCompletion,completionLate,blocks);
   }
   assert(peak>1e-6&&allocs==0&&frees==0);
   if(save){
     const std::string path=std::string(argv[2])+"/"+std::to_string(int(rate))+"-"+std::to_string(frames)+"-"+std::to_string(count)+".f32";
     static_assert(sizeof(float)==4,"PCM capture requires 32-bit floats");
     // Both qualified hosts are little-endian. Reject other encodings.
     const uint32_t endian=1;
     if(*reinterpret_cast<const unsigned char*>(&endian)!=1)return 4;
     std::ofstream file(path,std::ios::binary|std::ios::trunc);
     if(!file.write(reinterpret_cast<const char*>(pcm.data()),std::streamsize(pcm.size()*sizeof(float))))return 4;
     file.close();if(!file)return 4;
     std::printf("CAPTURE %.0f %d %d %zu %016llx\n",rate,frames,count,pcm.size(),static_cast<unsigned long long>(hash));
   }
   std::printf("PCM %.0f %d %016llx\n",rate,count,static_cast<unsigned long long>(hash));
   std::printf("STRESS %.0f Hz %d instances / %d frames: mean %.2f us, peak %.2f us, deadline %.2f us, CPU misses %u/%d, wall misses %u/%d, wall peak %.2f us (excludes PCM verification)\n",rate,count,frames,total/blocks,maximum,deadline,late,blocks,wallLate,blocks,wallMaximum);
 }
 }
 std::puts("PASS: held six-note chords, full cutoff/res sweeps, finite PCM and zero scoped C++ allocations/frees");
}
