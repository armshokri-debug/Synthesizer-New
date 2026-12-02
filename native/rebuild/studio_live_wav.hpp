#pragma once
#include "studio_capture.hpp"
#include <algorithm>
#include <cmath>
#include <ostream>
namespace sy1::rebuild {
// Control/worker only. Fixed-size scratch; validates take, ordering and duration.
// Caller owns the seekable stream and must discard it on any failure.
class StudioLiveWav {
 public:
  StudioLiveWav(std::ostream& out,uint64_t take,unsigned rate):out_(out),take_(take),rate_(rate) {
    good_=take&&rate>=8000&&rate<=384000&&header(0);
  }
  bool append(const StudioAudioChunk& c) {
    if(!good_||finished_||c.take!=take_||c.offset!=frames_||!c.frames||c.frames>c.capacity||
       frames_+c.frames>uint64_t(rate_)*1800||frames_+c.frames>(UINT32_MAX-36u)/6u) return good_=false;
    std::array<char,StudioAudioChunk::capacity*6> bytes{};size_t pos=0;
    for(unsigned i=0;i<c.frames*2;++i){
      double v=c.pcm[i];if(!std::isfinite(v))return good_=false;
      v=std::clamp(v,-1.,1.);const auto n=uint32_t(int32_t(std::floor(v*(v<0?8388608.:8388607.)+.5)));
      for(unsigned b=0;b<3;++b)bytes[pos++]=char((n>>(b*8))&255);
    }
    out_.write(bytes.data(),std::streamsize(pos));frames_+=c.frames;return good_=bool(out_);
  }
  bool finish(uint64_t expected) {
    if(!good_||finished_||!frames_||expected!=frames_)return good_=false;
    finished_=true;out_.seekp(0);if(!header(frames_))return good_=false;
    out_.flush();return good_=bool(out_);
  }
  bool good()const noexcept{return good_;}
  uint64_t frames()const noexcept{return frames_;}
 private:
  bool header(uint64_t frames){
    const auto word=[&](uint32_t v,unsigned bytes){for(unsigned i=0;i<bytes;++i)out_.put(char((v>>(i*8))&255));};
    out_.write("RIFF",4);word(uint32_t(36+frames*6),4);out_.write("WAVEfmt ",8);word(16,4);word(1,2);word(2,2);
    word(rate_,4);word(rate_*6,4);word(6,2);word(24,2);out_.write("data",4);word(uint32_t(frames*6),4);return bool(out_);
  }
  std::ostream& out_;uint64_t take_,frames_=0;unsigned rate_;bool good_=false,finished_=false;
};
}
