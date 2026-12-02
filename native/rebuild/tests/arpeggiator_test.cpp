#include "../arpeggiator.hpp"
#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>
using namespace sy1::rebuild;
struct Event {uint64_t frame;int note; bool on; bool operator==(const Event& x) const {return frame==x.frame&&note==x.note&&on==x.on;}};
std::vector<Event> trace(int block, const char* mode, bool sync, double rate) {
  Arpeggiator arp(rate); arp.set("arpOn","on"); arp.set("arpMode",mode); arp.set("arpRate",6.); arp.set("arpOct",2.); arp.set("arpGate",.5); arp.set("arpSwing",.2);
  arp.hostPosition(0.125,sync,0); arp.noteOn(64,1,0); arp.noteOn(60,.9,0); arp.noteOn(67,.7,0);
  std::vector<Event> result; std::array<int,1024> notes{};int id=0;
  uint64_t frame=0, end=static_cast<uint64_t>(rate*2);
  while(frame<end) {
    auto stop=std::min(end,frame+block);
    while(frame<stop) {
      arp.tick(frame,[&](int n,double){result.push_back({frame,n,true});notes[++id]=n;return id;},[&](int i){result.push_back({frame,notes[i],false});});
      auto next=arp.nextEvent(frame,stop);assert(next>frame);frame=next;
    }
  }
  return result;
}
int main(){
  for(double rate:{44100.,48000.}) for(const char* mode:{"up","down","updown","random","played","euclid"}) for(bool sync:{false,true}) {
    auto a=trace(32,mode,sync,rate);assert(!a.empty());
    for(int block:{64,128,256,257})assert(a==trace(block,mode,sync,rate));
    if(std::string_view(mode)=="up"){assert(a[0].note==60);assert(a[0].frame==static_cast<uint64_t>(std::llround(rate*(sync?.0875:.02))));}
    if(std::string_view(mode)=="played")assert(a[0].note==64);
    if(std::string_view(mode)=="down")assert(a[0].note==79);
    if(std::string_view(mode)=="euclid"&&!sync)assert(a[0].on&&a[1].on&&a[2].on&&a[0].frame==a[2].frame);
  }
  for(int program:{6,9}){
    auto e=std::make_unique<Engine>(48000.); e->selectProgram(program);
    const uint8_t note[]={0x90,60,100},off[]={0x80,60,0};e->midi(note,3);
    std::array<float,256> l{},r{}; float peak=0;
    for(int i=0;i<200;++i){e->render(l.data(),r.data(),256);if(i<3)for(float x:l)assert(x==0);for(float x:l){assert(std::isfinite(x));peak=std::max(peak,std::abs(x));}}
    assert(peak>1e-4);e->midi(off,3);
  }
  // The host and the WebView can hold the same MIDI pitch. Releasing
  // either one must leave the other source driving the arpeggiator.
  {
    auto e=std::make_unique<Engine>(48000.);
    e->setProductChoice("arpOn","on");
    e->setProductChoice("arpMode","up");
    e->setProductChoice("hold","off");
    std::vector<Event> events;
    e->observeProductArp(&events,+[](void* context,uint64_t frame,int note,double,bool on) noexcept {
      static_cast<std::vector<Event>*>(context)->push_back({frame,note,on});
    });
    const uint8_t on[]={0x90,60,100},off[]={0x80,60,0};
    std::array<float,256> l{},r{};
    e->midi(on,3);
    e->productUiInput(on);
    e->productUiInput(off);
    for(int i=0;i<5;++i)e->render(l.data(),r.data(),256);
    assert(events.size()==1&&events.front().on&&events.front().note==60);
    e->midi(off,3);e->render(l.data(),r.data(),256);
    assert(events.size()==2&&!events.back().on&&events.back().note==60);
  }
  std::puts("PASS: native arp/euclidean event traces, six modes, 2 rates, 5 buffer sizes, host grid start, Baku/Konya PCM");
}
