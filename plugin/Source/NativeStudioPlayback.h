#pragma once
#include "NativeProductState.h"
#include "rebuild/studio_playback.hpp"

namespace sy1::product {
// Decode the private full mixer snapshot on the control thread. Generation
// is assigned by the processor, not by untrusted UI data.
inline bool decodeStudioMixer(const juce::var& payload,size_t expectedCount,rebuild::StudioMixerState& out) {
  const auto number=[](const juce::var& v,double lo,double hi,double& dst){
    if(!v.isDouble()&&!v.isInt()&&!v.isInt64())return false;
    dst=double(v);return std::isfinite(dst)&&dst>=lo&&dst<=hi;
  };
  if(!payload.isObject()||payload.getProperty("format",{}).toString()!="sy1-native-studio-mixer"||
      payload.getProperty("version",{}).toString()!="1")return false;
  const auto tracks=payload.getProperty("tracks",{});
  if(!tracks.isArray()||expectedCount<1||expectedCount>rebuild::StudioMixerState::capacity||
      size_t(tracks.size())!=expectedCount)return false;
  rebuild::StudioMixerState next;next.count=expectedCount;
  double trim=0;if(!number(payload.getProperty("masterTrimDb",{}),-24,0,trim))return false;
  next.masterGain=std::pow(10.,trim/20.);
  for(size_t i=0;i<expectedCount;++i){
    const auto& raw=(*tracks.getArray())[int(i)];auto& t=next.tracks[i];
    if(!raw.isObject()||!number(raw.getProperty("volume",{}),0,1,t.volume)||
       !number(raw.getProperty("pan",{}),-1,1,t.pan))return false;
    const auto m=raw.getProperty("mute",{}),s=raw.getProperty("solo",{});
    if(!m.isBool()||!s.isBool())return false;
    t.mute=bool(m);t.solo=bool(s);
  }
  if(!next.valid())return false;out=next;return true;
}

// Decode immutable mixer lanes on the control thread. The native renderer
// accepts volume/pan until instrument and FX parameter queues have native parity.
inline bool decodeStudioAutomationLane(const juce::var& raw,double lo,double hi,
                                       rebuild::StudioAutomationLane& out) {
  if(raw.isVoid()){out.clear();return true;}
  if(!raw.isArray()||raw.size()>int(rebuild::studioAutomationLaneLimit))return false;
  rebuild::StudioAutomationLane next;next.reserve(static_cast<size_t>(raw.size()));
  for(const auto& item:*raw.getArray()) {
    if(!item.isObject())return false;
    const auto number=[](const juce::var& v,double minimum,double maximum,double& dst){
      if(!v.isDouble()&&!v.isInt()&&!v.isInt64())return false;
      dst=double(v);return std::isfinite(dst)&&dst>=minimum&&dst<=maximum;
    };
    double tick=0,value=0;
    if(!number(item.getProperty("tick",{}),0,512*4*rebuild::StudioPlayback::ppq,tick)||
       std::floor(tick)!=tick||!number(item.getProperty("value",{}),lo,hi,value))return false;
    const auto curve=item.getProperty("curve","linear").toString();
    if(curve!="linear"&&curve!="stepped")return false;
    next.push_back({static_cast<int64_t>(tick),value,curve=="stepped"});
  }
  if(!rebuild::validStudioAutomation(next,lo,hi))return false;
  out=std::move(next);return true;
}
inline bool decodeStudioAutomation(const juce::var& raw,rebuild::StudioPlaybackTrack& track) {
  if(raw.isVoid())return true;
  if(!raw.isObject())return false;
  const auto& properties=raw.getDynamicObject()->getProperties();
  for(int i=0;i<properties.size();++i) {
    const auto key=properties.getName(i).toString();
    if(key!="volume"&&key!="pan")return false;
  }
  return decodeStudioAutomationLane(raw.getProperty("volume",{}),0,1,track.volumeAutomation)&&
         decodeStudioAutomationLane(raw.getProperty("pan",{}),-1,1,track.panAutomation);
}

// Optional full editable V12 document. Legacy prepared sessions without it
// remain readable. Check the shared render fields before accepting a document;
// the original TypeScript project validator validates region source coordinates
// and normalizes the document before an editor can restore it.
inline bool validStudioEditableProject(const juce::var& session) {
  const auto doc=session.getProperty("editableProject",{});
  if(doc.isVoid())return true;
  if(!doc.isObject()||doc.getProperty("format",{}).toString()!="sy1-studio-project"||
     (doc.getProperty("version",{}).toString()!="1"&&doc.getProperty("version",{}).toString()!="2")||
     !doc.getProperty("id",{}).isString()||doc.getProperty("id",{}).toString().isEmpty())return false;
  const auto projectAutomation=doc.getProperty("automation",{});
  const auto documentVersion=doc.getProperty("version",{}).toString();
  if((!projectAutomation.isVoid()&&!projectAutomation.isObject())||
     (documentVersion=="1"&&!projectAutomation.isVoid())||
     (documentVersion=="2"&&!projectAutomation.isObject()))return false;
  size_t automationPoints=0;
  const auto renderTracks=session.getProperty("tracks",{}), editTracks=doc.getProperty("tracks",{});
  if(!renderTracks.isArray()||!editTracks.isArray()||renderTracks.size()<1||
     renderTracks.size()>int(rebuild::StudioPlayback::maxLiveTracks)||renderTracks.size()!=editTracks.size())return false;
  const auto focus=session.getProperty("focusedTrackIndex",0);
  if(!focus.isInt()&&!focus.isInt64()&&!focus.isDouble())return false;
  const double f=double(focus);
  if(!std::isfinite(f)||f<0||f>=editTracks.size()||std::floor(f)!=f)return false;
  if(doc.getProperty("focusedTrackId",{}).toString()!=editTracks[int(f)].getProperty("id",{}).toString())return false;
  if(doc.getProperty("masterTrimDb",0)!=session.getProperty("masterTrimDb",0))return false;
  juce::StringArray ids;
  for(int i=0;i<renderTracks.size();++i) {
    const auto& rt=renderTracks[i];const auto& et=editTracks[i];
    const auto id=et.getProperty("id",{}).toString();
    if(!et.isObject()||!rt.isObject()||id.isEmpty()||id.length()>64||ids.contains(id)||
       rt.getProperty("trackId",{}).toString()!=id)return false;
    ids.add(id);
    const auto expectedAutomation=projectAutomation.isObject()?projectAutomation.getProperty(id,{}):juce::var{};
    const auto actualAutomation=rt.getProperty("automation",{});
    if(expectedAutomation.isVoid()) {
      if(!actualAutomation.isVoid())return false;
    } else {
      if(!expectedAutomation.isObject()||!actualAutomation.isObject()||
         juce::JSON::toString(expectedAutomation,true)!=juce::JSON::toString(actualAutomation,true))return false;
      rebuild::StudioPlaybackTrack decoded;
      if(!decodeStudioAutomation(actualAutomation,decoded))return false;
      const auto points=decoded.volumeAutomation.size()+decoded.panAutomation.size();
      if(points>rebuild::studioAutomationProjectLimit-automationPoints)return false;
      automationPoints+=points;
    }
    for(const auto* key:{"volume","pan","mute","solo","midiChannel"})
      if(rt.getProperty(key,{})!=et.getProperty(key,{}))return false;
    const auto patch=rt.getProperty("nativePatch",{});
    if(patch.getProperty("machine",{}).toString()!=et.getProperty("machineId",{}).toString()||
       patch.getProperty("preset",{}).toString()!=et.getProperty("presetId",{}).toString()||
       juce::JSON::toString(rt.getProperty("events",{}),true)!=juce::JSON::toString(et.getProperty("events",{}),true)||
       juce::JSON::toString(patch.getProperty("patch",{}),true)!=juce::JSON::toString(et.getProperty("patch",{}),true))return false;
    const auto regions=et.getProperty("regions",{});
    if(!regions.isVoid()&&!regions.isArray())return false;
  }
  if(projectAutomation.isObject()) {
    const auto& properties=projectAutomation.getDynamicObject()->getProperties();
    for(int i=0;i<properties.size();++i)
      if(!ids.contains(properties.getName(i).toString()))return false;
  }
  if(documentVersion=="2"&&!automationPoints)return false;
  return true;
}

// Persist the latest coherent mixer settings in the prepared project. All
// mutation and serialization is confined to the control side. Reject an
// invalid edit without changing the saved project or published mixer.
inline constexpr const char* studioSessionKey="sy1.native.studio.session.v1";
inline constexpr size_t maxStudioSessionBytes=16*1024*1024;
inline bool updateStudioSessionMixer(juce::var& session,const juce::var& payload,
                                    rebuild::StudioMixerState& mix) {
  if(!session.isObject()||!validStudioEditableProject(session))return false;
  const auto tracks=session.getProperty("tracks",{});
  if(!tracks.isArray()||!decodeStudioMixer(payload,size_t(tracks.size()),mix))return false;
  const auto mixerTracks=payload.getProperty("tracks",{});
  const auto documentBefore=session.getProperty("editableProject",{});
  if(documentBefore.isObject()) {
    if(payload.getProperty("projectId",{}).toString()!=documentBefore.getProperty("id",{}).toString())return false;
    for(int i=0;i<tracks.size();++i)
      if(mixerTracks[i].getProperty("trackId",{}).toString()!=tracks[i].getProperty("trackId",{}).toString())return false;
  }
  auto next=session.clone();
  auto nextTracks=next.getProperty("tracks",{});
  for(int i=0;i<nextTracks.size();++i) {
    auto* t=(*nextTracks.getArray())[i].getDynamicObject();
    if(!t)return false;
    for(const auto* key:{"volume","pan","mute","solo"})
      t->setProperty(key,(*mixerTracks.getArray())[i].getProperty(key,{}));
  }
  next.getDynamicObject()->setProperty("tracks",nextTracks);
  next.getDynamicObject()->setProperty("masterTrimDb",payload.getProperty("masterTrimDb",0));
  auto document=next.getProperty("editableProject",{});
  if(document.isObject()) {
    auto editTracks=document.getProperty("tracks",{});
    for(int i=0;i<editTracks.size();++i) {
      auto* track=editTracks.getArray()->getReference(i).getDynamicObject();
      if(!track)return false;
      for(const auto* key:{"volume","pan","mute","solo"})
        track->setProperty(key,mixerTracks[i].getProperty(key,{}));
    }
    document.getDynamicObject()->setProperty("tracks",editTracks);
    document.getDynamicObject()->setProperty("masterTrimDb",payload.getProperty("masterTrimDb",0));
    next.getDynamicObject()->setProperty("editableProject",document);
  }
  if(!validStudioEditableProject(next)||size_t(juce::JSON::toString(next,true).getNumBytesAsUTF8())>maxStudioSessionBytes)return false;
  session=std::move(next);return true;
}
// Transactional application of the last accepted host target to the saved
// project. Does not access DSP objects or audio-owned storage.
inline bool updateStudioSessionMacros(juce::var& session,const rebuild::StudioMacroState& snapshot) {
  if(!snapshot.mask||!session.isObject()||!validStudioEditableProject(session))return false;
  auto next=session.clone();auto tracks=next.getProperty("tracks",{});
  const int focus=int(next.getProperty("focusedTrackIndex",0));
  if(!tracks.isArray()||focus<0||focus>=tracks.size())return false;
  auto render=tracks[focus].getProperty("nativePatch",{});
  auto patch=render.getProperty("patch",{});auto macros=render.getProperty("macros",{});
  if(!patch.isObject()||!macros.isArray())return false;
  bool changed=false;
  for(auto& binding:*macros.getArray()) {
    const int slot=int(binding.getProperty("slot",-1));
    if(slot<0||slot>=16||!(snapshot.mask&(1u<<slot)))continue;
    const double value=snapshot.values[size_t(slot)];
    if(!std::isfinite(value)||value<0||value>1)return false;
    const auto key=binding.getProperty("key",{}).toString();
    if(key.isEmpty())return false;
    const juce::Identifier keyId(key);
    if(!patch.getDynamicObject()->hasProperty(keyId))return false;
    if(value==double(binding.getProperty("seed",0)))continue;
    const auto options=binding.getProperty("choices",{});juce::var target;
    if(options.isArray()&&options.size()>0)target=options[int(rebuild::productChoiceIndex(value,size_t(options.size())))];
    else {
      const double lo=double(binding.getProperty("lo",0)),hi=double(binding.getProperty("hi",1)),step=double(binding.getProperty("step",0));
      if(!std::isfinite(lo)||!std::isfinite(hi)||hi<=lo||!std::isfinite(step)||step<0)return false;
      target=rebuild::productNumericValue(value,lo,hi,step,bool(binding.getProperty("log",false)));
    }
    patch.getDynamicObject()->setProperty(keyId,target);
    binding.getDynamicObject()->setProperty("seed",value);changed=true;
  }
  if(!changed)return false;
  render.getDynamicObject()->setProperty("patch",patch);render.getDynamicObject()->setProperty("macros",macros);
  tracks.getArray()->getReference(focus).getDynamicObject()->setProperty("nativePatch",render);
  next.getDynamicObject()->setProperty("tracks",tracks);
  auto doc=next.getProperty("editableProject",{});
  if(doc.isObject()){
    auto edits=doc.getProperty("tracks",{});
    edits.getArray()->getReference(focus).getDynamicObject()->setProperty("patch",patch.clone());
    doc.getDynamicObject()->setProperty("tracks",edits);next.getDynamicObject()->setProperty("editableProject",doc);
  }
  if(!validStudioEditableProject(next)||size_t(juce::JSON::toString(next,true).getNumBytesAsUTF8())>maxStudioSessionBytes)return false;
  session=std::move(next);return true;
}
// Stop the new editor preview without discarding the editable project.
// Missing active flag preserves the historical prepared-session semantics.
inline bool studioSessionActive(const juce::var& session) {
  return session.isObject()&&bool(session.getProperty("active",true));
}
inline bool deactivateStudioSession(juce::var& session) {
  if(!session.isObject()||!session.getProperty("editableProject",{}).isObject())return false;
  session.getDynamicObject()->setProperty("active",false);
  return true;
}
inline void writeStudioSession(juce::var& storage,const juce::var& session) {
  if(!storage.isObject())storage=juce::var(new juce::DynamicObject());
  auto* object=storage.getDynamicObject();
  if(session.isObject())object->setProperty(studioSessionKey,juce::JSON::toString(session,true));
  else object->removeProperty(studioSessionKey);
}
inline bool readStudioSession(const juce::var& storage,juce::var& session) {
  const auto raw=storage.getProperty(studioSessionKey,{});
  if(raw.isVoid()){session=juce::var{};return true;}
  if(!raw.isString())return false;
  const auto text=raw.toString();
  if(size_t(text.getNumBytesAsUTF8())>maxStudioSessionBytes)return false;
  auto next=juce::JSON::parse(text);
  if(!next.isObject()||!validStudioEditableProject(next)||!next.getProperty("active",true).isBool())return false;
  session=std::move(next);return true;
}

// Strictly private local-clock command. Validate against the currently saved
// editable project, rather than trusting UI-provided graph identity or length.
inline bool decodeStudioTransport(const juce::var& session,const juce::var& command,
                                  double rate,rebuild::StudioTransportState& out) {
  const auto doc=session.getProperty("editableProject",{});
  if(!doc.isObject()||!command.isObject()||
     command.getProperty("format",{}).toString()!="sy1-native-studio-transport"||
     command.getProperty("version",{}).toString()!="1"||
     command.getProperty("projectId",{}).toString()!=doc.getProperty("id",{}).toString())return false;
  const auto num=[](const juce::var& v,double& dst){
    if(!v.isDouble()&&!v.isInt()&&!v.isInt64())return false;
    dst=double(v);return std::isfinite(dst);
  };
  rebuild::StudioTransportState next;
  double bars=0,first=0,last=0;
  if(!num(doc.getProperty("bars",{}),bars)||bars<1||bars>512||std::floor(bars)!=bars||
     !num(command.getProperty("beat",{}),next.beat)||!num(command.getProperty("bpm",{}),next.bpm)||
     !num(command.getProperty("loopStartBar",{}),first)||!num(command.getProperty("loopEndBar",{}),last)||
     first<1||last<first||last>bars||std::floor(first)!=first||std::floor(last)!=last)return false;
  const auto playing=command.getProperty("playing",{}),loop=command.getProperty("loopEnabled",{});
  if(!playing.isBool()||!loop.isBool())return false;
  next.playing=bool(playing);next.loop=bool(loop);next.first=(first-1)*4;next.last=last*4;next.end=bars*4;
  // Recording is an explicit opt-in on an existing local transport.
  // Only the four prepared live tracks may be armed; IDs come from the validated document.
  const auto take=command.getProperty("take",0),armed=command.getProperty("armedMask",0);
  double takeNumber=0,mask=0;
  const auto tracks=doc.getProperty("tracks",{});
  if(!tracks.isArray()||tracks.size()<1||tracks.size()>int(rebuild::StudioPlayback::maxLiveTracks)||
     !num(take,takeNumber)||takeNumber<0||takeNumber>9007199254740991.||std::floor(takeNumber)!=takeNumber||
     !num(armed,mask)||mask<0||mask>double((1u<<tracks.size())-1)||std::floor(mask)!=mask||
     ((takeNumber>0)!=(mask>0))||(takeNumber>0&&!next.playing))return false;
  next.take=static_cast<uint64_t>(takeNumber);next.armedMask=static_cast<uint32_t>(mask);
  if(next.take) {
    uint32_t armedTracks=0;
    for(int i=0;i<tracks.size();++i)
      if(bool(tracks[i].getProperty("armed",false)))armedTracks|=uint32_t(1)<<i;
    if(next.armedMask!=armedTracks)return false;
  }
  next.replace=next.take&&doc.getProperty("recordingSettings",{}).getProperty("mode",{}).toString()=="replace";
  const auto audio=command.getProperty("recordAudio",false);
  if(!audio.isBool()||(bool(audio)&&!next.take))return false;
  next.recordAudio=bool(audio);
  double countIn=0,clickVolume=0;
  const auto click=command.getProperty("metronome",false);
  if(!click.isBool()||!num(command.getProperty("clickVolume",.25),clickVolume)||clickVolume<0||clickVolume>1||
     !num(command.getProperty("countInBeats",0),countIn)||(countIn!=0&&countIn!=4)||
     (countIn!=0&&(!next.playing||next.take==0)))return false;
  next.countInBeats=static_cast<unsigned>(countIn);next.metronome=bool(click);next.clickVolume=clickVolume;
  rebuild::StudioClock validator(rate);
  if(!validator.configure(next.beat,next.bpm,next.playing,next.loop,next.first,next.last,next.end))return false;
  out=next;return true;
}

// Prepared Studio playback payload: each track supplies its already-resolved
// nativeProductSnapshot and V12 flattened events. Parsing, DSP construction and
// event sorting happen on the control thread. No embedded JS is evaluated by
// the Studio renderer. Invalid payloads do not replace the active project.
class StudioTrackKeys {
 public:
  std::shared_ptr<const std::string> get(std::string value) {
    for(auto at=keys_.begin();at!=keys_.end();){
      if(auto key=at->lock()){
        if(*key==value)return key;
        ++at;
      }else at=keys_.erase(at);
    }
    auto key=std::make_shared<const std::string>(std::move(value));
    keys_.push_back(key);
    return key;
  }
 private:
  std::vector<std::weak_ptr<const std::string>> keys_;
};

inline std::unique_ptr<rebuild::StudioPlayback> prepareStudioPlayback(
    double rate,const juce::var& payload,StudioTrackKeys* continuity=nullptr) {
  const auto numeric=[](const juce::var& v,double lo,double hi,double& out){
    if(!v.isDouble()&&!v.isInt()&&!v.isInt64())return false;
    out=double(v);return std::isfinite(out)&&out>=lo&&out<=hi;
  };
  if(!std::isfinite(rate)||rate<=0||!payload.isObject()||payload.getProperty("format",{}).toString()!="sy1-native-studio-playback"||
      payload.getProperty("version",{}).toString()!="1"||!validStudioEditableProject(payload))return {};
  const auto tracks=payload.getProperty("tracks",{});
  if(!tracks.isArray()||tracks.size()<1||tracks.size()>int(rebuild::StudioPlayback::maxLiveTracks))return {};
  auto playback=std::make_unique<rebuild::StudioPlayback>(rate);
  const auto projectId=payload.getProperty("editableProject",{}).getProperty("id",{}).toString();
  if(continuity&&projectId.isNotEmpty())
    playback->setContinuityProject(continuity->get("studio-project:"+projectId.toStdString()));
  double trim=0;
  if(!numeric(payload.getProperty("masterTrimDb",0),-24,0,trim))return {};
  playback->setMasterTrim(trim);
  for(const auto& raw:*tracks.getArray()) {
    Patch patch;
    if(!decodePatch(raw.getProperty("nativePatch",{}),patch))return {};
    rebuild::StudioPlaybackTrack track;
    if(!numeric(raw.getProperty("volume",{}),0,1,track.volume)||!numeric(raw.getProperty("pan",{}),-1,1,track.pan))return {};
    if(!decodeStudioAutomation(raw.getProperty("automation",{}),track))return {};
    const auto mute=raw.getProperty("mute",false),solo=raw.getProperty("solo",false);
    if(!mute.isBool()||!solo.isBool())return {};
    track.mute=bool(mute);track.solo=bool(solo);
    double channel=0;if(!numeric(raw.getProperty("midiChannel",0),0,16,channel)||std::floor(channel)!=channel)return {};
    track.midiChannel=static_cast<unsigned>(channel);
    const auto events=raw.getProperty("events",{});
    if(!events.isArray()||events.size()>int(rebuild::StudioPlayback::maxEventsPerTrack))return {};
    const auto livePattern=raw.getProperty("livePattern",false);
    if(!livePattern.isBool())return {};
    track.livePattern=bool(livePattern);
    const auto overdub=raw.getProperty("patternOverdub",false);
    if(!overdub.isBool())return {};
    track.patternOverdub=bool(overdub);
    if(track.livePattern && (!patch.drum || events.size()!=0 || track.patternOverdub))return {};
    if(track.patternOverdub && (!patch.drum || events.size()==0))return {};
    track.pattern=patch.pattern;track.swing=patch.swing;track.accent=patch.accent;
    if(continuity){
      const auto trackId=raw.getProperty("trackId",{}).toString();
      if(projectId.isNotEmpty()&&trackId.isNotEmpty()){
        juce::Array<juce::var> key{juce::var(projectId),juce::var(trackId),
          raw.getProperty("nativePatch",{}),events,juce::var(int(track.midiChannel)),
          juce::var(track.livePattern),juce::var(track.patternOverdub)};
        track.continuity=continuity->get(juce::JSON::toString(juce::var(key),true).toStdString());
      }
    }
    track.events.reserve(static_cast<size_t>(events.size()));
    for(const auto& event:*events.getArray()) {
      double tick=0,a=0,b=0;
      if(!numeric(event.getProperty("tick",{}),0,512*4*rebuild::StudioPlayback::ppq,tick)||std::floor(tick)!=tick)return {};
      const auto type=event.getProperty("type",{}).toString();
      rebuild::StudioEvent e; e.tick=static_cast<int64_t>(tick);
      if(type=="noteOn"||type=="noteOff") {
        if(!numeric(event.getProperty("midi",{}),0,127,a)||std::floor(a)!=a)return {};
        if(type=="noteOn"&&!numeric(event.getProperty("velocity",{}),0,1,b))return {};
        e.midi={uint8_t(type=="noteOn"?0x90:0x80),uint8_t(a),uint8_t(type=="noteOn"?std::max(1l,std::lround(b*127)):0l)};
      } else if(type=="cc") {
        if(!numeric(event.getProperty("cc",{}),0,127,a)||std::floor(a)!=a||!numeric(event.getProperty("value",{}),0,127,b))return {};
        e.midi={0xb0,uint8_t(a),uint8_t(std::lround(b))};
      } else if(type=="pitchBend") {
        if(!numeric(event.getProperty("value",{}),-1,1,b))return {};
        const auto bend=std::clamp(std::lround(8192+b*8192),0l,16383l);
        e.midi={0xe0,uint8_t(bend&127),uint8_t(bend>>7)};
      } else return {};
      track.events.push_back(e);
    }
    track.engine=std::make_unique<rebuild::Engine>(rate);
    track.engine->reloadProgram(patch.program);
    for(size_t m=0;m<patch.macros.size();++m){
      const auto& b=patch.macros[m];
      if(b.key.empty())continue;
      if(!rebuild::studioMacroSupported(b.key,track.engine->studioMacroMask(),b.discrete()))continue;
      if(b.discrete()&&(b.choices.size()>16||b.choices.size()<2))return {};
      if(!b.discrete()&&(!std::isfinite(b.lo)||!std::isfinite(b.hi)||b.hi<=b.lo||!std::isfinite(b.step)||b.step<0))return {};
      track.macros[m]={b.key,b.lo,b.hi,b.step,b.seed,b.log,b.choices};
    }
    track.engine->setProductTuning(patch.tuning);
    if(!patch.vectorPath.empty())track.engine->setProductVectorPath(patch.vectorPath);
    for(const auto& [key,value]:patch.parameters) {
      if(const auto* v=std::get_if<double>(&value))track.engine->setProductNumber(key,*v);
      else if(const auto* v=std::get_if<std::string>(&value))track.engine->setProductChoice(key,*v);
    }
    // Timeline events already include any baked drum patterns. Never start a
    // second drum sequencer on top of the track's flattened MIDI regions.
    if(!playback->addTrack(std::move(track)))return {};
  }
  double focus=0;if(!numeric(payload.getProperty("focusedTrackIndex",0),0,tracks.size()-1,focus)||std::floor(focus)!=focus||!playback->setFocusedTrack(static_cast<size_t>(focus)))return {};
  return playback;
}
} // namespace sy1::product
