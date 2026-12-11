#!/usr/bin/env bash
# DEX AI setup — Linux, WSL2 and macOS. Installs dependencies, creates .env
# from the example if you do not have one yet, and builds. It never touches
# an existing .env or database, and it asks for no keys: paper mode runs
# with none of them.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install Node 22 LTS (https://nodejs.org or nvm), then run ./setup.sh again." >&2
  exit 1
fi
major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 20 ]; then
  echo "Node $(node --version) is too old; DEX AI needs Node 20 or newer (22 LTS recommended)." >&2
  exit 1
fi
echo "Node $(node --version) — good."

install() { # $1 = directory, $2 = label
  echo "Installing $2 dependencies..."
  (cd "$1" && { npm ci --no-audit --no-fund || npm install --no-audit --no-fund; })
}
install . root
install server server
install client dashboard

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example. Everything in it is optional; open it when you want your own RPC or API keys."
else
  echo "Keeping your existing .env untouched."
fi

echo "Building dashboard and server..."
npm run build

cat <<'NEXT'

Done. Start your engine with:

    ./start.sh

then open http://127.0.0.1:3001 in your browser.

The dashboard opens directly - no sign-in screen. It binds 127.0.0.1 only,
so it is reachable from this machine alone; keep it that way, or turn on
OWNER_AUTH_ENABLED=true before ever exposing it (see .env).

Pick PAPER TRADING or LIVE TRADING with the big switch at the top. Start
with paper: play money, same hunters, same brakes. Live trading is built
but has NOT yet been proven with real money - read docs/LIVE-TEST.md and
run the tiny test first, with a dedicated wallet you can afford to lose.
NEXT
