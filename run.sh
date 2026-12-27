#!/bin/bash
# Starts the backend and the frontend together and opens the browser.
# Ctrl+C stops both. MLXDRAW_PORT and MLXDRAW_WEB_PORT change the ports.
set -uo pipefail

BACKEND_PORT=${MLXDRAW_PORT:-8788}
WEB_PORT=${MLXDRAW_WEB_PORT:-5173}
URL="http://localhost:$WEB_PORT"
STOP_SECONDS=10

backend_pid=""
web_pid=""

fail() {
  printf '\n%s\n' "$*" >&2
  exit 1
}

# Each part runs in a process group of its own, named after its first process.
is_running() { [[ -n "$1" ]] && kill -0 -- "-$1" 2>/dev/null; }

signal_parts() {
  local pid
  for pid in $backend_pid $web_pid; do
    kill "-$1" -- "-$pid" 2>/dev/null
  done
}

stop_parts() {
  local waited=0
  # A second Ctrl+C must not interrupt the clean-up.
  trap '' INT TERM HUP
  trap - EXIT
  if is_running "$backend_pid" || is_running "$web_pid"; then
    printf '\nStopping MLX Draw…\n'
    signal_parts TERM
    while is_running "$backend_pid" || is_running "$web_pid"; do
      if ((waited >= STOP_SECONDS * 5)); then
        signal_parts KILL
        break
      fi
      sleep 0.2
      waited=$((waited + 1))
    done
  fi
  printf 'MLX Draw stopped.\n'
}

check_port() {
  if lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then
    fail "Port $1 is already in use. MLX Draw may be running in another terminal:
look at $URL, or stop the other program first."
  fi
}

exit_if_part_ended() {
  is_running "$backend_pid" ||
    fail "The backend ended unexpectedly. The messages above show the reason."
  is_running "$web_pid" ||
    fail "The frontend ended unexpectedly. The messages above show the reason."
}

# The app needs a Chromium-based browser: the default one if it is, otherwise
# the first one installed.
open_browser() {
  local default id
  local known="com.google.chrome com.microsoft.edgemac com.brave.browser com.vivaldi.vivaldi company.thebrowser.browser org.chromium.chromium"
  default=$(defaults read com.apple.LaunchServices/com.apple.launchservices.secure LSHandlers 2>/dev/null |
    grep -B 4 'LSHandlerURLScheme = https;' |
    sed -n 's/.*LSHandlerRoleAll = "\(.*\)";.*/\1/p' | tail -n 1 | tr '[:upper:]' '[:lower:]')
  for id in $default $known; do
    if [[ " $known " == *" $id "* ]] && open -b "$id" "$URL" 2>/dev/null; then
      return
    fi
  done
  printf 'No Chromium-based browser found. Please install Chrome, Edge or Brave and\n'
  printf 'open %s there. Safari and Firefox are not supported.\n' "$URL"
}

cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

# Tools from their own installers may be missing on the PATH of an open terminal.
PATH="$PATH:/opt/homebrew/bin:$HOME/.local/bin:${PNPM_HOME:-$HOME/Library/pnpm}:${PNPM_HOME:-$HOME/Library/pnpm}/bin"
export PATH

for tool in node pnpm uv; do
  command -v "$tool" >/dev/null || fail "$tool was not found. Please run ./install.sh first."
done
[[ -d web/node_modules ]] || fail "Packages are missing. Please run ./install.sh first."
check_port "$BACKEND_PORT"
check_port "$WEB_PORT"

trap stop_parts EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

printf 'Starting MLX Draw. The first start downloads packages and takes longer.\n\n'

# Job control gives each part its own process group. Ctrl+C then reaches only
# this script, which stops both parts in order.
set -m
MLXDRAW_PORT=$BACKEND_PORT pnpm serve </dev/null &
backend_pid=$!
VITE_BACKEND_PORT=$BACKEND_PORT pnpm dev --port "$WEB_PORT" --strictPort </dev/null &
web_pid=$!
set +m

until curl -fs -o /dev/null --max-time 2 "http://127.0.0.1:$BACKEND_PORT/health" &&
  curl -fs -o /dev/null --max-time 2 "$URL"; do
  exit_if_part_ended
  sleep 0.5
done

printf '\nMLX Draw is running at %s\nPress Ctrl+C to stop. Closing the browser does not stop it.\n\n' "$URL"
open_browser

while true; do
  exit_if_part_ended
  sleep 1
done
