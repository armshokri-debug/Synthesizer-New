#pragma once
#include <algorithm>
#include <array>
#include <string_view>
#include <cstddef>
namespace sy1::rebuild {
// Audio-owned, bounded exact cache. No retained references to the triple-
// buffered patch slots (the control thread may recycle them immediately).
// Unknown/oversize entries always apply rather than being truncated.
template<size_t Capacity=512,size_t Text=96> class ProductParameterCache {
  struct Entry {std::array<char,Text> key{},choice{};size_t keyLen=0,choiceLen=0;double number=0;bool valid=false,text=false;};
  std::array<Entry,Capacity> entries_{};
 public:
  void reset() noexcept {for(auto& e:entries_)e.valid=false;}
  bool update(size_t index,std::string_view key,double number,std::string_view choice,bool text,bool force=false) noexcept {
    if(index>=Capacity)return true;
    auto& e=entries_[index];
    if(force||key.size()>Text||choice.size()>Text){e.valid=false;return true;}
    if(e.valid&&e.text==text&&std::string_view(e.key.data(),e.keyLen)==key&&
       (text?std::string_view(e.choice.data(),e.choiceLen)==choice:e.number==number))return false;
    std::copy(key.begin(),key.end(),e.key.begin());e.keyLen=key.size();
    std::copy(choice.begin(),choice.end(),e.choice.begin());e.choiceLen=choice.size();
    e.number=number;e.text=text;e.valid=true;return true;
  }
};
}
