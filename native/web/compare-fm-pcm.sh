#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
base=${1:-2f97c66}
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
git archive "$base" native/dsp native/host native/wa | tar -x -C "$work"
mkdir -p "$work/native/web";cp native/web/fm_pcm_probe.cpp "$work/native/web/"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off "$work/native/web/fm_pcm_probe.cpp" -o "$work/before"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/fm_pcm_probe.cpp -o "$work/after"
"$work/before" "$work/before.f32";"$work/after" "$work/after.f32"
cmp "$work/before.f32" "$work/after.f32"
bytes=$(wc -c <"$work/after.f32");echo "PASS: $((bytes/4)) bit-identical FM PCM samples; 8 algorithms, 3 rates, 3 block sizes, ratio, pitch bend, vibrato, glide and release."
