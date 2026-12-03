#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
command -v em++ >/dev/null || { echo 'Emscripten em++ is required; no WASM produced.' >&2; exit 1; }
output=${1:-public/shared-studio}
mkdir -p "$output"
# Fixed memory and standalone reactor: no JS glue on the rendering thread.
exports=$(python3 -c 'import re,json;print(json.dumps(["_"+x for x in re.findall(r"\b(sy1_web_\w+)\(",open("native/web/studio_abi.h").read())]))')
simd=()
case "${SY1_WASM_SIMD:-1}" in
  1) simd=(-msimd128);;
  0) simd=(-DSY1_SCALAR_FILTERS -fno-vectorize -fno-slp-vectorize);;
  *) echo 'SY1_WASM_SIMD must be 0 or 1' >&2; exit 2;;
esac
em++ "${simd[@]}" native/web/studio_abi.cpp -std=c++17 -O3 -ffp-contract=off --no-entry -sSTANDALONE_WASM=1 -sALLOW_MEMORY_GROWTH=0 -sINITIAL_MEMORY=268435456 -sSTACK_SIZE=1048576 -sEXPORTED_FUNCTIONS="$exports" -o "$output/studio.wasm"
python3 native/web/isolated-memory.py "$output/studio.wasm"
cp src/engine/shared/*.mjs "$output/"
