#include "studio_abi.h"
#include "../rebuild/studio_playback.hpp"
#include "../rebuild/studio_clock.hpp"
#include <cstring>
using namespace sy1::rebuild;
namespace {
constexpr int capacity=256, liveCapacity=1024, textCapacity=256;
constexpr size_t scoreCapacity=1024;
struct ScoreSlot {
  std::vector<StudioEvent> events;
  bool enabled=false, staged=false;
};
struct State {
  State(double r,size_t liveBudget):rate(r), playback(r,liveBudget), clock(r) {}
  double rate;
  StudioPlayback playback;
  StudioClock clock;
  std::array<StudioLiveEvent,liveCapacity> spanLive{};
  StudioPlaybackTrack pending;
  std::unique_ptr<StudioFrozenAudio> pendingFrozen;
  std::array<double,128> tuning{};
  std::vector<double> vector;
  StudioMixerState mixer;
  std::array<ScoreSlot,StudioPlayback::maxTracks> scores{};
  size_t scoreEvents=0;
  std::array<StudioLiveEvent,liveCapacity> live{};
  size_t liveCount=0;
  StudioCaptureQueue<> captured;
  // Packed event trace: track, tick, cycle, relative frame, status, a, b, ARP.
  // Bounded storage, drained once per render by the owning worklet.
  static constexpr size_t captureCapacity=4096;
  std::array<double,captureCapacity*8> trace{};
  size_t traceCount=0;
  bool traceEnabled=false;
  bool ready=false, overflow=false, pageMiss=false;
  std::array<float,capacity> left{}, right{};
};
std::unique_ptr<State> state;
char texts[3][textCapacity]{};
bool finiteRange(double x,double a,double b){return std::isfinite(x)&&x>=a&&x<=b;}
bool boolean(int x){return x==0||x==1;}
bool validText(const char* s){return s&&std::strlen(s)<textCapacity;}
bool midi(int s,int a,int b){return s>=0&&s<=255&&a>=0&&a<128&&b>=0&&b<128&&((s&240)==128||(s&240)==144||(s&240)==176||(s&240)==224);}
bool pending(){return state&&!state->ready&&state->pending.engine;}
StudioFrozenAudio* beginFrozen(int reservedFrames,double bpm,double volume,double pan,int mute,int solo){
 if(!state||state->ready||state->pending.engine||state->pendingFrozen||state->playback.trackCount()>=StudioPlayback::maxTracks||reservedFrames<=0||!finiteRange(bpm,20,400)||!state->playback.acceptsTempo(bpm)||!finiteRange(volume,0,1)||!finiteRange(pan,-1,1)||!boolean(mute)||!boolean(solo)||size_t(reservedFrames)>(StudioPlayback::maxFrozenSamples-state->playback.frozenSamples())/2)return nullptr;
 auto f=std::make_unique<StudioFrozenAudio>();f->rate=state->rate;f->bpm=bpm;
 state->pending.volume=volume;state->pending.pan=pan;state->pending.mute=bool(mute);state->pending.solo=bool(solo);state->pendingFrozen=std::move(f);
 return state->pendingFrozen.get();
}
}
extern "C" {
#if defined(__EMSCRIPTEN__)
static_assert(std::is_trivially_copyable_v<sy1::hq::Tables>);
int sy1_web_hq_table_bytes(){return sizeof(sy1::hq::Tables);}
const void* sy1_web_build_hq_tables(){return state?nullptr:&sy1::hq::tables();}
void* sy1_web_reserve_hq_tables(){return state?nullptr:sy1::hq::reservePreparedTables();}
#endif
int sy1_web_init_budget(double rate,int liveBudget){
 if(!finiteRange(rate,8000,192000)||state||liveBudget<1||size_t(liveBudget)>StudioPlayback::maxTracks)return 0;
 state=std::make_unique<State>(rate,size_t(liveBudget));return 1;
}
int sy1_web_init(double rate){return sy1_web_init_budget(rate,StudioPlayback::maxLiveTracks);}
void sy1_web_destroy(){state.reset();}
char* sy1_web_text(int i){return i>=0&&i<3?texts[i]:nullptr;}
int sy1_web_program(const char* machine,const char* preset,const char* drum){
 if(!validText(machine)||!validText(preset)||!validText(drum))return -1;
 if(*drum){constexpr const char* models[]={"analog","persian","acoustic","minimal","tr909","tr707","tr606","cr78","lm80"};for(int i=0;i<9;++i)if(!std::strcmp(drum,models[i]))return programCount+i;return -1;}
 int fallback=-1;for(int i=0;i<programCount;++i){const auto& p=factoryPrograms[i];if(std::strcmp(machine,p.machineId))continue;if(fallback<0)fallback=i;if(!std::strcmp(preset,p.presetId))return i;}return fallback;
}
int sy1_web_track(int program,double volume,double pan,int mute,int solo,int channel){
 if(!state||state->ready||state->pending.engine||state->pendingFrozen||state->playback.trackCount()>=StudioPlayback::maxTracks||state->playback.liveTrackCount()>=state->playback.liveBudget()||program<0||program>=Engine::developmentProgramCount||!finiteRange(volume,0,1)||!finiteRange(pan,-1,1)||!boolean(mute)||!boolean(solo)||channel<0||channel>16)return 0;
 auto& t=state->pending;t.engine=std::make_unique<Engine>(state->rate);t.engine->reloadProgram(program);t.volume=volume;t.pan=pan;t.mute=mute;t.solo=solo;t.midiChannel=channel;state->tuning={};state->vector.clear();return 1;
}
int sy1_web_number(const char* key,double value){if(!pending()||!validText(key)||!std::isfinite(value))return 0;state->pending.engine->setProductNumber(key,value);return 1;}
int sy1_web_choice(const char* key,const char* value){if(!pending()||!validText(key)||!validText(value))return 0;state->pending.engine->setProductChoice(key,value);return 1;}
int sy1_web_tuning(int note,double cents){if(!pending()||note<0||note>127||!finiteRange(cents,-1200,1200))return 0;state->tuning[note]=cents;return 1;}
int sy1_web_vector(double x,double y){if(!pending()||state->vector.size()>=8192||!finiteRange(x,0,1)||!finiteRange(y,0,1))return 0;state->vector.push_back(x);state->vector.push_back(y);return 1;}
int sy1_web_event(int tick,int status,int a,int b){if(!pending()||tick<0||tick>512*4*480||!midi(status,a,b)||status%16||state->pending.events.size()>=StudioPlayback::maxEventsPerTrack)return 0;state->pending.events.push_back({tick,{uint8_t(status),uint8_t(a),uint8_t(b)}});return 1;}
int sy1_web_commit_track(){if(!pending())return 0;auto& t=state->pending;t.engine->setProductTuning(state->tuning);if(!state->vector.empty())t.engine->setProductVectorPath(state->vector);const auto index=state->playback.trackCount();state->mixer.tracks[index]={t.volume,t.pan,t.mute,t.solo};if(!state->playback.addTrack(std::move(t)))return 0;state->pending={};state->mixer.count=state->playback.trackCount();return 1;}
// Setup only, before publication; PCM is copied into bounded WASM storage.
int sy1_web_frozen_begin(int frames,double bpm,double volume,double pan,int mute,int solo){
 auto* f=beginFrozen(frames,bpm,volume,pan,mute,solo);if(!f)return 0;
 f->left.resize(frames);f->right.resize(frames);return 1;
}
int sy1_web_paged_begin(int frames,double bpm,double volume,double pan,int mute,int solo){
 constexpr int residentFrames=StudioFrozenAudio::residentSlots*StudioFrozenAudio::pageFrames;
 if(frames<1)return 0;
 auto* f=beginFrozen(residentFrames,bpm,volume,pan,mute,solo);if(!f)return 0;
 // Slots are invisible until published after both channels are written.
 // Reserving them does not need to touch or zero the entire PCM arena.
 f->pagedLeft.reset(new float[residentFrames]);f->pagedRight.reset(new float[residentFrames]);
 f->duration=frames;return 1;
}
int sy1_web_paged_alias(int source,double volume,double pan,int mute,int solo){
 if(!state||state->ready||state->pending.engine||state->pendingFrozen||source<0||
    !finiteRange(volume,0,1)||!finiteRange(pan,-1,1)||!boolean(mute)||!boolean(solo))return 0;
 StudioPlaybackTrack track;
 track.frozen=state->playback.pageBacking(size_t(source));
 if(!track.frozen)return 0;
 track.volume=volume;track.pan=pan;track.mute=bool(mute);track.solo=bool(solo);
 const auto index=state->playback.trackCount();
 if(!state->playback.addTrack(std::move(track)))return 0;
 state->mixer.tracks[index]={volume,pan,bool(mute),bool(solo)};
 state->mixer.count=state->playback.trackCount();
 return 1;
}
float* sy1_web_page_channel(int track,int slot,int right){
 if(!state||track<0||slot<0||slot>=StudioFrozenAudio::residentSlots||!boolean(right))return nullptr;
 auto* f=state->playback.frozenTrack(size_t(track));if(!f||!f->duration)return nullptr;
 return (right?f->pagedRight:f->pagedLeft).get()+slot*f->pageFrames;
}
int sy1_web_page_publish(int track,int slot,int page){
 if(!sy1_web_page_channel(track,slot,0)||page< -1)return 0;
 auto* f=state->playback.frozenTrack(size_t(track));
 if(page>(f->duration-1)/f->pageFrames)return 0;
 f->pages[slot]=page;return 1;
}
int sy1_web_page_missed(){return state&&state->pageMiss;}
int sy1_web_select_page_bank(int bank){return state&&state->ready&&state->playback.selectPageBank(bank);}
int sy1_web_parameter_id(int track,const char* key){
 if(!state||!state->ready||track<0||!validText(key)||!state->playback.supportsNumericParameter(size_t(track),key))return -1;
 for(size_t i=0;i<std::size(studioMacroCatalog);++i)
  if(studioMacroCatalog[i].key==key)return int(i);
 return -1;
}
int sy1_web_set_parameter(int track,int parameter,double value){
 return state&&state->ready&&track>=0&&parameter>=0&&size_t(parameter)<std::size(studioMacroCatalog)&&
  state->playback.setNumericParameter(size_t(track),studioMacroCatalog[parameter].key,value);
}
int sy1_web_clock_frame(){return state?int(std::llround(state->clock.beat()*state->rate*60/state->clock.bpm())):0;}
float* sy1_web_frozen_left(){return state&&state->pendingFrozen&&!state->pendingFrozen->duration?state->pendingFrozen->left.data():nullptr;}
float* sy1_web_frozen_right(){return state&&state->pendingFrozen&&!state->pendingFrozen->duration?state->pendingFrozen->right.data():nullptr;}
int sy1_web_frozen_commit(){
 if(!state||state->ready||!state->pendingFrozen)return 0;
 auto& t=state->pending;t.frozen=std::move(state->pendingFrozen);const auto index=state->playback.trackCount();
 state->mixer.tracks[index]={t.volume,t.pan,t.mute,t.solo};
 const bool ok=state->playback.addTrack(std::move(t));state->pending={};state->mixer.count=state->playback.trackCount();return ok;
}
int sy1_web_automation_point(int track,int param,int tick,double value,int stepped){
 if(!state||state->ready||track<0||!boolean(param)||!boolean(stepped))return 0;
 return state->playback.appendAutomationPoint(size_t(track),bool(param),{tick,value,bool(stepped)});
}
int sy1_web_device_automation_point(int track,int param,double base,int tick,double value,int stepped){
 if(!state||state->ready||track<0||param<0||!boolean(stepped))return 0;
 return state->playback.appendDeviceAutomationPoint(size_t(track),size_t(param),base,{tick,value,bool(stepped)});
}
int sy1_web_ready(int focus,double trim){
 if(!state||state->ready||state->pending.engine||state->pendingFrozen||!finiteRange(trim,-24,0)||
    focus<0||!state->playback.setFocusedTrack(size_t(focus)))return 0;
 auto& s=*state;
 for(size_t i=0;i<s.playback.trackCount();++i){
   auto& slot=s.scores[i];
   slot.enabled=s.playback.reserveScore(i,scoreCapacity);
   if(slot.enabled)slot.events.reserve(scoreCapacity);
 }
 s.playback.setMasterTrim(trim);
 s.mixer.masterGain=std::pow(10.,trim/20.);s.ready=true;return 1;
}
void sy1_web_score_reset(){
 if(!state||!state->ready)return;
 state->scoreEvents=0;
 for(auto& slot:state->scores)slot.staged=false;
}
int sy1_web_score_track(int track){
 if(!state||!state->ready||track<0||size_t(track)>=state->playback.trackCount())return 0;
 auto& slot=state->scores[size_t(track)];
 if(!slot.enabled||slot.staged)return 0;
 slot.events.clear();
 slot.staged=true;
 return 1;
}
int sy1_web_score_event(int track,int tick,int status,int a,int b){
 if(!state||!state->ready||track<0||size_t(track)>=state->playback.trackCount()||
    tick<0||tick>512*4*480||!midi(status,a,b)||status%16||state->scoreEvents>=scoreCapacity)return 0;
 auto& slot=state->scores[size_t(track)];
 if(!slot.staged||(!slot.events.empty()&&slot.events.back().tick>tick))return 0;
 slot.events.push_back({tick,{uint8_t(status),uint8_t(a),uint8_t(b)}});
 ++state->scoreEvents;
 return 1;
}
int sy1_web_score_commit(){
 if(!state||!state->ready)return 0;
 auto& s=*state;
 for(size_t i=0;i<s.playback.trackCount();++i)
   if(s.scores[i].staged&&!s.playback.canReplaceScore(i,s.scores[i].events)){
     sy1_web_score_reset();return 0;
   }
 for(size_t i=0;i<s.playback.trackCount();++i)
   if(s.scores[i].staged)s.playback.replaceScore(i,s.scores[i].events);
 sy1_web_score_reset();
 return 1;
}
int sy1_web_mixer(int i,double volume,double pan,int mute,int solo){if(!state||!state->ready||i<0||size_t(i)>=state->mixer.count||!finiteRange(volume,0,1)||!finiteRange(pan,-1,1)||!boolean(mute)||!boolean(solo))return 0;state->mixer.tracks[i]={volume,pan,bool(mute),bool(solo)};return 1;}
int sy1_web_apply_mixer(double trim,int focus){if(!state||!state->ready||!finiteRange(trim,-24,0)||focus<0||!state->playback.setFocusedTrack(size_t(focus)))return 0;state->mixer.masterGain=std::pow(10.,trim/20.);return state->playback.applyMixer(state->mixer);}
int sy1_web_live(int offset,int s,int a,int b,int ui){
 return sy1_web_live_track(offset,s,a,b,ui,-1);
}
int sy1_web_live_track(int offset,int s,int a,int b,int ui,int track){if(!state||!state->ready||offset<0||offset>=capacity||!midi(s,a,b)||!boolean(ui))return 0;if(state->liveCount==liveCapacity||(state->liveCount&&offset<state->live[state->liveCount-1].offset)){state->overflow=true;return 0;}StudioLiveEvent e{offset,{uint8_t(s),uint8_t(a),uint8_t(b)},ui?MidiOrigin::keyboard:MidiOrigin::host,track};if(!state->playback.acceptsLive(e))return 0;state->live[state->liveCount++]=e;return 1;}
int sy1_web_render(int frames,double position,double bpm,int playing,int panic){if(!state||!state->ready||frames<1||frames>capacity)return 0;auto& s=*state;const bool invalid=!finiteRange(position,0,2049)||!finiteRange(bpm,20,400)||(playing&&!s.playback.acceptsTempo(bpm))||!boolean(playing)||!boolean(panic)||(s.liveCount&&s.live[s.liveCount-1].offset>=frames)||s.overflow;if(invalid){s.playback.panic();s.left.fill(0);s.right.fill(0);}else s.playback.render(s.left.data(),s.right.data(),frames,position,bpm,playing,s.live.data(),s.liveCount,panic);s.liveCount=0;s.overflow=false;s.pageMiss=s.playback.takePageMiss();return !invalid&&!s.pageMiss;}
int sy1_web_transport(double beat,double bpm,int playing,int loop,double first,double last){
 return sy1_web_transport_end(beat,bpm,playing,loop,first,last,2049.);
}
int sy1_web_transport_end(double beat,double bpm,int playing,int loop,double first,double last,double end){
 if(!state||!state->ready||!boolean(playing)||!boolean(loop)||(playing&&!state->playback.acceptsTempo(bpm)))return 0;
 return state->clock.configure(beat,bpm,bool(playing),bool(loop),first,last,end);
}
int sy1_web_retime(double bpm){
 return state&&state->ready&&state->playback.acceptsTempo(bpm)&&state->clock.retime(bpm);
}
// Inspect a copy so clock queries cannot consume a loop reset or advance playback.
static StudioClock clockAt(int offset){
 auto clock=state->clock;
 while(offset>0){const int n=clock.span(offset);clock.advance(n);offset-=n;}
 clock.span(0);
 return clock;
}
double sy1_web_beat_at(int offset){return state&&offset>=0&&offset<=capacity?clockAt(offset).beat():-1.;}
double sy1_web_cycle_at(int offset){return state&&offset>=0&&offset<=capacity?double(clockAt(offset).cycle()):-1.;}
int sy1_web_playing(){return state&&clockAt(0).playing();}
int sy1_web_render_outgoing(int frames,int elapsed){
 if(!state||!state->ready||frames<1||frames>capacity||elapsed<0)return 0;
 state->playback.renderOutgoingEffects(state->left.data(),state->right.data(),frames,elapsed);
 return 1;
}
int sy1_web_capture_enable(int enabled){
 if(!state||!state->ready||!boolean(enabled))return 0;
 state->traceEnabled=bool(enabled);state->traceCount=0;
 return 1;
}
int sy1_web_capture_count(){return state?int(state->traceCount):0;}
const double* sy1_web_capture_data(){return state?state->trace.data():nullptr;}
int sy1_web_render_clocked(int frames,int panic){
 if(!state||!state->ready||frames<1||frames>capacity||!boolean(panic))return 0;
 auto& s=*state;
 s.traceCount=0;
 if(s.overflow||(s.liveCount&&s.live[s.liveCount-1].offset>=frames)){
   s.playback.panic();s.left.fill(0);s.right.fill(0);s.liveCount=0;s.overflow=false;return 0;
 }
 size_t cursor=0;
 for(int start=0;start<frames;){
   const int n=s.clock.span(frames-start);size_t count=0;
   while(cursor<s.liveCount&&s.live[cursor].offset<start+n){
     auto e=s.live[cursor++];e.offset-=start;s.spanLive[count++]=e;
   }
   const bool reset=s.clock.takeReset();
   const StudioPlayback::PatternCapture capture{
     s.traceEnabled?&s.captured:nullptr,1,s.traceEnabled?1u:0u,s.clock.cycle(),0,false,
     static_cast<uint64_t>(start),true,reset&&s.clock.playing()&&!panic};
   s.playback.render(s.left.data()+start,s.right.data()+start,n,s.clock.beat(),s.clock.bpm(),s.clock.playing(),s.spanLive.data(),count,
      reset||(panic&&start==0),0,false,&capture);
   s.clock.advance(n);start+=n;
 }
 StudioCapturedMidi event;
 bool traceOk=s.captured.overflowTake()==0;
 while(s.captured.pop(event)){
   if(s.traceCount>=State::captureCapacity){traceOk=false;continue;}
   auto* out=s.trace.data()+8*s.traceCount++;
   out[0]=event.track;out[1]=event.tick;out[2]=double(event.cycle);out[3]=double(event.sampleFrame);
   out[4]=event.midi[0]&0xf0;out[5]=event.midi[1];out[6]=event.midi[2];out[7]=event.arpGenerated?1:0;
 }
 s.liveCount=0;s.pageMiss=s.playback.takePageMiss();return traceOk&&!s.pageMiss;
}
const float* sy1_web_left(){return state?state->left.data():nullptr;}
const float* sy1_web_right(){return state?state->right.data():nullptr;}
}
