#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"
BUILD_ONLY=false
STOP_EXISTING=true

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Stops any existing Next.js server running in this project, cleans Next.js/Turbopack
and TypeScript caches, creates a fresh production build, and starts Next.js in
production mode.

Options:
  -H, --host <host>   Hostname/IP to bind to (default: $HOST; use 0.0.0.0 for LAN access)
  -p, --port <port>   Port to listen on (default: $PORT)
      --build-only    Clean caches and run production build without starting server
      --no-stop       Do not stop existing Next.js processes before cleaning/building
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -H|--host)
      HOST="$2"
      shift 2
      ;;
    -p|--port)
      PORT="$2"
      shift 2
      ;;
    --build-only)
      BUILD_ONLY=true
      shift
      ;;
    --no-stop)
      STOP_EXISTING=false
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

stop_pid_gracefully() {
  local pid="$1"
  if ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi

  echo "Stopping existing Next.js process (PID $pid)..."
  kill -TERM "$pid" 2>/dev/null || true

  for _ in $(seq 1 25); do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    sleep 0.2
  done

  if kill -0 "$pid" 2>/dev/null; then
    echo "Process $pid did not exit after SIGTERM; sending SIGKILL..."
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.2
  fi
}

stop_existing_next() {
  local stopped_any=false
  local -A seen_pids=()

  # 1. Check .next/dev/lock if a dev server is currently running
  if [[ -f "$SCRIPT_DIR/.next/dev/lock" ]]; then
    local lock_pid
    lock_pid="$(sed -n 's/.*"pid":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$SCRIPT_DIR/.next/dev/lock" | head -n 1 || true)"
    if [[ -n "$lock_pid" && "$lock_pid" != "$$" && -r "/proc/$lock_pid/cmdline" ]]; then
      local cmdline
      cmdline="$(tr '\0' ' ' < "/proc/$lock_pid/cmdline" 2>/dev/null || true)"
      if [[ "$cmdline" == *next* ]]; then
        seen_pids["$lock_pid"]=1
        stop_pid_gracefully "$lock_pid"
        stopped_any=true
      fi
    fi
  fi

  # 2. Check for any Next.js server processes whose working directory is this project
  local proc_dir pid cwd cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ "$pid" == "$$" || -n "${seen_pids[$pid]:-}" ]] && continue
    cwd="$(readlink -f "$proc_dir/cwd" 2>/dev/null || true)"
    [[ "$cwd" != "$SCRIPT_DIR" ]] && continue
    cmdline="$(tr '\0' ' ' < "$proc_dir/cmdline" 2>/dev/null || true)"
    if [[ "$cmdline" == *"next-server"* || "$cmdline" == *"next dev"* || "$cmdline" == *"next start"* || "$cmdline" == *"next/dist/bin/next"* ]]; then
      seen_pids["$pid"]=1
      stop_pid_gracefully "$pid"
      stopped_any=true
    fi
  done

  if [[ "$stopped_any" == true ]]; then
    echo "Existing Next.js process(es) stopped."
  fi
}

if [[ "$STOP_EXISTING" == true ]]; then
  stop_existing_next
fi

echo "Cleaning build and cache artifacts..."
rm -rf \
  "$SCRIPT_DIR/.next" \
  "$SCRIPT_DIR/.turbo" \
  "$SCRIPT_DIR/node_modules/.cache"
rm -f "$SCRIPT_DIR/tsconfig.tsbuildinfo"

# Avoid leaking APP_DIR from parent shells/services into child action scripts
unset APP_DIR

export NODE_ENV=production

echo "Running clean production build..."
# Run non-interactively (CI=1, stdin from /dev/null) so Next.js 16's interactive
# upgrade reminder menu cannot interrupt `next build` and exit 0 without a build.
CI=1 npm run build </dev/null

if [[ ! -f "$SCRIPT_DIR/.next/BUILD_ID" ]]; then
  echo "Error: Production build did not generate .next/BUILD_ID. Aborting start." >&2
  exit 1
fi

if [[ "$BUILD_ONLY" == true ]]; then
  echo "Production build completed (--build-only specified)."
  exit 0
fi

echo "Starting rpi_stat production server on http://${HOST}:${PORT} ..."
exec npx next start -H "$HOST" -p "$PORT"
