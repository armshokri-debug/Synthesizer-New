#pragma once
#include <algorithm>
#include <cmath>
namespace sy1::rebuild {
class DrumGlue {
 public:
  explicit DrumGlue(double rate) noexcept : attack_(1-std::exp(-1/(.012*rate))),release_(1-std::exp(-1/(.14*rate))) {set(0);}
  void set(double amount) noexcept {
    if(!std::isfinite(amount))return;
    amount=std::clamp(amount,0.,1.);threshold_=-4-20*amount;ratio_=1+3*amount;
    makeup_=std::pow(10.,3*amount/20);k_=.001+1.6*amount;norm_=1/std::tanh(k_);
  }
  void reset() noexcept {reduction_=0;}
  void process(float* l,float* r,int n) noexcept {
    for(int i=0;i<n;++i){
      const double peak=std::max(std::abs(double(l[i])),std::abs(double(r[i])));
      const double over=20*std::log10(std::max(1e-12,peak))-threshold_;
      // 8 dB soft knee, shared stereo gain; compressor time constants
      // and saturation settings from the reference drum bus.
      const double effective=over<=-4?0:over>=4?over:(over+4)*(over+4)/16;
      const double target=effective*(1-1/ratio_);
      reduction_+=(target-reduction_)*(target>reduction_?attack_:release_);
      const double gain=makeup_*std::pow(10.,-reduction_/20);
      auto shape=[&](double x){return float(std::tanh(k_*std::clamp(x*gain,-1.,1.))*norm_);};
      l[i]=shape(l[i]);r[i]=shape(r[i]);
    }
  }
 private:
  double attack_,release_,threshold_=-4,ratio_=1,makeup_=1,k_=.001,norm_=1000,reduction_=0;
};
}
