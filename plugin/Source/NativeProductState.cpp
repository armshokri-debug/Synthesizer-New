#include "NativeProductState.h"

namespace sy1::product {
namespace {

double number(const juce::var& value, double fallback) noexcept {
  if (!value.isInt() && !value.isInt64() && !value.isDouble()) return fallback;
  const auto result = static_cast<double>(value);
  return std::isfinite(result) ? result : fallback;
}

int step(const juce::var& pattern, const char* field, const char* voice,
         int index, int lo, int hi, int fallback) {
  const auto row = pattern.getProperty(field, {}).getProperty(voice, {});
  const auto* values = row.getArray();
  if (!values || index >= values->size()) return fallback;
  return static_cast<int>(std::clamp(number(values->getReference(index), fallback), double(lo), double(hi)));
}

bool decodePattern(const juce::var& value, rebuild::DrumPattern& out) {
  constexpr const char* voices[] = {"kick","snare","clap","ch","oh","tom","rim","bell"};
  const double length = number(value.getProperty("len", {}), 0);
  if (length != 12 && length != 16) return false;
  out.length = static_cast<int>(length);
  for (unsigned pad = 0; pad < std::size(voices); ++pad)
    for (int i = 0; i < out.length; ++i) {
      const auto* voice = voices[pad];
      const int hit = step(value, "steps", voice, i, 0, 3, 0);
      const int roll = step(value, "roll", voice, i, 1, 4, 1);
      const int flam = step(value, "flam", voice, i, 0, 1, 0);
      const int prob = step(value, "prob", voice, i, 25, 100, 100);
      out.cells[pad*16+i] = static_cast<uint8_t>(hit | ((roll-1)<<2) | (flam<<4) |
                                                (std::clamp((prob+12)/25-1,0,3)<<5));
    }
  return true;
}
}

bool decodePatch(const juce::var& snapshot, Patch& out) {
  const auto patch = snapshot.getProperty("patch", {});
  const auto* properties = patch.getDynamicObject();
  if (!properties) return false;
  out.machine = snapshot.getProperty("machine", {}).toString();
  out.preset = snapshot.getProperty("preset", {}).toString();
  out.program = -1;
  const auto model = snapshot.getProperty("drumModel", {}).toString();
  out.drum = model.isNotEmpty();
  if (out.drum) {
    const juce::StringArray models{"analog","persian","acoustic","minimal","tr909","tr707","tr606","cr78","lm80"};
    const int index = models.indexOf(model);
    if (index < 0 || !decodePattern(snapshot.getProperty("pattern", {}), out.pattern)) return false;
    out.program = rebuild::programCount + index;
  } else {
    for (int i = 0; i < rebuild::programCount; ++i) {
      const auto& factory = rebuild::factoryPrograms[i];
      if (out.machine != factory.machineId) continue;
      if (out.program < 0) out.program = i;
      if (out.preset == factory.presetId) { out.program = i; out.explicitPreset = true; break; }
    }
    if (out.program < 0) return false;
  }
  out.tempo = std::clamp(number(snapshot.getProperty("tempo", {}), 120), 40.0, 240.0);
  out.master = std::clamp(number(snapshot.getProperty("master", {}), 1), 0.0, 1.0);
  out.swing = std::clamp(number(patch.getProperty("drumSwing", {}), 0), 0.0, 0.6);
  out.accent = std::clamp(number(patch.getProperty("drumAccent", {}), 0.5), 0.0, 1.0);
  out.midiChannel = static_cast<unsigned>(std::clamp(number(snapshot.getProperty("midiChannel", {}),0),0.,16.));
  out.hostCcLearn=bool(snapshot.getProperty("hostCcLearn",false));
  const auto routes=snapshot.getProperty("hostCcRoutes",{});
  if(const auto* values=routes.getArray()) {
    for(const auto& item:*values) {
      const auto cc=number(item,-1);
      if(cc<0||cc>127||cc!=std::floor(cc)||cc==120||cc==123)return false;
      out.hostCcRoutes[static_cast<size_t>(cc)]=true;
    }
  }
  out.sync = static_cast<bool>(snapshot.getProperty("sync", true));
  out.midiOut = static_cast<bool>(snapshot.getProperty("midiOut", true));
  out.playing = static_cast<bool>(snapshot.getProperty("playing", false));
  const auto tuning = snapshot.getProperty("tuning", {});
  if (tuning.size() != static_cast<int>(out.tuning.size())) return false;
  // Never apply a stale Oriental table to a standard-mode patch (including
  // old saved native Studio sessions). Keep the scale and root in the patch.
  const bool microtonal = !out.drum && patch.getProperty("oriental", "off").toString() == "on"
      && patch.getProperty("tuning", "shur").toString() != "12tet";
  for (int i = 0; i < tuning.size(); ++i)
    out.tuning[i] = microtonal ? std::clamp(number(tuning[i],0), -1200.0, 1200.0) : 0.0;

  out.parameters.reserve(static_cast<size_t>(properties->getProperties().size()));
  for (const auto& property : properties->getProperties()) {
    const auto name = property.name.toString().toStdString();
    const auto& v = property.value;
    if (v.isString()) out.parameters.emplace_back(name, v.toString().toStdString());
    else if (std::isfinite(number(v, std::numeric_limits<double>::quiet_NaN())))
      out.parameters.emplace_back(name, number(v, 0));
  }
  const auto path = snapshot.getProperty("vectorPath", {});
  if (const auto* coordinates = path.getArray()) {
    if (coordinates->size() % 2) return false;
    out.vectorPath.reserve(static_cast<size_t>(coordinates->size()));
    for (const auto& point : *coordinates)
      out.vectorPath.push_back(std::clamp(number(point,0.5),0.,1.));
  }
  const double orbitRateHz = number(snapshot.getProperty("orbitRateHz", {}),-1);
  if (orbitRateHz > 0) out.parameters.emplace_back("orbitRateHz",orbitRateHz);
  const auto macros = snapshot.getProperty("macros", {});
  if (!macros.isArray() || macros.size() > 16) return false;
  for (const auto& item : *macros.getArray()) {
    const int slot = static_cast<int>(number(item.getProperty("slot", {}), -1));
    if (slot < 0 || slot >= 16) return false;
    auto& binding = out.macros[slot];
    binding.key = item.getProperty("key", "").toString().toStdString();
    binding.seed = std::clamp(number(item.getProperty("seed", {}), 0), 0.0, 1.0);
    binding.lo = number(item.getProperty("lo", {}), 0);
    binding.hi = number(item.getProperty("hi", {}), 1);
    binding.step = std::max(0.0, number(item.getProperty("step", {}), 0));
    if (binding.hi < binding.lo) return false;
    binding.log = static_cast<bool>(item.getProperty("log", false)) && binding.lo > 0;
    const auto choices = item.getProperty("choices", {});
    if (const auto* options = choices.getArray())
      for (const auto& option : *options) binding.choices.push_back(option.toString().toStdString());
  }
  out.externallyMutable.reserve(out.parameters.size());
  for(const auto& entry:out.parameters){const auto& key=entry.first;
    out.externallyMutable.push_back(key=="cutoff"||key=="res"||key=="volume"||
      std::any_of(out.macros.begin(),out.macros.end(),[&](const auto& binding){return binding.key==key;}));
  }
  return true;
}
void MacroBinding::apply(rebuild::Engine& engine, double normalized) const noexcept {
  if (key.empty() || !std::isfinite(normalized)) return;
  normalized = std::clamp(normalized, 0.0, 1.0);
  if (choices.empty()) {
    const auto value = rebuild::productNumericValue(normalized, lo, hi, step, log);
    engine.setProductNumber(key, value);
  } else {
    const auto choice = rebuild::productChoiceIndex(normalized, choices.size());
    engine.setProductChoice(key, choices[choice]);
  }
}
} // namespace sy1::product
