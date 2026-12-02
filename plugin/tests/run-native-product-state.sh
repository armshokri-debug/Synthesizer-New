#!/usr/bin/env bash
# Independent real V12/QuickJS -> JUCE JSON -> native DSP control fixture.
# Requires pinned JUCE source and staged plugin/resources, not GUI libraries.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${JUCE_DIR:?Point JUCE_DIR at the pinned JUCE 8.0.15 source}"
test -f "$JUCE_DIR/modules/juce_core/juce_core.cpp"
test -s plugin/resources/wa-shim.js
test -s plugin/resources/engine.js
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
for f in quickjs libregexp libunicode dtoa; do
  "${CC:-cc}" -O2 -w -c "native/third_party/quickjs/$f.c" -o "$out/$f.o"
done
# Compare the actual state-only production model against the former full graph.
"${CXX:-clang++}" -std=c++17 -O2 -ffp-contract=off -pthread native/tests/product_control_only.cpp "$out"/*.o -o "$out/control-only"
"$out/control-only" plugin/resources/wa-shim.js plugin/resources/engine.js
flags=(-std=c++17 -O0 -ffp-contract=off -DJUCE_GLOBAL_MODULE_SETTINGS_INCLUDED=1 -DJUCE_USE_CURL=0 -DJUCE_WEB_BROWSER=0 -Inative -I"$JUCE_DIR/modules")
core=juce_core.cpp
if [[ $(uname -s) == Darwin ]]; then core=juce_core.mm; fi
"${CXX:-clang++}" "${flags[@]}" -c "$JUCE_DIR/modules/juce_core/$core" -o "$out/juce_core.o"
"${CXX:-clang++}" "${flags[@]}" -c "$JUCE_DIR/modules/juce_core/juce_core_CompilationTime.cpp" -o "$out/juce_core_time.o"
libs=(-pthread)
if [[ $(uname -s) == Linux ]]; then libs+=(-ldl -lrt); else libs+=(-framework Cocoa -framework Foundation -framework Security -framework IOKit -framework SystemConfiguration); fi
"${CXX:-clang++}" "${flags[@]}" plugin/tests/native_product_state_test.cpp plugin/Source/NativeProductState.cpp "$out"/*.o "${libs[@]}" -o "$out/test"
"$out/test" plugin/resources/wa-shim.js plugin/resources/engine.js

"${CXX:-clang++}" "${flags[@]}" plugin/tests/native_studio_state_test.cpp plugin/Source/NativeProductState.cpp "$out"/*.o "${libs[@]}" -o "$out/studio-test"
if [[ -n "${SY1_STUDIO_PROJECT_FIXTURE:-}" ]]; then
  "$out/studio-test" plugin/resources/wa-shim.js plugin/resources/engine.js "$SY1_STUDIO_PROJECT_FIXTURE"
else
  "$out/studio-test" plugin/resources/wa-shim.js plugin/resources/engine.js
fi
