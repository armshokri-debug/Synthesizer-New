#!/usr/bin/env bash
set -euo pipefail

tests_dir="$(cd "$(dirname "$0")" && pwd)"
bin_dir="$(mktemp -d)"
trap 'rm -rf "$bin_dir"' EXIT

for test in engine_test arpeggiator_test reverb_test drum_analog_test \
  drum_style_test drum_pattern_test drum_host_transport_test fx_automation_test fx_eco_test \
  live_controls_test block_events_test host_events_test vst3_linear_events_test tick_filter_ramp_test development_state_test product_control_test product_tuning_test product_midi_test product_ui_midi_test iac_keyboard_route_test midi_output_releases_test product_sustain_stress studio_playback_test studio_capture_test studio_macro_test studio_offline_test studio_live_wav_test studio_disk_worker_test; do
  echo "Running $test"
  "${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off -pthread "$tests_dir/$test.cpp" -o "$bin_dir/$test"
  if [[ "$test" == block_events_test ]]; then
    "$bin_dir/$test" --require-invariance
  else
    "$bin_dir/$test"
  fi
done

# This test uses the real pinned Steinberg SDK interfaces without linking JUCE.
# Set SY1_VST3_SDK to the VST3_SDK directory in the pinned JUCE source tree.
if [[ -n "${SY1_VST3_SDK:-}" ]]; then
  echo 'Running vst3_host_source_test'
  test -f "$SY1_VST3_SDK/pluginterfaces/vst/ivstparameterchanges.h"
  "${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off -pthread -I "$SY1_VST3_SDK" \
    "$tests_dir/vst3_host_source_test.cpp" -o "$bin_dir/vst3_host_source_test"
  "$bin_dir/vst3_host_source_test"
else
  echo 'NOT RUN: vst3_host_source_test (SY1_VST3_SDK not set)'
fi
