#!/usr/bin/env bash
set -e

# Load NVM if available so node and npm are in PATH
export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then
    . "$NVM_DIR/nvm.sh"
fi

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PORT="${1:-3000}"
HOST="${2:-${HOST:-127.0.0.1}}"
TUNNEL_HOST="$HOST"
if [ "$TUNNEL_HOST" = "0.0.0.0" ]; then
    TUNNEL_HOST="127.0.0.1"
fi

if ! command -v cloudflared >/dev/null 2>&1; then
    echo "Error: cloudflared is not installed or not in PATH." >&2
    exit 1
fi

stop_child() {
    local pid="$1"
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    fi
}

cleanup() {
    trap - SIGINT SIGTERM EXIT
    echo ""
    echo "Stopping rpi_stat and Cloudflare tunnel..."
    stop_child "${TUNNEL_PID:-}"
    stop_child "${SERVER_PID:-}"
}

on_signal() {
    cleanup
    exit 0
}
trap on_signal SIGINT SIGTERM
trap cleanup EXIT

echo "=========================================================="
echo " 1. Starting rpi_stat in production mode (start-prod.sh) on ${HOST}:${PORT}"
echo "=========================================================="
cd "$SCRIPT_DIR"
./start-prod.sh --host "$HOST" --port "$PORT" &
SERVER_PID=$!

# Wait for the production build to finish and the server to listen on PORT
echo "Waiting for rpi_stat to listen on port ${PORT}..."
while true; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        wait "$SERVER_PID" || true
        echo "Error: start-prod.sh exited before the server became ready." >&2
        exit 1
    fi
    if (echo >"/dev/tcp/${TUNNEL_HOST}/${PORT}") 2>/dev/null; then
        echo "rpi_stat is ready on ${TUNNEL_HOST}:${PORT}."
        break
    fi
    sleep 1
done

echo ""
echo "=========================================================="
echo " 2. Starting Cloudflare Quick Tunnel for http://${TUNNEL_HOST}:${PORT}"
echo "=========================================================="
cloudflared tunnel --url "http://${TUNNEL_HOST}:${PORT}" &
TUNNEL_PID=$!

# Monitor both processes; if either exits unexpectedly, stop the other and exit non-zero
# so systemd accurately detects the failure and can restart the service.
EXIT_CODE=0
wait -n "$SERVER_PID" "$TUNNEL_PID" || EXIT_CODE=$?

if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Error: rpi_stat server (PID ${SERVER_PID}) exited unexpectedly (status ${EXIT_CODE})." >&2
elif ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    echo "Error: cloudflared tunnel (PID ${TUNNEL_PID}) exited unexpectedly (status ${EXIT_CODE})." >&2
fi

if [ "$EXIT_CODE" -eq 0 ]; then
    exit 1
fi
exit "$EXIT_CODE"
