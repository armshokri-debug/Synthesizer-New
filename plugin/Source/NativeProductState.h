#pragma once

#include <juce_core/juce_core.h>
#include "rebuild/engine.hpp"
#include "rebuild/product_control.hpp"
#include <algorithm>
#include <variant>
#include <vector>

namespace sy1::product {

struct MacroBinding {
  std::string key;
  std::vector<std::string> choices;
  double lo = 0, hi = 1, seed = 0, step = 0;
  bool log = false;
  bool discrete() const noexcept { return !choices.empty(); }
  bool sameTarget(double a, double b) const noexcept {
    if (!choices.empty()) return rebuild::productChoiceIndex(a, choices.size()) == rebuild::productChoiceIndex(b, choices.size());
    return rebuild::productNumericValue(a, lo, hi, step, log) == rebuild::productNumericValue(b, lo, hi, step, log);
  }
  void apply(rebuild::Engine& engine, double normalized) const noexcept;
};

struct Patch {
  juce::String machine;
  juce::String preset;
  int program = 0;
  unsigned epoch = 0;
  size_t discardUiThrough = 0;
  bool explicitPreset = false;
  bool drum = false, sync = true, playing = false, midiOut = true;
  double tempo = 120, swing = 0, accent = 0.5, master = 1;
  rebuild::DrumPattern pattern{};
  std::array<double, 128> tuning{};
  std::vector<double> vectorPath;
  unsigned midiChannel = 0;
  bool hostCcLearn=false;
  std::array<bool,128> hostCcRoutes{};
  bool usesHostCc() const noexcept {
    return hostCcLearn||std::any_of(hostCcRoutes.begin(),hostCcRoutes.end(),[](bool routed){return routed;});
  }
  std::array<MacroBinding, 16> macros;
  std::vector<std::pair<std::string, std::variant<double, std::string>>> parameters;
  std::vector<bool> externallyMutable; // prepared off audio thread
};

bool decodePatch(const juce::var& snapshot, Patch& patch);

} // namespace sy1::product
