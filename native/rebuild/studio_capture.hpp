#pragma once
#include <array>
#include <atomic>
#include <cstdint>
#include <cstddef>

namespace sy1::rebuild {
enum class MidiOrigin : uint8_t { host, keyboard, drumPad, sequencer, arpeggiator, reset };
// One producer (audio callback), one consumer (editor/control thread).
// Capture is an input trace, not a committed MIDI take. Overflow invalidates
// the take; the editor must not commit an incomplete trace.
struct StudioCapturedMidi {
  uint64_t generation=0;
  uint64_t take=0;
  double tick=0;
  unsigned track=0;
  std::array<uint8_t,3> midi{};
  uint64_t cycle=0;
  bool patternHit=false;
  bool arpGenerated=false;
  bool fromUi=false;
  MidiOrigin origin=MidiOrigin::host;
  uint64_t sampleFrame=0;
};
template<size_t Capacity=32768> class StudioCaptureQueue {
 public:
  bool push(const StudioCapturedMidi& event) noexcept {
    const auto w=write_.load(std::memory_order_relaxed);
    if(w-read_.load(std::memory_order_acquire)>=Capacity){
      overflow_.store(event.take,std::memory_order_release);return false;
    }
    events_[w%Capacity]=event;
    write_.store(w+1,std::memory_order_release);return true;
  }
  bool pop(StudioCapturedMidi& event) noexcept {
    const auto r=read_.load(std::memory_order_relaxed);
    if(r==write_.load(std::memory_order_acquire))return false;
    event=events_[r%Capacity];read_.store(r+1,std::memory_order_release);return true;
  }
  uint64_t overflowTake() const noexcept {return overflow_.load(std::memory_order_acquire);}
  void invalidate(uint64_t take) noexcept {if(take)overflow_.store(take,std::memory_order_release);}
 private:
  static_assert(std::atomic<size_t>::is_always_lock_free&&std::atomic<uint64_t>::is_always_lock_free);
  std::array<StudioCapturedMidi,Capacity> events_{};
  std::atomic<size_t> read_{0},write_{0};
  std::atomic<uint64_t> overflow_{0};
};
// Bounded SPSC stereo PCM transfer. The processor allocates the queue off
// the audio thread. A full queue invalidates the entire audio take.
struct StudioAudioChunk {
  static constexpr size_t capacity=256;
  uint64_t take=0,offset=0;
  unsigned frames=0;
  std::array<float,capacity*2> pcm{};
};
template<size_t Capacity=2048> class StudioAudioCaptureQueue {
 public:
  void push(uint64_t take,const float* l,const float* r,int frames) noexcept {
    if(!take||overflowTake()==take)return;
    if(currentTake_!=take){currentTake_=take;total_=0;}
    while(frames>0){
      const auto w=write_.load(std::memory_order_relaxed);
      if(w-read_.load(std::memory_order_acquire)>=Capacity){invalidate(take);return;}
      auto& c=chunks_[w%Capacity];c.take=take;c.offset=total_;
      c.frames=static_cast<unsigned>(frames>int(StudioAudioChunk::capacity)?StudioAudioChunk::capacity:frames);
      for(unsigned i=0;i<c.frames;++i){c.pcm[2*i]=l[i];c.pcm[2*i+1]=r[i];}
      const auto n=c.frames;total_+=n;
      write_.store(w+1,std::memory_order_release);
      l+=n;r+=n;frames-=int(n);
    }
  }
  uint64_t framesFor(uint64_t take) const noexcept{return currentTake_==take?total_:0;} // producer only
  bool pop(StudioAudioChunk& out) noexcept {
    const auto r=read_.load(std::memory_order_relaxed);
    if(r==write_.load(std::memory_order_acquire))return false;
    out=chunks_[r%Capacity];read_.store(r+1,std::memory_order_release);return true;
  }
  void invalidate(uint64_t take) noexcept {if(take)overflow_.store(take,std::memory_order_release);}
  uint64_t overflowTake() const noexcept{return overflow_.load(std::memory_order_acquire);}
 private:
  static_assert(std::atomic<size_t>::is_always_lock_free&&std::atomic<uint64_t>::is_always_lock_free);
  std::array<StudioAudioChunk,Capacity> chunks_{};
  uint64_t currentTake_=0,total_=0;
  std::atomic<size_t> read_{0},write_{0};
  std::atomic<uint64_t> overflow_{0};
};
} // namespace sy1::rebuild
