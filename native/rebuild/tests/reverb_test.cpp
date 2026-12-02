#include "../../dsp/fx.hpp"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <memory>
#include <vector>

// Independent scalar reference, using an absolute sample index rather than
// the production ring-buffer cursor and a direct sine calculation.
struct Reference {
  double sr, damp, alpha;
  std::array<std::vector<float>,8> comb;
  std::array<std::vector<float>,4> ap;
  double lp[8]{}, gain[8]{}, target[8]{};
  static constexpr int lengths[8]={1557,1617,1491,1422,1277,1356,1188,1116};
  static constexpr int diff[4]={556,441,341,225};
  explicit Reference(double rate,int n):sr(rate),damp(std::exp(-2*M_PI*4500/rate)),alpha(1-std::exp(-1/(.05*rate))) {
    for(auto& x:comb)x.resize(n); for(auto& x:ap)x.resize(n);
    size(2.2); std::copy_n(target,8,gain);
  }
  void size(double t){ for(int i=0;i<8;++i)target[i]=std::min(.97,std::pow(10.,-3*lengths[i]/44100./t)/1.01); }
  static double tap(const std::vector<float>& x,double p){
    const int i=static_cast<int>(std::floor(p)); const double f=p-i;
    const double a=i<0?0:x[i], b=i+1<0?0:x[i+1]; return a*(1-f)+b*f;
  }
  double tick(int n,double input){
    double sum=0;
    for(int i=0;i<8;++i){
      gain[i]+=(target[i]-gain[i])*alpha;
      const double d=(lengths[i]/44100.+.00035*std::sin(2*M_PI*(.13+.11*i)*n/sr))*sr;
      lp[i]=(1-damp)*tap(comb[i],n-d)+damp*lp[i];
      comb[i][n]=static_cast<float>(.14*input+gain[i]*lp[i]); sum+=lp[i];
    }
    for(int i=0;i<4;++i){
      const double z=tap(ap[i],n-diff[i]*sr/44100.); const double u=sum+.5*z;
      ap[i][n]=static_cast<float>(u);sum=z-.5*u;
    }
    return sum;
  }
};
int main(){
  for(double rate:{44100.,48000.}){
    const int n=static_cast<int>(rate*3);
    auto r=std::make_unique<sy1::ReferenceTopologyReverb>();r->init(rate);
    Reference ref(rate,n); double worst=0,peak=0,tail=0;
    for(int i=0;i<n;++i){
      if(i==n/3){r->setSize(4.);ref.size(4.);}
      const double x=i==0?1.:0.; double l=0,rr=0;
      r->process(x,0,l,rr); const double expected=ref.tick(i,x);
      assert(std::isfinite(l)&&rr==0);
      worst=std::max(worst,std::abs(l-expected)); peak=std::max(peak,std::abs(l));
      if(i>n/3)tail+=l*l;
    }
    assert(peak>.001&&tail>0&&worst<1e-6);
    std::printf("PASS: %.0f Hz reference-topology impulse, max error %.3g, stereo isolation, modulated decay\n",rate,worst);
    auto a=std::make_unique<sy1::ReferenceTopologyFxBus>(rate);
    auto b=std::make_unique<sy1::ReferenceTopologyFxBus>(rate);
    std::vector<float> l(16384),rr(16384),l2,rr2; l[0]=.5f;rr[1]=.25f;l2=l;rr2=rr;
    a->process(l.data(),rr.data(),l.size());
    for(size_t offset=0;offset<l2.size();){const auto count=std::min<size_t>(257,l2.size()-offset);b->process(l2.data()+offset,rr2.data()+offset,count);offset+=count;}
    for(size_t i=0;i<l.size();++i){assert(std::abs(l[i]-l2[i])<1e-7);assert(std::abs(rr[i]-rr2[i])<1e-7);}
    std::puts("PASS: FX processing independent of host partition in impulse fixture");
  }
}
