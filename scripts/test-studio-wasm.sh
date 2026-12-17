#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

assets="${1:-public/shared-studio}"
fixture="$scratch/studio-v12.json"

# This regression covers the V1 contract on both pinned and new WASM.
# Automation V2 PCM has its own mandatory fresh-ABI probes.
bun --preload ./tests/vite-worklet-preload.js scripts/native-studio-payload-fixture.ts "$fixture" --legacy
node native/web/smoke.mjs "$assets/studio.wasm" "$fixture"
node native/web/score-continuity.mjs "$assets" "$fixture"
node native/web/park-tail-continuity.mjs "$assets" "$fixture"
node native/web/freeze-wasm-smoke.mjs "$assets/studio.wasm" "$fixture"
