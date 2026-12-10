#!/usr/bin/env bash
set -Eeuo pipefail

# Lightweight production launcher for systemd (rpi-stat.service).
# Expects a prebuilt Next.js production output (.next/BUILD_ID) and never
# rebuilds on restart, keeping restarts under ~1 second.

export NVM_DIR="${HOME}/.nvm"
if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR}/nvm.sh"
fi

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
APP_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"

cd "$APP_ROOT"

if [[ ! -f "${APP_ROOT}/.next/BUILD_ID" ]]; then
  echo "ERROR: Missing ${APP_ROOT}/.next/BUILD_ID. Run scripts/deploy-prod.sh before starting the service." >&2
  exit 1
fi

# Prevent leaking APP_DIR into child action scripts
unset APP_DIR
export NODE_ENV=production

exec npx next start -H "$HOST" -p "$PORT"
