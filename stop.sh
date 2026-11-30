#!/usr/bin/env bash
# Meteor Master Observatory - macOS / Linux stopper
set -euo pipefail
cd "$(dirname "$0")"

PORT="$(node -p "require('./config.json').port || 8787" 2>/dev/null || echo 8787)"

if command -v lsof >/dev/null 2>&1; then
  # macOS and most Linux distributions
  PIDS="$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
elif command -v ss >/dev/null 2>&1; then
  # Linux with iproute2 but without lsof
  PIDS="$(ss -ltnp "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u || true)"
elif command -v fuser >/dev/null 2>&1; then
  # Last resort: fuser kills the listener directly
  if fuser -k "${PORT}/tcp" >/dev/null 2>&1; then
    echo "Stopped listener on port $PORT with fuser."
    exit 0
  fi
  echo "No listener on port $PORT."
  exit 0
else
  echo "Neither lsof, ss nor fuser was found." >&2
  echo "Stop the server with Ctrl+C in its terminal, or install lsof/iproute2." >&2
  exit 1
fi

if [ -z "$PIDS" ]; then
  echo "No listener on port $PORT."
  exit 0
fi

echo "Stopping PID(s): $PIDS"
# shellcheck disable=SC2086
kill $PIDS
