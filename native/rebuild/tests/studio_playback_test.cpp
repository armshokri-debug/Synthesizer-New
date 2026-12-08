#include "../studio_playback.hpp"
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <new>
#include <thread>
using namespace sy1::rebuild;
namespace { bool rendering=false; unsigned allocs=0, frees=0; }
void* operator new(std::size_t n) { if(rendering) ++allocs; if(auto*p=std::malloc(n?n:1))return p; throw std::bad_alloc{}; }
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void*p) noexcept {if(p&&rendering)++frees;std::free(p);}
void operator delete[](void*p) noexcept {::operator delete(p);}
void operator delete(void*p,std::size_t) noexcept {::operator delete(p);}
void operator delete[](void*p,std::size_t) noexcept {::operator delete(p);}
using Audio=std::pair<std::vector<float>,std::vector<float>>;
static StudioPlaybackTrack track(double rate,int program,int note,int start,double vol=1,double pan=0,bool mute=false,bool solo=false){
 StudioPlaybackTrack t; t.engine=std::make_unique<Engine>(rate);t.engine->selectProgram(program);
 t.volume=vol;t.pan=pan;t.mute=mute;t.solo=solo;
 t.events={{start,{0x90,uint8_t(note),100}},{start+29,{0xb0,1,40}},{start+48,{0x80,uint8_t(note),0}}};return t;
}
static Audio run(double rate,int block,int count,int selected=-1,bool solo=false,bool mute=false,double pan=0,double trim=0){
 auto s=std::make_unique<StudioPlayback>(rate);s->setMasterTrim(trim);
 for(int i=0;i<count;++i){if(selected>=0&&selected!=i&&!solo&&!mute)continue;
  const int p=i==3?Engine::firstDrumStyleProgram:i;
  assert(s->addTrack(track(rate,p,i==3?36:60+i*3,7+i*5,1,pan,mute&&selected==i,solo&&selected==i)));}
 Audio a{std::vector<float>(4096),std::vector<float>(4096)};
 for(int i=0;i<4096;i+=block){int n=std::min(block,4096-i);rendering=true;s->render(a.first.data()+i,a.second.data()+i,n,i*120/(rate*60),120,true);rendering=false;}
 return a;
}
static bool audible(const Audio&a){return std::any_of(a.first.begin(),a.first.end(),[](float x){return std::abs(x)>1e-5f;});}
static Audio continuousGraph(double rate,int block,int cut,bool replace){
 auto original=std::make_unique<StudioPlayback>(rate);
 auto next=std::make_unique<StudioPlayback>(rate);
 const auto project=std::make_shared<const std::string>("session");
 original->setContinuityProject(project);next->setContinuityProject(project);
 const auto key=std::make_shared<const std::string>("session/lead/v1");
 const auto lead=[&]{
  auto t=track(rate,0,60,0);
  t.engine->setProductNumber("revMix",.65);
  t.continuity=key;
  t.events={{0,{0x90,60,100}},{96,{0x80,60,0}}};
  return t;
 };
 auto silent=track(rate,1,71,0,0);silent.events.clear();
 assert(original->addTrack(lead())&&original->configureLocal(0,120,true,false,0,0,4));
 assert(next->addTrack(std::move(silent))&&next->addTrack(lead())&&next->setFocusedTrack(1));
 assert(next->configureLocal(0,120,true,false,0,0,4));
 Audio a{std::vector<float>(48000),std::vector<float>(48000)};
 auto* active=original.get();
 for(int i=0;i<48000;){
  if(i==cut&&replace){
   rendering=true;assert(next->continueLocalFrom(*original));rendering=false;
   active=next.get();
  }
  const int count=std::min({block,48000-i,i<cut?cut-i:block});
  rendering=true;active->renderLocal(a.first.data()+i,a.second.data()+i,count);rendering=false;
  i+=count;
 }
 return a;
}
static void removedTrackTail(double rate,int block){
 auto original=std::make_unique<StudioPlayback>(rate);
 auto next=std::make_unique<StudioPlayback>(rate);
 const auto project=std::make_shared<const std::string>("session-tail");
 original->setContinuityProject(project);next->setContinuityProject(project);
 auto lead=track(rate,0,60,0);
 lead.engine->setProductNumber("revMix",.8);
 lead.events={{0,{0x90,60,100}},{96,{0x80,60,0}}};
 auto silent=track(rate,1,71,0,0);silent.events.clear();
 assert(original->addTrack(std::move(lead))&&next->addTrack(std::move(silent)));
 assert(original->configureLocal(0,120,true,false,0,0,8));
 assert(next->configureLocal(0,120,true,false,0,0,8));
 std::array<float,256> left{},right{};
 for(int i=0;i<12000;i+=block){
  rendering=true;original->renderLocal(left.data(),right.data(),std::min(block,12000-i));rendering=false;
 }
 rendering=true;assert(next->continueLocalFrom(*original));rendering=false;
 float peak=0;
 // Ignore the dry transition. The removed track's delay/reverb still sounds.
 for(int i=0;i<8192;i+=block){
  rendering=true;next->renderLocal(left.data(),right.data(),block);rendering=false;
  if(i>=1024)for(int j=0;j<block;++j)peak=std::max(peak,std::abs(left[j])+std::abs(right[j]));
 }
 assert(peak>1e-5f);
}
static Audio liveMix(double rate,int block,bool edit) {
 auto s=std::make_unique<StudioPlayback>(rate);
 auto t=track(rate,0,60,0);t.events={{0,{0x90,60,100}},{1000,{0x80,60,0}}};assert(s->addTrack(std::move(t)));
 Audio a{std::vector<float>(24000),std::vector<float>(24000)};
 StudioMixerState m;m.count=1;
 for(int i=0;i<24000;){
  if(edit&&i==1024){m.tracks[0].volume=.4;m.tracks[0].pan=.6;rendering=true;assert(s->applyMixer(m));rendering=false;}
  if(edit&&i==8192){m.tracks[0].mute=true;rendering=true;assert(s->applyMixer(m));rendering=false;}
  if(edit&&i==18000){m.tracks[0].solo=true;rendering=true;assert(s->applyMixer(m));rendering=false;}
  int n=std::min(block,24000-i);
  for(int e:{1024,8192,18000})if(i<e)n=std::min(n,e-i);
  rendering=true;s->render(a.first.data()+i,a.second.data()+i,n,i*120/(rate*60),120,true);rendering=false;i+=n;
 }
 return a;
}
static void mailboxStress(){
 StudioMixerMailbox mailbox;std::atomic<bool> done{false};
 std::thread producer([&]{for(uint64_t i=1;i<=100000;++i){StudioMixerState m;m.generation=i;m.count=4;
   for(auto& t:m.tracks){t.volume=double(i%100)/100;t.pan=t.volume;t.solo=i%2;}mailbox.publish(m);}done.store(true,std::memory_order_release);});
 uint64_t last=0;
 do {const auto& m=mailbox.latest();assert(m.generation>=last);last=m.generation;
   if(last){assert(m.valid());for(const auto& t:m.tracks){assert(t.volume==double(last%100)/100);assert(t.pan==t.volume&&t.solo==bool(last%2));}}}
 while(!done.load(std::memory_order_acquire)||last<100000);
 producer.join();mailbox.reset();assert(mailbox.latest().generation==0);
}
// Exercise the same sample-offset live input path used by PluginProcessor.
static Audio liveInput(double rate,int block,bool ui,bool explicitChannel,bool withTimeline=false){
 auto s=std::make_unique<StudioPlayback>(rate);
 auto left=track(rate,0,60,0,1,-1),right=track(rate,0,60,0,1,1);
 left.events.clear();right.events.clear();right.midiChannel=2;
 if(withTimeline)left.events={{4,{0x90,67,100}},{24,{0x80,67,0}}};
 assert(s->addTrack(std::move(left))&&s->addTrack(std::move(right))&&s->setFocusedTrack(0));
 Audio a{std::vector<float>(4096),std::vector<float>(4096)};
 const StudioLiveEvent score[]={{77,{uint8_t(explicitChannel?0x91:0x93),60,100},ui?MidiOrigin::keyboard:MidiOrigin::host},
   {211,{uint8_t(explicitChannel?0xb1:0xb3),1,40},ui?MidiOrigin::keyboard:MidiOrigin::host},{721,{uint8_t(explicitChannel?0x81:0x83),60,0},ui?MidiOrigin::keyboard:MidiOrigin::host}};
 for(int i=0;i<4096;i+=block){int n=std::min(block,4096-i);StudioLiveEvent live[3];size_t count=0;
  for(auto e:score)if(e.offset>=i&&e.offset<i+n){e.offset-=i;live[count++]=e;}
  rendering=true;s->render(a.first.data()+i,a.second.data()+i,n,i*120/(rate*60),120,withTimeline,live,count);rendering=false;
 }
 return a;
}
static Audio localLoop(double rate,int block,bool loop){
 auto s=std::make_unique<StudioPlayback>(rate);
 auto t=track(rate,0,60,0);t.events={{0,{0x90,60,100}},{10,{0x80,60,0}}};
 assert(s->addTrack(std::move(t)));
 assert(s->configureLocal(0,120,true,loop,0,.04,.04));
 assert(!s->configureLocal(.05,120,true,loop,0,.04,.04));
 Audio a{std::vector<float>(4096),std::vector<float>(4096)};
 const StudioLiveEvent score[]={{400,{0x90,67,100},MidiOrigin::keyboard},{550,{0x80,67,0},MidiOrigin::keyboard}};
 for(int i=0;i<4096;i+=block){int n=std::min(block,4096-i);StudioLiveEvent live[2];size_t count=0;
  for(auto e:score)if(e.offset>=i&&e.offset<i+n){e.offset-=i;live[count++]=e;}
  rendering=true;s->renderLocal(a.first.data()+i,a.second.data()+i,n,live,count);rendering=false;
 }
 assert(s->localPlaying()==loop);
 if(!loop)assert(s->localBeat()==.04);
 else assert(s->localBeat()>=0&&s->localBeat()<.04);
 return a;
}
static Audio livePatternRun(double rate,int block,bool record=false){
 auto s=std::make_unique<StudioPlayback>(rate);StudioPlaybackTrack t;
 t.engine=std::make_unique<Engine>(rate);t.engine->selectProgram(Engine::firstDrumStyleProgram);
 t.livePattern=true;t.pattern.cells[0]=97;t.pattern.cells[4]=98;t.pattern.cells[8]=97;
 assert(s->addTrack(std::move(t)));assert(s->configureLocal(0,120,true,true,0,4,4));
 Audio a{std::vector<float>(int(rate*2.1)),std::vector<float>(int(rate*2.1))};
 auto capture=std::make_unique<StudioCaptureQueue<>>();
 for(int i=0;i<int(a.first.size());i+=block){int n=std::min(block,int(a.first.size())-i);rendering=true;s->renderLocal(a.first.data()+i,a.second.data()+i,n,nullptr,0,false,record?capture.get():nullptr,7,9,1);rendering=false;}
 if(record){StudioCapturedMidi e;unsigned hits=0;while(capture->pop(e)){
   const double expected[]={0,480,960,0};assert(hits<4);assert(e.patternHit&&e.generation==7&&e.take==9&&e.track==0&&e.midi[0]==0x90&&e.midi[1]==36);
   assert(e.cycle==(hits==3?1u:0u));assert(std::abs(e.tick-expected[hits])<.03);++hits;
 }assert(hits==4&&capture->overflowTake()==0);}
 assert(audible(a));assert(s->localCycle()==1);
 assert(s->configureLocal(0,120,false,true,0,4,4));
 std::array<float,256> l{},r{};rendering=true;s->renderLocal(l.data(),r.data(),256);rendering=false;
 return a;
}
static Audio overdubRun(double rate,int block,bool captureEnabled,bool overlayEnabled){
 auto s=std::make_unique<StudioPlayback>(rate);StudioPlaybackTrack t;
 t.engine=std::make_unique<Engine>(rate);t.engine->selectProgram(Engine::firstDrumStyleProgram);
 // Existing kick at tick zero (alias 35) and snare at tick 240 must remain.
 t.events={{0,{0x90,35,100}},{1,{0x80,35,0}},{240,{0x90,38,100}},{241,{0x80,38,0}}};
 t.patternOverdub=overlayEnabled;t.pattern.cells[0]=97;t.pattern.cells[4]=98;t.pattern.cells[8]=97;
 assert(s->addTrack(std::move(t)));assert(s->configureLocal(0,120,true,true,0,4,4));
 Audio a{std::vector<float>(int(rate*2.1)),std::vector<float>(int(rate*2.1))};
 auto capture=std::make_unique<StudioCaptureQueue<>>();
 for(int i=0;i<int(a.first.size());i+=block){int n=std::min(block,int(a.first.size())-i);rendering=true;
   s->renderLocal(a.first.data()+i,a.second.data()+i,n,nullptr,0,false,captureEnabled?capture.get():nullptr,7,9,1);rendering=false;}
 StudioCapturedMidi e;unsigned hits=0;while(capture->pop(e)){
   const double expected[]={480,960};assert(captureEnabled&&overlayEnabled&&hits<2);
   assert(e.patternHit&&e.cycle==0&&e.midi[1]==36&&std::abs(e.tick-expected[hits])<.03);++hits;
 }
 assert(hits==(captureEnabled&&overlayEnabled?2u:0u)&&capture->overflowTake()==0);assert(audible(a));return a;
}
static Audio arpCaptureRun(double rate,int block,bool record,bool timeline=false,bool enableArp=true){
 auto s=std::make_unique<StudioPlayback>(rate);StudioPlaybackTrack t;
 t.engine=std::make_unique<Engine>(rate);t.engine->selectProgram(0);
 t.engine->setProductChoice("arpOn",enableArp?"on":"off");
 t.engine->setProductChoice("arpMode","up");t.engine->setProductNumber("arpRate",6);t.engine->setProductNumber("arpOct",2);t.engine->setProductNumber("arpGate",.5);
 assert(t.engine->productArpEnabled()==enableArp);
 if(timeline)t.events={{0,{0x90,67,100}},{240,{0x80,67,0}}};
 assert(s->addTrack(std::move(t)));assert(s->configureLocal(0,120,true,false,0,4,4));
 Audio a{std::vector<float>(int(rate*1.5)),std::vector<float>(int(rate*1.5))};
 auto capture=std::make_unique<StudioCaptureQueue<>>();
 const StudioLiveEvent score[]={{0,{0x90,60,100},MidiOrigin::keyboard},{int(rate),{0x80,60,0},MidiOrigin::keyboard}};
 for(int i=0;i<int(a.first.size());i+=block){int n=std::min(block,int(a.first.size())-i);StudioLiveEvent live[2];size_t count=0;
   if(!timeline)for(auto e:score)if(e.offset>=i&&e.offset<i+n){e.offset-=i;live[count++]=e;}
   rendering=true;s->renderLocal(a.first.data()+i,a.second.data()+i,n,live,count,false,record?capture.get():nullptr,7,9,1);rendering=false;
 }
 StudioCapturedMidi e;unsigned ons=0,offs=0;int held=-1;double tick=-1;
 while(capture->pop(e)){
   assert(record&&!timeline&&e.arpGenerated&&!e.patternHit&&e.generation==7&&e.take==9&&e.track==0&&e.cycle==0);
   assert(e.tick>=tick);tick=e.tick;
   if(e.midi[0]==0x90){assert(held==-1&&e.midi[1]==(ons%2?72:60)&&e.midi[2]==100);held=e.midi[1];++ons;}
   else {assert(e.midi[0]==0x80&&held==e.midi[1]);held=-1;++offs;}
 }
 if(record&&!timeline)assert(ons==8&&offs==8&&held==-1);else assert(ons==0&&offs==0);
 assert(capture->overflowTake()==0&&audible(a));return a;
}
static Audio wavCaptureRun(double rate,int block,bool capture,bool click,bool loop){
 auto s=std::make_unique<StudioPlayback>(rate);
 auto t=track(rate,0,60,0);t.events={{0,{0x90,60,100}},{10,{0x80,60,0}}};
 assert(s->addTrack(std::move(t)));
 assert(s->configureLocal(0,120,true,loop,0,.04,.04,4,click,.25));
 auto q=std::make_unique<StudioAudioCaptureQueue<>>();
 const int pre=int(rate*2),length=int(std::llround(.04*rate/2));
 Audio a;std::vector<float> l(block),r(block);uint64_t offset=0;
 for(int at=0;at<pre+length*3;){const int n=std::min(block,pre+length*3-at);
  rendering=true;s->renderLocal(l.data(),r.data(),n,nullptr,0,false,nullptr,1,17,0,capture?q.get():nullptr);rendering=false;
  if(capture){StudioAudioChunk c;while(q->pop(c)){assert(c.take==17&&c.offset==offset);offset+=c.frames;for(unsigned j=0;j<c.frames;++j){a.first.push_back(c.pcm[2*j]);a.second.push_back(c.pcm[2*j+1]);}}}
  else for(int j=0;j<n;++j)if(at+j>=pre&&(loop||at+j<pre+length)){a.first.push_back(l[j]);a.second.push_back(r[j]);}
  at+=n;
 }
 assert(a.first.size()==size_t(length*(loop?3:1))&&audible(a));
 if(capture)assert(q->overflowTake()==0&&q->framesFor(17)==offset);
 return a;
}
// Synthetic pre-fader stereo PCM removes synth randomness from mixer proof.
static Audio automationFrozen(double rate,int block,bool loop,bool automated,bool constant=false){
 auto s=std::make_unique<StudioPlayback>(rate);
 StudioPlaybackTrack t;
 t.frozen=std::make_shared<StudioFrozenAudio>();
 auto& f=*t.frozen;f.rate=rate;f.bpm=120;
 f.left.assign(size_t(rate),.25f);f.right.assign(size_t(rate),-.125f);
 t.volume=.5;t.pan=0;
 if(automated){
   t.volumeAutomation=constant?StudioAutomationLane{{0,.5,true}}:StudioAutomationLane{{0,.2,false},{48,.8,true},{96,.4,true}};
   t.panAutomation=constant?StudioAutomationLane{{0,0,true}}:StudioAutomationLane{{0,-1,false},{48,0,false},{96,1,true}};
 }
 assert(s->addTrack(std::move(t)));
 assert(s->configureLocal(0,120,true,loop,0,.2,.2));
 const int length=int(std::llround(.2*rate/2));
 Audio a{std::vector<float>(length*(loop?3:1)),std::vector<float>(length*(loop?3:1))};
 for(int i=0;i<int(a.first.size());i+=block){
   const auto n=std::min(block,int(a.first.size())-i);
   rendering=true;s->renderLocal(a.first.data()+i,a.second.data()+i,n);rendering=false;
   assert(!s->takePageMiss());
 }
 return a;
}
static void automationRegression(){
 assert(!validStudioAutomation({{1,.5,false},{1,.6,true}},0,1));
 assert(!validStudioAutomation({{0,1.1,false}},0,1));
 assert(!validStudioAutomation({{-1,.5,false}},0,1));
 assert(!validStudioAutomation(StudioAutomationLane(4097),0,1));
 for(double rate:{44100.,48000.}){
   for(bool loop:{false,true}){
     const auto a=automationFrozen(rate,32,loop,true);
     const auto staticMix=automationFrozen(rate,32,loop,false);
     assert(automationFrozen(rate,32,loop,true,true)==staticMix);
     for(int block:{64,128,256,257})assert(automationFrozen(rate,block,loop,true)==a);
     const int middle=int(std::llround(rate*.05));
     assert(std::abs(a.first[0]-.025f)<1e-6&&std::abs(a.second[0])<1e-6);
     assert(std::abs(a.first[middle]-.2f)<1e-6&&std::abs(a.second[middle]+.1f)<1e-6);
     if(loop){const int length=int(std::llround(rate*.1));for(int j=0;j<length;++j){
       assert(a.first[j]==a.first[length+j]&&a.second[j]==a.second[length+j]);
     }}
   }
 }
 // Test control-domain interpolation without DSP or allocation.
 const StudioAutomationLane lane{{0,0,false},{48,1,true},{96,.25,true}};
 StudioAutomationCursor cursor(lane,0,0);
 assert(cursor.value(24)==.5&&cursor.value(48)==1&&cursor.value(95.5)==1&&cursor.value(96)==.25);
 std::puts("PASS: native automation frozen PCM, constant equivalence, ramps, loop and callback partition invariance");
}
int main(){
 automationRegression();
 for(double rate:{44100.,48000.})for(int block:{32,64,128,256})removedTrackTail(rate,block);
 std::puts("PASS: removed Native track drains its effect tail without callback allocation");
 for(double rate:{44100.,48000.})for(int block:{32,64,128,256})for(int cut:{997,11357}){
  const auto reference=continuousGraph(rate,block,cut,false);
  assert(std::any_of(reference.first.begin()+11357,reference.first.end(),[](float x){return std::abs(x)>1e-5f;}));
  assert(continuousGraph(rate,block,cut,true)==reference);
 }
 std::puts("PASS: held voice and reverb PCM across a graph swap, two sample rates, four block sizes");
 {StudioPlayback s(44100);auto t=track(44100,Engine::firstDrumStyleProgram,36,0);t.livePattern=true;assert(!s.addTrack(std::move(t)));}
 mailboxStress();
 for(double rate:{44100.,48000.}){
  for(bool loop:{false,true}){auto ref=localLoop(rate,32,loop);assert(audible(ref));
    for(int b:{64,128,256,257})assert(localLoop(rate,b,loop)==ref);}
  for(bool loop:{false,true}){const auto ref=wavCaptureRun(rate,32,false,false,loop);
    for(int b:{32,64,128,256,257})assert(wavCaptureRun(rate,b,true,true,loop)==ref);}
  auto arp=arpCaptureRun(rate,32,false);auto timeline=arpCaptureRun(rate,32,false,true,false);
  for(int b:{32,64,128,256,257}){assert(arpCaptureRun(rate,b,true)==arp);assert(arpCaptureRun(rate,b,true,true)==timeline);}
  auto pattern=livePatternRun(rate,32);for(int b:{32,64,128,256,257})assert(livePatternRun(rate,b,true)==pattern);
  const auto base=overdubRun(rate,32,false,false),overdub=overdubRun(rate,32,true,true);
  assert(base!=overdub);
  for(int b:{32,64,128,256,257}){
    assert(overdubRun(rate,b,false,true)==base); // no recording, no overlay
    assert(overdubRun(rate,b,true,true)==overdub); // capture and PCM invariant
  }
  auto focused=liveInput(rate,32,true,true),channel=liveInput(rate,32,false,true),fallback=liveInput(rate,32,false,false);
  assert(focused==fallback&&audible(focused));
  assert(std::any_of(channel.second.begin(),channel.second.end(),[](float x){return std::abs(x)>1e-5f;}));
  for(int i=0;i<77;++i)assert(focused.first[i]==0&&channel.second[i]==0);
  for(float v:focused.second)assert(v==0);
  for(float v:channel.first)assert(std::abs(v)<1e-7);
  auto merged=liveInput(rate,32,false,true,true);assert(audible(merged));
  for(int b:{64,128,256,257}){assert(liveInput(rate,b,true,true)==focused);assert(liveInput(rate,b,false,true,true)==merged);}
  auto live=liveMix(rate,32,true),plain=liveMix(rate,32,false);
  for(int b:{64,128,256,257})assert(liveMix(rate,b,true)==live);
  for(int i=0;i<1024;++i){assert(live.first[i]==plain.first[i]&&live.second[i]==plain.second[i]);}
  // Held voice remains alive during edits; after settling to mute the output
  // is silent, and solo overrides mute just as the V12 Studio does.
  assert(std::any_of(live.first.begin()+2048,live.first.begin()+8192,[](float v){return std::abs(v)>1e-6;}));
  for(int i=16000;i<18000;++i)assert(live.first[i]==0&&live.second[i]==0);
  assert(std::any_of(live.first.begin()+19000,live.first.end(),[](float v){return std::abs(v)>1e-6;}));
  auto ref=run(rate,256,4);assert(audible(ref));
  auto first=std::llround(7*rate*60/(120*480));for(int i=0;i<first;++i)assert(ref.first[i]==0&&ref.second[i]==0);
  for(int b:{32,64,128,257})assert(run(rate,b,4)==ref);
  auto sum=run(rate,64,4,0);for(int i=1;i<4;++i){auto t=run(rate,64,4,i);for(int k=0;k<4096;++k){sum.first[k]+=t.first[k];sum.second[k]+=t.second[k];}}assert(sum==ref);
  assert(run(rate,32,4,2,true)==run(rate,32,4,2));
  auto mute=run(rate,64,4,1,false,true);auto t=run(rate,64,4,1);for(int k=0;k<4096;++k){assert(std::abs(mute.first[k]+t.first[k]-ref.first[k])<1e-6);assert(std::abs(mute.second[k]+t.second[k]-ref.second[k])<1e-6);}
  auto p=run(rate,64,1,-1,false,false,-1);assert(audible(p));for(float v:p.second)assert(v==0);
  auto q=run(rate,64,1,-1,false,false,1);for(float v:q.first)assert(std::abs(v)<1e-7);
  auto trim=run(rate,64,1,-1,false,false,0,-6);auto normal=run(rate,64,1);for(int k=0;k<4096;++k)assert(std::abs(trim.first[k]-normal.first[k]*std::pow(10.,-6./20))<1e-6);
  auto s=std::make_unique<StudioPlayback>(rate);assert(s->addTrack(track(rate,0,60,7)));std::array<float,512> l{},r{};
  // Start beyond all events: no old note-on or stale drum hit.
  rendering=true;s->render(l.data(),r.data(),512,2,120,true);rendering=false;for(float v:l)assert(v==0);
  rendering=true;s->render(l.data(),r.data(),512,0,120,false);rendering=false;for(float v:l)assert(v==0);
  rendering=true;s->render(l.data(),r.data(),512,0,120,true);rendering=false;assert(std::any_of(l.begin(),l.end(),[](float v){return std::abs(v)>1e-6;}));
 }
 assert(allocs==0&&frees==0);
 std::printf("PASS: four-track native timeline, 480 PPQ, 5 block sizes, 2 rates, exact PCM, mixer sum, solo/mute/pan/trim, seek/restart, live mixer, coherent mailbox, live MIDI routing/offsets and timeline merge, local loop and project end, live drum pattern and duplicate-source rejection; generated ARP capture and direct timeline playback; WAV capture excludes count-in/click and matches PCM through loop/end; observed C++ allocs=%u frees=%u\n",allocs,frees);
}
