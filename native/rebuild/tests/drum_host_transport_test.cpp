#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>
using namespace sy1::rebuild;
int main(){
 for(double sr:{44100.,48000.}){
  DrumPattern p{};p.length=16;p.cells[0]=2|96;p.cells[2]=2|96;
  DrumSequencer seq(sr); const double beat=sr/2;
  assert(seq.start(p,120,0,0,1000,1,.25)); // start between hits
  assert(seq.next(100000)==1000+std::llround(.25*beat));
  unsigned count=0;seq.tick(1000,[&](unsigned,double){++count;});assert(count==0);
  seq.tick(seq.next(100000),[&](unsigned,double){++count;});assert(count==1);
  // Position exactly on a hit must not be skipped, even on a later loop.
  assert(seq.start(p,120,0,0,2000,1,4.5));assert(seq.next(100000)==2000);
  seq.tick(2000,[&](unsigned,double){++count;});assert(count==2);
  assert(!seq.start(p,120,0,0,0,1,-1));
  auto render=[&](int block,bool host,bool play){
   auto e=std::make_unique<Engine>(sr);e->selectProgram(Engine::firstDrumStyleProgram);
   std::vector<float> l(int(sr*2)),r(l.size());
   if(!host&&play)assert(e->startDrumPattern(0,120));
   for(int i=0;i<int(l.size());){int n=std::min(block,int(l.size())-i);
    if(host)e->hostDrumPattern(play?0:-1,120,i/beat,true);
    e->render(l.data()+i,r.data()+i,n);i+=n;
   }
   return std::make_pair(l,r);
  };
  auto a=render(32,true,true),b=render(257,true,true),c=render(64,false,true);
  assert(a==b&&a==c);assert(std::any_of(a.first.begin(),a.first.end(),[](float x){return std::abs(x)>.001;}));
  auto silent=render(32,true,false);assert(std::all_of(silent.first.begin(),silent.first.end(),[](float x){return x==0;}));
  // Invalid transport or disabled pattern cannot produce hits. Test restart,
  // seek and tempo change from a position exactly on the first step.
  auto e=std::make_unique<Engine>(sr);e->selectProgram(Engine::firstDrumStyleProgram);
  float l[256],r[256];e->hostDrumPattern(0,120,0,false);e->render(l,r,256);
  assert(std::all_of(l,l+256,[](float x){return x==0;}));
  e->hostDrumPattern(0,120,0,true);e->render(l,r,256);assert(std::any_of(l,l+256,[](float x){return x!=0;}));
  e->hostDrumPattern(0,90,4,true);e->render(l,r,256);assert(std::all_of(l,l+256,[](float x){return std::isfinite(x);}));
  e->hostDrumPattern(-1,90,4,true);e->render(l,r,256);
 }
 std::puts("PASS: host PPQ phase, seek, transport opt-in, 32/257 block invariance at 44.1/48kHz, MIDI-only silence");
}
