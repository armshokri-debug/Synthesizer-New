#include "reference_sequence.hpp"
#include <cassert>
#include <vector>
#include <tuple>
#include <cstdio>
using Event=std::tuple<int,int,bool>;
std::vector<Event> test(int rate,int block){
 sy1::audit::ReferenceSequence seq;seq.prepare(rate);std::vector<Event> trace;int offset=0;
 const int total=rate*2+rate/16;
 while(offset<total){const int n=std::min(block,total-offset);
  seq.process(n,true,[&](int i,int note,bool on){assert(i>=0&&i<n);trace.emplace_back(offset+i,note,on);},[](int,int,int){});offset+=n;
 }
 seq.process(block,false,[&](int i,int note,bool on){assert(i==0&&!on);trace.emplace_back(offset,note,on);},[](int,int,int){});
 assert(trace.size()==10);int notes[]{60,64,67,72,60};
 for(int j=0;j<5;++j){assert(trace[2*j]==Event(j*(rate/2),notes[j],true));assert(trace[2*j+1]==Event(j<4?j*(rate/2)+rate/4:total,notes[j],false));}
 return trace;
}
int main(){for(int rate:{44100,48000}){auto a=test(rate,32);for(int b:{64,127,256})assert(a==test(rate,b));}std::puts("PASS: reference MIDI timing, velocity-independent note identities, block invariance and stop releases (2 rates x 4 sizes)");}
