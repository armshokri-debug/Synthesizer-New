#!/usr/bin/env bash
# Build the production-identity candidate and stage it in its own scan folder.
set -euo pipefail

plugin_dir="$(cd "$(dirname "$0")" && pwd)"
dependencies="${SY1_DEPENDENCIES_DIR:-$HOME/Downloads/SY1-Dependencies}"
export JUCE_DIR="${JUCE_DIR:-$dependencies/JUCE-8.0.15}"
export SY1_TYPESCRIPT_PATH="${SY1_TYPESCRIPT_PATH:-$dependencies/fixture-typescript-5.8.3/node_modules/typescript/lib/typescript.js}"
export SY1_PLUGINVAL="${SY1_PLUGINVAL:-$dependencies/pluginval-1.0.4/pluginval.app/Contents/MacOS/pluginval}"
exec bash "$plugin_dir/build-golden-candidate-macos.sh"
