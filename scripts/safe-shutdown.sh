#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

# Gracefully close all Cloudflare Tunnels (systemd + Docker), flush rpi_stat
# persisted state, stop running Docker containers cleanly, sync filesystems,
# and power off (or reboot) the Raspberry Pi.

DRY_RUN=false
REBOOT=false
STOP_ONLY=false
SKIP_DOCKER_APPS=false
ASSUME_YES=false
DOCKER_TIMEOUT=30

usage() {
  cat <<'EOF'
Usage: scripts/safe-shutdown.sh [OPTIONS]

Safely closes all Cloudflare Tunnels (host systemd + Docker), flushes rpi_stat
and Docker services, syncs disks, and powers off the Raspberry Pi.

Options:
  --dry-run            Show what would be stopped without changing anything
  --stop-only          Stop tunnels and services without powering off
  --reboot             Reboot instead of powering off
  --skip-docker-apps   Stop Docker cloudflared containers only (leave other containers to systemd)
  --timeout <sec>      Graceful stop timeout for Docker containers (default: 30)
  -y, --yes            Skip interactive confirmation prompt
  -h, --help           Show this help message
EOF
}

log() {
  local msg="[safe-shutdown] $*"
  echo "${msg}"
  if [[ "${DRY_RUN}" == "false" ]] && command -v logger >/dev/null 2>&1; then
    logger -t rpi-safe-shutdown "$*" || true
  fi
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --reboot)
      REBOOT=true
      shift
      ;;
    --stop-only)
      STOP_ONLY=true
      shift
      ;;
    --skip-docker-apps)
      SKIP_DOCKER_APPS=true
      shift
      ;;
    --timeout)
      [[ $# -ge 2 ]] || die "--timeout requires a positive integer"
      [[ "$2" =~ ^[0-9]+$ ]] && [[ "$2" -ge 1 ]] || die "Invalid --timeout value: $2"
      DOCKER_TIMEOUT="$2"
      shift 2
      ;;
    -y|--yes)
      ASSUME_YES=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

if [[ "${REBOOT}" == "true" && "${STOP_ONLY}" == "true" ]]; then
  die "--reboot and --stop-only cannot be combined."
fi

# Prefix privileged commands with sudo when not running as root
SUDO=""
if [[ "$(id -u)" -ne 0 ]]; then
  SUDO="sudo"
fi

run_cmd() {
  if [[ "${DRY_RUN}" == "true" ]]; then
    echo "  [dry-run] $*"
  else
    "$@"
  fi
}

stop_systemd_unit_if_active() {
  local unit="$1"
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  if systemctl is-active --quiet "${unit}" 2>/dev/null; then
    log "Stopping systemd unit: ${unit}"
    run_cmd ${SUDO} systemctl stop "${unit}"
  fi
}

find_docker_tunnel_containers() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  docker ps --format '{{.Names}}\t{{.Image}}' 2>/dev/null \
    | awk -F'\t' 'tolower($1) ~ /cloudflared/ || tolower($2) ~ /cloudflared/ { print $1 }'
}

find_remaining_docker_containers() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  docker ps --format '{{.Names}}' 2>/dev/null || true
}

ACTION_LABEL="power off"
if [[ "${STOP_ONLY}" == "true" ]]; then
  ACTION_LABEL="stop tunnels and services (no shutdown)"
elif [[ "${REBOOT}" == "true" ]]; then
  ACTION_LABEL="reboot"
fi

if [[ "${DRY_RUN}" == "false" && "${ASSUME_YES}" == "false" && -t 0 ]]; then
  read -r -p "Proceed to close all Cloudflare Tunnels and ${ACTION_LABEL} this Raspberry Pi? [y/N] " reply
  case "${reply}" in
    y|Y|yes|YES) ;;
    *)
      echo "Aborted."
      exit 0
      ;;
  esac
fi

if [[ "${DRY_RUN}" == "false" && -n "${SUDO}" ]]; then
  sudo -v || die "Root/sudo privileges are required."
fi

log "Starting safe shutdown sequence (mode: ${ACTION_LABEL}, dry_run=${DRY_RUN})..."

# 1. Close external ingress first: stop host + Docker Cloudflare Tunnels
log "Step 1/4: Closing Cloudflare Tunnels..."
stop_systemd_unit_if_active "cloudflared.service"
stop_systemd_unit_if_active "rpi-stat-tunnel.service"

mapfile -t TUNNEL_CONTAINERS < <(find_docker_tunnel_containers)
if [[ "${#TUNNEL_CONTAINERS[@]}" -gt 0 ]]; then
  log "Stopping Docker tunnel container(s): ${TUNNEL_CONTAINERS[*]}"
  run_cmd docker stop -t 15 "${TUNNEL_CONTAINERS[@]}"
else
  log "No running Docker cloudflared containers found."
fi

# Stop any stray foreground cloudflared processes outside systemd/Docker
if pgrep -x cloudflared >/dev/null 2>&1; then
  log "Sending SIGTERM to remaining cloudflared process(es)..."
  run_cmd ${SUDO} pkill -TERM -x cloudflared || true
  if [[ "${DRY_RUN}" == "false" ]]; then
    sleep 2
  fi
fi

# 2. Stop watchdog timer and rpi-stat gracefully (flushes persisted history JSON)
log "Step 2/4: Stopping rpi_stat and background watchdog..."
stop_systemd_unit_if_active "rpi-wifi-watchdog.timer"
stop_systemd_unit_if_active "rpi-wifi-watchdog.service"
stop_systemd_unit_if_active "rpi-stat.service"

# 3. Gracefully stop remaining Docker containers (DBs, APIs, web apps)
if [[ "${SKIP_DOCKER_APPS}" == "false" ]]; then
  log "Step 3/4: Gracefully stopping remaining Docker containers (timeout: ${DOCKER_TIMEOUT}s)..."
  mapfile -t OTHER_CONTAINERS < <(find_remaining_docker_containers)
  # Filter out tunnel containers when in dry-run since they were not actually stopped
  if [[ "${DRY_RUN}" == "true" && "${#TUNNEL_CONTAINERS[@]}" -gt 0 ]]; then
    FILTERED=()
    for c in "${OTHER_CONTAINERS[@]}"; do
      skip=false
      for t in "${TUNNEL_CONTAINERS[@]}"; do
        if [[ "$c" == "$t" ]]; then
          skip=true
          break
        fi
      done
      if [[ "${skip}" == "false" ]]; then
        FILTERED+=("$c")
      fi
    done
    OTHER_CONTAINERS=("${FILTERED[@]}")
  fi

  if [[ "${#OTHER_CONTAINERS[@]}" -gt 0 ]]; then
    log "Stopping ${#OTHER_CONTAINERS[@]} container(s)..."
    run_cmd docker stop -t "${DOCKER_TIMEOUT}" "${OTHER_CONTAINERS[@]}"
  else
    log "No other running Docker containers found."
  fi
else
  log "Step 3/4: Skipping non-tunnel Docker containers (--skip-docker-apps)."
fi

# 4. Flush filesystems and power off / reboot
log "Step 4/4: Syncing filesystems..."
run_cmd sync
run_cmd sync

if [[ "${STOP_ONLY}" == "true" ]]; then
  log "All tunnels and services stopped cleanly (--stop-only). Host remains powered on."
  exit 0
fi

if [[ "${REBOOT}" == "true" ]]; then
  log "Issuing clean reboot..."
  run_cmd ${SUDO} systemctl reboot
else
  log "Issuing clean poweroff..."
  run_cmd ${SUDO} systemctl poweroff
fi
