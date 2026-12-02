#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
base=${1:-e675893}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
# Keep the same test driver and compiler for each revision.
git archive "$base" native/dsp | tar -x -C "$work"
mkdir -p "$work/native/web"
cp native/web/analog_pcm_probe.cpp "$work/native/web/"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off "$work/native/web/analog_pcm_probe.cpp" -o "$work/before"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/analog_pcm_probe.cpp -o "$work/after"
"$work/before" "$work/before.f32"
"$work/after" "$work/after.f32"
cmp "$work/before.f32" "$work/after.f32"
bytes=$(wc -c <"$work/after.f32")
echo "PASS: $((bytes/4)) bit-identical PCM samples; 3 rates, 4 filters, 3 block sizes, automation, glide, polyphony and release."
