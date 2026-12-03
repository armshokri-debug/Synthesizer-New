#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v python3 >/dev/null; then
  printf '%s\n' 'Python 3 is required. Install it, then reopen this file.'
  exit 1
fi
python3 qualification.py prepare
printf '\n%s\n' 'Open README-FA.md and follow the Ableton capture procedure.'
if [[ "$(uname -s)" == Darwin ]]; then open -R README-FA.md; fi
