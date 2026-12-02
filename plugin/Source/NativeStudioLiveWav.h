#pragma once
#include <juce_core/juce_core.h>
#include "rebuild/studio_live_wav.hpp"
#include <fstream>
#include <filesystem>
#include <memory>
namespace sy1::product {
// Serialized non-audio consumer. Unique output; never overwrite an existing recording.
// Partial files are removed on error/destruction. Finished files belong to the user.
class NativeStudioLiveWav {
 public:
  ~NativeStudioLiveWav(){discardPartial();}
  bool begin(uint64_t take,unsigned rate){
    discardPartial();take_=take;rate_=rate;frames_=0;done_=false;error_.clear();final_=juce::File{};
#if defined(SY1_HEADLESS_TEST)
    const auto folder=juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("SY-1-test-captures");
#else
    const auto folder=juce::File::getSpecialLocation(juce::File::userMusicDirectory).getChildFile("SY-1");
#endif
    if(!folder.createDirectory()){error_="Cannot create SY-1 recording folder";return false;}
    const auto stem="SY1-live-"+juce::Uuid().toString();
    const auto partial=folder.getChildFile(stem+".partial"),final=folder.getChildFile(stem+".wav");
    if(partial.exists()||final.exists()){error_="Recording filename collision";return false;}
    partial_=partial;final_=final;
    out_.open(std::filesystem::u8path(partial_.getFullPathName().toStdString()),std::ios::binary|std::ios::trunc);
    if(!out_){fail("Cannot open live WAV on disk");return false;}
    writer_=std::make_unique<rebuild::StudioLiveWav>(out_,take,rate);
    if(!writer_->good()){fail("Cannot write live WAV header");return false;}return true;
  }
  bool pending()const noexcept{return take_!=0&&!done_;}
  void cancel(){if(!done_&&take_){fail("Native WAV cancelled");done_=true;}}
  void append(const rebuild::StudioAudioChunk& c){
    if(c.take!=take_||done_||error_.isNotEmpty())return;
    if(!writer_||!writer_->append(c))fail("Native WAV packet missing, invalid, disk full or 30-minute limit reached");
  }
  void complete(uint64_t take,uint64_t expected,uint64_t overflow){
    if(take!=take_||done_||!take)return;
    if(overflow==take)fail("Native WAV queue overflow; recording incomplete");
    if(error_.isEmpty()){
      if(!writer_||!writer_->finish(expected))fail("Native WAV incomplete, empty or disk write failed");
      else {frames_=writer_->frames();writer_.reset();out_.close();
        if(!out_||final_.exists()||!partial_.moveFileTo(final_))fail("Cannot finalize native WAV");
        else partial_=juce::File{};
      }
    }
    done_=true;
  }
  juce::var result()const {
    if(!take_)return {};
    auto* o=new juce::DynamicObject();o->setProperty("take",static_cast<juce::int64>(take_));o->setProperty("frames",static_cast<juce::int64>(writer_?writer_->frames():frames_));o->setProperty("rate",int(rate_));o->setProperty("error",error_);
    o->setProperty("path",done_&&error_.isEmpty()?final_.getFullPathName():juce::String{});return juce::var(o);
  }
  juce::String reveal(uint64_t take)const {
    if(!done_||take!=take_||error_.isNotEmpty()||!final_.existsAsFile())return {};
    final_.revealToUser();return final_.getFullPathName();
  }
 private:
  void discardPartial(){writer_.reset();if(out_.is_open())out_.close();out_.clear();if(partial_.existsAsFile())partial_.deleteFile();partial_=juce::File{};}
  void fail(const juce::String& error){error_=error;discardPartial();}
  uint64_t take_=0,frames_=0;unsigned rate_=0;bool done_=false;juce::String error_;juce::File partial_,final_;std::ofstream out_;std::unique_ptr<rebuild::StudioLiveWav> writer_;
};
}
