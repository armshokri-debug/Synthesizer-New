#pragma once
#include "studio_playback.hpp"
#include <ostream>
namespace sy1::rebuild {
// Stream a standard RIFF stereo PCM24 file. No whole-song PCM allocation;
// call only from an offline worker, never the host callback.
inline bool renderStudioWav24(std::ostream& out,StudioPlayback& graph,unsigned rate,double bpm,unsigned bars,
                             const std::atomic<bool>& cancel) {
  if(rate<8000||rate>384000||!std::isfinite(bpm)||bpm<20||bpm>400||bars<1||bars>512||!graph.acceptsTempo(bpm))return false;
  const auto frames=uint64_t(std::llround(double(rate)*60/bpm*4*bars));
  if(!frames||frames>(UINT32_MAX-36u)/6u)return false;
  const auto word=[&](uint32_t v,unsigned bytes){for(unsigned i=0;i<bytes;++i)out.put(char((v>>(i*8))&255));};
  out.write("RIFF",4);word(uint32_t(36+frames*6),4);out.write("WAVEfmt ",8);word(16,4);word(1,2);word(2,2);
  word(rate,4);word(rate*6,4);word(6,2);word(24,2);out.write("data",4);word(uint32_t(frames*6),4);
  std::array<float,StudioPlayback::scratchFrames> left{},right{};
  std::array<char,StudioPlayback::scratchFrames*6> pcm{};
  for(uint64_t start=0;start<frames;){
    if(cancel.load(std::memory_order_relaxed)||!out)return false;
    const auto n=int(std::min<uint64_t>(frames-start,left.size()));
    graph.render(left.data(),right.data(),n,double(start)*bpm/(60.*rate),bpm,true);
    size_t pos=0;
    for(int i=0;i<n;++i)for(double value:{double(left[i]),double(right[i])}){
      if(!std::isfinite(value))return false;
      value=std::clamp(value,-1.,1.);
      const auto v=uint32_t(int32_t(std::floor(value*(value<0?8388608.:8388607.)+.5)));
      for(unsigned b=0;b<3;++b)pcm[pos++]=char((v>>(b*8))&255);
    }
    out.write(pcm.data(),std::streamsize(pos));start+=uint64_t(n);
  }
  out.flush();return bool(out)&&!cancel.load(std::memory_order_relaxed);
}
} // namespace sy1::rebuild
