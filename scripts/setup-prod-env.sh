#!/usr/bin/env bash
set -Eeuo pipefail

# One-time, idempotent root setup for separated production deployment:
#   - /opt/rpi_stat/releases         (versioned prebuilt releases + current symlink)
#   - /var/lib/rpi_stat/             (persistent .env, config/, data/, data/security-reports/)
#   - /etc/systemd/system/rpi-stat.service
#
# Never overwrites existing files in /var/lib/rpi_stat and never deletes
# originals in the development repository.

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
REPO_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"

PROD_DIR="/opt/rpi_stat"
STATE_DIR="/var/lib/rpi_stat"
SERVICE_FILE="/etc/systemd/system/rpi-stat.service"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

info() {
  echo "==> $*"
}

if [[ "$(id -u)" -ne 0 ]]; then
  die "Must be run as root: sudo $0 <app-linux-user>"
fi

TARGET_USER="${1:-${SUDO_USER:-}}"
if [[ -z "$TARGET_USER" ]]; then
  die "Usage: sudo $0 <app-linux-user>"
fi

if [[ ! "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  die "Invalid Linux username: ${TARGET_USER}"
fi
if ! id -u "$TARGET_USER" >/dev/null 2>&1; then
  die "User does not exist on this host: ${TARGET_USER}"
fi

TARGET_GROUP="$(id -gn "$TARGET_USER")"
TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
[[ -n "$TARGET_HOME" && -d "$TARGET_HOME" ]] || die "Could not resolve home directory for user '${TARGET_USER}'."

info "Creating production directories under ${PROD_DIR} and ${STATE_DIR}..."
install -d -o "$TARGET_USER" -g "$TARGET_GROUP" -m 0755 \
  "${PROD_DIR}" \
  "${PROD_DIR}/releases"

install -d -o "$TARGET_USER" -g "$TARGET_GROUP" -m 0750 \
  "${STATE_DIR}" \
  "${STATE_DIR}/config" \
  "${STATE_DIR}/data" \
  "${STATE_DIR}/data/security-reports"

copy_if_missing() {
  local src="$1"
  local dst="$2"
  local mode="$3"

  if [[ ! -f "$src" ]]; then
    return 0
  fi
  if [[ -f "$dst" ]]; then
    echo "  [skip] ${dst} already exists (preserved)"
    return 0
  fi
  install -o "$TARGET_USER" -g "$TARGET_GROUP" -m "$mode" "$src" "$dst"
  echo "  [copy] ${src} -> ${dst}"
}

info "Migrating existing runtime config & data non-destructively to ${STATE_DIR}..."
copy_if_missing "${REPO_ROOT}/.env" "${STATE_DIR}/.env" 0600
copy_if_missing "${REPO_ROOT}/config/actions.json" "${STATE_DIR}/config/actions.json" 0640
copy_if_missing "${REPO_ROOT}/config/health-checks.json" "${STATE_DIR}/config/health-checks.json" 0640
copy_if_missing "${REPO_ROOT}/config/dashboard-layout.json" "${STATE_DIR}/config/dashboard-layout.json" 0600
copy_if_missing "${REPO_ROOT}/data/metrics-history.json" "${STATE_DIR}/data/metrics-history.json" 0600

if [[ -d "${REPO_ROOT}/security-reports" ]]; then
  shopt -s nullglob
  for report in "${REPO_ROOT}"/security-reports/*; do
    if [[ -f "$report" ]]; then
      copy_if_missing "$report" "${STATE_DIR}/data/security-reports/$(basename "$report")" 0640
    fi
  done
  shopt -u nullglob
fi

info "Writing ${SERVICE_FILE}..."
TMP_UNIT="$(mktemp)"
cat > "$TMP_UNIT" <<EOF
[Unit]
Description=rpi_stat Production Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${TARGET_USER}
Group=${TARGET_GROUP}
WorkingDirectory=${PROD_DIR}/current
EnvironmentFile=${STATE_DIR}/.env
Environment=HOME=${TARGET_HOME}
Environment=HOST=127.0.0.1
Environment=PORT=3000
Environment=NODE_ENV=production
Environment=RPI_STAT_ENV=production
Environment=RPI_STAT_CONFIG_DIR=${STATE_DIR}/config
Environment=RPI_STAT_DATA_DIR=${STATE_DIR}/data
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${PROD_DIR}/current/scripts/start-service.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

chmod 0644 "$TMP_UNIT"
chown root:root "$TMP_UNIT"
mv "$TMP_UNIT" "$SERVICE_FILE"

systemctl daemon-reload

echo ""
info "Production directories and ${SERVICE_FILE} are ready."
echo "Next steps:"
echo "  1. Build first release:  ./scripts/deploy-prod.sh --prod-dir ${PROD_DIR} --service rpi-stat --no-restart"
echo "  2. Cut over service:     sudo systemctl stop rpi-stat-tunnel && sudo systemctl disable rpi-stat-tunnel && sudo systemctl enable --now rpi-stat"
echo "  3. Ensure tunnel boot:   ./rpi-stat.sh enable && ./rpi-stat.sh status"
