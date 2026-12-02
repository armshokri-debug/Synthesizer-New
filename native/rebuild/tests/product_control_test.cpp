#include "../product_control.hpp"
#include "../engine.hpp"
#include <cassert>
#include <cstdio>
#include <memory>
using namespace sy1::rebuild;
int main() {
  // Equal-width choice bins and JavaScript rounding, including negative halves.
  assert(productChoiceIndex(.24,4)==0 && productChoiceIndex(.25,4)==1);
  assert(productChoiceIndex(.49,4)==1 && productChoiceIndex(.5,4)==2);
  assert(productChoiceIndex(.74,4)==2 && productChoiceIndex(.75,4)==3);
  assert(productChoiceIndex(1,4)==3 && productChoiceIndex(0,0)==0);
  assert(productNumericValue(.125,-2,2,1,false)==-1);
  assert(productNumericValue(.375,-2,2,1,false)==0);
  assert(std::abs(productNumericValue(.5,40,16000,0,true)-800)<1e-9);
  auto machine=[](int p) noexcept {return Engine::programMachine(p);};
  unsigned checked=0;
  for (int i=0;i<programCount;++i) {
    int first=0; while (machine(first)!=machine(i)) ++first;
    assert(productProgramForSnapshot(i,first,false,false,machine)==i);
    assert(productProgramForSnapshot(i,first,true,false,machine)==first);
    assert(productProgramForSnapshot(i,first,false,true,machine)==first);
    assert(productProgramForSnapshot(-1,first,false,false,machine)==first);
    for(int j=0;j<programCount;++j) if(machine(i)!=machine(j))
      assert(productProgramForSnapshot(i,j,false,false,machine)==j);
    ++checked;
  }
  for(double rate:{44100.,48000.}) {
    auto e=std::make_unique<Engine>(rate), ref=std::make_unique<Engine>(rate);
    int program=1; while(machine(program)!=machine(0)) ++program;
    assert(machine(0)==machine(program));
    e->selectProgram(program);ref->selectProgram(program);
    const uint8_t on[]{0x90,60,100};e->midi(on,3);ref->midi(on,3);
    std::array<float,256> a{},b{},c{},d{};
    e->render(a.data(),b.data(),256);ref->render(c.data(),d.data(),256);assert(a==c&&b==d);
    // Simulate a knob edit changing the UI preset label to 'custom'. No reload.
    const int target=productProgramForSnapshot(program,0,false,false,machine);
    if(target!=program)e->reloadProgram(target);
    e->setProductNumber("cutoff",1800);ref->setProductNumber("cutoff",1800);
    e->render(a.data(),b.data(),256);ref->render(c.data(),d.data(),256);assert(a==c&&b==d);
    assert(std::any_of(a.begin(),a.end(),[](float v){return std::abs(v)>1e-6f;}));
  }
  std::printf("PASS: %u factory program selection policies; choice bins and JS rounding; held-note audio continuity at both rates\n",checked);
}
