#!/usr/bin/env bash
# Purpose: Standalone Linux/macOS headless server lifecycle CLI for MBot (no Vite, no --watch).
# Usage: scripts/mbot-server.sh {start|stop|restart|status|update|logs}

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="${MBOT_STATE_DIR:-$REPO_ROOT/.mbot}"
RUN_DIR="$STATE_DIR/run"
LOG_DIR="$STATE_DIR/logs"
DAEMON_PID_FILE="$RUN_DIR/daemon.pid"
BROKER_PID_FILE="$RUN_DIR/broker.pid"
DAEMON_LOG="$LOG_DIR/daemon.log"
BROKER_LOG="$LOG_DIR/broker.log"
SETTINGS_FILE="$STATE_DIR/settings.json"

read_settings_value() {
  local key="$1"
  local fallback="$2"
  node -e '
    const fs = require("node:fs");
    const [file, key, fallback] = process.argv.slice(1);
    try {
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      const val = cfg?.remoteAccess?.[key];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        process.stdout.write(String(val));
        process.exit(0);
      }
    } catch {}
    process.stdout.write(fallback);
  ' "$SETTINGS_FILE" "$key" "$fallback"
}

LISTEN_PORT="${MBOT_DAEMON_PORT:-$(read_settings_value listenPort 4310)}"
BIND_HOST="${MBOT_DAEMON_HOST:-$(read_settings_value bindHost 127.0.0.1)}"

is_pid_alive() {
  local pid="$1"
  [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

read_pid_file() {
  local file="$1"
  if [[ -f "$file" ]]; then
    tr -d '[:space:]' < "$file" || true
  fi
}

stop_pid_file() {
  local label="$1"
  local file="$2"
  local pid
  pid="$(read_pid_file "$file")"
  if ! is_pid_alive "$pid"; then
    : > "$file"
    return 0
  fi
  echo "[mbot-server] Stopping $label (pid=$pid)..."
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! is_pid_alive "$pid"; then
      : > "$file"
      return 0
    fi
    sleep 0.25
  done
  echo "[mbot-server] Force stopping $label (pid=$pid)..."
  kill -KILL "$pid" 2>/dev/null || true
  : > "$file"
}

start_broker() {
  local existing_pid
  existing_pid="$(read_pid_file "$BROKER_PID_FILE")"
  if is_pid_alive "$existing_pid"; then
    echo "[mbot-server] Broker already running (pid=$existing_pid)."
    return 0
  fi
  nohup node "$REPO_ROOT/packages/agent-bridge/src/broker/cli.ts" \
    --state-dir "$STATE_DIR" \
    </dev/null >>"$BROKER_LOG" 2>&1 &
  local pid=$!
  echo "$pid" > "$BROKER_PID_FILE"
  echo "[mbot-server] Started broker (pid=$pid)."
}

start_daemon() {
  local existing_pid
  existing_pid="$(read_pid_file "$DAEMON_PID_FILE")"
  if is_pid_alive "$existing_pid"; then
    echo "[mbot-server] Daemon already running (pid=$existing_pid)."
    return 0
  fi
  nohup node "$REPO_ROOT/packages/daemon-server/src/cli.ts" \
    --workspace "$REPO_ROOT" \
    --state-dir "$STATE_DIR" \
    --host "$BIND_HOST" \
    --port "$LISTEN_PORT" \
    </dev/null >>"$DAEMON_LOG" 2>&1 &
  local pid=$!
  echo "$pid" > "$DAEMON_PID_FILE"
  echo "[mbot-server] Started daemon (pid=$pid, host=$BIND_HOST, port=$LISTEN_PORT)."
}

cmd_start() {
  mkdir -p "$RUN_DIR" "$LOG_DIR"
  start_broker
  start_daemon
}

cmd_stop() {
  mkdir -p "$RUN_DIR"
  stop_pid_file "daemon" "$DAEMON_PID_FILE"
  stop_pid_file "broker" "$BROKER_PID_FILE"
}

cmd_restart() {
  mkdir -p "$RUN_DIR" "$LOG_DIR"
  stop_pid_file "daemon" "$DAEMON_PID_FILE"
  start_broker
  start_daemon
}

cmd_status() {
  local daemon_pid broker_pid
  daemon_pid="$(read_pid_file "$DAEMON_PID_FILE")"
  broker_pid="$(read_pid_file "$BROKER_PID_FILE")"
  if is_pid_alive "$daemon_pid"; then
    echo "[mbot-server] daemon: running (pid=$daemon_pid, host=$BIND_HOST, port=$LISTEN_PORT)"
  else
    echo "[mbot-server] daemon: stopped"
  fi
  if is_pid_alive "$broker_pid"; then
    echo "[mbot-server] broker: running (pid=$broker_pid)"
  else
    echo "[mbot-server] broker: stopped"
  fi
}

cmd_update() {
  echo "[mbot-server] Checking git worktree..."
  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]]; then
    echo "[mbot-server] Error: git worktree is dirty; commit or stash changes first." >&2
    exit 1
  fi
  echo "[mbot-server] Pulling latest changes..."
  git -C "$REPO_ROOT" pull --ff-only
  echo "[mbot-server] Building web-ui static bundle..."
  npm --prefix "$REPO_ROOT/packages/web-ui" run build
  cmd_restart
}

cmd_logs() {
  mkdir -p "$LOG_DIR"
  touch "$DAEMON_LOG"
  tail -n 100 -f "$DAEMON_LOG"
}

usage() {
  echo "Usage: $0 {start|stop|restart|status|update|logs}" >&2
  exit 1
}

COMMAND="${1:-}"
case "$COMMAND" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_restart ;;
  status) cmd_status ;;
  update) cmd_update ;;
  logs) cmd_logs ;;
  *) usage ;;
esac
