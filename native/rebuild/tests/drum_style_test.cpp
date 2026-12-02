#include "../engine.hpp"
#include <cassert>
#include <memory>
#include <cstdio>
#include <cstdlib>
#include <new>
using namespace sy1::rebuild;
namespace { bool scoped=false; unsigned allocs=0,frees=0; }
void* operator new(std::size_t n){if(scoped)++allocs;if(void* p=std::malloc(n?n:1))return p;throw std::bad_alloc();}
void* operator new[](std::size_t n){return ::operator new(n);}
void operator delete(void* p) noexcept{if(p&&scoped)++frees;std::free(p);}
void operator delete[](void* p) noexcept{::operator delete(p);}
void operator delete(void* p,std::size_t) noexcept{::operator delete(p);}
void operator delete[](void* p,std::size_t) noexcept{::operator delete(p);}
int main(){
 for(double rate:{44100.,48000.}){
  auto e=std::make_unique<Engine>(rate);
  scoped=true;
  for(int i=0;i<drumStyleCount;++i){
   const auto& style=drumStyles[i]; const auto index=Engine::firstDrumStyleProgram+i;
   assert(Engine::programMachine(index)==machineCount+style.machine);
   e->selectProgram(index);
   auto& kit=e->developmentDrums();
   for(unsigned j=0;j<8;++j){auto pad=static_cast<AnalogDrums::Pad>(j);const auto& ref=style.pads[j];auto p=kit.patch(pad);
    assert(p.tune==ref.tune&&p.decay==ref.decay&&p.tone==ref.tone&&p.level==ref.level&&p.pan==ref.pan&&p.color==ref.color&&p.drive==ref.drive&&p.send==ref.send);
    assert(int(kit.padModel(pad))==ref.model);
   }
   std::array<float,256> l{},r{};const uint8_t midi[]={0x90,36,100};e->midi(midi,3);e->render(l.data(),r.data(),256);
   for(unsigned n=0;n<256;++n)assert(std::isfinite(l[n])&&std::isfinite(r[n]));
  }
  e->selectProgram(Engine::analogDrumProgram);for(unsigned j=0;j<8;++j)assert(e->developmentDrums().padModel(static_cast<AnalogDrums::Pad>(j))==AnalogDrums::Model::Analog);
  scoped=false;
 }
 assert(allocs==0&&frees==0);
 std::printf("PASS: %d original style kit mappings, all 8 pad settings and per-pad models, two sample rates, zero observed scoped C++ allocations/frees\n",drumStyleCount);
}
