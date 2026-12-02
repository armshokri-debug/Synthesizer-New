#include "../midi_output_releases.hpp"
#include <cassert>
#include <cstdio>
using sy1::rebuild::MidiOutputReleases;
int main(){
  MidiOutputReleases a,b;
  bool available=true;int calls=0;
  MidiOutputReleases::Bytes last{};
  auto sink=[&](auto bytes,int){++calls;last=bytes;return available;};
  for(unsigned ch=0;ch<16;++ch){
    const MidiOutputReleases::Bytes on{uint8_t(0x90|ch),60,100},off{uint8_t(0x80|ch),60,0};
    assert(a.send(on,7,sink));available=false;assert(!a.send(off,9,sink));
    int before=calls;assert(!a.send(on,10,sink)&&before==calls);b.retry(sink);assert(before==calls);
    a.retry(sink);assert(!available&&calls==before+1);
    available=true;a.retry(sink);assert(last==off&&calls==before+2);
    a.retry(sink);assert(calls==before+2);
    assert(a.send({uint8_t(0xb0|ch),64,127},0,sink));
    available=false;assert(!a.send({uint8_t(0xb0|ch),64,0},0,sink));available=true;a.retry(sink);
    assert(last[0]==uint8_t(0xb0|ch)&&last[1]==64&&last[2]==0);
  }
  available=true;assert(a.send({0x93,72,100},0,sink));
  assert(a.send({0xb3,64,127},2,sink));
  a.releaseOnNextBlock();int before=calls;
  a.retry(sink);assert(calls==before+2);
  a.retry(sink);assert(calls==before+2);
  std::puts("PASS: lost release, retrigger ordering, isolated instances, 16 channels, sustained gates and idempotent retry");
}
