#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE="${SERVICE:-rpi-stat-tunnel}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"
PUBLIC_URL="${PUBLIC_URL:-}"
TIMEOUT="${TIMEOUT:-180}"

if [ -z "$PUBLIC_URL" ] && [ -f "${SCRIPT_DIR}/.env" ]; then
    PUBLIC_URL="$(grep -E '^PUBLIC_URL=' "${SCRIPT_DIR}/.env" | tail -n 1 | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" | tr -d '\r' || true)"
fi

LOG_PID=""
cleanup() {
    if [ -n "${LOG_PID:-}" ] && kill -0 "$LOG_PID" 2>/dev/null; then
        kill "$LOG_PID" 2>/dev/null || true
        wait "$LOG_PID" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

echo "=========================================================="
echo " 1. Current status of ${SERVICE}"
echo "=========================================================="
systemctl status "$SERVICE" --no-pager || true

echo ""
echo "=========================================================="
echo " 2. Restarting ${SERVICE}"
echo "=========================================================="
START_TS="$(date '+%Y-%m-%d %H:%M:%S')"
sudo systemctl restart "$SERVICE"

echo ""
echo "=========================================================="
echo " 3. Watching startup logs until ${HOST}:${PORT} is ready (timeout: ${TIMEOUT}s)"
echo "=========================================================="
journalctl -u "$SERVICE" --since "$START_TS" -f --no-pager &
LOG_PID=$!

ELAPSED=0
READY=false
while [ "$ELAPSED" -lt "$TIMEOUT" ]; do
    if ! systemctl is-active --quiet "$SERVICE"; then
        cleanup
        echo ""
        echo "Error: ${SERVICE} failed during startup." >&2
        systemctl status "$SERVICE" --no-pager || true
        exit 1
    fi

    if (echo >"/dev/tcp/${HOST}/${PORT}") 2>/dev/null; then
        READY=true
        # Give cloudflared a moment to finish starting after the server is ready
        sleep 2
        break
    fi

    sleep 2
    ELAPSED=$((ELAPSED + 2))
done

cleanup

if [ "$READY" != true ]; then
    echo ""
    echo "Error: Timed out after ${TIMEOUT}s waiting for ${HOST}:${PORT}." >&2
    systemctl status "$SERVICE" --no-pager || true
    exit 1
fi

echo ""
echo "=========================================================="
echo " 4. Post-restart status"
echo "=========================================================="
systemctl status "$SERVICE" --no-pager

if systemctl list-unit-files cloudflared.service >/dev/null 2>&1; then
    echo ""
    echo "--- cloudflared.service ---"
    systemctl status cloudflared --no-pager -n 5 || true
fi

echo ""
echo "=========================================================="
echo " 5. Endpoint health checks"
echo "=========================================================="
if command -v curl >/dev/null 2>&1; then
    printf "Local  (http://%s:%s/): " "$HOST" "$PORT"
    curl -sS -o /dev/null -w "HTTP %{http_code} (%{time_total}s)\n" --max-time 5 "http://${HOST}:${PORT}/" || echo "FAILED"

    if [ -n "$PUBLIC_URL" ]; then
        printf "Public (%s): " "$PUBLIC_URL"
        curl -sS -o /dev/null -w "HTTP %{http_code} (%{time_total}s)\n" --max-time 10 "$PUBLIC_URL" || echo "FAILED"
    fi
else
    echo "curl not installed; skipping HTTP checks."
fi
