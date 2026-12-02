#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=${1:?provide real V12 prepared-project JSON}
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
bash native/web/test-stereo-wasm.sh --browser
SY1_WASM_SIMD=0 bash native/web/validate.sh "$fixture" "$work/scalar"
SY1_WASM_SIMD=1 bash native/web/validate.sh "$fixture" "$work/simd"
node native/web/compare-wasm-variants.mjs "$work/scalar/studio.wasm" "$work/simd/studio.wasm" "$fixture"
echo 'PASS: offline variant parity; full Studio/device deadlines and parity remain separate gates.'
