#include "studio_abi.h"
#include "../rebuild/studio_playback.hpp"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <new>
using namespace sy1::rebuild;
namespace {bool rt=false;unsigned allocs=0,frees=0;}
void* operator new(size_t n){if(rt)++allocs;if(auto* p=std::malloc(n?n:1))return p;throw std::bad_alloc{};}
void* operator new[](size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&rt)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,size_t) noexcept{::operator delete(p);}
using Audio=std::array<std::vector<float>,2>;
static Audio run(double rate,int block){
 assert(sy1_web_init(rate));assert(!sy1_web_init(rate));
 StudioPlayback reference(rate);reference.setMasterTrim(-6);
 for(int i=0;i<4;++i){
  const int program=i==3?Engine::analogDrumProgram:i;
  const int note=i==3?36:60+i*3;
  const double vol=.4+i*.1,pan=-.3+i*.2;
  assert(sy1_web_track(program,vol,pan,0,0,i+1));
  assert(sy1_web_number("cutoff",1100));assert(sy1_web_tuning(note,13));
  assert(sy1_web_event(7+i,144,note,100));assert(sy1_web_event(80+i,128,note,0));
  assert(!sy1_web_event(-1,144,note,100));assert(sy1_web_commit_track());
  StudioPlaybackTrack t;t.engine=std::make_unique<Engine>(rate);t.engine->reloadProgram(program);t.engine->setProductNumber("cutoff",1100);std::array<double,128> tuning{};tuning[note]=13;t.engine->setProductTuning(tuning);t.volume=vol;t.pan=pan;t.midiChannel=i+1;t.events={{7+i,{144,uint8_t(note),100}},{80+i,{128,uint8_t(note),0}}};assert(reference.addTrack(std::move(t)));
 }
 assert(sy1_web_ready(0,-6));assert(!sy1_web_track(0,1,0,0,0,0));
 assert(sy1_web_program(factoryPrograms[0].machineId,factoryPrograms[0].presetId,"")==0);
 assert(sy1_web_program("","","analog")==Engine::analogDrumProgram);assert(sy1_web_program("invalid","","")==-1);
 Audio a{std::vector<float>(8192),std::vector<float>(8192)},b=a;
 for(int i=0;i<8192;){
  int n=std::min(block,8192-i);if(i<4096)n=std::min(n,4096-i);
  rt=true;
  if(i==4096){StudioMixerState m;m.count=4;m.masterGain=std::pow(10.,-6./20.);for(int k=0;k<4;++k)m.tracks[k]={k==1?.2:.4+k*.1,-.3+k*.2,false,false};assert(sy1_web_mixer(1,.2,-.3+1*.2,0,0));assert(sy1_web_apply_mixer(-6,0));assert(reference.applyMixer(m));}
  StudioLiveEvent live[2];size_t count=0;
  for(auto frame:{301,701})if(frame>=i&&frame<i+n){auto status=uint8_t(frame==301?0x91:0x81);assert(sy1_web_live(frame-i,status,65,frame==301?90:0,0));live[count++]={frame-i,{status,65,uint8_t(frame==301?90:0)},MidiOrigin::host};}
  assert(sy1_web_render(n,i*120/(rate*60),120,1,0));reference.render(b[0].data()+i,b[1].data()+i,n,i*120/(rate*60),120,true,live,count);
  std::copy_n(sy1_web_left(),n,a[0].data()+i);std::copy_n(sy1_web_right(),n,a[1].data()+i);rt=false;i+=n;
 }
 // Mixer pan: use precisely the same double arithmetic on the two paths.
 for(size_t c=0;c<2;++c)for(size_t i=0;i<a[c].size();++i){assert(std::isfinite(a[c][i]));assert(std::abs(a[c][i]-b[c][i])<1e-7f);}
 assert(std::any_of(a[0].begin(),a[0].end(),[](float x){return std::abs(x)>1e-5;}));
 assert(sy1_web_live(12,144,60,100,1));assert(!sy1_web_live(4,144,60,100,1));assert(!sy1_web_render(32,0,120,1,0));for(int i=0;i<32;++i)assert(sy1_web_left()[i]==0);
 sy1_web_destroy();return a;
}
static Audio clocked(double rate,int block){
 constexpr double bpm=127,loopStart=0,loopEnd=.125;
 const int cycle=int(std::llround((loopEnd-loopStart)*rate*60/bpm));
 const int length=cycle*5+123;
 assert(sy1_web_init(rate));StudioPlayback reference(rate);reference.setMasterTrim(-6);
 for(int t=0;t<4;++t){
  const int program=t==3?Engine::analogDrumProgram:t,note=t==3?36:60+t*3;
  assert(sy1_web_track(program,.5,0,0,0,t+1));
  assert(sy1_web_event(0,144,note,100));assert(sy1_web_event(45,128,note,0));assert(sy1_web_commit_track());
  StudioPlaybackTrack track;track.engine=std::make_unique<Engine>(rate);track.engine->reloadProgram(program);track.volume=.5;track.midiChannel=t+1;track.events={{0,{144,uint8_t(note),100}},{45,{128,uint8_t(note),0}}};assert(reference.addTrack(std::move(track)));
 }
 assert(sy1_web_ready(0,-6));assert(!sy1_web_transport(0,bpm,1,1,0,0));assert(!sy1_web_transport(0,bpm,1,1,1,2));assert(sy1_web_transport(0,bpm,1,1,loopStart,loopEnd));
 Audio a{std::vector<float>(length),std::vector<float>(length)},b=a;
 auto liveAt=[&](int frame){return frame==cycle-1||frame==cycle||frame==cycle+9;};
 for(int i=0;i<length;){
  const int n=std::min(block,length-i);rt=true;
  for(int j=0;j<n;++j)if(liveAt(i+j))assert(sy1_web_live(j,i+j==cycle+9?128:144,70,i+j==cycle+9?0:80,1));
  assert(sy1_web_render_clocked(n,0));std::copy_n(sy1_web_left(),n,a[0].data()+i);std::copy_n(sy1_web_right(),n,a[1].data()+i);
  for(int j=0;j<n;){const int phase=(i+j)%cycle;const int span=std::min(n-j,cycle-phase);StudioLiveEvent events[3];size_t count=0;
   for(int k=0;k<span;++k)if(liveAt(i+j+k))events[count++]={k,{uint8_t(i+j+k==cycle+9?128:144),70,uint8_t(i+j+k==cycle+9?0:80)},MidiOrigin::keyboard};
   reference.render(b[0].data()+i+j,b[1].data()+i+j,span,phase*bpm/(rate*60),bpm,true,events,count,phase==0);j+=span;
  }
  rt=false;i+=n;
 }
 assert(a==b);assert(std::any_of(a[0].begin(),a[0].end(),[](float x){return std::abs(x)>1e-5;}));
 assert(sy1_web_transport(.05,bpm,0,0,0,0));assert(sy1_web_render_clocked(32,0));
 sy1_web_destroy();return a;
}
static Audio renderFrozenPages(bool paged,double rate){
 constexpr int page=StudioFrozenAudio::pageFrames,frames=page+128;
 constexpr double bpm=123;
 auto sample=[](int frame,bool right){return float((frame*(right?9:5))%17-8)/100.f;};
 assert(sy1_web_init(rate));
 for(int i=0;i<2;++i){
  const double volume=i?.3:.5,pan=i?.6:-.24;
  if(paged&&i){assert(sy1_web_paged_alias(0,volume,pan,0,0));continue;}
  if(paged){
   assert(sy1_web_paged_begin(frames,bpm,volume,pan,0,0));
  }else{
   assert(sy1_web_frozen_begin(frames,bpm,volume,pan,0,0));
   for(int f=0;f<frames;++f){
    sy1_web_frozen_left()[f]=sample(f,false);
    sy1_web_frozen_right()[f]=sample(f,true);
   }
  }
  assert(sy1_web_frozen_commit());
 }
 assert(sy1_web_ready(0,-3));
 if(paged){
  for(int slot=0;slot<2;++slot){
   assert(sy1_web_page_channel(0,slot,0)==sy1_web_page_channel(1,slot,0));
   for(int channel=0;channel<2;++channel){
    auto* out=sy1_web_page_channel(0,slot,channel);
    const int first=slot*page,count=std::min(page,frames-first);
    for(int j=0;j<count;++j)out[j]=sample(first+j,bool(channel));
   }
   assert(sy1_web_page_publish(0,slot,slot));
  }
 }
 assert(sy1_web_transport((page-64)*bpm/(rate*60),bpm,1,0,0,0));
 Audio result{std::vector<float>(128),std::vector<float>(128)};
 rt=true;
 assert(sy1_web_render_clocked(128,0));
 std::copy_n(sy1_web_left(),128,result[0].data());
 std::copy_n(sy1_web_right(),128,result[1].data());
 rt=false;
 if(paged){
  assert(sy1_web_page_publish(0,1,0)); // Evict the second page.
  assert(!sy1_web_render_clocked(32,0));
  assert(sy1_web_page_missed());
 }
 sy1_web_destroy();
 return result;
}
static void pageBankSwap(double rate){
 assert(sy1_web_init(rate));
 assert(sy1_web_paged_begin(128,120,1,0,0,0)&&sy1_web_frozen_commit()&&sy1_web_ready(0,0));
 for(int bank=0;bank<2;++bank){
  const int slot=bank*StudioFrozenAudio::bankSlots;
  for(int channel=0;channel<2;++channel)
   std::fill_n(sy1_web_page_channel(0,slot,channel),128,bank?.25f:.125f);
  assert(sy1_web_page_publish(0,slot,0));
 }
 assert(sy1_web_transport(0,120,1,0,0,0));
 rt=true;
 assert(sy1_web_render_clocked(53,0));
 assert(sy1_web_left()[52]==.125f&&sy1_web_right()[52]==.125f);
 assert(!sy1_web_select_page_bank(2)&&sy1_web_select_page_bank(1));
 assert(sy1_web_render_clocked(75,0));
 assert(sy1_web_left()[0]==.25f&&sy1_web_right()[74]==.25f);
 rt=false;
 sy1_web_destroy();
}
static void outgoingTail(double rate){
 assert(sy1_web_init(rate)&&sy1_web_track(0,.5,0,0,0,1)&&sy1_web_number("revMix",.8));
 assert(sy1_web_event(0,0x90,60,104)&&sy1_web_event(48,0x80,60,0));
 assert(sy1_web_commit_track()&&sy1_web_ready(0,0)&&sy1_web_transport(0,120,1,0,0,0));
 rt=true;
 for(int i=0;i<12000;i+=64)assert(sy1_web_render_clocked(64,0));
 float peak=0;
 for(int i=0;i<8192;i+=64){
  assert(sy1_web_render_outgoing(64,i));
  if(i>=1024)for(int j=0;j<64;j++)peak=std::max(peak,std::abs(sy1_web_left()[j]));
 }
 assert(peak>1e-5f&&sy1_web_render_outgoing(64,int(rate*3))&&sy1_web_left()[0]==0);
 rt=false;
 sy1_web_destroy();
}
static Audio scoreContinuity(double rate,int block,bool edit){
 constexpr int length=8192, heldEdit=512, tailEdit=4096;
 assert(sy1_web_init(rate));
 for(int t=0;t<2;++t){
  assert(sy1_web_track(t,.5,0,0,0,t+1));
  assert(sy1_web_number("revMix",.8));
  assert(sy1_web_event(0,144,60+t*7,100));
  assert(sy1_web_event(50,128,60+t*7,0));
  assert(sy1_web_event(edit?150:120,144,72+t*7,100));
  assert(sy1_web_event(160,128,72+t*7,0));
  assert(sy1_web_commit_track());
 }
 assert(sy1_web_ready(0,-6)&&sy1_web_transport(0,120,1,0,0,0));
 auto stage=[](int t,int later,int velocity){
   assert(sy1_web_score_track(t));
   assert(sy1_web_score_event(t,0,144,60+t*7,velocity));
   assert(sy1_web_score_event(t,50,128,60+t*7,0));
   assert(sy1_web_score_event(t,later,144,72+t*7,100));
   assert(sy1_web_score_event(t,160,128,72+t*7,0));
 };
 Audio result{std::vector<float>(length),std::vector<float>(length)};
 for(int frame=0;frame<length;frame+=block){
   rt=true;
   if(frame==0)assert(sy1_web_live_track(11,144,68,85,1,0));
   if(frame==heldEdit){
     if(edit){
       sy1_web_score_reset();
       stage(0,155,100);stage(1,120,99);
       assert(!sy1_web_score_commit()); // Multi-track rejection must be atomic.
       stage(0,120,100);
       assert(sy1_web_score_commit());
     }
   }
   if(frame==heldEdit*2&&edit){
     stage(0,120,100);
     assert(sy1_web_score_track(1));
     assert(sy1_web_score_event(1,0,144,67,100));
     assert(!sy1_web_score_commit()); // Do not discard a held voice's release.
     stage(1,120,100);
     assert(sy1_web_score_commit());
   }
   if(frame==heldEdit*3)assert(sy1_web_live_track(4,128,68,0,1,0));
   if(frame==tailEdit&&edit){
     stage(0,120,100);stage(1,120,100);
     assert(sy1_web_score_commit());
   }
   assert(sy1_web_render_clocked(block,0));
   std::copy_n(sy1_web_left(),block,result[0].data()+frame);
   std::copy_n(sy1_web_right(),block,result[1].data()+frame);
   rt=false;
 }
 assert(std::any_of(result[0].begin()+tailEdit,result[0].begin()+tailEdit+block,
                    [](float x){return std::abs(x)>1e-5f;}));
 sy1_web_destroy();
 return result;
}

static void arpCapture(double rate){
 for(const char* machine:{"sy1","yazd","tabriz","baku","merv","isfahan","shiraz","kashan","konya","nishapur","bam"}){
  const int program=sy1_web_program(machine,"","");
  assert(program>=0);
  for(const int division:{5,6,7}){
   assert(sy1_web_init_budget(rate,1));
   assert(sy1_web_track(program,.5,0,0,0,0));
   assert(sy1_web_choice("arpOn","on"));assert(sy1_web_choice("arpMode","up"));
   assert(sy1_web_choice("hold","off"));assert(sy1_web_number("arpRate",division));
   assert(sy1_web_number("arpGate",.5));assert(sy1_web_number("arpSwing",0));assert(sy1_web_number("arpOct",1));
   assert(sy1_web_commit_track());assert(sy1_web_ready(0,0));assert(sy1_web_capture_enable(1));
   assert(sy1_web_transport_end(0,120,1,0,0,0,8));
   const int total=int(rate*.85),off=int(rate*.7);
   std::vector<double> starts,ends;
   for(int pos=0;pos<total;){
    const int n=std::min(128,total-pos);
    if(!pos)assert(sy1_web_live_track(0,144,60,100,1,0));
    if(off>=pos&&off<pos+n)assert(sy1_web_live_track(off-pos,128,60,0,1,0));
    rt=true;assert(sy1_web_render_clocked(n,0));rt=false;
    const auto* events=sy1_web_capture_data();
    for(int k=0;k<sy1_web_capture_count();++k){
     const auto* v=events+k*8;
     assert(v[0]==0&&v[2]==0&&v[3]>=0&&v[3]<n&&v[5]==60&&v[7]==1);
     assert(std::abs(v[1]-(pos+v[3])*960/rate)<1e-5);
     if(v[4]==144)starts.push_back(v[1]);else if(v[4]==128)ends.push_back(v[1]);else assert(false);
    }
    pos+=n;
   }
   const double step=division==5?160:division==6?120:80;
   assert(starts.size()>=4&&starts.size()==ends.size());
   for(size_t i=0;i<starts.size();++i){
    assert(std::abs(starts[i]-step*i)<.05);
    assert(ends[i]>starts[i]&&ends[i]-starts[i]<=step*.49+.05);
   }
   sy1_web_destroy();
  }
 }
 std::printf("PASS actual ABI ARP trace 11 synths, 3 divisions, %.0f Hz; exact note gates and no raw key duplication\\n",rate);
}

static void automationAbi(double rate){
 assert(sy1_web_init(rate));
 assert(!sy1_web_automation_point(0,0,0,.2,0));
 const int length=int(rate*.1);
 assert(sy1_web_frozen_begin(length,120,.5,0,0,0));
 std::fill_n(sy1_web_frozen_left(),length,.25f);
 std::fill_n(sy1_web_frozen_right(),length,-.125f);
 assert(sy1_web_frozen_commit());
 assert(sy1_web_automation_point(0,0,0,.2,0));
 assert(!sy1_web_automation_point(0,0,0,.2,0));
 assert(!sy1_web_automation_point(0,1,0,2,0));
 assert(!sy1_web_automation_point(0,2,0,.5,0));
 assert(!sy1_web_automation_point(0,0,1,.5,2));
 assert(sy1_web_automation_point(0,0,48,.8,1));
 assert(sy1_web_automation_point(0,1,0,0,1));
 assert(sy1_web_ready(0,0));
 assert(!sy1_web_automation_point(0,0,96,.4,1));
 assert(sy1_web_transport_end(0,120,1,0,0,0,.2));
 for(int pos=0;pos<length;){
   const int n=std::min(128,length-pos);
   rt=true;assert(sy1_web_render_clocked(n,0));
   for(int j=0;j<n;++j){
     const double gain=.2+.6*std::min(1.,(pos+j)*20./rate);
     assert(std::abs(sy1_web_left()[j]-.25*gain)<1e-7);
     assert(std::abs(sy1_web_right()[j]+.125*gain)<1e-7);
   }
   rt=false;pos+=n;
 }
 sy1_web_destroy();
 std::printf("PASS: automation ABI setup rejection and analytical PCM at %.0f Hz\n",rate);
}

// Native ABI runs under the existing callback allocation/deallocation guard.
// Compare immutable device lanes against independently dispatched controls.
static Audio deviceAutomationAbi(double rate,int block,bool lanes,bool manual){
 constexpr int length=8192;
 constexpr double bpm=120;
 const int endRamp=int(std::llround(31*rate/960)),step=int(std::llround(73*rate/960));
 assert(sy1_web_init(rate));assert(sy1_web_track(0,.5,0,0,0,1));
 const char* keys[]={"cutoff","delayMix","revMix"};
 const double base[]={1100.,.05,.05},peak[]={4800.,.6,.7},end[]={400.,.1,.2};
 for(int p=0;p<3;++p)assert(sy1_web_number(keys[p],base[p]));
 assert(sy1_web_number("delayTime",.05));assert(sy1_web_event(0,144,60,100));
 assert(sy1_web_event(100,128,60,0));assert(sy1_web_commit_track());
 if(lanes)for(int p=0;p<3;++p){
  assert(sy1_web_device_automation_point(0,p,base[p],0,base[p],0));
  assert(!sy1_web_device_automation_point(0,p,base[p],0,base[p],0));
  assert(!sy1_web_device_automation_point(0,p,base[p]+1,31,peak[p],1));
  assert(sy1_web_device_automation_point(0,p,base[p],31,peak[p],1));
  assert(sy1_web_device_automation_point(0,p,base[p],73,end[p],1));
 }
 assert(!sy1_web_device_automation_point(0,3,0,0,0,0));
 assert(sy1_web_ready(0,0));
 assert(!sy1_web_device_automation_point(0,0,1100,100,1000,0));
 int ids[3];for(int p=0;p<3;++p){ids[p]=sy1_web_parameter_id(0,keys[p]);assert(ids[p]>=0);}
 if(lanes)assert(!sy1_web_set_parameter(0,ids[0],900));
 Audio result{std::vector<float>(length),std::vector<float>(length)};
 for(int at=0;at<length;){
  int n=std::min(block,length-at);
  if(manual){
   if(at<endRamp)n=std::min({n,32-at%32,endRamp-at});
   else if(at<step)n=std::min(n,step-at);
  }
  rt=true;
  if(manual)for(int p=0;p<3;++p){
   const auto value=at<endRamp?base[p]+(peak[p]-base[p])*double(at/32*32)/endRamp:at<step?peak[p]:end[p];
   assert(sy1_web_set_parameter(0,ids[p],value));
  }
  assert(sy1_web_render(n,at*bpm/(rate*60),bpm,1,0));
  std::copy_n(sy1_web_left(),n,result[0].data()+at);std::copy_n(sy1_web_right(),n,result[1].data()+at);
  rt=false;at+=n;
 }
 sy1_web_destroy();return result;
}
static void verifyDeviceAutomation(double rate){
 const auto expected=deviceAutomationAbi(rate,32,false,true),staticAudio=deviceAutomationAbi(rate,32,false,false);
 double change=0,maxError=0;
 for(int block:{32,127,256}){
  const auto actual=deviceAutomationAbi(rate,block,true,false);
  for(int c=0;c<2;++c)for(size_t i=0;i<actual[c].size();++i){
   assert(std::isfinite(actual[c][i]));
   maxError=std::max(maxError,double(std::abs(actual[c][i]-expected[c][i])));
   change=std::max(change,double(std::abs(actual[c][i]-staticAudio[c][i])));
  }
 }
 assert(maxError<1e-6&&change>1e-4);
 std::printf("PASS device automation ABI %.0f Hz independent schedule, 32/127/256 frames, max error %.9g, nontrivial signal %.9g\n",rate,maxError,change);
}
int main(){for(double r:{44100.,48000.}){verifyDeviceAutomation(r);automationAbi(r);arpCapture(r);outgoingTail(r);pageBankSwap(r);assert(renderFrozenPages(false,r)==renderFrozenPages(true,r));for(int b:{32,64,128,256})assert(scoreContinuity(r,b,true)==scoreContinuity(r,b,false));auto ref=run(r,32);for(int b:{64,128,256})assert(run(r,b)==ref);auto loop=clocked(r,32);for(int b:{64,128,256})assert(clocked(r,b)==loop);}assert(allocs==0&&frees==0);std::printf("PASS: shared ABI vs native Studio, outgoing FX tail, atomic live score and exact PCM continuity, two sample rates, four block sizes, exact ABI block invariance, live MIDI, mixer, invalid queue fail-closed; sample-clock loop wrap and live boundary MIDI verified; bit-exact shared freeze backing, page bank switch and underrun detection; observed C++ allocations=%u frees=%u\n",allocs,frees);}
