#!/usr/bin/env bash
set -euo pipefail

src="$(cd "$(dirname "$0")" && pwd)"
if [[ "$(uname -s)" != Darwin ]]; then
  echo "This VST3 package requires macOS and a local Xcode toolchain." >&2
  exit 1
fi
for tool in cmake xcrun ditto pkgbuild codesign; do
  command -v "$tool" >/dev/null || { echo "Missing local tool: $tool" >&2; exit 1; }
done
xcrun --sdk macosx --find clang >/dev/null

juce="${JUCE_DIR:-$src/../third_party/JUCE}"
arch="${SY1_ARCH:-$(uname -m)}"
case "$arch" in arm64|x86_64) ;; *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; esac
product="${SY1_MACOS_PRODUCT:-0}"
if [[ "$product" == 1 ]]; then
  build="${SY1_BUILD_DIR:-$src/../build-product-offline-$arch}"
  test -s "$src/resources/ui-index.html"
  test -s "$src/resources/engine.js"
  target=SY1
  name=SY-1
  configure=(-DSY1_NATIVE_DEVELOPMENT=OFF -DSY1_PRODUCT_VST3_QUEUE_BRIDGE=ON)
else
  build="${SY1_BUILD_DIR:-$src/../build-native-offline-$arch}"
  target=SY1NativeDevelopment
  name='SY-1 Native Development'
  configure=(-DSY1_NATIVE_DEVELOPMENT=ON -DSY1_NATIVE_VST3_QUEUE_BRIDGE=ON)
fi
if [[ ! -f "$juce/CMakeLists.txt" ]]; then
  echo "Stage JUCE 8.0.15 source locally and set JUCE_DIR to its directory." >&2
  exit 1
fi

cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES="$arch" \
  "${configure[@]}" -DJUCE_DIR="$juce" -DFETCHCONTENT_FULLY_DISCONNECTED=ON
cmake --build "$build" --config Release --target "${target}_VST3" --parallel 3
bundle="$build/${target}_artefacts/Release/VST3/$name.vst3"
test -s "$bundle/Contents/Resources/moduleinfo.json"
# JUCE's manifest helper can regenerate bundle resources. Seal the finished
# bundle before scanners or packaging see it.
codesign --force --sign "${SY1_CODESIGN_IDENTITY:--}" "$bundle"
codesign --verify --strict --deep --verbose=2 "$bundle"

if [[ "${SY1_REQUIRE_VALIDATORS:-0}" == 1 ]]; then
  : "${SY1_PLUGINVAL:?Set SY1_PLUGINVAL to the local pluginval executable}"
  : "${SY1_VST3_VALIDATOR:?Set SY1_VST3_VALIDATOR to the local Steinberg validator executable}"
fi

if [[ -n "${SY1_PLUGINVAL:-}" ]]; then
  "$SY1_PLUGINVAL" --strictness-level 10 --skip-gui-tests --sample-rates 44100,48000 \
    --block-sizes 32,64,128,256 --random-seed 42 --validate "$bundle"
fi

if [[ -n "${SY1_VST3_VALIDATOR:-}" ]]; then
  "$SY1_VST3_VALIDATOR" "$bundle"
fi

if [[ "$product" == 1 ]]; then
  archive="$build/SY-1-Product-Validation-$arch.zip"
  ditto -c -k --keepParent "$bundle" "$archive"
  echo "Staged product VST3 for validation: $archive"
  exit 0
fi

staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
ditto "$bundle" "$staging/SY-1 Native Development.vst3"
pkgbuild --root "$staging" --install-location /Library/Audio/Plug-Ins/VST3 \
  --identifier com.audiovido.sy1nativedev.pkg --version 0.1.0 \
  "$build/SY1-Native-Development-$arch.pkg"
