#!/usr/bin/env bash
# Builds and packages the production-identity VST3 without installing it.
set -euo pipefail

plugin_dir="$(cd "$(dirname "$0")" && pwd)"
root="$(dirname "$plugin_dir")"
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'A macOS machine with Xcode is required.' >&2
  exit 1
fi

export JUCE_DIR="${JUCE_DIR:-$root/third_party/JUCE}"
: "${SY1_PLUGINVAL:?Set SY1_PLUGINVAL to the local pluginval executable}"
if [[ "${SY1_REQUIRE_STEINBERG:-0}" == 1 ]]; then
  : "${SY1_VST3_VALIDATOR:?Set SY1_VST3_VALIDATOR to the local Steinberg validator executable}"
fi
: "${SY1_TYPESCRIPT_PATH:?Set SY1_TYPESCRIPT_PATH to a local TypeScript transpileModule implementation}"
test -f "$JUCE_DIR/modules/juce_core/juce_core.h"
grep -Eq '^ *version: *8[.]0[.]15[[:space:]]*$' "$JUCE_DIR/modules/juce_core/juce_core.h"
for tool in bun cmake ctest npm node xcrun; do
  command -v "$tool" >/dev/null || { echo "Missing local tool: $tool" >&2; exit 1; }
done
xcrun --sdk macosx --find clang >/dev/null
test -x "$SY1_PLUGINVAL" || { echo "pluginval executable missing: $SY1_PLUGINVAL" >&2; exit 1; }
if [[ -n "${SY1_VST3_VALIDATOR:-}" ]]; then test -x "$SY1_VST3_VALIDATOR" || { echo "Steinberg validator missing: $SY1_VST3_VALIDATOR" >&2; exit 1; }; fi
test -f "$SY1_TYPESCRIPT_PATH" || { echo "TypeScript compiler missing: $SY1_TYPESCRIPT_PATH" >&2; exit 1; }

export SY1_ARCH="${SY1_ARCH:-$(uname -m)}"
case "$SY1_ARCH" in arm64|x86_64) ;; *) echo "Unsupported architecture: $SY1_ARCH" >&2; exit 1 ;; esac
export SY1_BUILD_DIR="${SY1_BUILD_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/SY1-Product-Validation.XXXXXX")}"
mkdir -p "$SY1_BUILD_DIR"
echo "Validation directory: $SY1_BUILD_DIR"
exec > >(tee "$SY1_BUILD_DIR/validation.log") 2>&1
cd "$root"

# An earlier candidate built from the same lockfile can provide the existing
# dependency tree. Never write into that older checkout.
if [[ -n "${SY1_REUSE_NODE_MODULES_FROM:-}" ]]; then
  reuse="$(cd "$SY1_REUSE_NODE_MODULES_FROM" && pwd)"
  cmp -s package-lock.json "$reuse/package-lock.json" || { echo 'Dependency lockfile mismatch.' >&2; exit 1; }
  test -x "$reuse/node_modules/.bin/vite"
  test -x "$reuse/node_modules/.bin/tsc"
  if [[ ! -e node_modules && ! -L node_modules ]]; then ln -s "$reuse/node_modules" node_modules; fi
  [[ "$(cd node_modules && pwd -P)" == "$(cd "$reuse/node_modules" && pwd -P)" ]] ||
    { echo 'Use a fresh candidate source directory to link the verified dependency tree.' >&2; exit 1; }
else
  npm ci --offline --no-audit --no-fund
fi
npm run lint
npm run build
VITE_SY1_NATIVE_STUDIO_CANDIDATE=1 bash plugin/prepare.sh
export SY1_STUDIO_PROJECT_FIXTURE="$SY1_BUILD_DIR/studio-project.json"
node --loader ./scripts/control-fixture-loader.mjs ./scripts/native-studio-payload-fixture.ts "$SY1_STUDIO_PROJECT_FIXTURE"
VITE_SY1_NATIVE_STUDIO_CANDIDATE=1 node --loader ./scripts/control-fixture-loader.mjs ./scripts/native-studio-session-fixture.ts
node --loader ./scripts/control-fixture-loader.mjs ./scripts/native-studio-take-fixture.ts
node --loader ./scripts/control-fixture-loader.mjs ./scripts/native-host-cc-fixture.ts
bun test --preload ./tests/vite-url-preload.ts

export SY1_VST3_SDK="$JUCE_DIR/modules/juce_audio_processors_headless/format_types/VST3_SDK"
bash native/rebuild/tests/run-tests.sh
cmake -S "$plugin_dir" -B "$SY1_BUILD_DIR" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_OSX_ARCHITECTURES="$SY1_ARCH" -DJUCE_DIR="$JUCE_DIR" \
  -DFETCHCONTENT_FULLY_DISCONNECTED=ON -DSY1_NATIVE_DEVELOPMENT=OFF \
  -DSY1_PRODUCT_VST3_QUEUE_BRIDGE=ON -DSY1_TESTS=ON
cmake --build "$SY1_BUILD_DIR" --config Release --parallel 3 \
  --target SY1ProductHostTest SY1UiEventsTest SY1UiScopeTest
ctest --test-dir "$SY1_BUILD_DIR" -C Release --output-on-failure

if [[ -z "${SY1_VST3_VALIDATOR:-}" ]]; then
  echo 'NOT RUN: Steinberg official validator. Build may be staged for testing. Final acceptance is open.'
fi
SY1_MACOS_PRODUCT=1 SY1_REQUIRE_VALIDATORS="${SY1_REQUIRE_STEINBERG:-0}" bash plugin/build-offline-macos.sh
(
  cd "$SY1_BUILD_DIR"
  shasum -a 256 "SY-1-Product-Validation-$SY1_ARCH.zip" \
    "SY1_artefacts/Release/VST3/SY-1.vst3/Contents/MacOS/SY-1" > SHA256.txt
  shasum -a 256 -c SHA256.txt
)

# Install into a newly created custom VST3 scan directory for validation.
# The shared and user system plugin directories are never modified.
stage="$(mktemp -d "$HOME/Downloads/SY1-Recording-Test.XXXXXX")"
source_bundle="$SY1_BUILD_DIR/SY1_artefacts/Release/VST3/SY-1.vst3"
ditto "$source_bundle" "$stage/SY-1.vst3"
codesign --verify --deep --strict "$stage/SY-1.vst3"
cmp "$source_bundle/Contents/MacOS/SY-1" "$stage/SY-1.vst3/Contents/MacOS/SY-1"
shasum -a 256 "$stage/SY-1.vst3/Contents/MacOS/SY-1"
echo "Isolated VST3 scan directory: $stage"
