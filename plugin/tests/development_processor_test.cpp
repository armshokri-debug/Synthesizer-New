#include "../../native/rebuild/development_state.hpp"

#include <juce_audio_processors_headless/juce_audio_processors_headless.h>

#include <cassert>
#include <cstdio>
#include <memory>

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter();

namespace {
using sy1::rebuild::DevelopmentState;

DevelopmentState stateOf(juce::AudioProcessor& plugin) {
  juce::MemoryBlock bytes;
  plugin.getStateInformation(bytes);
  DevelopmentState state;
  assert(DevelopmentState::decode(bytes.getData(), bytes.getSize(), plugin.getNumPrograms(), state));
  return state;
}

void process(juce::AudioProcessor& plugin, juce::AudioBuffer<float>& audio, bool note) {
  juce::MidiBuffer midi;
  if (note) midi.addEvent(juce::MidiMessage::noteOn(1, 60, juce::uint8(100)), 9);
  plugin.processBlock(audio, midi);
}

void restore(juce::AudioProcessor& plugin, DevelopmentState state) {
  const auto bytes = state.encode();
  plugin.setStateInformation(bytes.data(), bytes.size());
}
}

int main() {
  juce::ScopedJuceInitialiser_GUI juceInit;
  for (double rate : {44100.0, 48000.0}) {
    std::unique_ptr<juce::AudioProcessor> written(createPluginFilter()), restored(createPluginFilter());
    written->setCurrentProgram(1);
    written->prepareToPlay(rate, 64);
    juce::AudioBuffer<float> originalAudio(2, 64), restoredAudio(2, 64);

    process(*written, originalAudio, false);
    assert(stateOf(*written).controls[0] == -1.f);
    written->getParameters()[1]->setValue(0.625f);
    written->getParameters()[2]->setValue(0.29f);
    written->getParameters()[3]->setValue(0.72f);
    written->getParameters()[4]->setValue(0.36f);
    process(*written, originalAudio, false);
    const auto saved = stateOf(*written);
    assert(saved.program == 1 && saved.pattern == 5);
    assert((saved.controls == std::array<float, 3>{0.29f, 0.72f, 0.36f}));

    // Ableton can restore before the processor is prepared, and the host can
    // immediately query the state again before processing starts.
    restore(*restored, saved);
    assert(stateOf(*restored).controls == saved.controls);
    restored->prepareToPlay(rate, 64);
    process(*restored, restoredAudio, true);
    assert(stateOf(*restored).program == saved.program);
    assert(stateOf(*restored).pattern == saved.pattern);
    assert(stateOf(*restored).controls == saved.controls);
    for (int i = 0; i < 9; ++i) assert(restoredAudio.getSample(0, i) == 0.f);

    // Restoring an old same-program state clears previous overrides. Repeated
    // prepares at a new rate must not turn the scalar defaults into overrides.
    const unsigned char v3[] = {'S','Y','N',3,1,0,2};
    restored->setStateInformation(v3, sizeof v3);
    process(*restored, restoredAudio, false);
    const DevelopmentState empty;
    assert(stateOf(*restored).controls == empty.controls);
    assert(stateOf(*restored).pattern == 2);
    restored->prepareToPlay(rate == 44100.0 ? 48000.0 : 44100.0, 64);
    process(*restored, restoredAudio, false);
    assert(stateOf(*restored).controls == empty.controls);

    // Round-trip a value equal to the generic host default as an explicit edit.
    auto midpoint = saved;
    midpoint.controls[0] = 0.5f;
    restore(*restored, midpoint);
    process(*restored, restoredAudio, false);
    assert(stateOf(*restored).controls == midpoint.controls);
  }
  std::puts("PASS: JUCE processor state, automation values, legacy restore and audio after restore at both rates");
}
