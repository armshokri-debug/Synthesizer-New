#include "../studio_playback.hpp"
#include <cassert>
#include <cstdio>
using namespace sy1::rebuild;
int main(){
 StudioCaptureQueue<2> q; StudioCapturedMidi e{};e.take=17;
 assert(q.push(e)&&q.push(e)&&!q.push(e)&&q.overflowTake()==17);assert(q.pop(e)&&q.pop(e)&&!q.pop(e));
 {StudioAudioCaptureQueue<2> audio;float l[257]{},r[257]{};l[0]=.25f;r[256]=-.5f;audio.push(1,l,r,257);audio.push(1,l,r,1);assert(audio.overflowTake()==1&&audio.framesFor(1)==257);StudioAudioChunk c;assert(audio.pop(c)&&c.offset==0&&c.frames==256&&c.pcm[0]==.25f);assert(audio.pop(c)&&c.offset==256&&c.frames==1&&c.pcm[1]==-.5f);assert(!audio.pop(c));audio.push(2,l,r,1);assert(audio.pop(c)&&c.take==2&&c.offset==0);}
 for(double rate:{44100.,48000.}){
  StudioPlayback s(rate); StudioCaptureQueue<> capture;
  for(unsigned i=0;i<2;i++){StudioPlaybackTrack t;t.engine=std::make_unique<Engine>(rate);t.midiChannel=i+1;assert(s.addTrack(std::move(t)));}
  assert(s.configureLocal(0,120,true,false,0,4,4));
  float l[128],r[128]; StudioLiveEvent events[]={{17,{0x90,60,100},MidiOrigin::keyboard},{97,{0x91,62,100},MidiOrigin::host}};
  s.renderLocal(l,r,128,events,2,false,&capture,3,5,3);
  assert(capture.pop(e)&&e.sampleFrame==17&&e.origin==MidiOrigin::keyboard&&e.take==5&&e.generation==3&&e.track==0&&std::abs(e.tick-17*960/rate)<1e-9);
  assert(capture.pop(e)&&e.sampleFrame==97&&e.origin==MidiOrigin::host&&e.track==1&&std::abs(e.tick-97*960/rate)<1e-9&&!capture.pop(e));
  // Start exactly 32 samples before the wrap and capture one note on each side.
  assert(s.configureLocal(4.-32*2/rate,120,true,true,0,4,4));
  s.renderLocal(l,r,128,events,2,false,&capture,3,6,3);
  assert(capture.pop(e)&&e.cycle==0&&e.tick>1919.);
  assert(capture.pop(e)&&e.cycle==1&&e.tick>0&&e.tick<2&&!capture.pop(e));
  assert(s.localCycle()==1);
  const double punchBeat=s.localBeat();
  assert(!s.beginTakeWhilePlaying(123,true,0,4,4,false,.25));
  assert(s.localBeat()==punchBeat&&s.localCycle()==1);
  assert(s.beginTakeWhilePlaying(120,true,0,4,4,false,.25));
  assert(s.localBeat()==punchBeat&&s.localCycle()==0);
  s.renderLocal(l,r,128,events,2,false,&capture,3,16,3);
  assert(capture.pop(e)&&e.sampleFrame==17&&e.cycle==0&&std::abs(e.tick-punchBeat*480-17*960/rate)<1e-9);
  assert(capture.pop(e)&&e.sampleFrame==97&&e.cycle==0&&!capture.pop(e));
  assert(s.configureLocal(4.-32*2/rate,120,true,true,0,4,4));
  s.renderLocal(l,r,32);
  assert(s.localBeat()==0&&s.localCycle()==1);
  assert(s.beginTakeWhilePlaying(120,true,0,4,4,false,.25));
  assert(s.localBeat()==0&&s.localCycle()==0);
  s.renderLocal(l,r,128,events,2,false,&capture,3,17,3);
  assert(capture.pop(e)&&e.sampleFrame==17&&e.cycle==0&&std::abs(e.tick-17*960/rate)<1e-9);
  assert(capture.pop(e)&&e.sampleFrame==97&&e.cycle==0&&!capture.pop(e));
  // Four beat pre-roll: no arrangement or MIDI capture before the exact
  // sample boundary. The monitor click has nonzero output, but no events.
  assert(s.configureLocal(0,120,true,false,0,4,4,4,true,.25));
  assert(s.localCountInBeat()==1&&s.localPlaying());
  const int pre=int(rate*2); int done=0;double energy=0;
  while(done<pre-32){const int n=std::min(128,pre-32-done);
    s.renderLocal(l,r,n,events,2,false,&capture,3,7,3);
    for(int j=0;j<n;++j)energy+=std::abs(l[j])+std::abs(r[j]);
    done+=n;assert(s.localBeat()==0&&!capture.pop(e));}
  assert(energy>0&&s.localCountInBeat()==4);
  s.renderLocal(l,r,128,events,2,false,&capture,3,7,3);
  assert(s.localCountInBeat()==0&&std::abs(s.localBeat()-96*2/rate)<1e-9);
  assert(capture.pop(e)&&e.track==1&&std::abs(e.tick-65*960/rate)<1e-9&&!capture.pop(e));
  assert(s.configureLocal(0,120,true,false,0,4,4,4,false,0));
  s.renderLocal(l,r,128,events,2,false,&capture,3,8,3);
  for(int j=0;j<128;++j)assert(l[j]==0&&r[j]==0);
  assert(!capture.pop(e));
  assert(!s.configureLocal(0,120,true,false,0,4,4,3,false,.25));
  assert(!s.configureLocal(0,120,false,false,0,4,4,4,false,.25));
  assert(s.configureLocal(0,120,false,false,0,4,4));s.renderLocal(l,r,128,events,2,false,&capture,3,5,3);assert(!capture.pop(e));
  // The keyboard must reach the armed track even if a different track has
  // focus. Host input must respect the armed track's channel.
  assert(s.configureLocal(0,120,true,false,0,4,4));
  const StudioLiveEvent armed[] = {
    {5,{0x90,64,100},MidiOrigin::keyboard}, {9,{0x90,66,100},MidiOrigin::host},
    {15,{0x91,68,101},MidiOrigin::host}, {29,{0x80,64,0},MidiOrigin::keyboard},
  };
  s.renderLocal(l,r,128,armed,4,false,&capture,3,10,2);
  assert(capture.pop(e)&&e.track==1&&e.midi==armed[0].midi&&std::abs(e.tick-5*960/rate)<1e-9);
  assert(capture.pop(e)&&e.track==1&&e.midi==armed[2].midi&&std::abs(e.tick-15*960/rate)<1e-9);
  assert(capture.pop(e)&&e.track==1&&e.midi==armed[3].midi&&std::abs(e.tick-29*960/rate)<1e-9);
  assert(!capture.pop(e)&&capture.overflowTake()==0);
  // Replace suppresses existing timeline MIDI only while the armed take
  // is active, and accepts actual sequencer hits even at old note positions.
  StudioPlayback drums(rate);
  StudioPlaybackTrack drum;
  drum.engine=std::make_unique<Engine>(rate);
  drum.engine->selectProgram(Engine::firstDrumStyleProgram);
  drum.events={{0,{0x90,36,100}},{1,{0x80,36,0}}};
  drum.patternOverdub=true;
  drum.pattern.cells[0]=97;
  assert(drums.addTrack(std::move(drum)));
  assert(drums.configureLocal(0,120,true,false,0,4,4));
  drums.renderLocal(l,r,128,nullptr,0,false,&capture,3,11,1,nullptr,nullptr,true);
  assert(capture.pop(e)&&e.take==11&&e.patternHit&&e.tick==0&&e.midi[1]==36);
  assert(!capture.pop(e));
 }
 // Click output must not depend on host block size. No engine is needed to
 // exercise the monitor bus and exact sample clock across count-in and loops.
 for(double rate:{44100.,48000.})for(double bpm:{120.,123.45,137.}){
   auto render=[&](int block){StudioPlayback p(rate);assert(p.configureLocal(0,bpm,true,true,0,4,4,4,true,.4));
     const int frames=int(rate*60/bpm*10);std::vector<float> l(frames),r(frames);
     for(int pos=0;pos<frames;){int n=std::min(block,frames-pos);p.renderLocal(l.data()+pos,r.data()+pos,n);pos+=n;}
     assert(l==r);return l;};
   assert(render(32)==render(257));
 }
 puts("PASS capture routing, sample timestamps, paused transport, bounded overflow, punch-in and loop boundaries, count-in gating and click block invariance");
}
