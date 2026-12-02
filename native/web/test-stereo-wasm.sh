#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
"${CLANGXX:-clang++}" --target=wasm32 -msimd128 -nostdlib -std=c++17 -O3 -ffp-contract=off \
  -Wl,--no-entry -Wl,--export=stereo_probe -Wl,--export-memory native/web/stereo_wasm_probe.cpp -o "$work/stereo.wasm"
node native/web/stereo-wasm-test.mjs "$work/stereo.wasm"
if [[ "${1:-}" == --browser ]];then node native/web/stereo-worklet-test.mjs "$work/stereo.wasm";fi
