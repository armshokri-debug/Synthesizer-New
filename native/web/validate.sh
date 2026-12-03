#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=${1:?provide real V12 prepared-project JSON}
output=${2:-public/shared-studio}
node --experimental-loader ./scripts/control-fixture-loader.mjs scripts/scalable-studio-project-fixture.ts
node native/web/freeze-plan-test.mjs
node native/web/studio-node-control-test.mjs
bin=$(mktemp -d);trap 'rm -rf "$bin"' EXIT
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/studio_abi.cpp native/web/studio_abi_test.cpp -o "$bin/abi"
"$bin/abi"
bash native/web/build.sh "$output"
node native/web/smoke.mjs "$output/studio.wasm" "$fixture"
node native/web/freeze-wasm-smoke.mjs "$output/studio.wasm" "$fixture"
SY1_ISOLATED=0 node native/web/browser-smoke.mjs "$output" "$fixture"
SY1_ISOLATED=1 node native/web/browser-smoke.mjs "$output" "$fixture"
