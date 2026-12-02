#pragma once
#include "../dsp/fx.hpp"
#include <array>
#include <cstdint>
#include <algorithm>
#include <cmath>
#include <initializer_list>

namespace sy1::rebuild {
// First compiled drum model, following the analog branch of src/engine/drums.ts.
// No graph or heap allocation at note-on. This is a development candidate,
// not a bit-exact WebAudio implementation (oscillator/noise/oversampling differ).
class AnalogDrums {
 public:
  enum Pad : unsigned { Kick, Snare, Clap, ClosedHat, OpenHat, Tom, Rim, Bell, Count };
  enum class Model { Analog, Persian, Acoustic, Minimal, TR909, TR707, TR606, CR78, LM80 };
  // Deterministic reference FEEL.vel values from src/engine/drums.ts.
  // Stochastic humanisation is intentionally not included here.
  static constexpr double velocityFeel(Model model) noexcept {
    switch(model) {
      case Model::Persian: case Model::Acoustic: return 1.;
      case Model::Minimal: return .8;
      case Model::Analog: case Model::TR909: return .6;
      case Model::TR707: return .4;
      case Model::TR606: case Model::CR78: return .5;
      case Model::LM80: return .45;
    }
    return .6;
  }
  // The reference only inserts a mono StereoPanner outside the dead zone.
  // Otherwise the mono signal is speaker-upmixed to both channels at unity.
  static std::array<double,2> panGains(double pan) noexcept {
    if(std::abs(pan)<=.01)return {1.,1.};
    return {std::cos((pan+1)*pi/4),std::sin((pan+1)*pi/4)};
  }
  void setModel(Model model) noexcept { if(model_!=model){clear();model_=model;} padModels_.fill(model); }
  void setPadModel(Pad pad, Model model) noexcept { if(pad<Count)padModels_[pad]=model; }
  Model padModel(Pad pad) const noexcept { return pad<Count?padModels_[pad]:model_; }
  struct Patch { double tune=0, decay=1, tone=.5, level=.8, pan=0, color=0, drive=0, send=1; };
  explicit AnalogDrums(double sampleRate) noexcept : rate_(sampleRate) {
    constexpr double levels[]={.9,.7,.65,.45,.4,.6,.5,.4};
    for(unsigned p=0;p<Count;++p) { patch_[p].level=levels[p]; patch_[p].send=p==Kick?.2:1.; }
  }
  static int midiPad(unsigned n) noexcept {
    switch(n) {case 35:case 36:return Kick;case 37:return Rim;case 38:case 40:return Snare;case 39:return Clap;
      case 42:case 44:return ClosedHat;case 46:return OpenHat;case 41:case 43:case 45:case 47:case 48:case 50:return Tom;
      case 56:return Bell;default:return -1;}
  }
  bool midi(unsigned note, double velocity) noexcept {
    int p=midiPad(note); if(p<0 || !std::isfinite(velocity) || velocity<=0) return false;
    return trigger(static_cast<Pad>(p),velocity);
  }
  void setPatch(Pad pad, Patch p) noexcept {
    if(pad>=Count) return;
    auto safe=[](double x,double d,double lo,double hi){return std::isfinite(x)?std::clamp(x,lo,hi):d;};
    p.tune=safe(p.tune,0,-12,12);p.decay=safe(p.decay,1,.25,3);p.tone=safe(p.tone,.5,0,1);
    p.level=safe(p.level,.8,0,1);p.pan=safe(p.pan,0,-1,1);p.color=safe(p.color,0,-1,1);
    p.drive=safe(p.drive,0,0,1);p.send=safe(p.send,1,0,1);patch_[pad]=p;
  }
  Patch patch(Pad pad) const noexcept { return pad<Count?patch_[pad]:Patch{}; }
  bool trigger(Pad pad, double velocity) noexcept {
    if(pad>=Count || !std::isfinite(velocity) || velocity<=0) return false;
    velocity=std::min(1.,velocity);
    const auto model=padModels_[pad];
    if((model==Model::Analog||model>=Model::TR909)&&pad==ClosedHat) for(auto& v:voices_) if(v.active&&v.pad==OpenHat) v.choked=true;
    // Fail visibly instead of silently dropping hits. Caller can track overflow.
    auto it=std::find_if(voices_.begin(),voices_.end(),[](const Voice& v){return !v.active;});
    if(it==voices_.end()){++overflow_;return false;}
    auto& v=*it; v={}; v.active=true;v.pad=pad;v.noise=nextSeed();
    const auto& p=patch_[pad]; const double soft=velocityFeel(model)*(1-velocity);
    const double tune=std::exp2(p.tune/12-soft*12/1200), strike=1-.45*soft;
    const double dec=p.decay*(1-.15*soft),tone=p.tone;
    v.life=static_cast<unsigned>(std::ceil((3*dec+.2)*rate_));
    v.layered=model!=Model::Analog;
    v.level=p.level*(.25+.75*velocity);v.send=p.send>.001?p.send:0.;
    const auto gains=panGains(p.pan);v.panL=gains[0];v.panR=gains[1];
    v.drive=p.drive;v.driveK=1+std::round(p.drive*20)*1.5;v.driveNorm=1/std::tanh(v.driveK)/(1+.8*p.drive);
    v.chokeMul=std::exp(-1/(.004*rate_));
    const double cut=20000*std::exp2(-2.5*soft);
    if(cut<std::min(19000.,rate_*.45))v.bright.lowpass(freq(cut),-3,rate_);
    if(p.color<-.02)v.color.lowpass(freq(20000*std::exp2(p.color*7)),1,rate_);
    else if(p.color>.02)v.color.highpass(freq(20*std::exp2(p.color*9.5)),1,rate_);
    auto osc=[&](unsigned i,double f,int wave=0,double from=1,double bend=0){
      auto& o=v.osc[i];o.wave=wave;o.step=f/rate_*from;o.target=f/rate_;
      o.bend=static_cast<unsigned>(std::ceil(bend*rate_));
      if(o.bend)o.mul=std::pow(1/from,1./o.bend);
      ++v.oscCount;
    };
    auto env=[&](unsigned i,double peak,double tail,double attack=.001){v.env[i].set(rate_,peak,tail,attack);};
    if(v.layered){buildLayered(model,v,tune,dec,tone,strike,velocity);return true;}
    switch(pad){
      case Kick:osc(0,52*tune,0,1+(1.6+2*tone)*strike,.06*dec+.01);env(0,1,.5*dec);env(1,.25*tone,.008);v.a.highpass(freq(3000),1,rate_);break;
      case Snare:osc(0,170*tune,1,1+(220./170-1)*strike,.05);osc(1,330*tune);env(0,.7*(1-.6*tone),.12*dec);env(1,.28*(1-.6*tone),.07*dec);env(2,.6+.4*tone,.22*dec);v.a.highpass(freq(1200*tune),1,rate_);v.b.peaking(freq(3500+4000*tone),1,6,rate_);break;
      case Clap:band(v.a,1100*tune*(.7+tone*.8),1.4);v.specialDecay=std::exp(-1/(rate_*std::max(.01,.28*dec/4)));break;
      case ClosedHat:case OpenHat:{constexpr double f[]={205.3,304.4,369.6,522.7,540,800};for(unsigned i=0;i<6;++i)osc(i,f[i]*tune,2);v.a.highpass(freq(6000+3000*tone),1,rate_);band(v.b,10000,.8);env(0,pad==ClosedHat?1:.9,(pad==ClosedHat?.06:.42)*dec);break;}
      case Tom:osc(0,110*tune,0,1+((150*(1.4+.4*tone)/110)-1)*strike,.12);env(0,.95,.38*dec);break;
      case Rim:osc(0,1700*tune,1);band(v.a,2200*tune,2+4*tone);env(0,1.2,.035*dec);v.life=static_cast<unsigned>(std::ceil((.3+.1*dec)*rate_));break;
      case Bell:osc(0,540*tune,2);osc(1,800*tune,2);band(v.a,2640*tune,1+3*tone);v.specialDecay=std::exp(-1/(rate_*std::max(.01,.3*dec/4)));break;
      default:break;
    }
    return true;
  }
  void clear() noexcept {for(auto& v:voices_)v.active=false;}
  unsigned activeCount() const noexcept {unsigned n=0;for(const auto& v:voices_)n+=v.active;return n;}
  uint64_t overflow() const noexcept{return overflow_;}
  // Four separate additive output buses; no dry signal leaks into the wet send.
  void render(float* l,float* r,float* sendL,float* sendR,int frames) noexcept {
    for(auto& v:voices_) if(v.active){
      for(int i=0;i<frames&&v.active;++i){
        double s=0;
        const double t=v.age/rate_;
        if(v.layered){
          for(unsigned j=0;j<v.layerCount;++j){auto& layer=v.layers[j];
            if(v.age>=layer.end) continue;
            double x=0; for(unsigned k=0;k<layer.count;++k)x+=layer.osc[k].tick()*layer.oscGain;
            if(layer.saturation>0)x=std::tanh(x*layer.saturation)/layer.saturationNorm;
            if(layer.noise)x+=layer.noiseFilter.tick(noise(v))*layer.noiseGain;
            if(layer.tapCount){while(layer.tapIndex<layer.tapCount&&v.age>=layer.taps[layer.tapIndex]){layer.tapValue=std::max(.0001,layer.tapPeak*(1-layer.tapIndex*.12));++layer.tapIndex;}
              s+=layer.filter2.tick(layer.filter.tick(x))*layer.tapValue;layer.tapValue=layer.tapIndex<layer.tapCount?layer.tapValue*layer.tapMul:layer.tapValue*layer.tailMul;
            }else s+=layer.filter2.tick(layer.filter.tick(x))*layer.env.tick();
          }
        }else switch(v.pad){
          case Kick:s=v.osc[0].tick()*v.env[0].tick();if(t<.02)s+=v.a.tick(noise(v))*v.env[1].tick();break;
          case Snare:s=v.osc[0].tick()*v.env[0].tick()+v.osc[1].tick()*v.env[1].tick()+v.b.tick(v.a.tick(noise(v)))*v.env[2].tick();break;
          case Clap:{double e;if(t<.033){const double dt=t-.011*std::floor(t/.011);e=.1+.9*std::exp(-std::max(0.,dt-.001)/.003);}else if(t<.034)e=.1+.9*std::exp(-.01/.003);else if(t<.035)e=.9;else{e=.0001+(.9-.0001)*v.specialTail;v.specialTail*=v.specialDecay;}s=v.a.tick(noise(v))*e;break;}
          case ClosedHat:case OpenHat:for(unsigned j=0;j<v.oscCount;++j)s+=v.osc[j].tick()*.16;s=v.b.tick(v.a.tick(s))*v.env[0].tick();break;
          case Tom:s=v.osc[0].tick()*v.env[0].tick();break;
          case Rim:s=v.a.tick(v.osc[0].tick())*v.env[0].tick();break;
          case Bell:{double e=t<.002?.0001+(.8-.0001)*t/.002:t<.03?.3+.5*std::exp(-(t-.002)/.01):.0001+(.3+.5*std::exp(-.028/.01)-.0001)*v.specialTail;if(t>=.03)v.specialTail*=v.specialDecay;s=v.a.tick(v.osc[0].tick()+v.osc[1].tick())*e;break;}
          default:break;
        }
        if(v.crush>0)s=std::round(std::clamp(s,-1.,1.)*v.crush)/v.crush;
        if(v.stageEnabled)s=v.stage.tick(s);
        if(v.choked)v.choke*=v.chokeMul;
        s=v.color.tick(v.bright.tick(s*v.level*v.choke));
        if(v.drive>.01)s=std::tanh(v.driveK*std::clamp(s,-1.,1.))*v.driveNorm;
        const float a=static_cast<float>(s*v.panL),b=static_cast<float>(s*v.panR);
        l[i]+=a;r[i]+=b;sendL[i]+=static_cast<float>(a*v.send);sendR[i]+=static_cast<float>(b*v.send);
        if(++v.age>=v.life || v.choke<1e-5)v.active=false;
      }
    }
  }
 private:
  static constexpr double pi=3.14159265358979323846;
  struct Osc {
    double phase=0,step=0,target=0,mul=1;unsigned bend=0;int wave=0;
    static double blep(double p,double d) noexcept {if(p<d){p/=d;return p+p-p*p-1;}if(p>1-d){p=(p-1)/d;return p*p+p+p+1;}return 0;}
    double tick() noexcept {const double d=std::clamp(step,1e-9,.49);double s;
      if(wave==1)s=phase<.25?4*phase:phase<.75?2-4*phase:4*phase-4;
      else if(wave==2){const double p=phase<.5?phase+.5:phase-.5;s=(phase<.5?1.:-1.)+blep(phase,d)-blep(p,d);}
      else s=std::sin(2*pi*phase);
      phase+=d;if(phase>=1)phase-=1;if(bend){if(--bend)step*=mul;else step=target;}return s;}
  };
  struct Env {double value=.0001,peak=0,inc=0,mul=0;unsigned attack=0;
    void set(double rate,double p,double tail,double rise) noexcept{peak=p;attack=std::max(1u,static_cast<unsigned>(std::round(rise*rate)));inc=(p-.0001)/attack;mul=std::exp(-1/(rate*std::max(.003,tail/4)));}
    double tick() noexcept{double x=value;if(attack){value+=inc;if(!--attack)value=peak;}else value=.0001+(value-.0001)*mul;return x;}
  };
  struct Layer {std::array<Osc,7> osc{};unsigned count=0,end=0;bool noise=false;double oscGain=1,noiseGain=1,saturation=0,saturationNorm=1;
    Biquad filter,filter2,noiseFilter;Env env;std::array<unsigned,16> taps{};unsigned tapCount=0,tapIndex=0;double tapPeak=0,tapValue=0,tapMul=1,tailMul=1;};
  struct Voice {bool active=false,choked=false,layered=false;Pad pad=Kick;unsigned age=0,life=0,oscCount=0;uint32_t noise=1;
    std::array<Layer,12> layers{};unsigned layerCount=0;double crush=0;bool stageEnabled=false;Biquad stage;
    std::array<Osc,6> osc{};std::array<Env,3> env{};Biquad a,b,bright,color;
    double level=1,panL=1,panR=1,send=0,drive=0,driveK=1,driveNorm=1,choke=1,chokeMul=1,specialDecay=1,specialTail=1;};
  Model model_=Model::Analog;
  std::array<Model,Count> padModels_{};
  void buildLayered(Model model,Voice& v,double tune,double dec,double tone,double strike,double velocity) noexcept {
    // Development port of the model recipes in src/engine/drum-models.ts, fixed per-hit layers.
    // Reference WebAudio wave tables, tap automation and stochastic noise differ; parity not yet accepted.
    auto layer=[&](double peak,double tail,double attack=.001)->Layer&{auto& l=v.layers[v.layerCount++];l.end=v.life;l.env.set(rate_,peak,tail,attack);return l;};
    auto osc=[&](Layer& l,double f,int wave=0,double bend=0,double time=.05){auto& o=l.osc[l.count++];o.wave=wave;o.target=std::clamp(f,10.,rate_*.49)/rate_;double from=1+bend*strike;o.step=o.target*from;o.bend=bend>0?std::max(1u,unsigned(std::ceil(time*rate_))):0;if(o.bend)o.mul=std::pow(1/from,1./o.bend);};
    auto partial=[&](double f,double peak,double tail,double bend=0,double time=.05){auto& l=layer(peak,tail*dec);osc(l,f,0,bend,time);};
    auto contact=[&](int kind,double f,double q,double peak,double tail,double attack=.0007){auto& l=layer(peak,tail,attack);l.noise=true;l.end=std::min(v.life,unsigned(std::ceil((tail*3+.02)*rate_)));if(kind==0)l.filter.lowpass(freq(f),q,rate_);else if(kind==1)l.filter.highpass(freq(f),q,rate_);else band(l.filter,f,q);};
    auto modal=[&](double f,double ratio,double amp,double tail,double bend=0,double time=.05){if(amp>.001){const double variation=.92+.16*(.5+.5*noise(v));partial(f*ratio,amp*variation,tail,bend*(.85+.3*(.5+.5*noise(v))),time);}};
    auto taps=[&](Layer& l,unsigned n,double span,double peak,double tail,bool daf){l.tapCount=n;l.tapPeak=peak;l.tapMul=std::exp(-1/(.004*rate_));l.tailMul=std::exp(-1/(std::max(.004,tail/4)*rate_));constexpr double dt[]={0,.006,.014,.024,.037};for(unsigned i=0;i<n;++i){double t=daf?dt[i]:i*span/n;t+=i?(.5+.5*noise(v))*(daf?.003:.006):0;l.taps[i]=unsigned(std::round(t*rate_));}std::sort(l.taps.begin(),l.taps.begin()+n);};
    auto saturate=[&](Layer& l,double drive){l.saturation=1+std::round(drive*20)*1.5;l.saturationNorm=std::tanh(l.saturation);};
    auto shape=[&](int wave,double f,double peak,double tail,double bend=0,double time=.05,double attack=.001)->Layer&{auto& l=layer(peak,tail,attack);osc(l,f,wave,bend,time);return l;};
    auto metallic=[&](std::initializer_list<double> freqs,double gain,double peak,double tail,double f,double q,int filter,double attack=.001)->Layer&{auto& l=layer(peak,tail,attack);l.oscGain=gain;for(double hz:freqs)osc(l,hz*tune,2);if(filter==1)l.filter.highpass(freq(f),q,rate_);else band(l.filter,f,q);return l;};
    auto noisy=[&](int kind,double f,double q,double peak,double tail,double attack=.001)->Layer&{auto& l=layer(peak,tail,attack);l.noise=true;if(kind==0)l.filter.lowpass(freq(f),q,rate_);else if(kind==1)l.filter.highpass(freq(f),q,rate_);else band(l.filter,f,q);return l;};
    auto burst=[&](double f,double q,double peak,double tail,std::initializer_list<double> times)->Layer&{auto& l=noisy(2,f,q,1,tail);l.tapCount=times.size();l.tapPeak=peak;l.tapMul=std::exp(-1/(.004*rate_));l.tailMul=std::exp(-1/(std::max(.004,tail/4)*rate_));unsigned i=0;for(double t:times)l.taps[i++]=unsigned(std::round(t*rate_));return l;};
    if(model==Model::Acoustic){switch(v.pad){
      case Kick:{double f=56*tune;shape(0,f,1.25,.32*dec,1.1,.028);modal(f,1.594,.16,.06,.6,.025);modal(f,2.136,.09,.045,.6,.025);modal(f,2.296,.06,.04,.6,.025);contact(2,3200,.9,.12+.5*tone,.007);contact(0,160,.7,.45,.06*dec);break;}
      case Snare:{double f=188*tune,body=1-.45*tone;shape(1,f,.55*body,.09*dec,.25,.02);modal(f,1.594,.25,.05,.08,.02);modal(f,2.136,.14*body,.04,.08,.02);modal(f,2.296,.1*body,.035,.08,.02);noisy(1,1700*tune,.7,.45+.5*tone,.19*dec);contact(1,4500,.7,.3,.006);break;}
      case Clap:{auto& l=noisy(2,(1800+4200*tone)*tune,.55,.75,.32*dec,.012+(1-velocity)*.04);l.noiseFilter.lowpass(freq(9000),.5,rate_);break;}
      case ClosedHat:{auto& l=metallic({342*2.3,513*2.3,707*2.3,911*2.3},.08,1.2,.045*dec,9500*tune,1,2);l.noise=true;l.noiseFilter.highpass(freq(6000+2000*tone),.7,rate_);break;}
      case OpenHat:shape(0,612*tune,.18+.4*tone,.5*dec);shape(0,1650*tune,.1+.25*tone,.4*dec);metallic({331,467,619,803,1011,1259},.16,.7,1.7*dec,4200,.6,1,.002);noisy(1,8000,.6,.15,.5*dec);break;
      case Tom:{double f=112*tune;shape(0,f,.95,.42*dec,.35,.06);modal(f,1.594,.22,.12,.25);modal(f,2.136,.12,.09,.25);modal(f,2.296,.09,.08,.25);modal(f,2.653,.05,.06,.25);contact(2,2500,.8,.1+.4*tone,.01);break;}
      case Rim:shape(0,1180*tune,.6,.03*dec);shape(1,2430*tune,.25+.4*tone,.018*dec);contact(2,3200,1.4,.35,.01);break;
      case Bell:noisy(2,(5000+4000*tone)*tune,1.1,1.1,.08*dec,.014);break;default:break;}return;}
    if(model==Model::Minimal){switch(v.pad){
      case Kick:saturate(shape(0,50*tune,.95,.55*dec,1.4,.045,.0015),.25);contact(2,2600,.8,.05+.4*tone,.006);break;
      case Snare:contact(2,(2100+1200*tone)*tune,2.2,2.6,.06*dec);contact(2,1150*tune,1.5,.8,.025*dec);break;
      case Clap:burst(1200*tune*(.75+.6*tone),1.1,1.4,.32*dec,{0,.009,.018,.029});contact(0,3500,.7,.15,.5*dec,.01);break;
      case ClosedHat:{auto& l=noisy(2,(5500+3500*tone)*tune,1.4,1,.06*dec);l.filter2.highpass(freq(4000),.7,rate_);taps(l,6,.03,.8,.06*dec,false);break;}
      case OpenHat:{auto& l=metallic({205.3,304.4,369.6,522.7,540,800},.06,.25,.35*dec,9000,.9,2,.002);l.filter2.highpass(freq(6500+3000*tone),.7,rate_);auto& a=noisy(1,7000,.7,.25,.35*dec,.002);a.filter2.highpass(freq(6500+3000*tone),.7,rate_);break;}
      case Tom:{double f=220*tune,o=1-.6*tone;modal(f,1,o,.3,.06,.03);modal(f,1.594,.3*o,.12,.06,.03);modal(f,2.136,.18*o,.09,.06,.03);modal(f,2.296,.12,.07,.06,.03);contact(2,2400*tune,1.2,.15+.6*tone,.012+.02*tone);break;}
      case Rim:{double f=(900+1700*tone)*tune;modal(f,1,.9,.07);modal(f,2.756,.225,.025);modal(f,5.404,.072,.012);contact(1,3000,.7,.25,.004);break;}
      case Bell:{double f=523.25*tune;modal(f,1,.8,1.1);modal(f,5.9,.05+.25*tone,.12);modal(f,2,.06,.4);contact(2,3200*tune,1,.12,.004);break;}default:break;}return;}
    if(model==Model::TR707||model==Model::CR78||model==Model::LM80){v.crush=model==Model::TR707?110:model==Model::LM80?180:0;v.stageEnabled=true;v.stage.lowpass(freq(model==Model::TR707?11000:model==Model::CR78?8500:15000),.6,rate_);}
    if(model==Model::TR909){switch(v.pad){
      case Kick:saturate(shape(0,50*tune,1,.36*dec,4.5,.09*std::sqrt(dec),.0008),.6);contact(0,5500,.7,.15+.6*tone,.004);shape(2,1100,.08+.25*tone,.0025);break;
      case Snare:shape(1,180*tune,.55*(1-.35*tone),.1*dec,.4,.015);shape(1,330*tune,.3*(1-.35*tone),.07*dec,.3,.015);{auto& l=noisy(0,7000+5000*tone,.7,.45+.55*tone,.2*dec);l.noiseFilter.highpass(freq(600),.7,rate_);}break;
      case Clap:burst(1150*tune*(.75+.6*tone),1.3,1.1,.36*dec,{0,.008,.016,.025});break;
      case ClosedHat:case OpenHat:{bool o=v.pad==OpenHat;auto& l=metallic({263*1.9,400*1.9,421*1.9,474*1.9,587*1.9,845*1.9},.13,(o?.85:1.1)*.22,(o?.4:.05)*dec,7000+2500*tone,.7,1,.0008);l.noise=true;l.noiseFilter.highpass(freq(8000),.7,rate_);break;}
      case Tom:shape(0,105*tune,.95,.34*dec,.55,.09);contact(2,900*tune,1,.08+.3*tone,.06*dec);break;
      case Rim:shape(0,220*tune,.4,.015*dec);shape(1,500*tune,.55,.02*dec);{auto& l=shape(2,1720*tune,.45+.3*tone,.012*dec);band(l.filter,1900*tune,3);}break;
      case Bell:metallic({331*2.4,467*2.4,619*2.4,803*2.4,1011*2.4,1259*2.4},.12,.5,1.3*dec,4500+2500*tone,.6,1,.002);shape(0,3150*tune,.06+.1*tone,.6*dec);break;default:break;}return;}
    if(model==Model::TR707){switch(v.pad){
      case Kick:shape(0,58*tune,1.15,.22*dec,1.6,.022);contact(2,2300,1,.12+.45*tone,.006);break;
      case Snare:shape(1,205*tune,.5*(1-.3*tone),.08*dec,.3,.012);noisy(2,4200,.5,.55+.45*tone,.15*dec);break;
      case Clap:burst(1500*tune*(.75+.6*tone),2,1.15,.2*dec,{0,.01,.021});break;
      case ClosedHat:case OpenHat:{bool o=v.pad==OpenHat;noisy(1,7500+2500*tone,.7,(o?.8:1)*.28,(o?.32:.04)*dec,.0008);metallic({205.3*1.6,304.4*1.6,369.6*1.6,522.7*1.6,540*1.6,800*1.6},.05,(o?.8:1)*.28,(o?.32:.04)*dec,7000,.7,1,.0008);break;}
      case Tom:shape(0,120*tune,.95,.28*dec,.3,.05);contact(2,1800,.8,.06+.3*tone,.01);break;
      case Rim:shape(1,1100*tune,.65,.022*dec);shape(1,1880*tune,.3+.3*tone,.014*dec);break;
      case Bell:{auto& l=burst(7500,.8,.6,.16*dec,{0,.012,.022,.036,.05});l.oscGain=.12;for(double f:{2700.,3900.,5100.,6300.})osc(l,f*(.85+.3*tone)*tune,2);l.noiseFilter.highpass(freq(7000),.7,rate_);break;}default:break;}return;}
    if(model==Model::TR606){switch(v.pad){
      case Kick:saturate(shape(0,64*tune,1,.2*dec,.6+1.2*tone,.018),.2);break;
      case Snare:shape(1,240*tune,.3,.05*dec);shape(1,410*tune,.15,.04*dec);noisy(1,1800+1500*tone,.7,.85,.13*dec);break;
      case Clap:burst(1800*tune*(.8+.5*tone),1.4,1,.16*dec,{0,.009,.019});break;
      case ClosedHat:case OpenHat:{bool o=v.pad==OpenHat;auto& l=metallic({205.3*1.28,304.4*1.28,369.6*1.28,522.7*1.28,540*1.28,800*1.28},.17,o?.85:1.1,(o?.26:.032)*dec,11000,.9,2,.0006);l.filter2.highpass(freq(8000+2500*tone),.7,rate_);break;}
      case Tom:shape(0,140*tune,.9,.2*dec,.3+.3*tone,.07);break;
      case Rim:metallic({800*(1+tone),1170*(1+tone),1600*(1+tone)},.3,.9,.018*dec,3200*(1+.5*tone),2,2);break;
      case Bell:metallic({205.3*.95,304.4*.95,369.6*.95,522.7*.95,540*.95,800*.95},.13,.55,dec,3800+2500*tone,.6,1,.002);noisy(1,6000,.7,.12,.5*dec);break;default:break;}return;}
    if(model==Model::CR78){switch(v.pad){
      case Kick:shape(0,68*tune,1.15,.14*dec);shape(0,136*tune,.08+.2*tone,.05*dec);break;
      case Snare:shape(0,250*tune,.45,.05*dec);noisy(2,3000*tune,.8,.55+.4*tone,.09*dec);break;
      case Clap:{auto& l=noisy(2,2600*tune,3,1,.03);taps(l,8+unsigned(std::round(tone*6)),.11*std::sqrt(dec),.9,.03,false);break;}
      case ClosedHat:{auto& l=noisy(2,8500,1.2,.3,.035*dec);l.filter2.highpass(freq(6500+2000*tone),.7,rate_);break;}
      case OpenHat:noisy(1,5500+2500*tone,.7,.2,.55*dec,.002);metallic({205.3,304.4,369.6,522.7,540,800},.05,.2,.55*dec,5000,.7,1,.002);break;
      case Tom:shape(0,330*tune,.9*(1-.3*tone),.08*dec,.12,.02);contact(2,1900*tune,1.2,.1+.45*tone,.008);break;
      case Rim:{double f=(2000+900*tone)*tune;modal(f,1,.85,.035);modal(f,2.756,.102,.012);break;}
      case Bell:metallic({587,845},.5,.9,.17*dec,1500+1500*tone,1.8,2);break;default:break;}return;}
    if(model==Model::LM80){switch(v.pad){
      case Kick:shape(0,60*tune,1.2,.2*dec,1.3,.02);contact(2,3000,.9,.1+.45*tone,.007);contact(0,180,.7,.35,.05*dec);break;
      case Snare:shape(1,190*tune,.55,.09*dec,.3,.015);noisy(1,1500,.7,.5,.12*dec);{auto& l=noisy(2,2200,.5,.3+.35*tone,.2*dec,.004);l.filter2.lowpass(freq(6500),.6,rate_);}break;
      case Clap:burst(1300*tune*(.75+.6*tone),1.2,1.1,.14*dec,{0,.01,.019,.03});noisy(2,1600,.6,.18,.13*dec,.004);break;
      case ClosedHat:case OpenHat:{bool o=v.pad==OpenHat;auto& l=noisy(2,9500,.9,(o?.75:1.05)*.24,(o?.36:.045)*dec,.0008);l.filter2.highpass(freq(6500+2500*tone),.7,rate_);metallic({342*2.3,513*2.3,707*2.3,911*2.3},.07,(o?.75:1.05)*.24,(o?.36:.045)*dec,6000,.7,1,.0008);break;}
      case Tom:shape(0,96*tune,.95,.45*dec,.7,.16);noisy(0,2500,.6,.08+.2*tone,.24*dec,.004);break;
      case Rim:shape(0,1180*tune,.6,.03*dec);shape(1,2430*tune,.25+.4*tone,.018*dec);contact(2,3200,1.4,.35,.01);break;
      case Bell:noisy(1,(6000+3000*tone)*tune,.9,.57,.07*dec,.008);break;default:break;}return;}
    switch(v.pad){
      case Kick:{double f=60*tune;modal(f,1,1,.8,.45);modal(f,1.594,.42,.32,.45);modal(f,2.136,.22,.22,.45);modal(f,2.296,.18,.18,.45);modal(f,2.653,.1,.12,.45);contact(0,450+2400*tone,.9,.5,.045);break;}
      case Tom:{double f=98*tune;modal(f,1,1,.55,.16,.08);modal(f,2.296,.2+.35*tone,.2,.16,.08);modal(f,3.6,.06+.12*tone,.12,.16,.08);modal(f*.62,1,.3,.16,.1);contact(2,380*tune,1.1,.22,.03);break;}
      case Snare:{double f=445*tune;modal(f,1,.25,.08,.04,.02);modal(f,1.594,.75,.1,.04,.02);modal(f,2.136,.55,.075,.04,.02);modal(f,2.653,.3+.4*tone,.055,.04,.02);modal(f,3.156,.15+.35*tone,.04,.04,.02);modal(f,3.652,.08+.25*tone,.03,.04,.02);contact(1,3000,.7,.4,.008);break;}
      case Rim:{contact(2,(1600+2600*tone)*tune,1.6,1,.035*dec);modal(445*tune,2.136,.28,.03);modal(445*tune,3.156,.2,.025);modal(445*tune,3.652,.12,.02);break;}
      case Clap:{double f=78*tune;modal(f,1,.85*(1-.4*tone),.22,.35,.03);modal(f,1.594,.3*(1-.4*tone),.12,.35,.03);modal(f,2.136,.15,.08,.35,.03);auto& l=layer(1,.3*dec);l.oscGain=4./7;for(unsigned i=0;i<7;++i)osc(l,(2900+i*780+(.5+.5*noise(v))*300)*tune,2);band(l.filter,5600*std::sqrt(tune),.7);taps(l,5,.037,.35+.55*tone,.3*dec,true);auto& n=layer(1,.3*dec);n.noise=true;n.filter.highpass(freq(6000),.7,rate_);n.taps=l.taps;n.tapCount=l.tapCount;n.tapPeak=l.tapPeak;n.tapMul=l.tapMul;n.tailMul=l.tailMul;break;}
      case OpenHat:{auto& l=layer(1,.18*dec);l.noise=true;band(l.filter,6500*std::sqrt(tune),1.1);taps(l,5+unsigned(std::round(tone*6)),.09+.12*dec,.7,.18*dec,false);auto& m=layer(1,.18*dec);osc(m,3900*tune,2);osc(m,5600*tune,2);band(m.filter,5000,1);m.taps=l.taps;m.tapCount=l.tapCount;m.tapPeak=l.tapPeak;m.tapMul=l.tapMul;m.tailMul=l.tailMul;partial(190*tune,.3,.08);break;}
      case ClosedHat:{double f=2640*tune;partial(f,.5,.9);partial(f*1.0045,.45,.85);partial(f*1.502,.18+.3*tone,.55);partial(f*2.005,.1+.25*tone,.35);contact(1,7000,.7,.2,.01);break;}
      case Bell:{auto& l=layer(.75,1.1*dec,.003);l.oscGain=.22;for(double f:{287.,421.,563.,739.,912.,1187.})osc(l,f*tune,2);l.filter.highpass(freq(2500+4000*tone),.6,rate_);contact(1,4000,.7,.35,.6*dec,.003);break;}
      default:break;
    }
  }
  double rate_;std::array<Patch,Count> patch_{};std::array<Voice,128> voices_{};uint64_t overflow_=0;uint32_t seed_=0x924d79b9;
  double freq(double x) const noexcept{return std::clamp(x,10.,rate_*.45);}
  void band(Biquad& b,double f,double q) noexcept{const double w=2*pi*freq(f)/rate_,a=std::sin(w)/(2*q);b.set(a,0,-a,1+a,-2*std::cos(w),1-a);}
  static uint32_t rng(uint32_t& s) noexcept{s^=s<<13;s^=s>>17;s^=s<<5;return s;}
  uint32_t nextSeed() noexcept{return rng(seed_);}
  static double noise(Voice& v) noexcept{return rng(v.noise)/2147483648.-1.;}
};
}
