#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: $0 <local Steinberg VST3 SDK 3.8.0 build 66 directory> <VST3 bundle>" >&2
  exit 2
fi

sdk="$(cd "$1" && pwd)"
bundle="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
test -d "$bundle"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/sdk"
cp -R "$sdk/CMakeLists.txt" "$sdk/base" "$sdk/cmake" "$sdk/pluginterfaces" "$sdk/public.sdk" "$work/sdk/"

# Scope the runtime checks to the real IAudioProcessor::process invocation.
# Keep the SDK checkout and the plugin binary intact.
printf 'add_subdirectory(validator)\n' > "$work/sdk/public.sdk/samples/vst-hosting/CMakeLists.txt"
python3 - "$work/sdk/public.sdk/source/vst/testsuite/processing/process.cpp" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1])
text = source.read_text()
call = "tresult result = audioEffect->process (processData);"
if text.count(call) != 1:
    raise SystemExit("Unexpected SDK processing fixture; use SDK 3.8.0 build 66")
source.write_text(text.replace(call, """tresult result = [&]() [[clang::nonblocking]] {
            return audioEffect->process (processData);
        }();"""))
PY

cmake -S "$work/sdk" -B "$work/build" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_COMPILER="${CC:-clang}" -DCMAKE_CXX_COMPILER="${CXX:-clang++}" \
  -DCMAKE_CXX_FLAGS="-fsanitize=realtime -Werror=unknown-attributes" \
  -DSMTG_ENABLE_VSTGUI_SUPPORT=OFF -DSMTG_ENABLE_VST3_PLUGIN_EXAMPLES=OFF
cmake --build "$work/build" --config Release --target validator --parallel 3
validator="$(find "$work/build" -type f -name validator -perm -100 -print -quit)"
test -n "$validator"
"$validator" "$bundle"
