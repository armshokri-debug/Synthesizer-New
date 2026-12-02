#include "../block_events.hpp"
#include <cassert>
#include <memory>
#include <limits>
#include <cstdio>
int main(){
 for(double rate:{44100.,48000.}){
  auto e=std::make_unique<sy1::rebuild::Engine>(rate);
  using D=sy1::rebuild::AnalogDrums;
  using namespace sy1::rebuild;
  // Every program with an explicit target must seed the next curve from
  // the preset, not the development control's generic 0.5 default.
  for(int i=0;i<programCount;++i){
    e->selectProgram(i); const auto& p=factoryPrograms[i];
    for(auto j=p.start;j<p.start+p.count;++j){
      const auto& v=patchValues[j]; const std::string_view k=patchKeys[v.key];
      if(v.text)continue;
      double expected=0.;
      if(k=="cutoff")expected=std::log(std::clamp(v.number,40.,18000.)/40.)/std::log(18000./40.);
      else if(k=="res")expected=std::log(std::clamp(v.number,.1,18.)/.1)/std::log(18./.1);
      else if(k=="volume")expected=std::clamp(v.number,0.,1.);
      else continue;
      assert(std::abs(e->normalizedHostTarget(k)-expected)<1e-12);
    }
  }
  for(int i=0;i<static_cast<int>(std::size(drumStyles));++i){
    e->selectProgram(Engine::firstDrumStyleProgram+i);
    assert(std::abs(e->normalizedHostTarget("volume")-std::clamp(drumStyles[i].fx[12],0.,1.))<1e-12);
  }
  e->selectProgram(0);
  assert(e->setNormalizedLiveParameter("cutoff",.73));
  assert(std::abs(e->normalizedHostTarget("cutoff")-.73)<1e-6);
  assert(e->setNormalizedLiveParameter("volume",.12));
  assert(std::abs(e->normalizedHostTarget("volume")-.12)<1e-12);
  assert(!e->setNormalizedLiveParameter("volume",std::numeric_limits<double>::quiet_NaN()));
  assert(std::abs(e->normalizedHostTarget("volume")-.12)<1e-12);
  assert(e->setLiveParameter("cutoff",800));assert(e->setLiveParameter("res",8));
  assert(e->setLiveParameter("oscMix",.3));assert(e->setLiveParameter("aA",.01));
  assert(e->setNormalizedLiveParameter("lfoRate",.5));
  assert(e->setNormalizedLiveParameter("cutoff",.5));
  assert(!e->setNormalizedLiveParameter("op1Ratio",.5));
  assert(!e->setNormalizedLiveParameter("osc1Wave",.5));
  assert(!e->setLiveParameter("kickPan",1));assert(!e->setLiveParameter("unimplemented",1));
  assert(!e->setLiveParameter("volume",std::numeric_limits<double>::quiet_NaN()));
  e->selectProgram(sy1::rebuild::Engine::firstDrumStyleProgram);
  assert(e->setLiveParameter("kickLevel",.25));assert(e->developmentDrums().patch(D::Kick).level==.25);
  assert(e->setLiveParameter("chPan",-2));assert(e->developmentDrums().patch(D::ClosedHat).pan==-1);
  assert(e->setLiveParameter("ohSend",0));assert(e->developmentDrums().patch(D::OpenHat).send==0);
  assert(e->setLiveParameter("snareDecay",9));assert(e->developmentDrums().patch(D::Snare).decay==3);
  assert(e->setNormalizedLiveParameter("snareDecay",.5));
  assert(std::abs(e->developmentDrums().patch(D::Snare).decay-std::sqrt(.75))<1e-12);
  assert(e->setNormalizedLiveParameter("chPan",.5));assert(e->developmentDrums().patch(D::ClosedHat).pan==0);
  assert(!e->setNormalizedLiveParameter("cutoff",.3));
  assert(e->setLiveParameter("drumGlue",.7));assert(e->setLiveParameter("revMix",.2));
  assert(!e->setLiveParameter("cutoff",200));assert(!e->setLiveParameter("kickModel",1));
  std::array<float,256> l{},r{}; const uint8_t note[]={0x90,36,100};e->midi(note,3);e->render(l.data(),r.data(),256);
  sy1::rebuild::BlockEvents b(*e,l.data(),r.data(),256);
  assert(b.normalizedParameter(13,"kickLevel",.5));assert(!b.normalizedParameter(12,"kickLevel",.8));b.finish();
  assert(e->developmentDrums().patch(D::Kick).level==.5);
  for(float x:l)assert(std::isfinite(x));for(float x:r)assert(std::isfinite(x));
  assert(std::any_of(l.begin(),l.end(),[](float x){return std::abs(x)>1e-5f;}));
 }
 std::puts("PASS: typed live synth/FX/drum control routing and range checks at both rates");
}
