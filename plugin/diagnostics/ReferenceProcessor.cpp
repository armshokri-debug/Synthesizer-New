#include <juce_audio_processors/juce_audio_processors.h>
#include "reference_sequence.hpp"
#include <cmath>
class ReferenceProcessor final : public juce::AudioProcessor {
 public:
  ReferenceProcessor():AudioProcessor(BusesProperties().withOutput("Output",juce::AudioChannelSet::stereo(),true)){
    run_=new juce::AudioParameterBool(juce::ParameterID{"run",1},"Run reference MIDI",false);addParameter(run_);
  }
  const juce::String getName()const override{return "SY-1 Audit MIDI Reference";}
  bool acceptsMidi()const override{return true;}
  bool producesMidi()const override{return true;}
  bool isMidiEffect()const override{return false;}
  bool isBusesLayoutSupported(const BusesLayout& l)const override{return l.getMainInputChannelSet().isDisabled()&&l.getMainOutputChannelSet()==juce::AudioChannelSet::stereo();}
  void prepareToPlay(double rate,int)override{rate_=rate;seq_.prepare(rate);phase_=0;gain_=0;frequency_=440;}
  void releaseResources()override{}
  double getTailLengthSeconds()const override{return 0;}
  bool hasEditor()const override{return true;}
  juce::AudioProcessorEditor* createEditor()override{return new juce::GenericAudioProcessorEditor(*this);}
  int getNumPrograms()override{return 1;}int getCurrentProgram()override{return 0;}
  void setCurrentProgram(int)override{}const juce::String getProgramName(int)override{return "Reference";}
  void changeProgramName(int,const juce::String&)override{}
  void getStateInformation(juce::MemoryBlock& b)override{b.reset();}
  void setStateInformation(const void*,int)override{run_->setValueNotifyingHost(0.0f);}
  void processBlock(juce::AudioBuffer<float>& audio,juce::MidiBuffer& midi)override{
    juce::ScopedNoDenormals noDenormals;audio.clear();midi.clear();
    if(audio.getNumChannels()!=2)return;
    seq_.process(audio.getNumSamples(),run_->get(),[&](int i,int note,bool on){
      midi.addEvent(on?juce::MidiMessage::noteOn(1,note,juce::uint8(100)):juce::MidiMessage::noteOff(1,note),i);
      if(on)frequency_=440*std::exp2((note-69)/12.);
    },[&](int offset,int frames,int note){
      const double step=6.283185307179586*frequency_/rate_;
      const double target=note<0?0.:.05, slew=.05/std::max(1.,rate_*.005);
      for(int i=offset;i<offset+frames;++i){gain_+=std::clamp(target-gain_,-slew,slew);const float sample=static_cast<float>(gain_*std::sin(phase_));phase_+=step;if(phase_>=6.283185307179586)phase_-=6.283185307179586;audio.setSample(0,i,sample);audio.setSample(1,i,sample);}
    });
  }
 private:
  sy1::audit::ReferenceSequence seq_;juce::AudioParameterBool* run_=nullptr;double rate_=48000,phase_=0,gain_=0,frequency_=440;
};
juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter(){return new ReferenceProcessor();}
