#!/usr/bin/env bash
# Run the Wanchain validator monitors under pm2 on the monitoring machine.
#
#   ./scripts/pm2.sh start   [mainnet|testnet]   install deps if needed, start (default: both), save
#   ./scripts/pm2.sh stop    [mainnet|testnet]
#   ./scripts/pm2.sh restart [mainnet|testnet]   reload code / config / .env
#   ./scripts/pm2.sh status
#   ./scripts/pm2.sh logs    [mainnet|testnet]
#   ./scripts/pm2.sh startup                     start after a reboot (systemd, needs sudo once)
#   ./scripts/pm2.sh unstartup                   remove the boot startup
#   ./scripts/pm2.sh test    [mainnet|testnet]   one report printed to the console, nothing sent
#   ./scripts/pm2.sh ping    [mainnet|testnet]   send one test message to the Telegram chat / topic
set -euo pipefail
cd "$(dirname "$0")/.."


need_node() {
  command -v node >/dev/null || { echo "node not found (Node.js >= 20.18 required)"; exit 1; }
  local major minor
  IFS=. read -r major minor _ <<<"$(node -p 'process.versions.node')"
  if (( major < 20 || (major == 20 && minor < 18) )); then echo "Node.js >= 20.18 required, found $(node -v)"; exit 1; fi
}

deps() {
  need_node
  [ -d node_modules/ethers ] && [ -d node_modules/undici ] && [ -x "$PM2" ] || npm install --omit=dev --no-audit --no-fund
}

# pm2 binary: $PM2_BIN, else the pm2 on PATH (the one whose daemon already runs on this machine),
# else the copy in node_modules. Using a different version than the running daemon makes pm2 warn
# "In-memory PM2 is out-of-date".
if [ -n "${PM2_BIN:-}" ]; then PM2="$PM2_BIN"
elif command -v pm2 >/dev/null 2>&1; then PM2="$(command -v pm2)"
else PM2="$(pwd)/node_modules/.bin/pm2"; fi
only() { if [ -n "${1:-}" ]; then echo "--only wan-monitor-$1"; fi; }

cmd="${1:-}"
net="${2:-}"
case "$net" in ""|mainnet|testnet) ;; *) echo "network must be mainnet or testnet"; exit 1 ;; esac

case "$cmd" in
  start)
    deps
    [ -f .env ] || echo "warning: .env not found: messages are only written to the log (cp .env.example .env)"
    mkdir -p logs data
    "$PM2" startOrReload ecosystem.config.js $(only "$net") --update-env
    "$PM2" save
    "$PM2" ls
    ;;
  stop)
    "$PM2" stop ecosystem.config.js $(only "$net")
    "$PM2" save
    ;;
  restart)
    "$PM2" reload ecosystem.config.js $(only "$net") --update-env
    "$PM2" save
    ;;
  status)
    "$PM2" ls
    ;;
  logs)
    if [ -n "$net" ]; then "$PM2" logs "wan-monitor-$net" --lines 100; else "$PM2" logs --lines 100; fi
    ;;
  startup)
    deps
    # pm2 prints a "sudo env PATH=... pm2 startup systemd ..." command: run it, then save the list
    if systemctl is-enabled "pm2-$USER" >/dev/null 2>&1; then
      echo "pm2-$USER.service already enabled"
    else
      "$PM2" startup systemd -u "$USER" --hp "$HOME" || true
      echo
      echo "Run the sudo command above, then: ./scripts/pm2.sh start"
      exit 0
    fi
    "$PM2" save
    ;;
  unstartup)
    "$PM2" unstartup systemd
    ;;
  test)
    deps
    for n in ${net:-mainnet testnet}; do
      node bin/monitor.js --net "$n" --once --dry-run --report-now --state-dir "$(mktemp -d)"
    done
    ;;
  ping)
    deps
    node bin/monitor.js --net "${net:-testnet}" --ping
    ;;
  *)
    sed -n '2,13p' "$0"
    exit 1
    ;;
esac
