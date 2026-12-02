#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=${1:?provide real V12 prepared-project JSON}
output=${2:-public/shared-studio}
seconds=${3:-30}
work=$(mktemp -d);trap 'rm -rf "$work"' EXIT
bash native/web/compare-pcm.sh
bash native/web/compare-fm-pcm.sh
bash native/web/compare-fx-pcm.sh
bash native/web/validate.sh "$fixture" "$output"
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/studio_abi.cpp native/web/studio_deadline_probe.cpp -o "$work/budget"
"$work/budget" "$seconds" --require-deadlines
"${CXX:-c++}" -std=c++17 -O3 -ffp-contract=off native/web/studio_abi.cpp native/web/studio_scale_test.cpp -o "$work/scale"
"$work/scale" "$seconds"
# Browser offline equivalence + native deadline probe do NOT certify physical audio devices.
echo 'PASS: candidate offline gates; device and full UI acceptance still required.'
