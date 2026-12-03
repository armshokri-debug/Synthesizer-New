// Assert complete vocabulary equivalence against every generated patch.
#include "../rebuild/factory_presets.hpp"
#include "../rebuild/factory_patch_texts.hpp"
#include <set>
#include <string_view>
#include <cstdio>
int main(){
  using namespace sy1::rebuild;
  std::set<std::string_view> expected, actual;
  for(const auto& p:patchValues)if(p.text)expected.emplace(p.text);
  for(const auto* t:factoryPatchTexts)if(!actual.emplace(t).second)return 1;
  if(expected!=actual)return 2;
  std::printf("PASS factory text vocabulary: %zu unique strings\n",actual.size());
  return 0;
}
