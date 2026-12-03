// SY-1 native DSP — shared FX bus (C++17, no allocations after construction).
//
// Port of src/engine/bus.ts (Web Audio graph) with the same routing and settings:
//
//   in -> DRIVE (waveshaper (1+k)x/(1+k|x|), k = 60*drive, then 1/(1+1.5*drive))
//      -> EQ: low shelf 220 Hz, peaking 1.1 kHz Q 0.8, high shelf 4.2 kHz (Web Audio biquad formulas)
//      -> dry ------------------------------------------------------------+
//      -> DELAY (time; repeats through 4.5 kHz low-pass -> 180 Hz high-pass,
//         wet tapped there; feedback adds a fixed tanh saturation, fb <= 0.95) * 0.7*mix
//      -> CHORUS (12 ms +/- 4 ms*depth triangle LFO, L/R opposite) * 0.9*mix
//      -> REVERB * 0.9*mix -------------------------------------------------+-> * volume -> LIMITER -> out
//
// Differences from the web version (documented, by design):
//  - Reverb: the web uses a Freeverb-style bank (8 damped combs -> 4 allpasses,
//    RT60 = revSize). Here an 8-line feedback delay network with the same T60,
//    calibrated to the same loudness (measured from the web engine with
//    continuous noise, see setSize), far cheaper on phones.
//  - Drive: no 2x oversampling (the web's oversampler only matters at
//    extreme drive on high notes).
//  - Limiter: the web uses DynamicsCompressor (threshold -6 dB, ratio 12,
//    attack 3 ms, release 200 ms). Here a peak compressor with those settings
//    plus a soft clipper so the output can never exceed 0 dBFS.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstring>
#include <string>
#include <type_traits>

namespace sy1 {

struct Biquad {
  double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  double x1 = 0, x2 = 0, y1 = 0, y2 = 0;

  double tick(double x) {
    const double y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  }
  void flush() {
    if (std::fabs(y1) < 1e-20) y1 = 0;
    if (std::fabs(y2) < 1e-20) y2 = 0;
  }
  void set(double B0, double B1, double B2, double A0, double A1, double A2) {
    b0 = B0 / A0; b1 = B1 / A0; b2 = B2 / A0; a1 = A1 / A0; a2 = A2 / A0;
  }
  // Web Audio API biquad formulas (spec section "BiquadFilterNode")
  void lowshelf(double f, double gainDb, double sr) {
    const double A = std::pow(10, gainDb / 40), w = 2 * M_PI * f / sr, c = std::cos(w);
    const double alpha = std::sin(w) / 2 * std::sqrt(2.0), k = 2 * std::sqrt(A) * alpha;
    set(A * ((A + 1) - (A - 1) * c + k), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - k),
        (A + 1) + (A - 1) * c + k, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - k);
  }
  void highshelf(double f, double gainDb, double sr) {
    const double A = std::pow(10, gainDb / 40), w = 2 * M_PI * f / sr, c = std::cos(w);
    const double alpha = std::sin(w) / 2 * std::sqrt(2.0), k = 2 * std::sqrt(A) * alpha;
    set(A * ((A + 1) + (A - 1) * c + k), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - k),
        (A + 1) - (A - 1) * c + k, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - k);
  }
  void peaking(double f, double q, double gainDb, double sr) {
    const double A = std::pow(10, gainDb / 40), w = 2 * M_PI * f / sr, c = std::cos(w);
    const double alpha = std::sin(w) / (2 * q);
    set(1 + alpha * A, -2 * c, 1 - alpha * A, 1 + alpha / A, -2 * c, 1 - alpha / A);
  }
  void lowpass(double f, double qDb, double sr) {
    const double w = 2 * M_PI * f / sr, c = std::cos(w);
    const double alpha = std::sin(w) / (2 * std::pow(10, qDb / 20));
    set((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + alpha, -2 * c, 1 - alpha);
  }
  void highpass(double f, double qDb, double sr) {
    const double w = 2 * M_PI * f / sr, c = std::cos(w);
    const double alpha = std::sin(w) / (2 * std::pow(10, qDb / 20));
    set((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
  }
};

// Fixed-size delay line (power-of-two buffer), fractional read with linear interpolation.
template <int N>
struct DelayLine {
  float buf[N];
  int w = 0, valid = N;
  DelayLine() { std::memset(buf, 0, sizeof buf); }
  void push(double x) { buf[w] = static_cast<float>(x); w = (w + 1) & (N - 1); if(valid<N)++valid; }
  void discardHistory() noexcept {w=0;valid=0;}
  double read(double d) const {  // d samples ago (>= 1)
    double pos = w - d;
    while (pos < 0) pos += N;
    const int i = static_cast<int>(pos);
    const double f = pos - i;
    const int a=i&(N-1),b=(i+1)&(N-1);
    if(valid<N)return (a<valid?buf[a]:0.f)*(1-f)+(b<valid?buf[b]:0.f)*f;
    return buf[a] * (1 - f) + buf[b] * f;
  }
  void clear() { std::memset(buf, 0, sizeof buf); valid=N; }
};

// Both reverb channels use the same delay and advance together. Share the
// fractional read position, but preserve independent float histories and
// the original double interpolation arithmetic for each channel.
template <int N>
struct StereoDelayLine {
  struct Frame { float l, r; };
  Frame buf[N]{};
  int w = 0, valid = N;
  void discardHistory() noexcept {w=0;valid=0;}
  void push(double l, double r) noexcept {
    buf[w] = {static_cast<float>(l), static_cast<float>(r)};
    w = (w + 1) & (N - 1);
    if(valid<N)++valid;
  }
  void read(double d, double& l, double& r) const noexcept {
    double pos = w - d;
    // Reference reverb callers clamp d to [1, N-2]. One wrap suffices.
    if (pos < 0) pos += N;
    const int i = static_cast<int>(pos);
    const double f = pos - i;
    const int ai=i&(N-1),bi=(i+1)&(N-1);
    // Once the ring is full (normal steady state), both taps are valid.
    // Preserve the original interpolation and lazy-discard semantics.
    if (valid == N) {
      const auto a = buf[ai], b = buf[bi];
      l = a.l * (1 - f) + b.l * f;
      r = a.r * (1 - f) + b.r * f;
    } else {
      const auto a = ai<valid?buf[ai]:Frame{}, b = bi<valid?buf[bi]:Frame{};
      l = a.l * (1 - f) + b.l * f;
      r = a.r * (1 - f) + b.r * f;
    }
  }
};

class FdnReverb {
 public:
  static constexpr int L = 8;

  void init(double sr) {
    sr_ = sr;
    static const double ms[L] = {29.7, 37.1, 41.1, 43.7, 53.0, 59.9, 67.7, 73.3};
    for (int i = 0; i < L; i++) len_[i] = ms[i] * 0.001 * sr;
    damp_ = 1 - std::exp(-2 * M_PI * 8000 / sr);
    setSize(2.2);
  }

  void setSize(double seconds) {
    size_ = seconds < 0.3 ? 0.3 : seconds;
    const double t60 = size_;  // cubic decay of the web impulse ~ exponential with T60 = T
    for (int i = 0; i < L; i++) g_[i] = std::pow(10.0, -3.0 * len_[i] / (t60 * sr_));
    // Target: wet RMS / input RMS of the web Freeverb-style reverb for continuous white
    // noise at revMix 100% (measured 2026-11-02 in headless Chromium, last second of a
    // T*1.5+2 s render). A continuously driven comb bank holds more energy than the
    // input, so the gain is above 1. Interpolated in log(size).
    static const double gT[4] = {0.3, 1.0, 2.2, 6.0};
    static const double gG[4] = {1.526, 1.699, 1.551, 2.053};
    double target = gG[3];
    if (size_ <= gT[0]) target = gG[0];
    else for (int i = 0; i < 3; i++) {
      if (size_ <= gT[i + 1]) {
        const double f = std::log(size_ / gT[i]) / std::log(gT[i + 1] / gT[i]);
        target = gG[i] + (gG[i + 1] - gG[i]) * f;
        break;
      }
    }
    // FDN output RMS for unit noise: sqrt(0.25 * 4 lines / (1 - g^2)) with average g (measured: tests/fx_test.cpp)
    double gm = 0;
    for (int i = 0; i < L; i++) gm += g_[i] * g_[i];
    gm /= L;
    // measured correction (tests/fx_test.cpp, 48 kHz): actual / estimated loudness, interpolated in log(size)
    static const double kT[6] = {0.3, 0.6, 1.0, 2.2, 4.0, 6.0};
    static const double kC[6] = {0.216, 0.330, 0.374, 0.380, 0.357, 0.345};
    double corr = kC[5];
    for (int i = 0; i < 5; i++) {
      if (size_ <= kT[i + 1]) {
        const double f = std::log(size_ / kT[i]) / std::log(kT[i + 1] / kT[i]);
        corr = kC[i] + (kC[i + 1] - kC[i]) * (f < 0 ? 0 : f);
        break;
      }
    }
    const double fdnGain = std::sqrt(1.0 / (1.0 - gm)) * corr;
    norm_ = target / fdnGain;
  }

  void process(double inL, double inR, double& outL, double& outR) {
    const double in = 0.5 * (inL + inR);
    double y[L];
    for (int i = 0; i < L; i++) {
      double v = lines_[i].read(len_[i]) * g_[i];
      lp_[i] += damp_ * (v - lp_[i]);  // gentle damping (~8 kHz)
      y[i] = lp_[i];
    }
    // 8x8 Hadamard (normalised): orthogonal, energy-preserving mixing
    double h[L];
    for (int i = 0; i < L; i++) h[i] = y[i];
    for (int s = 1; s < L; s <<= 1)
      for (int i = 0; i < L; i += 2 * s)
        for (int j = i; j < i + s; j++) { const double a = h[j], b = h[j + s]; h[j] = a + b; h[j + s] = a - b; }
    const double hn = 1.0 / std::sqrt(static_cast<double>(L));
    for (int i = 0; i < L; i++) lines_[i].push(h[i] * hn + in * ((i & 1) ? -0.5 : 0.5));
    outL = (y[0] - y[2] + y[4] - y[6]) * norm_;
    outR = (y[1] - y[3] + y[5] - y[7]) * norm_;
  }

  void clear() { for (int i = 0; i < L; i++) { lines_[i].clear(); lp_[i] = 0; } }

 private:
  DelayLine<8192> lines_[L];
  double len_[L] = {}, g_[L] = {}, lp_[L] = {};
  double sr_ = 48000, size_ = 2.2, norm_ = 0.1, damp_ = 0.65;

};

// Reference-topology reverb for the rebuilt engine. Unlike the FDN above,
// this preserves the reference's eight modulated combs, 4500 Hz one-pole
// damping, four Schroeder diffusers, channel separation and 50 ms decay
// automation. The sample-domain feedback is intentionally independent of the
// host block; Chromium/WebAudio graph quantization parity is not established.
class ReferenceTopologyReverb {
 public:
  void init(double sr) noexcept {
    sr_ = sr;
    damp_ = std::exp(-2 * M_PI * 4500 / sr_);
    smooth_ = 1 - std::exp(-1 / (0.05 * sr_));
    for (int i = 0; i < 8; ++i) {
      lengths_[i] = combSamples_[i] * sr_ / 44100.;
      step_[i] = 2 * M_PI * (0.13 + 0.11 * i) / sr_;
      sinStep_[i] = std::sin(step_[i]); cosStep_[i] = std::cos(step_[i]);
      sn_[i] = 0; cs_[i] = 1;
    }
    for (int i = 0; i < 4; ++i) allpassLengths_[i] = std::clamp(apSamples_[i] * sr_ / 44100., 1., 4094.);
    sizeTarget_ = -1;
    setSize(2.2);
    for (int i = 0; i < 8; ++i) current_[i] = target_[i];
  }
  void setSize(double seconds) noexcept {
    if (!std::isfinite(seconds)) return;
    const double t = std::fmax(0.05, seconds);
    if (t == sizeTarget_) return;
    sizeTarget_ = t;
    for (int i = 0; i < 8; ++i)
      target_[i] = std::fmin(0.97, std::pow(10., -3 * (combSamples_[i] / 44100.) / t) / 1.01);
    if (!started_) for (int i = 0; i < 8; ++i) current_[i] = target_[i];
  }
  void discardHistory() noexcept {
    for(int i=0;i<8;++i){comb_[i].discardHistory();low_[i][0]=low_[i][1]=0;current_[i]=target_[i];sn_[i]=0;cs_[i]=1;}
    for(auto& a:ap_)a.discardHistory();normalizationCounter_=0;
  }
  void process(double inL, double inR, double& outL, double& outR) noexcept {
    started_ = true;
    double sum[2]{};
    const double input[2] = {inL * 0.14, inR * 0.14};
    for (int i = 0; i < 8; ++i) {
      if (current_[i] != target_[i]) current_[i] += (target_[i] - current_[i]) * smooth_;
      const double d = std::clamp(lengths_[i] + 0.00035 * sr_ * sn_[i], 1., 16382.);
      const double s = sn_[i] * cosStep_[i] + cs_[i] * sinStep_[i];
      cs_[i] = cs_[i] * cosStep_[i] - sn_[i] * sinStep_[i]; sn_[i] = s;
      double z[2]; comb_[i].read(d, z[0], z[1]);
      double next[2];
      for (int c = 0; c < 2; ++c) {
        auto& lp = low_[i][c];
        lp = (1 - damp_) * z[c] + damp_ * lp;
        if (std::fabs(lp) < 1e-25) lp = 0;
        next[c] = input[c] + current_[i] * lp;
        sum[c] += lp;
      }
      comb_[i].push(next[0], next[1]);
    }
    for (int i = 0; i < 4; ++i) {
      const double d = allpassLengths_[i];
      double z[2]; ap_[i].read(d, z[0], z[1]);
      const double u[2] = {sum[0] + 0.5 * z[0], sum[1] + 0.5 * z[1]};
      ap_[i].push(u[0], u[1]);
      sum[0] = z[0] - 0.5 * u[0];
      sum[1] = z[1] - 0.5 * u[1];
    }
    // Renormalize the recursive oscillator periodically; sample count is
    // independent of host partitioning and the work is bounded.
    if (++normalizationCounter_ == 4096) {
      normalizationCounter_ = 0;
      for (int i = 0; i < 8; ++i) {
        const double scale = 1 / std::sqrt(sn_[i] * sn_[i] + cs_[i] * cs_[i]);
        sn_[i] *= scale; cs_[i] *= scale;
      }
    }
    outL = sum[0]; outR = sum[1];
  }
 private:
  static constexpr int combSamples_[8] = {1557,1617,1491,1422,1277,1356,1188,1116};
  static constexpr int apSamples_[4] = {556,441,341,225};
  StereoDelayLine<16384> comb_[8];
  StereoDelayLine<4096> ap_[4];
  double sr_ = 48000, damp_ = 0, smooth_ = 0, sizeTarget_ = -1;
  double lengths_[8]{}, allpassLengths_[4]{}, low_[8][2]{}, current_[8]{}, target_[8]{};
  double step_[8]{}, sinStep_[8]{}, cosStep_[8]{}, sn_[8]{}, cs_[8]{};
  unsigned normalizationCounter_ = 0;
  bool started_ = false;
};

template <class Reverb = FdnReverb>
class BasicFxBus {
 public:
  explicit BasicFxBus(double sr) : sr_(sr) {
    rev_.init(sr);
    setParam("drive", 0.0); setParam("eqLow", 0.0); setParam("eqMid", 0.0); setParam("eqHigh", 0.0);
    setParam("delayTime", 0.32); setParam("delayFb", 0.35); setParam("delayMix", 0.0);
    setParam("revSize", 2.2); setParam("revMix", 0.18); setParam("volume", 0.7);
    setParam("chorusMix", 0.0); setParam("chorusRate", 0.6); setParam("chorusDepth", 0.5);
    // same values as the web: Q.value 0.7071 (Web Audio reads LP/HP Q in dB)
    for (int c = 0; c < 2; c++) { tone_[c].lowpass(4500, M_SQRT1_2, sr); hp_[c].highpass(180, M_SQRT1_2, sr); }
    // limiter coefficients
    att_ = 1 - std::exp(-1 / (0.003 * sr));
    rel_ = 1 - std::exp(-1 / (0.2 * sr));
    s20_=1-std::exp(-1/(.02*sr));s30_=1-std::exp(-1/(.03*sr));s50_=1-std::exp(-1/(.05*sr));
  }

  bool setParam(const std::string& key, double v) {
    if constexpr (std::is_same_v<Reverb,ReferenceTopologyReverb>) {
      if (!std::isfinite(v)) return false;
      // Snapshot publication resends the complete V12 parameter set. Identical
      // EQ targets have identical coefficients: skip transcendental work but
      // retain the running filter states. No caching in the legacy FDN bus.
      if (key=="eqLow" || key=="eqMid" || key=="eqHigh") {
        const unsigned index = key=="eqLow" ? 0 : key=="eqMid" ? 1 : 2;
        if (eqValid_[index] && eqTarget_[index] == v) return true;
        eqValid_[index] = true; eqTarget_[index] = v;
      }
      if(key=="drive") {drive_=v;k_=v*60;target(comp_,compTarget_,1/(1+v*1.5));return true;}
      if(key=="delayFb") {target(fb_,fbTarget_,std::clamp(v,0.,.95));return true;}
      if(key=="delayMix") {target(dMix_,dMixTarget_,v*.7);return true;}
      if(key=="revMix") {target(rMix_,rMixTarget_,v*.9);return true;}
      if(key=="chorusMix") {target(cMix_,cMixTarget_,v*.9);return true;}
      if(key=="chorusRate") {target(cRate_,cRateTarget_,v);return true;}
      if(key=="chorusDepth") {target(cDepth_,cDepthTarget_,v);return true;}
      if(key=="volume") {target(vol_,volTarget_,v);return true;}
    }
    if (key == "drive") { drive_ = v; k_ = v * 60; comp_ = 1 / (1 + v * 1.5); }
    else if (key == "eqLow") for (auto& b : low_) b.lowshelf(220, v, sr_);
    else if (key == "eqMid") for (auto& b : mid_) b.peaking(1100, 0.8, v, sr_);
    else if (key == "eqHigh") for (auto& b : high_) b.highshelf(4200, v, sr_);
    else if (key == "delayTime") dTarget_ = std::fmin(1.5, std::fmax(0.01, v)) * sr_;
    else if (key == "delayFb") fb_ = std::fmin(0.95, v);
    else if (key == "delayMix") dMix_ = v * 0.7;
    else if (key == "revSize") rev_.setSize(v);
    else if (key == "revMix") rMix_ = v * 0.9;
    else if (key == "chorusMix") cMix_ = v * 0.9;
    else if (key == "chorusRate") cRate_ = v;
    else if (key == "chorusDepth") cDepth_ = v;
    else if (key == "volume") vol_ = v;
    else return false;
    return true;
  }

  // Studio opt-in: silent wet paths may stop running. Reopening starts with
  // empty wet history and existing smoothed mix; no stale echoes or full-buffer
  // memset on the audio thread. Active wet effects are unchanged.
  void enableStudioEco() noexcept {eco_=true;}
  // In-place stereo processing of n samples.
  void process(float* L, float* R, int n, const float* sendL = nullptr, const float* sendR = nullptr) {
    if (dCur_ < 0) dCur_ = dTarget_;
    if(n<=0)return;
    started_=true;
    const double cInc = cRate_ / sr_;
    for (int i = 0; i < n; i++) {
      if constexpr (std::is_same_v<Reverb,ReferenceTopologyReverb>) {
        smooth(comp_,compTarget_,s20_);smooth(fb_,fbTarget_,s20_);smooth(dMix_,dMixTarget_,s20_);
        smooth(rMix_,rMixTarget_,s20_);smooth(vol_,volTarget_,s20_);smooth(cMix_,cMixTarget_,s30_);
        smooth(cRate_,cRateTarget_,s50_);smooth(cDepth_,cDepthTarget_,s50_);
      }
      double x[2] = {L[i], R ? R[i] : L[i]};
      double eq[2];
      for (int c = 0; c < 2; c++) {
        // Sample-domain waveshaper; Web Audio oversampling parity remains open.
        double y = shape(x[c]) * comp_;
        y = low_[c].tick(y);
        y = mid_[c].tick(y);
        eq[c] = high_[c].tick(y);
      }
      // For drums, the per-pad FX send bypasses dry drive/EQ, as in the reference.
      const double wetIn[2] = {sendL ? sendL[i] : eq[0], sendR ? sendR[i] : eq[1]};
      // delay (glides to a new time over ~50 ms instead of clicking)
      dCur_ += (dTarget_ - dCur_) * (std::is_same_v<Reverb,ReferenceTopologyReverb>?s50_:0.0005);
      double out[2];
      bool skipDelay=false;
      if constexpr(std::is_same_v<Reverb,ReferenceTopologyReverb>){
        skipDelay=eco_&&dMixTarget_==0&&std::abs(dMix_)<1e-7;
        if(skipDelay&&!delaySleeping_){
          dMix_=0;
          for(int c=0;c<2;++c){dl_[c].discardHistory();tone_[c].x1=tone_[c].x2=tone_[c].y1=tone_[c].y2=0;hp_[c].x1=hp_[c].x2=hp_[c].y1=hp_[c].y2=0;}
        }
        delaySleeping_=skipDelay;
      }
      if(skipDelay){out[0]=eq[0];out[1]=eq[1];}
      else for (int c = 0; c < 2; c++) {
        const double tap = hp_[c].tick(tone_[c].tick(dl_[c].read(dCur_)));
        dl_[c].push(wetIn[c] + delaySat(tap) * fb_);  // saturation only colours the repeats
        out[c] = eq[c] + tap * dMix_;
      }
      // chorus
      if (cMix_ > 0) {
        const double tri = cPh_ < 0.5 ? 4 * cPh_ - 1 : 3 - 4 * cPh_;
        const double mono = 0.5 * (wetIn[0] + wetIn[1]);
        ch_.push(mono);
        const double base = 0.012 * sr_, dep = 0.004 * cDepth_ * sr_;
        out[0] += ch_.read(base + dep * tri) * cMix_;
        out[1] += ch_.read(base - dep * tri) * cMix_;
      } else {
        ch_.push(0.5 * (wetIn[0] + wetIn[1]));
      }
      cPh_ += std::is_same_v<Reverb,ReferenceTopologyReverb>?cRate_/sr_:cInc; if (cPh_ >= 1) cPh_ -= 1;
      // reverb
      bool skipReverb=false;
      if constexpr(std::is_same_v<Reverb,ReferenceTopologyReverb>){
        skipReverb=eco_&&rMixTarget_==0&&std::abs(rMix_)<1e-7;
        if(skipReverb&&!reverbSleeping_){rMix_=0;rev_.discardHistory();}
        reverbSleeping_=skipReverb;
      }
      if(!skipReverb){
        double rl, rr;rev_.process(wetIn[0], wetIn[1], rl, rr);
        out[0] += rl * rMix_;out[1] += rr * rMix_;
      }
      // master + limiter
      out[0] *= vol_; out[1] *= vol_;
      const double pk = std::fmax(std::fabs(out[0]), std::fabs(out[1]));
      env_ += (pk - env_) * (pk > env_ ? att_ : rel_);
      double gain = 1;
      if (env_ > kThresh) {  // ratio 12 above -6 dBFS
        const double over = 20 * std::log10(env_ / kThresh);
        gain = std::pow(10, -(over * (1 - 1.0 / 12)) / 20);
      }
      L[i] = static_cast<float>(soft(out[0] * gain));
      if (R) R[i] = static_cast<float>(soft(out[1] * gain));
    }
    for (int c = 0; c < 2; c++) { low_[c].flush(); mid_[c].flush(); high_[c].flush(); tone_[c].flush(); hp_[c].flush(); }
  }

 private:
  bool started_=false,eco_=false,delaySleeping_=false,reverbSleeping_=false;
  double s20_=0,s30_=0,s50_=0;
  double compTarget_=1,fbTarget_=.35,dMixTarget_=0,rMixTarget_=.162,volTarget_=.7,cMixTarget_=0,cRateTarget_=.6,cDepthTarget_=.5;
  bool eqValid_[3]{};
  double eqTarget_[3]{};
  void target(double& current,double& destination,double value) noexcept {destination=value;if(!started_)current=value;}
  static void smooth(double& current,double destination,double alpha) noexcept {
    if (current != destination) current+=(destination-current)*alpha;
  }
  static constexpr double kThresh = 0.501187;  // -6 dBFS
  // web: WaveShaper curve tanh(1.6x)/tanh(1.6), input clamped to -1..1
  static double delaySat(double x) {
    if (x > 1) x = 1; else if (x < -1) x = -1;
    return std::tanh(1.6 * x) / std::tanh(1.6);
  }
  double shape(double x) const {
    if (x > 1) x = 1; else if (x < -1) x = -1;
    return k_ == 0 ? x : ((1 + k_) * x) / (1 + k_ * std::fabs(x));
  }
  static double soft(double x) {  // transparent below 0.9, never above 1.0
    const double a = std::fabs(x);
    if (a <= 0.9) return x;
    const double y = 0.9 + 0.1 * std::tanh((a - 0.9) / 0.1);
    return x < 0 ? -y : y;
  }

  double sr_;
  double drive_ = 0, k_ = 0, comp_ = 1;
  Biquad low_[2], mid_[2], high_[2], tone_[2], hp_[2];
  DelayLine<262144> dl_[2];  // 5.4 s at 48 kHz, 2.7 s at 96 kHz
  double dTarget_ = 0.32 * 48000, dCur_ = -1, fb_ = 0.35, dMix_ = 0;
  DelayLine<4096> ch_;
  double cMix_ = 0, cRate_ = 0.6, cDepth_ = 0.5, cPh_ = 0;
  Reverb rev_;
  double rMix_ = 0.162, vol_ = 0.7;
  double env_ = 0, att_ = 0, rel_ = 0;
};

using FxBus = BasicFxBus<FdnReverb>;
using ReferenceTopologyFxBus = BasicFxBus<ReferenceTopologyReverb>;

}  // namespace sy1
