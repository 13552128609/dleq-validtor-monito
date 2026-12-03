#!/usr/bin/env bash
# Auto-update on the monitoring machine: pull the latest code, install dependencies when they
# changed, then restart the mainnet and testnet monitors under pm2 (started if not running yet).
#
#   ./update.sh            update + restart both
#   ./update.sh testnet    update + restart only wan-monitor-testnet (or mainnet)
set -euo pipefail
cd "$(dirname "$0")"

net="${1:-}"
case "$net" in ""|mainnet|testnet) ;; *) echo "usage: ./update.sh [mainnet|testnet]"; exit 1 ;; esac

# 1. git pull (fast-forward only: never merge over local edits)
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "error: local changes to tracked files, commit or discard them first:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi
before="$(git rev-parse HEAD)"
git pull --ff-only
after="$(git rev-parse HEAD)"
if [ "$before" = "$after" ]; then
  echo "already up to date ($(git log -1 --format='%h %s'))"
else
  echo "updated $(git rev-parse --short "$before") -> $(git rev-parse --short "$after"):"
  git log --format='  %h %s' "$before..$after"
fi

# dependencies: install when package.json / package-lock.json changed or are not installed yet
if ! git diff --quiet "$before" "$after" -- package.json package-lock.json || [ ! -d node_modules/ethers ] || [ ! -d node_modules/undici ]; then
  npm ci --omit=dev --no-audit --no-fund
fi

# 2. restart the monitors (start them when they are not running yet)
# pm2 binary: $PM2_BIN, else the pm2 on PATH (the one whose daemon already runs on this machine),
# else the copy in node_modules. Using a different version than the running daemon makes pm2 warn
# "In-memory PM2 is out-of-date".
if [ -n "${PM2_BIN:-}" ]; then PM2="$PM2_BIN"
elif command -v pm2 >/dev/null 2>&1; then PM2="$(command -v pm2)"
else PM2="$(pwd)/node_modules/.bin/pm2"; fi
echo "using $PM2 ($("$PM2" -v 2>/dev/null | tail -1))"
mkdir -p logs data
apps=()
if [ -n "$net" ]; then apps=("wan-monitor-$net"); else apps=(wan-monitor-mainnet wan-monitor-testnet); fi
for app in "${apps[@]}"; do
  if "$PM2" describe "$app" >/dev/null 2>&1; then
    "$PM2" restart "$app" --update-env
  else
    "$PM2" start ecosystem.config.js --only "$app"
  fi
done
"$PM2" save
"$PM2" ls
