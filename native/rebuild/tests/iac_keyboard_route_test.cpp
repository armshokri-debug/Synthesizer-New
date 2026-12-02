#include "../iac_keyboard_route.hpp"
#include <cassert>
#include <vector>
#include <cstdio>
using sy1::rebuild::IacKeyboardRoute;
using sy1::rebuild::IacKeyboardLease;
int main() {
  using B=IacKeyboardRoute::Bytes;
  IacKeyboardRoute route;
  std::vector<B> sent, local;
  bool fail=false,ok=true;
  auto emit=[&](B b){if(fail)return false;sent.push_back(b);return true;};
  auto ui=[&](B b){ok=true;if(!route.route(b,emit,ok))local.push_back(b);};
  ui({0x90,60,101});ui({0x80,60,0});assert(local.size()==2&&sent.empty());
  route.enable(4);ui({0x90,62,102});ui({0x90,62,99});ui({0x90,62,0});
  assert((sent==std::vector<B>{{0x93,62,102},{0x83,62,0},{0x93,62,99},{0x83,62,0}}));
  assert(local.size()==2&&ok);
  sent.clear();ui({0x90,65,127});ui({0xb0,64,127});ui({0xe0,20,50});ui({0xb0,1,80});
  assert(route.disable(emit,false));
  assert((sent==std::vector<B>{{0x93,65,127},{0xb3,64,127},{0xe3,20,50},{0xb3,1,80},{0xb3,64,0},{0x83,65,0},{0xe3,0,64},{0xb3,1,0}}));
  ui({0x80,65,0});assert(local.size()==2); // stale off after mode switch
  ui({0x90,65,80});ui({0x80,65,0});assert(local.size()==4);
  sent.clear();route.enable(16);ui({0x90,70,100});fail=true;ui({0x80,70,0});assert(!ok&&local.size()==4);
  assert(!route.disable(emit,false)&&route.active());fail=false;
  assert(route.disable(emit,false)&&!route.active());
  assert((sent==std::vector<B>{{0x9f,70,100},{0x8f,70,0}}));
  route.enable(1);fail=true;ui({0x90,71,100});assert(!ok&&local.size()==4);fail=false;
  assert(route.disable(emit,true));
  IacKeyboardLease lease;int a=0,b=0;assert(lease.acquire(&a));assert(lease.acquire(&a));assert(!lease.acquire(&b));
  lease.release(&b);assert(!lease.acquire(&b));lease.release(&a);assert(lease.acquire(&b));lease.release(&b);
  std::puts("PASS: exclusive local/IAC keyboard route, channel, retrigger, velocity zero, sustain/mod/bend release, stale offs, failed release retry, no fallback on failure, exclusive instance lease");
}
