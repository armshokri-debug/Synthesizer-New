#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>
#include <tuple>
using namespace sy1::rebuild;
using Hit=std::tuple<uint64_t,unsigned,double>;
std::vector<Hit> hits(const DrumPattern& p,double sr,int block,double bpm,double swing,double accent,uint64_t end){
 DrumSequencer seq(sr);assert(seq.start(p,bpm,swing,accent,0,23));std::vector<Hit> out;
 for(uint64_t i=0;i<end;){seq.tick(i,[&](unsigned pad,double vel){out.emplace_back(i,pad,vel);});auto next=seq.next(std::min(end,i+block));assert(next>i);i=next;}
 return out;
}
int main(){
 static_assert(std::size(factoryDrumPatterns)==drumStyleCount);
 for(double sr:{44100.,48000.}){
  DrumPattern p{};p.length=12;p.cells[0]=2|16|96;p.cells[16+1]=1|4|96;p.cells[32+2]=3|96;
  const double step=sr*.125;
  auto h=hits(p,sr,32,120,.2,.4,uint64_t(sr));
  assert(h.size()==5);assert(h[0]==Hit(0,0,.45));assert(h[1]==Hit(0,0,1.));
  assert(h[2]==Hit(std::llround(step*1.2),1,.8));assert(h[3]==Hit(std::llround(step*1.7),1,.8*.82));assert(h[4]==Hit(std::llround(step*2),2,.3));
  for(int s=0;s<drumStyleCount;++s)for(auto& pat:factoryDrumPatterns[s]){
   const auto& style=drumStyles[s];assert(pat.length==12||pat.length==16);
   const auto end=uint64_t(sr*60/style.bpm/4*pat.length*2);
   auto ref=hits(pat,sr,32,style.bpm,style.swing,style.accent,end);
   assert(ref==hits(pat,sr,257,style.bpm,style.swing,style.accent,end));
  }
  auto render=[&](int block){auto e=std::make_unique<Engine>(sr);e->selectProgram(Engine::firstDrumStyleProgram);assert(e->startDrumPattern(0));std::vector<float> l(int(sr*2)),r(l.size());for(int i=0;i<int(l.size());){int n=std::min(block,int(l.size())-i);e->render(l.data()+i,r.data()+i,n);i+=n;}assert(e->developmentDrums().overflow()==0);assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>.001;}));return std::make_pair(l,r);};
  auto a=render(32),b=render(257);assert(a==b);
  auto e=std::make_unique<Engine>(sr);e->selectProgram(Engine::firstDrumStyleProgram);float l[32],r[32];e->render(l,r,32);for(auto x:l)assert(x==0);assert(e->startDrumPattern(0));e->stopDrumPattern();e->render(l,r,32);for(auto x:l)assert(x==0);
  DrumGlue g1(sr),g2(sr);g1.set(.6);g2.set(.6);std::vector<float>x(1024,.9),y(1024,.3),u=x,v=y;g1.process(x.data(),y.data(),1024);for(int i=0;i<1024;i+=32)g2.process(u.data()+i,v.data()+i,32);assert(x==u&&y==v);assert(x.back()<x.front());
 }
 std::puts("PASS: 79 x 8 factory pattern slots, two sample rates, swing/roll/flam/accent timing, block-independent scheduling and PCM, opt-in playback, drum glue");
}
