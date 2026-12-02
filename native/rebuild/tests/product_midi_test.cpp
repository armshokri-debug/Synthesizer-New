#include "../product_midi.hpp"
#include <cassert>
#include <cstdio>
#include <vector>
using namespace sy1::rebuild;
int main() {
  assert(!productTransportDiscontinuity(false,true,0,16));
  assert(!productTransportDiscontinuity(true,true,16,16.00001));
  assert(productTransportDiscontinuity(true,true,16,0));
  assert(productTransportDiscontinuity(true,false,16,16));
  for (unsigned rate : {44100u,48000u}) for(int frames : {32,64,128,256}) {
    ProductDrumMidi<8> q;
    const uint64_t gate=rate*6/100;
    using Event=std::pair<uint64_t,std::array<uint8_t,3>>;
    std::vector<Event> out;
    auto drain=[&](uint64_t start,int n){q.drain(start,n,[&](int offset,const auto& bytes){out.emplace_back(start+offset,bytes);});};
    assert(q.hit(0,gate,36,100));drain(0,frames);
    assert(out.size()==1&&out[0].second[0]==0x99);
    // Seek/stop cancels pending old note-off; the new hit has its own gate.
    q.reset(frames); assert(q.hit(frames,gate,36,101));
    for(uint64_t i=frames;i<gate+2*frames;i+=frames)drain(i,frames);
    assert(out.size()==4);
    assert(out[1].second[0]==0xb9&&out[1].first==static_cast<unsigned>(frames));
    assert(out[2].second[0]==0x99&&out[2].first==static_cast<unsigned>(frames));
    assert(out[3].second[0]==0x89&&out[3].first==gate+frames);
    q.clear();for(int i=0;i<4;++i)assert(q.hit(0,gate,36,100));
    assert(!q.hit(0,gate,36,100));q.reset(0);assert(q.hit(0,gate,36,100));
  }
  std::puts("PASS: transport discontinuities, stale drum-gate cancellation, reset order and capacity, at both rates and four buffer sizes");
}
