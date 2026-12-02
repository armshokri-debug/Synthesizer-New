#!/usr/bin/env bash
set -euo pipefail
test_dir="$(cd "$(dirname "$0")" && pwd)"
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/bin" "$temp/juce"
touch "$temp/juce/CMakeLists.txt"

cat > "$temp/bin/mock" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
bin="${0##*/}"
if [[ "${SY1_MACOS_PRODUCT:-0}" == 1 ]]; then
  bundle="$SY1_BUILD_DIR/SY1_artefacts/Release/VST3/SY-1.vst3"
else
  bundle="$SY1_BUILD_DIR/SY1NativeDevelopment_artefacts/Release/VST3/SY-1 Native Development.vst3"
fi
case "$bin" in
  uname) if [[ "$1" == -s ]]; then echo Darwin; else echo x86_64; fi ;;
  xcrun) ;;
  cmake)
    if [[ "$1" == --build ]]; then
      mkdir -p "$bundle/Contents/Resources"
      echo '{}' > "$bundle/Contents/Resources/moduleinfo.json"
      echo manifest >> "$SY1_TEST_EVENTS"
    fi ;;
  codesign)
    test -s "$bundle/Contents/Resources/moduleinfo.json"
    if [[ "$1" == --force ]]; then
      echo sign >> "$SY1_TEST_EVENTS"
      exit "${SY1_TEST_SIGN_RC:-0}"
    fi
    test "$1" = --verify
    echo verify >> "$SY1_TEST_EVENTS" ;;
  pluginval|validator|ditto|pkgbuild) echo "$bin" >> "$SY1_TEST_EVENTS" ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$temp/bin/mock"
for command in uname xcrun cmake codesign pluginval validator ditto pkgbuild; do
  ln -s mock "$temp/bin/$command"
done
export PATH="$temp/bin:$PATH"
export JUCE_DIR="$temp/juce" SY1_BUILD_DIR="$temp/build" SY1_ARCH=x86_64
export SY1_PLUGINVAL="$temp/bin/pluginval" SY1_VST3_VALIDATOR="$temp/bin/validator"
export SY1_REQUIRE_VALIDATORS=1 SY1_TEST_EVENTS="$temp/events"
bash "$test_dir/../build-offline-macos.sh"
diff -u <(printf '%s\n' manifest sign verify pluginval validator ditto pkgbuild) "$SY1_TEST_EVENTS"

: > "$SY1_TEST_EVENTS"
export SY1_TEST_SIGN_RC=1
if bash "$test_dir/../build-offline-macos.sh"; then
  echo 'Expected failed signature to stop the build' >&2
  exit 1
fi
diff -u <(printf '%s\n' manifest sign) "$SY1_TEST_EVENTS"
echo 'PASS: macOS packaging order with mocked tooling, including sign failure stop'

mkdir -p "$temp/product/resources"
cp "$test_dir/../build-offline-macos.sh" "$temp/product/"
printf '%s\n' test > "$temp/product/resources/ui-index.html"
printf '%s\n' test > "$temp/product/resources/engine.js"
unset SY1_TEST_SIGN_RC
: > "$SY1_TEST_EVENTS"
SY1_MACOS_PRODUCT=1 bash "$temp/product/build-offline-macos.sh"
diff -u <(printf '%s\n' manifest sign verify pluginval validator ditto) "$SY1_TEST_EVENTS"
echo 'PASS: product VST3 is packaged after verification with no installer invocation'
