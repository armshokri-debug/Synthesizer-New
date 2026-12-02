#include "../studio_offline.hpp"
#include <cassert>
#include <sstream>
#include <cstdio>
using namespace sy1::rebuild;
static auto graph(double rate,bool stem=false){
  auto g=std::make_unique<StudioPlayback>(rate);
  for(int i=0;i<(stem?1:2);++i){StudioPlaybackTrack t;t.engine=std::make_unique<Engine>(rate);t.engine->reloadProgram(i?programCount:0);
    t.volume=.5;t.pan=i?.3:-.3;t.events={{0,{0x90,uint8_t(i?36:60),100}},{240,{0x80,uint8_t(i?36:60),0}}};assert(g->addTrack(std::move(t)));}
  return g;
}
static uint32_t get(const std::string& s,size_t offset,unsigned n){uint32_t v=0;for(unsigned i=0;i<n;++i)v|=uint32_t(uint8_t(s[offset+i]))<<(8*i);return v;}
int main(){
 for(unsigned rate:{44100u,48000u})for(bool stem:{false,true}){
  const double bpm=240;auto a=graph(rate,stem),b=graph(rate,stem);std::atomic<bool> cancel{false};std::ostringstream out(std::ios::binary);
  assert(renderStudioWav24(out,*a,rate,bpm,1,cancel));const auto data=out.str();
  assert(data.size()==44+size_t(rate)*6&&data.substr(0,4)=="RIFF"&&data.substr(8,4)=="WAVE"&&get(data,24,4)==rate&&get(data,34,2)==24&&get(data,40,4)==rate*6);
  std::array<float,256> l{},r{};size_t pos=44;bool audible=false;
  for(unsigned start=0;start<rate;){const auto n=int(std::min(256u,rate-start));b->render(l.data(),r.data(),n,double(start)*bpm/(60.*rate),bpm,true);
    for(int i=0;i<n;++i)for(double value:{double(l[i]),double(r[i])}){value=std::clamp(value,-1.,1.);uint32_t code=uint32_t(int32_t(std::floor(value*(value<0?8388608.:8388607.)+.5)))&0xffffff;assert(get(data,pos,3)==code);pos+=3;audible|=code!=0;}
    start+=unsigned(n);}
  assert(audible&&pos==data.size());
  auto c=graph(rate,stem);cancel.store(true);std::ostringstream cancelled;assert(!renderStudioWav24(cancelled,*c,rate,bpm,1,cancel));assert(cancelled.str().size()==44);
  std::ostringstream invalid;assert(!renderStudioWav24(invalid,*c,rate,0,1,cancel));assert(invalid.str().empty());
 }
 std::puts("PASS: native mix/stem PCM24 streaming, exact PCM against playback, both rates, cancellation and invalid duration rejection");
}
