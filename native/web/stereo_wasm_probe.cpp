// This small freestanding test uses the actual shared SIMD helper, not a
// substitute engine. No WASI/libc++ sysroot is needed for this kernel only.
#include "../dsp/stereo.hpp"
extern "C" double* stereo_probe(double l,double r,double a,double b) {
  using sy1::dsp::Stereo;
  static double out[12];
  const Stereo x(l,r), y(a,b);
  (x+y).store(out[0],out[1]); (x-y).store(out[2],out[3]);
  (x*y).store(out[4],out[5]); (x/y).store(out[6],out[7]);
  sy1::dsp::tanh(x).store(out[8],out[9]);
  sy1::dsp::tanh(y).store(out[10],out[11]);
  return out;
}
