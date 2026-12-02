#pragma once
#include <array>
#include <bitset>
#include <cstddef>
#include <cstdint>

namespace sy1::rebuild {
// Each instance owns only gates that its host accepted. Failed releases
// survive the host's temporary loss of its output bus or event-list capacity.
class MidiOutputReleases {
 public:
  using Bytes=std::array<uint8_t,3>;

  template<class Send> bool send(const Bytes& bytes,int offset,Send&& deliver) noexcept {
    const auto type=bytes[0]&0xf0;
    const bool sustain=type==0xb0&&bytes[1]==64;
    if(type!=0x80&&type!=0x90&&!sustain)return deliver(bytes,offset);
    const auto key=(bytes[0]&15)*129u+(sustain?128u:bytes[1]);
    const bool on=sustain?bytes[2]>=64:type==0x90&&bytes[2]!=0;
    if(on&&pending_.test(key))return false;
    const bool accepted=deliver(bytes,offset);
    if(accepted){
      active_.set(key,on);
      if(!on)forget(key);
    }else if(!on&&active_.test(key)&&!pending_.test(key)){
      pending_.set(key);++count_;
    }
    return accepted;
  }

  void releaseOnNextBlock() noexcept {pending_|=active_;count_=pending_.count();}

  template<class Send> void retry(Send&& deliver) noexcept {
    if(!count_)return;
    for(size_t key=0;key<pending_.size()&&count_;++key){
      if(!pending_.test(key))continue;
      const auto channel=uint8_t(key/129),pitch=uint8_t(key%129);
      const Bytes release{uint8_t((pitch==128?0xb0:0x80)|channel),uint8_t(pitch==128?64:pitch),0};
      if(!deliver(release,0))return;
      active_.reset(key);forget(key);
    }
  }
 private:
  void forget(size_t key) noexcept {if(pending_.test(key)){pending_.reset(key);--count_;}}
  std::bitset<16*129> active_,pending_;
  size_t count_=0;
};
}
