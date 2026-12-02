#include "../studio_live_wav.hpp"
#include <cassert>
#include <sstream>
#include <iostream>
#include <limits>
using namespace sy1::rebuild;
// Tests a full 30-minute write without storing hundreds of MB in memory.
struct CountingSink:std::streambuf {
  uint64_t pos=0,size=0;
  std::streamsize xsputn(const char*,std::streamsize n)override {pos+=uint64_t(n);size=std::max(size,pos);return n;}
  int_type overflow(int_type c)override {if(!traits_type::eq_int_type(c,traits_type::eof())){++pos;size=std::max(pos,size);}return traits_type::not_eof(c);}
  pos_type seekpos(pos_type p,std::ios_base::openmode)override {pos=uint64_t(std::streamoff(p));return p;}
  pos_type seekoff(off_type n,std::ios_base::seekdir dir,std::ios_base::openmode)override {pos=uint64_t((dir==std::ios::beg?0:dir==std::ios::cur?pos:size)+n);return pos_type(pos);}
};
uint32_t read(const std::string& s,size_t p,unsigned n){uint32_t r=0;for(unsigned i=0;i<n;++i)r|=uint32_t(uint8_t(s[p+i]))<<(8*i);return r;}
int main(){
  for(unsigned rate:{44100u,48000u}){
    StudioAudioChunk c{};c.take=7;c.frames=2;c.pcm[0]=.5f;c.pcm[1]=-.25f;c.pcm[2]=1;c.pcm[3]=-1;
    std::ostringstream out(std::ios::binary);StudioLiveWav w(out,7,rate);assert(w.good()&&w.append(c)&&w.finish(2));
    const auto b=out.str();assert(b.size()==56&&b.substr(0,4)=="RIFF"&&read(b,4,4)==48&&read(b,24,4)==rate&&read(b,34,2)==24&&read(b,40,4)==12);
    assert(read(b,44,3)==0x400000&&read(b,47,3)==0xe00000&&read(b,50,3)==0x7fffff&&read(b,53,3)==0x800000);
    std::ostringstream missing;StudioLiveWav m(missing,7,rate);c.offset=1;assert(!m.append(c)&&!m.finish(2));c.offset=0;
    std::ostringstream invalid;StudioLiveWav i(invalid,7,rate);c.pcm[0]=std::numeric_limits<float>::quiet_NaN();assert(!i.append(c));c.pcm[0]=0;
    std::ostringstream shortTake;StudioLiveWav t(shortTake,7,rate);assert(t.append(c)&&!t.finish(3));
    std::ostringstream failed;StudioLiveWav f(failed,7,rate);failed.setstate(std::ios::badbit);assert(!f.append(c));
    CountingSink sink;std::ostream longOut(&sink);StudioLiveWav longTake(longOut,7,rate);const uint64_t total=uint64_t(rate)*1800;
    for(uint64_t pos=0;pos<total;){c.offset=pos;c.frames=unsigned(std::min<uint64_t>(c.capacity,total-pos));assert(longTake.append(c));pos+=c.frames;}
    assert(longTake.finish(total)&&sink.size==44+total*6);
    std::cout<<"PASS: "<<rate<<" Hz PCM24 RIFF, gaps, NaN, incomplete, write failure, 30-minute constant-memory stream (counting sink)\n";
  }
}
