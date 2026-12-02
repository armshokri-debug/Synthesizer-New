#include "../development_state.hpp"

#include <cassert>
#include <cstdio>
#include <limits>

using sy1::rebuild::DevelopmentState;

int main() {
  DevelopmentState state, decoded;
  state.program = 302;
  state.pattern = 8;
  state.controls = {0.5f, std::nextafter(0.5f, 1.f), -1.f};
  auto bytes = state.encode();
  assert(DevelopmentState::decode(bytes.data(), bytes.size(), 400, decoded));
  assert(decoded.program == 302 && decoded.pattern == 8 && decoded.controls == state.controls);

  const unsigned char old1[] = {'S','Y','N',1,4};
  const unsigned char old2[] = {'S','Y','N',2,46,1};
  const unsigned char old3[] = {'S','Y','N',3,46,1,8};
  assert(DevelopmentState::decode(old1, sizeof old1, 400, decoded) && decoded.program == 4 && decoded.pattern == 0);
  assert(DevelopmentState::decode(old2, sizeof old2, 400, decoded) && decoded.program == 302 && decoded.pattern == 0);
  assert(DevelopmentState::decode(old3, sizeof old3, 400, decoded) && decoded.program == 302 && decoded.pattern == 8);
  for (auto control : decoded.controls) assert(control == -1.f);

  for (unsigned n = 0; n < bytes.size(); ++n)
    assert(!DevelopmentState::decode(bytes.data(), n, 400, decoded));
  assert(!DevelopmentState::decode(bytes.data(), bytes.size(), 302, decoded));
  for (float invalid : {-0.5f, 1.01f, std::numeric_limits<float>::infinity(), std::numeric_limits<float>::quiet_NaN()}) {
    state.controls[0] = invalid;
    bytes = state.encode();
    assert(!DevelopmentState::decode(bytes.data(), bytes.size(), 400, decoded));
  }
  assert(decoded.program == 302 && decoded.pattern == 8 && decoded.controls[0] == -1.f);
  std::puts("PASS: native development state round-trip, untouched targets, versions 1–3, malformed payload rejection");
}
