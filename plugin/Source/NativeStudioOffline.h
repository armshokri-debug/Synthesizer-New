#pragma once
#include "NativeStudioPlayback.h"
#include "rebuild/studio_offline.hpp"
#include <fstream>
#include <filesystem>
#include <thread>
#include <stdexcept>
namespace sy1::product {
// Owned by the editor, never accessed by processBlock. The job owns its JSON,
// independent DSP graphs and uniquely named output directory. Cancellation or
// errors delete only that directory, never an existing user project or WAV.
class StudioOfflineJob {
 public:
  StudioOfflineJob(juce::String json,bool stems,unsigned rate):worker_([this,json=std::move(json),stems,rate]{
    try {run(json,stems,rate);}catch(const std::exception& e){error_=juce::String::fromUTF8(e.what());}catch(...){error_="Native offline render failed";}
    if(error_.isNotEmpty()&&directory_.isDirectory())directory_.deleteRecursively();
    done_.store(true,std::memory_order_release);
  }){}
  ~StudioOfflineJob(){cancel_.store(true,std::memory_order_relaxed);if(worker_.joinable())worker_.join();}
  bool done() const noexcept{return done_.load(std::memory_order_acquire);}
  juce::var result() const {
    auto* result=new juce::DynamicObject();result->setProperty("ok",error_.isEmpty());result->setProperty("error",error_);
    result->setProperty("path",error_.isEmpty()?directory_.getFullPathName():juce::String{});result->setProperty("count",count_);return juce::var(result);
  }
 private:
  void run(const juce::String& json,bool stems,unsigned rate){
    auto payload=juce::JSON::parse(json);
    if(!validStudioEditableProject(payload))throw std::runtime_error("Invalid native export project");
    const auto document=payload.getProperty("editableProject",{}),tracks=payload.getProperty("tracks",{}),editable=document.getProperty("tracks",{});
    const auto bpmValue=document.getProperty("bpm",{}),barsValue=document.getProperty("bars",{});
    if(!document.isObject()||!tracks.isArray()||tracks.size()<1||tracks.size()>int(rebuild::StudioPlayback::maxLiveTracks)||
       !editable.isArray()||editable.size()!=tracks.size())throw std::runtime_error("Native export requires editable project");
    const double bpm=double(bpmValue),bars=double(barsValue);
    if(!std::isfinite(bpm)||bpm<20||bpm>400||!std::isfinite(bars)||bars<1||bars>512||std::floor(bars)!=bars||rate<8000||rate>384000)throw std::runtime_error("Invalid native export duration or sample rate");
    bool solo=false;for(const auto& track:*tracks.getArray())solo|=bool(track.getProperty("solo",false));
    auto parent=juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("SY-1");
    if(!parent.createDirectory())throw std::runtime_error("Could not create SY-1 music folder");
    // UUID avoids concurrent jobs claiming the same directory.
    const auto dir=parent.getChildFile("Studio export "+juce::Uuid().toString());
    if(dir.exists()||!dir.createDirectory())throw std::runtime_error("Could not create export directory");
    directory_=dir;
    const auto save=[&](const juce::var& session,const juce::String& name){
      if(cancel_.load(std::memory_order_relaxed))throw std::runtime_error("Native export cancelled");
      auto graph=prepareStudioPlayback(rate,session);if(!graph)throw std::runtime_error("Native export graph preparation failed");
      const auto file=directory_.getChildFile(name);
      std::ofstream out(std::filesystem::u8path(file.getFullPathName().toStdString()),std::ios::binary|std::ios::trunc);
      if(!out||!rebuild::renderStudioWav24(out,*graph,rate,bpm,unsigned(bars),cancel_))throw std::runtime_error("Native WAV export interrupted or disk write failed");
      out.close();if(!out)throw std::runtime_error("Native WAV close failed");
      ++count_;
    };
    if(!stems)save(payload,"SY1-mix-24bit.wav");
    else for(int i=0;i<tracks.size();++i){
      const auto& track=tracks[i];if(solo?!bool(track.getProperty("solo",false)):bool(track.getProperty("mute",false)))continue;
      auto isolated=payload.clone();isolated.getDynamicObject()->removeProperty("editableProject");
      auto source=track.clone();source.getDynamicObject()->setProperty("mute",false);source.getDynamicObject()->setProperty("solo",false);
      juce::Array<juce::var> single;single.add(source);
      isolated.getDynamicObject()->setProperty("tracks",single);isolated.getDynamicObject()->setProperty("focusedTrackIndex",0);
      isolated.getDynamicObject()->setProperty("masterTrimDb",0);
      auto label=juce::File::createLegalFileName(editable[i].getProperty("name","Track").toString()).substring(0,80);
      save(isolated,juce::String(i+1)+"-"+label+"-24bit.wav");
    }
    if(!count_)throw std::runtime_error("No audible tracks to export");
  }
  std::atomic<bool> cancel_{false},done_{false};
  juce::String error_;juce::File directory_;int count_=0;
  std::thread worker_; // declared last: other members initialized before launch
};
} // namespace sy1::product
