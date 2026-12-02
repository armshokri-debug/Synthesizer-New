#include "../../dsp/fx.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>
#include <array>
int main(){
 for(double sr:{44100.,48000.}){
  auto make=[&](){auto fx=std::make_unique<sy1::ReferenceTopologyFxBus>(sr);fx->setParam("drive",0);fx->setParam("revMix",0);fx->setParam("delayMix",0);fx->setParam("chorusMix",0);fx->setParam("volume",.5);return fx;};
  auto a=make(),b=make();float l=.1f,r=.1f; a->process(&l,&r,1);l=r=.1f;b->process(&l,&r,1);
  a->setParam("volume",1);b->setParam("volume",1);
  int n=int(sr*.02);std::vector<float>x(n,.1f),y=x,u=x,v=x;a->process(x.data(),y.data(),n);
  for(int i=0;i<n;i+=32)b->process(u.data()+i,v.data()+i,std::min(32,n-i));
  double current=.5,alpha=1-std::exp(-1/(sr*.02));for(int i=0;i<n;++i){current+=(1-current)*alpha;assert(std::abs(x[i]-.1*current)<1e-7);assert(x[i]==u[i]&&y[i]==v[i]);}
  assert(x.front()<.051&&x.back()>.08&&x.back()<.083);
  // Changes of several time-varying FX parameters must give the same PCM
  // across partitions when the changes occur at identical sample positions.
  a=make();b=make();auto render=[&](auto& fx,int block){std::vector<float> l(12000,.04f),r(12000,-.02f);for(int i=0;i<12000;){if(i==1000){fx->setParam("delayMix",.7);fx->setParam("delayTime",.02);fx->setParam("delayFb",.6);fx->setParam("chorusMix",.8);fx->setParam("chorusRate",2.);fx->setParam("chorusDepth",.9);fx->setParam("revMix",.6);fx->setParam("drive",.1);}int j=std::min(12000,i+block);if(i<1000)j=std::min(j,1000);fx->process(l.data()+i,r.data()+i,j-i);i=j;}return std::make_pair(l,r);};
  auto first=render(a,32),second=render(b,257);assert(first==second);
  // Repeated snapshots of identical costly FX targets must be bit-exact
  // versus setting each target only once, even with live effect tails.
  a=make();b=make();
  auto refresh=[](auto& f){f.setParam("eqLow",2.);f.setParam("eqMid",-3.);f.setParam("eqHigh",4.);f.setParam("revSize",1.8);f.setParam("revMix",.7);};
  refresh(*a);refresh(*b);
  for(int block=0;block<600;++block){
    std::array<float,32> l{},r{},ll{},rr{};
    for(int i=0;i<32;++i){l[i]=ll[i]=block<200?.08f*std::sin(.12f*(block*32+i)):0.f;r[i]=rr[i]=l[i]*.6f;}
    refresh(*a);a->process(l.data(),r.data(),32);b->process(ll.data(),rr.data(),32);
    assert(l==ll&&r==rr);
  }
 }
 std::puts("PASS: FX automation time constants and sample-domain block invariance at 44.1/48 kHz");
}
