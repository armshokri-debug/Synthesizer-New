#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace sy1::rebuild {
// Immutable after publication. Compile/validate on the control side; the
// callback owns only a stack cursor and never allocates or modifies points.
struct StudioAutomationPoint {
  int64_t tick=0;
  double value=0;
  bool stepped=false;
};
using StudioAutomationLane=std::vector<StudioAutomationPoint>;
inline constexpr size_t studioAutomationLaneLimit=4096;
inline constexpr size_t studioAutomationProjectLimit=65536;
inline bool validStudioAutomation(const StudioAutomationLane& lane,double lo,double hi) noexcept {
  if(lane.size()>studioAutomationLaneLimit)return false;
  int64_t previous=-1;
  for(const auto& p:lane){
    if(p.tick<=previous||p.tick>512*4*480||!std::isfinite(p.value)||p.value<lo||p.value>hi)return false;
    previous=p.tick;
  }
  return true;
}
class StudioAutomationCursor {
 public:
  StudioAutomationCursor(const StudioAutomationLane& points,double first,double fallback) noexcept
    :points_(points),fallback_(fallback) {
    if(!points_.empty()){
      const auto it=std::upper_bound(points_.begin(),points_.end(),first,
        [](double tick,const StudioAutomationPoint& p){return tick<double(p.tick);});
      index_=it==points_.begin()?0:size_t(it-points_.begin()-1);
    }
  }
  // Calls within one contiguous clock span are monotonically increasing.
  // A seek or loop wrap constructs a fresh cursor by binary search.
  double value(double tick) noexcept {
    if(points_.empty())return fallback_;
    while(index_+1<points_.size()&&double(points_[index_+1].tick)<=tick)++index_;
    const auto& left=points_[index_];
    if(tick<=double(left.tick)||left.stepped||index_+1==points_.size())return left.value;
    const auto& right=points_[index_+1];
    return left.value+(right.value-left.value)*(tick-double(left.tick))/double(right.tick-left.tick);
  }
 private:
  const StudioAutomationLane& points_;
  size_t index_=0;
  double fallback_=0;
};
} // namespace sy1::rebuild
