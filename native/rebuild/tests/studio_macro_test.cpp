#include "../studio_playback.hpp"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <new>
using namespace sy1::rebuild;
namespace {bool rt=false;unsigned allocations=0,frees=0;}
void* operator new(size_t n){if(rt)++allocations;if(auto*p=std::malloc(n?n:1))return p;throw std::bad_alloc{};}
void* operator new[](size_t n){return ::operator new(n);}
void operator delete(void*p)noexcept{if(p&&rt)++frees;std::free(p);}
void operator delete[](void*p)noexcept{::operator delete(p);}
void operator delete(void*p,size_t)noexcept{::operator delete(p);}
void operator delete[](void*p,size_t)noexcept{::operator delete(p);}
struct Source {
  std::array<HostParameterPoint,5> p{};unsigned n=0,q=1;
  unsigned queueCount()const noexcept{return q;}
  unsigned pointCount(unsigned)const noexcept{return n;}
  std::string_view key(unsigned)const noexcept{return "0";}
  bool point(unsigned,unsigned i,HostParameterPoint& out)const noexcept{out=p[i];return true;}
};
static unsigned slot(std::string_view)noexcept{return 0;}
static auto make(double rate){
  auto s=std::make_unique<StudioPlayback>(rate);
  for(int i=0;i<2;++i){StudioPlaybackTrack t;t.engine=std::make_unique<Engine>(rate);t.engine->selectProgram(0);t.engine->setProductNumber("volume",.2);
    t.pan=i?1:-1;t.macros[0]={"volume",0,1,0,.2,false};t.events={{0,{0x90,uint8_t(60+i*5),100}},{480,{0x80,uint8_t(60+i*5),0}}};assert(s->addTrack(std::move(t)));}
  assert(s->setFocusedTrack(0));return s;
}
static std::vector<std::string> choiceBank(std::string_view k){
  if(k=="osc1Wave"||k=="osc2Wave")return {"sawtooth","square","triangle","sine"};
  if(k=="osc3Wave")return {"triangle","sawtooth","revsaw","square"};
  if(k=="filterType")return {"lowpass","lp24","ladder","bandpass","highpass"};
  if(k=="lfoTarget")return {"pitch","filter","amp"};
  if(k=="lfoShape")return {"sine","triangle","square","sawtooth","sh"};
  if(k=="arpMode")return {"up","down","updown","random","played","euclid"};
  if(k=="strModel")return {"santur","setar","tar","kanun","oud","harp"};
  if(k=="fmAlgo")return {"1","2","3","4","5","6","7","8"};
  if(k=="orbitMode")return {"off","circle","figure8","drawn"};
  if(k=="riz"||k=="euc1On"||k=="euc2On"||k=="euc3On")return {"off","on"};
  assert(false);return {};
}
static void expandedCoverage(){
  unsigned total=0;
  for(double rate:{44100.,48000.}){
    auto engine=std::make_unique<Engine>(rate);
    for(unsigned mask:{1u,2u,4u,8u,16u,32u}){
      if(mask==32)engine->reloadProgram(programCount);else{
        // Select a real factory program for the DSP family, not just a string.
        bool found=false;for(int i=0;i<programCount;++i){engine->reloadProgram(i);if(engine->studioMacroMask()==mask){found=true;break;}}assert(found);
      }
      assert(engine->studioMacroMask()==mask);
      const uint8_t midi[]{0x90,uint8_t(mask==32?36:60),100};engine->midi(midi,3);
      std::array<float,32> l{},r{};
      for(const auto& cap:studioMacroCatalog){
        assert(studioMacroSupported(cap.key,mask,cap.discrete)==bool(cap.mask&mask));
        if(!(cap.mask&mask))continue;
        StudioMacroBlock::Bindings bindings{};StudioMacroBlock::Values values{};
        auto& b=bindings[0];b.key=std::string(cap.key);b.lo=0;b.hi=1;
        if(cap.discrete)b.choices=choiceBank(cap.key);
        else {
          // Verify typed native setter really accepts the mapped engine, using
          // its production range rather than an arbitrary out-of-range value.
          if(cap.key=="cutoff"){b.lo=40;b.hi=18000;b.log=true;}
          else if(cap.key=="res"){b.lo=.1;b.hi=18;b.log=true;}
          else if(cap.key=="delayTime"){b.lo=.05;b.hi=1.2;b.log=true;}
          else if(cap.key=="delayFb")b.hi=.85;
          else if(cap.key=="revSize"){b.lo=.3;b.hi=6;b.log=true;}
          else if(cap.key=="chorusRate"){b.lo=.1;b.hi=6;b.log=true;}
          else if(cap.key.substr(0,2)=="eq"){b.lo=-12;b.hi=12;}
          else if(cap.key.size()>4&&cap.key.substr(cap.key.size()-4)=="Tune"){b.lo=-12;b.hi=12;}
          else if(cap.key.size()>5&&cap.key.substr(cap.key.size()-5)=="Decay"){b.lo=.25;b.hi=3;b.log=true;}
          else for(const auto& v:liveNumeric)if(v.key==cap.key){b.lo=v.lo;b.hi=v.hi;b.log=v.logarithmic;break;}
        }
        Source src;src.p[0]={17,.8};src.n=1;
        StudioMacroBlock block(bindings,values,32);block.prepare(src,slot);
        int rendered=0;
        rt=true;block.through(*engine,31,[&](int at)noexcept{engine->render(l.data()+rendered,r.data()+rendered,at-rendered);rendered=at;});engine->render(l.data()+rendered,r.data()+rendered,32-rendered);rt=false;
        assert(block.rejected==0&&block.applied>0&&block.touched==1&&values[0]==.8);
        if(cap.discrete)assert(block.applied==1&&rendered==17);
        for(float x:l)assert(std::isfinite(x));for(float x:r)assert(std::isfinite(x));
        ++total;
      }
      engine->productPanic();
    }
  }
  assert(total==788);assert(!allocations&&!frees);
  StudioMacroStateMailbox mailbox;StudioMacroState state;state.generation=8;state.mask=1;state.values[0]=.73;
  rt=true;mailbox.publish(state);rt=false;assert(mailbox.latest().generation==8&&mailbox.latest().values[0]==.73);
  state.generation=9;state.values[0]=.25;rt=true;mailbox.publish(state);rt=false;assert(mailbox.latest().generation==9&&mailbox.latest().values[0]==.25);mailbox.reset();assert(mailbox.latest().mask==0);
  std::printf("PASS: %u native numeric/choice engine bindings; exact-offset discrete changes, finite PCM, state mailbox, zero new/delete\n",total);
}
int main(){
 expandedCoverage();
 for(double rate:{44100.,48000.})for(int frames:{32,64,128,256,512}){
  auto a=make(rate),b=make(rate),c=make(rate);std::vector<float> al(frames),ar(frames),bl(frames),br(frames),cl(frames),cr(frames);
  Source src;src.p[0]={frames-1,.8};src.n=1;
  StudioMacroBlock block(a->focusedMacros(),a->focusedMacroValues(),frames);block.prepare(src,slot);
  rt=true;a->render(al.data(),ar.data(),frames,0,120,true,nullptr,0,false,0,false,nullptr,&block);rt=false;
  assert(block.applied==unsigned(frames)&&!block.rejected&&!block.overflow);
  // Independent reference: explicit scalar for every sample, including the
  // note at zero and the end of a long host block across internal scratch spans.
  for(int i=0;i<frames;++i){StudioMacroBlock one(b->focusedMacros(),b->focusedMacroValues(),1);one.scalar(0,.2+(.8-.2)*double(i+1)/frames);
    rt=true;b->render(bl.data()+i,br.data()+i,1,double(i)*120/(rate*60),120,true,nullptr,0,false,0,false,nullptr,&one);rt=false;}
  // Compare within floating-point roundoff; DSP span processing can differ.
  for(int i=0;i<frames;++i){assert(std::abs(al[i]-bl[i])<1e-6f);assert(std::abs(ar[i]-br[i])<1e-6f);}
  rt=true;c->render(cl.data(),cr.data(),frames,0,120,true);rt=false;
  assert(ar==cr);assert(al!=cl);assert(std::abs(a->focusedMacroValues()[0]-.8)<1e-12);
  Source bad;bad.p={{{-1,.1},{0,.3},{0,.4},{frames,.2},{frames-1,.5}}};bad.n=5;
  StudioMacroBlock malformed(a->focusedMacros(),a->focusedMacroValues(),frames);malformed.prepare(bad,slot);
  rt=true;a->render(al.data(),ar.data(),frames,double(frames)*120/(rate*60),120,true,nullptr,0,false,0,false,nullptr,&malformed);rt=false;
  assert(malformed.rejected==2&&std::abs(a->focusedMacroValues()[0]-.5)<1e-12);
  Source over;over.q=17;StudioMacroBlock overflow(a->focusedMacros(),a->focusedMacroValues(),frames);overflow.prepare(over,slot);assert(overflow.overflow);
 }
 assert(!allocations&&!frees);std::puts("PASS: focused Studio numeric automation, sample ramps, same-sample timeline, other track isolation, malformed queues, zero allocations/frees; 2 rates x 5 buffers");
}
