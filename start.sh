#!/usr/bin/env bash
# Meteor Master Observatory - macOS / Linux launcher
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.13+ (24 LTS recommended) is required. Install it from https://nodejs.org/ and try again." >&2
  exit 1
fi

if ! node -e "const v=process.versions.node.split('.').map(Number); process.exit(v[0]>22||(v[0]===22&&v[1]>=13)?0:1)"; then
  echo "Node.js 22.13+ is required for the built-in SQLite driver; current: $(node -v)" >&2
  exit 1
fi

exec node --disable-warning=ExperimentalWarning server.js
