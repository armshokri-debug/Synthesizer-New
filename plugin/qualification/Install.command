#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo 'macOS required'; exit 1; }
architecture=$(cat architecture.txt)
hardware=$(uname -m)
if [[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" == 1 ]]; then hardware=arm64; fi
if [[ "$hardware" == x86_64 && "$architecture" != x86_64 ]]; then
  echo 'Download the Intel (x86_64) archive for this Mac.'
  exit 1
fi
shasum -a 256 -c SHA256.txt
codesign --verify --deep --strict VST3/SY-1.vst3
destination=$(mktemp -d "$HOME/Downloads/MOWJ-VST3.XXXXXX")
trap 'rm -rf "$destination"' EXIT
ditto VST3/SY-1.vst3 "$destination/SY-1.vst3"
codesign --verify --deep --strict "$destination/SY-1.vst3"
trap - EXIT
printf 'Ableton VST3 custom folder:\n%s\n' "$destination"
open "$destination"
