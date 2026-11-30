#!/usr/bin/env bash
# Double-click stopper for macOS Finder.
set -euo pipefail
cd "$(dirname "$0")"
bash stop.sh
read -n 1 -s -r -p "Press any key to close this window..."
