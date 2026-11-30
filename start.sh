#!/usr/bin/env bash
# Meteor Report Workbench - macOS / Linux launcher
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is required. Install it from https://nodejs.org/ and try again." >&2
  exit 1
fi

exec node server.js
