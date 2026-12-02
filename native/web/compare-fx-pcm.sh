#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
base=${1:-4afc782}
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
git archive "$base" native/dsp | tar -x -C "$work"
mkdir -p "$work/native/web";cp native/web/fx_pcm_probe.cpp "$work/native/web/"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off "$work/native/web/fx_pcm_probe.cpp" -o "$work/before"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/fx_pcm_probe.cpp -o "$work/after"
for pair in 1 2 3; do
 if [[ $pair == 2 ]];then "$work/after" "$work/after.f32";"$work/before" "$work/before.f32";else "$work/before" "$work/before.f32";"$work/after" "$work/after.f32";fi
 cmp "$work/before.f32" "$work/after.f32"
done
bytes=$(wc -c <"$work/after.f32");echo "PASS: $((bytes/4)) bit-identical FX samples per pair; 3 rates, 3 partitions, stereo sends, decay tails and live FX changes."
