#pragma once
#include <atomic>
#include <chrono>
#include <cstdint>
#include <ctime>
namespace sy1::rebuild {
// Counters only, never MIDI contents. No I/O, mutex or allocation on audio thread.
struct ProductHostDiagnostics {
  std::atomic<uint64_t> uiNotes{0}, queued{0}, accepted{0}, rejected{0}, unavailable{0},
    blocks{0}, late{0}, peakUs{0}, cpuLate{0}, cpuPeakUs{0}, cpuSamples{0}, controlCalls{0}, controlPeakUs{0},
    hostQueues{0}, hostParamCallbacks{0}, stockMidiEvents{0}, minFrames{UINT64_MAX}, maxFrames{0}, lastRate{0}, peakBudgetPermille{0};
  static void peak(std::atomic<uint64_t>& out,uint64_t value) noexcept {
    auto previous=out.load(std::memory_order_relaxed);
    while(value>previous&&!out.compare_exchange_weak(previous,value,std::memory_order_relaxed)) {}
  }
  struct AudioTimer {
    ProductHostDiagnostics& stats; double rate; int frames;
    bool enabled;
    int64_t cpuStart=0;
    std::chrono::steady_clock::time_point start{};
    static int64_t threadNanos() noexcept {
#ifdef CLOCK_THREAD_CPUTIME_ID
      timespec ts{};
      if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&ts)==0)return int64_t(ts.tv_sec)*1000000000+ts.tv_nsec;
#endif
      return -1;
    }
    AudioTimer(ProductHostDiagnostics& s,double sr,int n,bool measure) noexcept
        :stats(s),rate(sr),frames(n),enabled(measure) {
      if(enabled){start=std::chrono::steady_clock::now();cpuStart=threadNanos();}
    }
    ~AudioTimer() noexcept {
      if(!enabled||rate<=0||frames<=0)return;
      const auto cpuEnd=threadNanos();
      if(cpuStart>=0&&cpuEnd>=cpuStart) {
        const auto nanos=cpuEnd-cpuStart;
        stats.cpuSamples.fetch_add(1,std::memory_order_relaxed);
        peak(stats.cpuPeakUs,uint64_t(nanos/1000));
        if(double(nanos)>frames*1e9/rate)stats.cpuLate.fetch_add(1,std::memory_order_relaxed);
      }
      auto us=std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now()-start).count();
      if(us<0)return;
      stats.blocks.fetch_add(1,std::memory_order_relaxed);
      auto min=stats.minFrames.load(std::memory_order_relaxed);
      while(uint64_t(frames)<min&&!stats.minFrames.compare_exchange_weak(min,uint64_t(frames),std::memory_order_relaxed)) {}
      peak(stats.maxFrames,uint64_t(frames));
      stats.lastRate.store(uint64_t(rate),std::memory_order_relaxed);
      peak(stats.peakBudgetPermille,uint64_t(double(us)*rate/(1000.0*frames)));
      peak(stats.peakUs,uint64_t(us));
      if(double(us)>frames*1e6/rate)stats.late.fetch_add(1,std::memory_order_relaxed);
    }
  };
  struct ControlTimer {
    ProductHostDiagnostics& stats;
    std::chrono::steady_clock::time_point start=std::chrono::steady_clock::now();
    ~ControlTimer() noexcept {
      const auto us=std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now()-start).count();
      stats.controlCalls.fetch_add(1,std::memory_order_relaxed);
      if(us>=0)peak(stats.controlPeakUs,uint64_t(us));
    }
  };
};
static_assert(std::atomic<uint64_t>::is_always_lock_free);
}
