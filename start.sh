#!/usr/bin/env bash
# Start DEX AI: one process, dashboard + API, loopback by default.
# Builds first if the build output is missing.
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -f server/dist/index.js ] || [ ! -f client/dist/index.html ]; then
  echo "No build found yet — running setup first."
  ./setup.sh
fi
export NODE_ENV="${NODE_ENV:-production}"
echo "DEX AI starting. Dashboard: http://127.0.0.1:${PORT:-3001}  (Ctrl+C to stop)"
exec node server/dist/index.js
