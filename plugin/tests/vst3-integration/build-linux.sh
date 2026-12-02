#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 ]]; then
  echo "Usage: $0 <Steinberg VST3 SDK source> <SDK Release library directory> <output executable>" >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
sdk="$(cd "$1" && pwd)"
libs="$(cd "$2" && pwd)"
cxx_flags=(-std=c++17 -O2)
if [[ "${SY1_RTSAN:-0}" == 1 ]]; then
  cxx_flags+=(-fsanitize=realtime -Werror=unknown-attributes -DSY1_NATIVE_RTSAN=1)
fi

"${CXX:-c++}" "${cxx_flags[@]}" -I "$sdk" "$here/host.cpp" \
  "$sdk/public.sdk/source/vst/hosting/module_linux.cpp" \
  "$sdk/public.sdk/source/common/memorystream.cpp" -L "$libs" \
  -Wl,--start-group -lsdk_hosting -lsdk_common -lbase -lpluginterfaces -Wl,--end-group \
  -ldl -pthread -o "$3"
