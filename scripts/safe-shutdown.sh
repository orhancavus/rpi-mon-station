#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

# Gracefully close all Cloudflare Tunnels (systemd + Docker), flush rpi_stat
# persisted state, stop running Docker containers cleanly, sync filesystems,
# and power off (or reboot) the Raspberry Pi.
#
# Installed to: /usr/local/sbin/rpi-safe-shutdown (root:root 0755)
# Symlinked at: /usr/local/bin/rpi-safe-shutdown

DRY_RUN=false
REBOOT=false
STOP_ONLY=false
SKIP_DOCKER_APPS=false
CLEAR_WAKEALARM=false
ASSUME_YES=false
DOCKER_TIMEOUT=30
SPECIAL_MODE=""

JOB_UNIT_BASE="rpi-safe-shutdown-job"
JOB_TIMER_UNIT="${JOB_UNIT_BASE}.timer"
JOB_SERVICE_UNIT="${JOB_UNIT_BASE}.service"
STATE_FILE="/run/rpi-safe-shutdown.state"
WAKEALARM_FILE="/sys/class/rtc/rtc0/wakealarm"
HELPER_SELF="/usr/local/sbin/rpi-safe-shutdown"
SCHEDULE_DELAY_SEC=5

usage() {
  cat <<'EOF'
Usage: scripts/safe-shutdown.sh [OPTIONS]

Safely closes all Cloudflare Tunnels (host systemd + Docker), flushes rpi_stat
and Docker services, syncs disks, and powers off the Raspberry Pi.

Options:
  --dry-run             Show what would be stopped without changing anything
  --stop-only           Stop tunnels and services without powering off
  --reboot              Reboot instead of powering off
  --clear-wakealarm     Clear any armed hardware RTC wakealarm before poweroff
  --skip-docker-apps    Stop Docker cloudflared containers only
  --timeout <sec>       Graceful stop timeout for Docker containers (default: 30)
  -y, --yes             Skip interactive confirmation prompt
  --preflight           Output JSON preflight summary of active tunnels/containers
  --schedule-shutdown   Schedule a 5s detached Safe Shutdown job via systemd-run (root)
  --schedule-reboot     Schedule a 5s detached Safe Reboot job via systemd-run (root)
  --cancel-scheduled    Cancel a pending 5s detached shutdown/reboot timer (root)
  -h, --help            Show this help message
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

require_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    die "Must be run as root."
  fi
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/}"
  s="${s//$'\t'/\\t}"
  printf '%s' "${s}"
}

json_string_array() {
  local first=true
  printf '['
  for item in "$@"; do
    [[ -n "${item}" ]] || continue
    if [[ "${first}" == "true" ]]; then
      first=false
    else
      printf ','
    fi
    printf '"%s"' "$(json_escape "${item}")"
  done
  printf ']'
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
    --clear-wakealarm)
      CLEAR_WAKEALARM=true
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
    --preflight)
      SPECIAL_MODE="preflight"
      shift
      ;;
    --schedule-shutdown)
      SPECIAL_MODE="schedule-shutdown"
      shift
      ;;
    --schedule-reboot)
      SPECIAL_MODE="schedule-reboot"
      shift
      ;;
    --cancel-scheduled)
      SPECIAL_MODE="cancel-scheduled"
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

find_active_systemd_tunnels() {
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  for unit in cloudflared.service rpi-stat-tunnel.service; do
    if systemctl is-active --quiet "${unit}" 2>/dev/null; then
      echo "${unit}"
    fi
  done
}

find_active_app_services() {
  if ! command -v systemctl >/dev/null 2>&1; then
    return 0
  fi
  for unit in rpi-wifi-watchdog.timer rpi-wifi-watchdog.service rpi-stat.service; do
    if systemctl is-active --quiet "${unit}" 2>/dev/null; then
      echo "${unit}"
    fi
  done
}

find_docker_tunnel_containers() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  docker ps --format '{{.Names}}\t{{.Image}}' 2>/dev/null \
    | awk -F'\t' 'tolower($1) ~ /cloudflared/ || tolower($2) ~ /cloudflared/ { print $1 }' \
    || true
}

find_remaining_docker_containers() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  docker ps --format '{{.Names}}' 2>/dev/null || true
}

find_host_cloudflared_pids() {
  if ! command -v pgrep >/dev/null 2>&1; then
    return 0
  fi
  local pid
  for pid in $(pgrep -x cloudflared 2>/dev/null || true); do
    if [[ -r "/proc/${pid}/cgroup" ]] \
      && grep -qE '(docker|containerd|libpod)' "/proc/${pid}/cgroup" 2>/dev/null; then
      continue
    fi
    echo "${pid}"
  done
}

can_use_docker_daemon_shutdown() {
  if [[ "${SKIP_DOCKER_APPS}" != "false" ]]; then
    return 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    return 1
  fi
  if ! systemctl is-active --quiet docker.service 2>/dev/null; then
    return 1
  fi
  if command -v docker >/dev/null 2>&1; then
    local live_restore
    live_restore="$(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null || true)"
    if [[ "${live_restore}" == "true" ]]; then
      return 1
    fi
  fi
  return 0
}

cmd_preflight() {
  local -a sys_tunnels=()
  local -a docker_tunnels=()
  local -a app_services=()
  local -a all_containers=()
  local -a other_containers=()

  mapfile -t sys_tunnels < <(find_active_systemd_tunnels)
  mapfile -t docker_tunnels < <(find_docker_tunnel_containers)
  mapfile -t app_services < <(find_active_app_services)
  mapfile -t all_containers < <(find_remaining_docker_containers)

  for c in "${all_containers[@]}"; do
    [[ -n "${c}" ]] || continue
    local is_tunnel=false
    for t in "${docker_tunnels[@]}"; do
      if [[ "${c}" == "${t}" ]]; then
        is_tunnel=true
        break
      fi
    done
    if [[ "${is_tunnel}" == "false" ]]; then
      other_containers+=("${c}")
    fi
  done

  local wake_armed="false"
  local wake_epoch="null"
  if [[ -r "${WAKEALARM_FILE}" ]]; then
    local raw_wake
    raw_wake="$(tr -d '[:space:]' < "${WAKEALARM_FILE}" 2>/dev/null || true)"
    if [[ "${raw_wake}" =~ ^[0-9]+$ ]] && [[ "${raw_wake}" -gt 0 ]]; then
      wake_armed="true"
      wake_epoch="${raw_wake}"
    fi
  fi

  local pending_active="false"
  local pending_running="false"
  local pending_mode="null"
  local pending_scheduled_at="null"

  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet "${JOB_TIMER_UNIT}" 2>/dev/null; then
      pending_active="true"
    fi
    if systemctl is-active --quiet "${JOB_SERVICE_UNIT}" 2>/dev/null; then
      pending_running="true"
    fi
  fi

  if [[ ("${pending_active}" == "true" || "${pending_running}" == "true") && -r "${STATE_FILE}" ]]; then
    while IFS='=' read -r k v; do
      case "${k}" in
        MODE)
          if [[ "${v}" == "shutdown" || "${v}" == "reboot" ]]; then
            pending_mode="\"${v}\""
          fi
          ;;
        SCHEDULED_AT)
          if [[ -n "${v}" ]]; then
            pending_scheduled_at="\"$(json_escape "${v}")\""
          fi
          ;;
      esac
    done < "${STATE_FILE}"
  fi

  printf '{"activeSystemdTunnels":'
  json_string_array "${sys_tunnels[@]}"
  printf ',"dockerTunnelContainers":'
  json_string_array "${docker_tunnels[@]}"
  printf ',"activeAppServices":'
  json_string_array "${app_services[@]}"
  printf ',"otherDockerContainers":'
  json_string_array "${other_containers[@]}"
  printf ',"rtcWakealarmArmed":%s,"rtcWakealarmEpoch":%s' "${wake_armed}" "${wake_epoch}"
  printf ',"pendingJob":{"active":%s,"running":%s,"mode":%s,"scheduledAt":%s,"delaySeconds":%d}}\n' \
    "${pending_active}" "${pending_running}" "${pending_mode}" "${pending_scheduled_at}" "${SCHEDULE_DELAY_SEC}"
}

cmd_schedule() {
  local mode="$1" # shutdown | reboot
  require_root

  if ! command -v systemd-run >/dev/null 2>&1; then
    die "systemd-run is not available on this host."
  fi

  if systemctl is-active --quiet "${JOB_SERVICE_UNIT}" 2>/dev/null; then
    die "A safe shutdown/reboot sequence is already executing."
  fi

  # Replace any existing pending timer cleanly
  systemctl stop "${JOB_TIMER_UNIT}" >/dev/null 2>&1 || true
  systemctl reset-failed "${JOB_TIMER_UNIT}" "${JOB_SERVICE_UNIT}" >/dev/null 2>&1 || true

  local target_script="${HELPER_SELF}"
  if [[ ! -x "${target_script}" ]]; then
    target_script="$(readlink -f "${BASH_SOURCE[0]}")"
  fi

  local now_iso
  now_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat > "${STATE_FILE}" <<EOF
MODE=${mode}
SCHEDULED_AT=${now_iso}
EOF
  chmod 0644 "${STATE_FILE}"

  if [[ "${mode}" == "reboot" ]]; then
    systemd-run \
      --unit="${JOB_UNIT_BASE}" \
      --description="Safe Reboot (rpi_stat)" \
      --on-active="${SCHEDULE_DELAY_SEC}s" \
      "${target_script}" --yes --reboot >/dev/null 2>&1
    logger -t rpi-safe-shutdown "Scheduled detached Safe Reboot in ${SCHEDULE_DELAY_SEC}s (${JOB_TIMER_UNIT})." || true
  else
    systemd-run \
      --unit="${JOB_UNIT_BASE}" \
      --description="Safe Shutdown (rpi_stat)" \
      --on-active="${SCHEDULE_DELAY_SEC}s" \
      "${target_script}" --yes --clear-wakealarm >/dev/null 2>&1
    logger -t rpi-safe-shutdown "Scheduled detached Safe Shutdown in ${SCHEDULE_DELAY_SEC}s (${JOB_TIMER_UNIT})." || true
  fi

  printf '{"scheduled":true,"mode":"%s","delaySeconds":%d,"unit":"%s","scheduledAt":"%s"}\n' \
    "${mode}" "${SCHEDULE_DELAY_SEC}" "${JOB_TIMER_UNIT}" "${now_iso}"
}

cmd_cancel_scheduled() {
  require_root

  if systemctl is-active --quiet "${JOB_SERVICE_UNIT}" 2>/dev/null; then
    printf '{"cancelled":false,"alreadyRunning":true,"message":"Shutdown sequence has already started and can no longer be cancelled."}\n'
    return 0
  fi

  if systemctl is-active --quiet "${JOB_TIMER_UNIT}" 2>/dev/null; then
    systemctl stop "${JOB_TIMER_UNIT}" >/dev/null 2>&1 || true
    systemctl reset-failed "${JOB_TIMER_UNIT}" "${JOB_SERVICE_UNIT}" >/dev/null 2>&1 || true
    rm -f "${STATE_FILE}"
    logger -t rpi-safe-shutdown "Cancelled pending detached shutdown/reboot timer (${JOB_TIMER_UNIT})." || true
    printf '{"cancelled":true,"alreadyRunning":false,"message":"Scheduled shutdown cancelled before execution."}\n'
    return 0
  fi

  rm -f "${STATE_FILE}"
  printf '{"cancelled":false,"alreadyRunning":false,"message":"No pending shutdown job was scheduled."}\n'
}

case "${SPECIAL_MODE}" in
  preflight)
    cmd_preflight
    exit 0
    ;;
  schedule-shutdown)
    cmd_schedule "shutdown"
    exit 0
    ;;
  schedule-reboot)
    cmd_schedule "reboot"
    exit 0
    ;;
  cancel-scheduled)
    cmd_cancel_scheduled
    exit 0
    ;;
esac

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

USE_DOCKER_DAEMON_SHUTDOWN=false
if can_use_docker_daemon_shutdown; then
  USE_DOCKER_DAEMON_SHUTDOWN=true
fi

# 1. Close external ingress first: stop host Cloudflare Tunnels
log "Step 1/4: Closing Cloudflare Tunnels..."
stop_systemd_unit_if_active "cloudflared.service"
stop_systemd_unit_if_active "rpi-stat-tunnel.service"

mapfile -t TUNNEL_CONTAINERS < <(find_docker_tunnel_containers)
if [[ "${#TUNNEL_CONTAINERS[@]}" -gt 0 ]]; then
  if [[ "${USE_DOCKER_DAEMON_SHUTDOWN}" == "true" ]]; then
    log "Deferring Docker tunnel container(s) (${TUNNEL_CONTAINERS[*]}) to docker.service shutdown so restart: unless-stopped auto-starts on next boot."
  else
    log "Stopping Docker tunnel container(s): ${TUNNEL_CONTAINERS[*]}"
    run_cmd docker stop -t 15 "${TUNNEL_CONTAINERS[@]}"
  fi
else
  log "No running Docker cloudflared containers found."
fi

# Stop any stray foreground host cloudflared processes outside systemd/Docker
mapfile -t HOST_CLOUDFLARED_PIDS < <(find_host_cloudflared_pids)
if [[ "${#HOST_CLOUDFLARED_PIDS[@]}" -gt 0 ]]; then
  log "Sending SIGTERM to remaining host cloudflared process(es): ${HOST_CLOUDFLARED_PIDS[*]}"
  run_cmd ${SUDO} kill -TERM "${HOST_CLOUDFLARED_PIDS[@]}" || true
  if [[ "${DRY_RUN}" == "false" ]]; then
    sleep 2
  fi
fi

# 2. Stop watchdog timer and rpi-stat gracefully (flushes persisted history JSON)
log "Step 2/4: Stopping rpi_stat and background watchdog..."
stop_systemd_unit_if_active "rpi-wifi-watchdog.timer"
stop_systemd_unit_if_active "rpi-wifi-watchdog.service"
stop_systemd_unit_if_active "rpi-stat.service"

# 3. Gracefully stop Docker services/containers (DBs, APIs, web apps, tunnels)
if [[ "${SKIP_DOCKER_APPS}" == "false" ]]; then
  if [[ "${USE_DOCKER_DAEMON_SHUTDOWN}" == "true" ]]; then
    mapfile -t ALL_CONTAINERS < <(find_remaining_docker_containers)
    log "Step 3/4: Gracefully stopping Docker daemon (${#ALL_CONTAINERS[@]} running container(s); preserves restart: unless-stopped for next boot)..."
    DOCKER_UNITS=()
    if systemctl is-active --quiet docker.socket 2>/dev/null; then
      DOCKER_UNITS+=("docker.socket")
    fi
    if systemctl is-active --quiet docker.service 2>/dev/null; then
      DOCKER_UNITS+=("docker.service")
    fi
    if [[ "${#DOCKER_UNITS[@]}" -gt 0 ]]; then
      log "Stopping systemd unit(s): ${DOCKER_UNITS[*]}"
      run_cmd ${SUDO} systemctl stop "${DOCKER_UNITS[@]}"
    fi
  else
    log "Step 3/4: Gracefully stopping remaining Docker containers (timeout: ${DOCKER_TIMEOUT}s)..."
    mapfile -t OTHER_CONTAINERS < <(find_remaining_docker_containers)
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
  fi
else
  log "Step 3/4: Skipping non-tunnel Docker containers (--skip-docker-apps)."
fi

# Optional: Clear RTC wakealarm on manual full poweroff so Pi stays powered off
if [[ "${CLEAR_WAKEALARM}" == "true" && "${REBOOT}" == "false" && "${STOP_ONLY}" == "false" ]]; then
  if [[ -w "${WAKEALARM_FILE}" ]]; then
    log "Clearing hardware RTC wakealarm so Raspberry Pi stays powered off..."
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "  [dry-run] echo 0 > ${WAKEALARM_FILE}"
    else
      echo 0 > "${WAKEALARM_FILE}" || true
    fi
  fi
fi

# 4. Flush filesystems and power off / reboot
log "Step 4/4: Syncing filesystems..."
run_cmd sync
run_cmd sync
if [[ "${DRY_RUN}" == "false" ]]; then
  rm -f "${STATE_FILE}" || true
fi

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
