#!/usr/bin/env bash
set -Eeuo pipefail

# Unified lifecycle manager for rpi_stat and its Cloudflare tunnel.
# Consolidates local production start, Cloudflare Quick Tunnel, systemd
# restart/health checks, graceful stop, and status into a single CLI.

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
PROD_DIR="${PROD_DIR:-/opt/rpi_stat}"
STATE_ENV_FILE="${STATE_ENV_FILE:-/var/lib/rpi_stat/.env}"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"
PORT_EXPLICIT=false
SERVICE="${SERVICE:-}"
PUBLIC_URL="${PUBLIC_URL:-}"
TIMEOUT=""

WITH_TUNNEL=false
BUILD_ONLY=false
NO_BUILD=false
STOP_EXISTING=true
USE_SYSTEMD=false
LOCAL_MODE=false

STOP_APP=true
STOP_TUNNEL=true
STOP_SYSTEMD=true
STOP_LOCAL=true
KEEP_CLOUDFLARED_SERVICE=false
INCLUDE_SYSTEMD=false
DRY_RUN=false

ACTIONS_TAKEN=0
HAD_ERRORS=false
LOG_PID=""
SERVER_PID=""
TUNNEL_PID=""

usage() {
  local self
  self="$(basename "$0")"
  cat <<EOF
Usage: ./${self} <command> [options]

Unified control script for the rpi_stat application and Cloudflare tunnel.

Commands:
  start      Clean-build and start rpi_stat locally (or start systemd with --systemd)
  stop       Gracefully stop rpi_stat and/or Cloudflare tunnel (systemd + local)
  restart    Restart systemd service with live log watch and endpoint health checks
             (or rebuild & restart locally with --local)
  status     Show systemd services (active + boot state), port listeners, local processes,
             quick tunnels, and HTTP health
  enable     Enable rpi_stat and Cloudflare tunnel systemd service(s) to start on boot
  disable    Disable rpi_stat and/or Cloudflare tunnel systemd service(s) from starting on boot
  build      Clean caches and create a fresh production build without starting the server

Common Options:
  -H, --host <host>             Target host/IP (default: ${HOST}; use 0.0.0.0 for LAN access)
  -p, --port <port>             Target port (default: ${PORT})
      --service <name>          systemd service name (auto-detects rpi-stat vs rpi-stat-tunnel)
      --public-url <url>        Optional public HTTPS URL for health checks
      --timeout <seconds>       Timeout in seconds (stop default: 10, restart default: 180)
      --dry-run                 Preview planned actions without changing anything
  -h, --help                    Show this help message

Start / Restart Options:
  -t, --tunnel                  With 'start': also launch a Cloudflare Quick Tunnel (or cloudflared.service with --systemd)
                                With 'restart': also restart cloudflared.service alongside rpi-stat
      --build-only              Clean caches and build without starting the server
      --no-build                Start using existing .next/BUILD_ID without cleaning/rebuilding
      --no-stop                 Do not stop existing workspace Next.js processes before starting
      --systemd                 With 'start': start systemd service(s) instead of running locally
      --local                   With 'restart': rebuild and run locally instead of restarting systemd

Stop Options:
      --app-only                Stop only rpi_stat app; keep Cloudflare tunnel running
      --tunnel-only             Stop only Cloudflare tunnel; keep rpi_stat app running
      --keep-cloudflared-service
                                Keep system-wide cloudflared.service running (still stops local quick tunnels)
      --local-only              Only stop manually started local processes (skip systemd)
      --systemd-only            Only stop systemd services (skip local process scan)
      --include-systemd         Also stop systemd services when targeting a custom port

Examples:
  ./${self} start                              # Clean build & start on 127.0.0.1:3000
  ./${self} start --host 0.0.0.0               # Clean build & bind for LAN access
  ./${self} start --tunnel                     # Clean build & start with Cloudflare Quick Tunnel
  ./${self} start --tunnel --port 3001         # Run app + quick tunnel on port 3001
  ./${self} stop                               # Stop rpi_stat + tunnel (systemd & local)
  ./${self} stop --keep-cloudflared-service    # Stop app, keep named cloudflared.service up
  ./${self} stop --port 3001 --dry-run         # Preview stopping local processes on port 3001
  ./${self} restart                            # Restart active systemd service + health check
  ./${self} status                             # Inspect service, boot, process, tunnel, and HTTP state
  ./${self} enable                             # Enable app + tunnel systemd services on boot
  ./${self} disable                            # Disable app + tunnel systemd services on boot
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

info() {
  echo "==> $*"
}

warn() {
  echo "Warning: $*" >&2
}

load_nvm() {
  export NVM_DIR="${HOME}/.nvm"
  if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
    # shellcheck disable=SC1091
    . "${NVM_DIR}/nvm.sh"
  fi
}

validate_port() {
  local port="$1"
  if [[ ! "$port" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
    die "Invalid port '${port}'. Expected an integer between 1 and 65535."
  fi
}

validate_timeout() {
  local value="$1"
  if [[ ! "$value" =~ ^[1-9][0-9]*$ ]]; then
    die "Invalid timeout '${value}'. Expected a positive integer."
  fi
}

resolve_probe_host() {
  local host="$1"
  if [[ "$host" == "0.0.0.0" || "$host" == "::" || "$host" == "*" ]]; then
    printf '127.0.0.1'
  else
    printf '%s' "$host"
  fi
}

read_public_url_from_env() {
  local env_file="$1"
  if [[ -z "$PUBLIC_URL" && -r "$env_file" ]]; then
    PUBLIC_URL="$(grep -E '^PUBLIC_URL=' "$env_file" | tail -n 1 | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" | tr -d '\r' || true)"
  fi
}

resolve_public_url() {
  read_public_url_from_env "$STATE_ENV_FILE"
  read_public_url_from_env "${SCRIPT_DIR}/.env"
}

# Collect our own PID and all ancestors so we never signal ourselves or our caller.
declare -A IGNORE_PIDS=()
collect_ancestor_pids() {
  local cur="$$"
  while [[ -n "$cur" && "$cur" =~ ^[0-9]+$ && "$cur" -gt 1 && -z "${IGNORE_PIDS[$cur]:-}" ]]; do
    IGNORE_PIDS["$cur"]=1
    if [[ -r "/proc/${cur}/stat" ]]; then
      local stat_line after_comm _state ppid _rest
      stat_line="$(cat "/proc/${cur}/stat" 2>/dev/null || true)"
      after_comm="${stat_line##*) }"
      read -r _state ppid _rest <<< "$after_comm" || true
      cur="${ppid:-}"
    else
      break
    fi
  done
}
collect_ancestor_pids

systemd_available() {
  command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]
}

run_systemctl() {
  if [[ "$(id -u)" -eq 0 ]]; then
    systemctl "$@"
  else
    sudo systemctl "$@"
  fi
}

service_is_running() {
  local svc="$1"
  local state
  state="$(systemctl is-active "$svc" 2>/dev/null || true)"
  [[ "$state" == "active" || "$state" == "activating" || "$state" == "reloading" ]]
}

service_exists() {
  local svc="$1"
  local load_state
  load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null || true)"
  [[ -n "$load_state" && "$load_state" != "not-found" ]]
}

detect_default_service() {
  if [[ -n "$SERVICE" ]]; then
    printf '%s' "${SERVICE%.service}"
    return 0
  fi

  if systemd_available; then
    if service_is_running "rpi-stat.service"; then
      printf 'rpi-stat'
      return 0
    fi
    if service_is_running "rpi-stat-tunnel.service"; then
      printf 'rpi-stat-tunnel'
      return 0
    fi
    if [[ -L "${PROD_DIR}/current" ]] || service_exists "rpi-stat.service"; then
      printf 'rpi-stat'
      return 0
    fi
    if service_exists "rpi-stat-tunnel.service"; then
      printf 'rpi-stat-tunnel'
      return 0
    fi
  fi

  if [[ -L "${PROD_DIR}/current" ]]; then
    printf 'rpi-stat'
  else
    printf 'rpi-stat-tunnel'
  fi
}

get_proc_cmdline() {
  local pid="$1"
  tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null | sed 's/[[:space:]]*$//' || true
}

get_proc_cwd() {
  local pid="$1"
  readlink -f "/proc/${pid}/cwd" 2>/dev/null || true
}

is_project_cwd() {
  local cwd="$1"
  local include_prod="${2:-true}"
  [[ -n "$cwd" ]] || return 1
  if [[ "$cwd" == "$SCRIPT_DIR" || "$cwd" == "${SCRIPT_DIR}/"* ]]; then
    return 0
  fi
  if [[ "$include_prod" == true && -n "$PROD_DIR" && ( "$cwd" == "$PROD_DIR" || "$cwd" == "${PROD_DIR}/"* ) ]]; then
    return 0
  fi
  return 1
}

is_port_in_use() {
  local host="$1"
  local port="$2"
  local probe_host
  probe_host="$(resolve_probe_host "$host")"

  if (: >"/dev/tcp/${probe_host}/${port}") 2>/dev/null; then
    return 0
  fi

  if [[ "$host" == "0.0.0.0" || "$host" == "::" || "$host" == "*" || "$host" == "localhost" ]]; then
    if (: >"/dev/tcp/::1/${port}") 2>/dev/null; then
      return 0
    fi
  fi

  if command -v ss >/dev/null 2>&1; then
    if ss -H -ltn "sport = :${port}" 2>/dev/null | grep -q .; then
      return 0
    fi
  fi

  return 1
}

get_port_listener_pids() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -H -tlnp "sport = :${port}" 2>/dev/null \
      | grep -oE 'pid=[0-9]+' \
      | cut -d= -f2 \
      | sort -u || true
  fi
}

stop_pid_gracefully() {
  local pid="$1"
  local label="$2"
  local wait_secs="${3:-10}"

  if [[ -n "${IGNORE_PIDS[$pid]:-}" ]]; then
    return 0
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi

  ACTIONS_TAKEN=$((ACTIONS_TAKEN + 1))
  if [[ "$DRY_RUN" == true ]]; then
    echo "  [dry-run] Would stop PID ${pid} (${label})"
    return 0
  fi

  echo "  Stopping PID ${pid} (${label})..."
  if ! kill -TERM "$pid" 2>/dev/null; then
    warn "Could not signal PID ${pid} (${label}). Try running with sudo."
    HAD_ERRORS=true
    return 0
  fi

  local checks=$(( wait_secs * 5 ))
  local i
  for (( i = 0; i < checks; i++ )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "  Stopped PID ${pid}."
      return 0
    fi
    sleep 0.2
  done

  if kill -0 "$pid" 2>/dev/null; then
    warn "PID ${pid} did not exit within ${wait_secs}s after SIGTERM; sending SIGKILL..."
    if ! kill -KILL "$pid" 2>/dev/null; then
      warn "Failed to SIGKILL PID ${pid}. Try running with sudo."
      HAD_ERRORS=true
      return 0
    fi
    sleep 0.2
    if kill -0 "$pid" 2>/dev/null; then
      warn "PID ${pid} is still running after SIGKILL."
      HAD_ERRORS=true
    else
      echo "  Force-stopped PID ${pid}."
    fi
  fi
}

cmdline_matches_port_arg() {
  local cmdline="$1"
  local port="$2"
  [[ "$cmdline" =~ (^|[[:space:]])(--port|-p)(=|[[:space:]]+)${port}([[:space:]]|$) ]] && return 0
  [[ "$cmdline" =~ run_with_tunel\.sh[[:space:]]+${port}([[:space:]]|$) ]] && return 0
  return 1
}

cmdline_has_any_port_arg() {
  local cmdline="$1"
  [[ "$cmdline" =~ (^|[[:space:]])(--port|-p)(=|[[:space:]]+)[0-9]+([[:space:]]|$) ]] && return 0
  [[ "$cmdline" =~ run_with_tunel\.sh[[:space:]]+[0-9]+([[:space:]]|$) ]] && return 0
  return 1
}

is_matching_quick_tunnel() {
  local cmdline="$1"
  local port="$2"
  local escaped_host pattern
  escaped_host="$(printf '%s' "$HOST" | sed 's/[.[\\*^$+?{}|()]/\\&/g')"

  [[ "$cmdline" == *cloudflared* && "$cmdline" == *tunnel* && "$cmdline" == *--url* ]] || return 1

  pattern="--url(=|[[:space:]]+)https?://(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|\[::\]|::1|::|${escaped_host}):${port}(/|[[:space:]]|$)"
  if [[ "$cmdline" =~ $pattern ]]; then
    return 0
  fi
  return 1
}

has_running_quick_tunnel() {
  local proc_dir pid cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ -n "${IGNORE_PIDS[$pid]:-}" ]] && continue
    [[ -r "${proc_dir}/cmdline" ]] || continue
    cmdline="$(get_proc_cmdline "$pid")"
    if [[ -n "$cmdline" ]] && is_matching_quick_tunnel "$cmdline" "$PORT"; then
      return 0
    fi
  done
  return 1
}

ensure_port_available() {
  if ! is_port_in_use "$HOST" "$PORT"; then
    return 0
  fi

  echo "Error: Address ${HOST}:${PORT} is already in use. Aborting before cleaning or building." >&2

  if command -v ss >/dev/null 2>&1; then
    local listeners
    listeners="$(ss -H -tlnp "sport = :${PORT}" 2>/dev/null || true)"
    if [[ -n "$listeners" ]]; then
      echo "Active listener(s) on port ${PORT}:" >&2
      sed 's/^/  /' <<< "$listeners" >&2
    fi
  fi

  local active_service=""
  if systemd_available; then
    if service_is_running "rpi-stat.service"; then
      active_service="rpi-stat.service"
    elif service_is_running "rpi-stat-tunnel.service"; then
      active_service="rpi-stat-tunnel.service"
    fi
  fi

  local self
  self="$(basename "$0")"
  if [[ -n "$active_service" ]]; then
    echo "Hint: systemd service '${active_service}' is currently active." >&2
    echo "  - Deploy updates to production : ./scripts/deploy-prod.sh" >&2
    echo "  - Restart production service   : ./${self} restart" >&2
    echo "  - Stop production service      : ./${self} stop" >&2
    echo "  - Local dev on port 3001       : npm run dev:isolated" >&2
    echo "  - Run on a different port      : ./${self} start --port 3001" >&2
  else
    echo "Hint: Stop the process using port ${PORT} (./${self} stop --port ${PORT}), or choose another port (e.g., --port 3001)." >&2
  fi

  exit 1
}

build_production() {
  cd "$SCRIPT_DIR"
  load_nvm

  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] Clean .next, .turbo, node_modules/.cache, tsconfig.tsbuildinfo"
    echo "[dry-run] NODE_ENV=production CI=1 npm run build </dev/null"
    return 0
  fi

  info "Cleaning build and cache artifacts..."
  rm -rf \
    "${SCRIPT_DIR}/.next" \
    "${SCRIPT_DIR}/.turbo" \
    "${SCRIPT_DIR}/node_modules/.cache"
  rm -f "${SCRIPT_DIR}/tsconfig.tsbuildinfo"

  # Avoid leaking APP_DIR from parent shells/services into child action scripts
  unset APP_DIR
  export NODE_ENV=production

  info "Running clean production build..."
  # Run non-interactively so Next.js cannot pause on interactive prompts
  CI=1 npm run build </dev/null

  if [[ ! -f "${SCRIPT_DIR}/.next/BUILD_ID" ]]; then
    die "Production build did not generate .next/BUILD_ID. Aborting."
  fi
}

check_http_endpoints() {
  local probe_host res
  probe_host="$(resolve_probe_host "$HOST")"
  resolve_public_url

  if ! command -v curl >/dev/null 2>&1; then
    echo "  curl not installed; skipping HTTP checks."
    return 0
  fi

  printf "  Local  (http://%s:%s/): " "$probe_host" "$PORT"
  if res="$(curl -s -o /dev/null -w "HTTP %{http_code} (%{time_total}s)" --max-time 5 "http://${probe_host}:${PORT}/" 2>/dev/null)"; then
    echo "$res"
  else
    echo "unreachable"
  fi

  if [[ -n "$PUBLIC_URL" ]]; then
    printf "  Public (%s): " "$PUBLIC_URL"
    if res="$(curl -s -o /dev/null -w "HTTP %{http_code} (%{time_total}s)" --max-time 10 "$PUBLIC_URL" 2>/dev/null)"; then
      echo "$res"
    else
      echo "unreachable"
    fi
  fi
}

stop_child_pid() {
  local pid="$1"
  if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
}

cleanup_tunnel_run() {
  trap - SIGINT SIGTERM EXIT
  echo ""
  echo "Stopping rpi_stat and Cloudflare tunnel..."
  stop_child_pid "${TUNNEL_PID:-}"
  stop_child_pid "${SERVER_PID:-}"
}

on_tunnel_signal() {
  cleanup_tunnel_run
  exit 0
}

cmd_build() {
  build_production
  info "Production build completed."
}

cmd_start() {
  if [[ "$USE_SYSTEMD" == true ]]; then
    systemd_available || die "systemd is not active in this environment."
    local svc
    svc="$(detect_default_service)"
    if [[ "$DRY_RUN" == true ]]; then
      echo "[dry-run] sudo systemctl start ${svc}"
      if [[ "$WITH_TUNNEL" == true && "$svc" != "rpi-stat-tunnel" ]]; then
        echo "[dry-run] sudo systemctl start cloudflared"
      fi
      return 0
    fi
    info "Starting systemd service '${svc}'..."
    run_systemctl start "$svc"
    if [[ "$WITH_TUNNEL" == true && "$svc" != "rpi-stat-tunnel" ]] && service_exists "cloudflared.service"; then
      info "Starting systemd service 'cloudflared'..."
      run_systemctl start "cloudflared"
    fi
    systemctl status "$svc" --no-pager -n 10 || true
    check_http_endpoints
    return 0
  fi

  cd "$SCRIPT_DIR"
  load_nvm

  if [[ "$WITH_TUNNEL" == true ]] && ! command -v cloudflared >/dev/null 2>&1; then
    die "cloudflared is not installed or not in PATH."
  fi

  if [[ "$STOP_EXISTING" == true && "$DRY_RUN" == false ]]; then
    local before_actions="$ACTIONS_TAKEN"
    stop_next_processes 5 false
    if (( ACTIONS_TAKEN > before_actions )); then
      echo "Existing workspace Next.js process(es) stopped."
    fi
  fi

  if [[ "$BUILD_ONLY" != true ]]; then
    ensure_port_available
  fi

  if [[ "$NO_BUILD" == true ]]; then
    [[ -f "${SCRIPT_DIR}/.next/BUILD_ID" ]] || die "Missing .next/BUILD_ID; run without --no-build first."
    info "Using existing production build (--no-build)."
  else
    build_production
  fi

  if [[ "$BUILD_ONLY" == true ]]; then
    info "Production build completed (--build-only specified)."
    return 0
  fi

  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] Start Next.js production server on http://${HOST}:${PORT}"
    if [[ "$WITH_TUNNEL" == true ]]; then
      echo "[dry-run] Start cloudflared tunnel --url http://$(resolve_probe_host "$HOST"):${PORT}"
    fi
    return 0
  fi

  unset APP_DIR
  export NODE_ENV=production

  if [[ "$WITH_TUNNEL" != true ]]; then
    info "Starting rpi_stat production server on http://${HOST}:${PORT} ..."
    exec npx next start -H "$HOST" -p "$PORT"
  fi

  local tunnel_host
  tunnel_host="$(resolve_probe_host "$HOST")"

  trap on_tunnel_signal SIGINT SIGTERM
  trap cleanup_tunnel_run EXIT

  echo "=========================================================="
  echo " 1. Starting rpi_stat production server on ${HOST}:${PORT}"
  echo "=========================================================="
  npx next start -H "$HOST" -p "$PORT" &
  SERVER_PID=$!

  echo "Waiting for rpi_stat to listen on ${tunnel_host}:${PORT}..."
  while true; do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      wait "$SERVER_PID" || true
      die "Next.js server exited before becoming ready."
    fi
    if (: >"/dev/tcp/${tunnel_host}/${PORT}") 2>/dev/null; then
      echo "rpi_stat is ready on ${tunnel_host}:${PORT}."
      break
    fi
    sleep 1
  done

  echo ""
  echo "=========================================================="
  echo " 2. Starting Cloudflare Quick Tunnel for http://${tunnel_host}:${PORT}"
  echo "=========================================================="
  cloudflared tunnel --url "http://${tunnel_host}:${PORT}" &
  TUNNEL_PID=$!

  # Monitor both processes; if either exits unexpectedly, exit non-zero so systemd detects failure.
  local exit_code=0
  wait -n "$SERVER_PID" "$TUNNEL_PID" || exit_code=$?

  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Error: rpi_stat server (PID ${SERVER_PID}) exited unexpectedly (status ${exit_code})." >&2
  elif ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    echo "Error: cloudflared tunnel (PID ${TUNNEL_PID}) exited unexpectedly (status ${exit_code})." >&2
  fi

  if (( exit_code == 0 )); then
    exit 1
  fi
  exit "$exit_code"
}

stop_systemd_service() {
  local svc="$1"
  if ! service_is_running "$svc"; then
    return 0
  fi

  ACTIONS_TAKEN=$((ACTIONS_TAKEN + 1))
  if [[ "$DRY_RUN" == true ]]; then
    echo "  [dry-run] Would stop systemd service: ${svc}"
    return 0
  fi

  echo "  Stopping systemd service: ${svc}..."
  if ! run_systemctl stop "$svc"; then
    warn "Failed to stop systemd service '${svc}'."
    HAD_ERRORS=true
    return 0
  fi

  if service_is_running "$svc"; then
    warn "Systemd service '${svc}' is still active after stop request."
    HAD_ERRORS=true
  else
    echo "  Stopped: ${svc}"
  fi
}

stop_systemd_services() {
  if ! systemd_available; then
    echo "  systemd not active in this environment; skipping systemd services."
    return 0
  fi

  if [[ "$STOP_APP" == true && "$STOP_TUNNEL" == true ]]; then
    stop_systemd_service "rpi-stat-tunnel.service"
    stop_systemd_service "rpi-stat.service"
    if [[ "$KEEP_CLOUDFLARED_SERVICE" == false ]]; then
      stop_systemd_service "cloudflared.service"
    elif service_is_running "cloudflared.service"; then
      echo "  Keeping cloudflared.service running (--keep-cloudflared-service)."
    fi
  elif [[ "$STOP_APP" == true && "$STOP_TUNNEL" == false ]]; then
    stop_systemd_service "rpi-stat.service"
    if service_is_running "rpi-stat-tunnel.service"; then
      warn "rpi-stat-tunnel.service bundles both rpi_stat and a quick tunnel; stopping it."
      stop_systemd_service "rpi-stat-tunnel.service"
    fi
  elif [[ "$STOP_APP" == false && "$STOP_TUNNEL" == true ]]; then
    if [[ "$KEEP_CLOUDFLARED_SERVICE" == false ]]; then
      stop_systemd_service "cloudflared.service"
    else
      echo "  Keeping cloudflared.service running (--keep-cloudflared-service)."
    fi
    if service_is_running "rpi-stat-tunnel.service"; then
      warn "rpi-stat-tunnel.service bundles both rpi_stat and a quick tunnel; leaving it active because --tunnel-only was set."
    fi
  fi
}

stop_wrapper_scripts() {
  local wait_secs="$1"
  local proc_dir pid cwd cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ -n "${IGNORE_PIDS[$pid]:-}" ]] && continue
    [[ -r "${proc_dir}/cmdline" ]] || continue

    cmdline="$(get_proc_cmdline "$pid")"
    [[ -n "$cmdline" ]] || continue

    local matched_wrapper=""
    if [[ "$STOP_APP" == true ]]; then
      if [[ "$cmdline" == *"rpi-stat.sh"* && ( "$cmdline" == *" start"* || "$cmdline" == *" restart"* ) ]]; then
        matched_wrapper="rpi-stat.sh"
      elif [[ "$cmdline" == *"run_with_tunel.sh"* ]]; then
        matched_wrapper="run_with_tunel.sh"
      elif [[ "$cmdline" == *"start-prod.sh"* || "$cmdline" == *"scripts/start-service.sh"* ]]; then
        matched_wrapper="start-prod/start-service"
      fi
    fi

    [[ -n "$matched_wrapper" ]] || continue

    cwd="$(get_proc_cwd "$pid")"
    if ! is_project_cwd "$cwd" true && [[ "$cmdline" != *"$SCRIPT_DIR"* && "$cmdline" != *"$PROD_DIR"* ]]; then
      continue
    fi

    if [[ "$PORT_EXPLICIT" == true ]]; then
      if [[ "$PORT" == "3000" ]]; then
        if cmdline_has_any_port_arg "$cmdline" && ! cmdline_matches_port_arg "$cmdline" "$PORT"; then
          continue
        fi
      elif ! cmdline_matches_port_arg "$cmdline" "$PORT"; then
        continue
      fi
    fi

    stop_pid_gracefully "$pid" "${matched_wrapper}: ${cmdline}" "$wait_secs"
  done
}

stop_quick_tunnels() {
  local wait_secs="$1"
  local proc_dir pid cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ -n "${IGNORE_PIDS[$pid]:-}" ]] && continue
    [[ -r "${proc_dir}/cmdline" ]] || continue

    cmdline="$(get_proc_cmdline "$pid")"
    [[ -n "$cmdline" ]] || continue

    if is_matching_quick_tunnel "$cmdline" "$PORT"; then
      stop_pid_gracefully "$pid" "cloudflared quick tunnel: ${cmdline}" "$wait_secs"
    fi
  done
}

stop_next_processes() {
  local wait_secs="$1"
  local include_prod="${2:-true}"
  local -A seen_pids=()
  local -A port_pids=()
  local p
  while IFS= read -r p; do
    [[ -n "$p" ]] && port_pids["$p"]=1
  done < <(get_port_listener_pids "$PORT")

  local lock_files=("${SCRIPT_DIR}/.next/dev/lock")
  if [[ "$include_prod" == true ]]; then
    lock_files+=("${SCRIPT_DIR}/.next-dev/dev/lock")
  fi

  local lock_file
  for lock_file in "${lock_files[@]}"; do
    if [[ -f "$lock_file" ]]; then
      local lock_pid
      lock_pid="$(sed -n 's/.*"pid":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$lock_file" | head -n 1 || true)"
      if [[ -n "$lock_pid" && -z "${IGNORE_PIDS[$lock_pid]:-}" && -r "/proc/${lock_pid}/cmdline" ]]; then
        local lock_cmd
        lock_cmd="$(get_proc_cmdline "$lock_pid")"
        if [[ "$lock_cmd" == *next* ]]; then
          if [[ "$include_prod" == false || "$PORT_EXPLICIT" == false ]] || [[ -n "${port_pids[$lock_pid]:-}" ]] || cmdline_matches_port_arg "$lock_cmd" "$PORT"; then
            seen_pids["$lock_pid"]=1
            stop_pid_gracefully "$lock_pid" "Next.js dev lock: ${lock_cmd}" "$wait_secs"
          fi
        fi
      fi
    fi
  done

  local proc_dir pid cwd cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ -n "${IGNORE_PIDS[$pid]:-}" || -n "${seen_pids[$pid]:-}" ]] && continue
    [[ -r "${proc_dir}/cmdline" ]] || continue

    cwd="$(get_proc_cwd "$pid")"
    if [[ "$include_prod" == true ]]; then
      is_project_cwd "$cwd" true || continue
    else
      [[ "$cwd" == "$SCRIPT_DIR" ]] || continue
    fi

    cmdline="$(get_proc_cmdline "$pid")"
    if [[ "$cmdline" != *"next-server"* && "$cmdline" != *"next dev"* && "$cmdline" != *"next start"* && "$cmdline" != *"next/dist/bin/next"* ]]; then
      continue
    fi

    if [[ "$include_prod" == true && "$PORT_EXPLICIT" == true ]]; then
      if [[ -z "${port_pids[$pid]:-}" ]] && ! cmdline_matches_port_arg "$cmdline" "$PORT"; then
        if [[ "$PORT" != "3000" ]] || cmdline_has_any_port_arg "$cmdline"; then
          continue
        fi
      fi
    fi

    seen_pids["$pid"]=1
    stop_pid_gracefully "$pid" "Next.js: ${cmdline}" "$wait_secs"
  done
}

cmd_stop() {
  local wait_secs="${TIMEOUT:-10}"
  validate_timeout "$wait_secs"

  if [[ "$PORT_EXPLICIT" == true && "$PORT" != "3000" && "$INCLUDE_SYSTEMD" == false && "$STOP_SYSTEMD" == true ]]; then
    STOP_SYSTEMD=false
    info "Custom port ${PORT} specified; skipping systemd services (pass --include-systemd to include them)."
  fi

  echo "=========================================================="
  echo " Stopping rpi_stat app and Cloudflare tunnel"
  echo " Target: ${HOST}:${PORT} | app=${STOP_APP} | tunnel=${STOP_TUNNEL} | dry_run=${DRY_RUN}"
  echo "=========================================================="

  if [[ "$STOP_SYSTEMD" == true ]]; then
    info "1. Checking systemd services..."
    stop_systemd_services
  else
    info "1. Skipping systemd services."
  fi

  if [[ "$STOP_LOCAL" == true ]]; then
    info "2. Checking local wrapper scripts and processes..."
    stop_wrapper_scripts "$wait_secs"
    if [[ "$STOP_TUNNEL" == true ]]; then
      stop_quick_tunnels "$wait_secs"
    fi
    if [[ "$STOP_APP" == true ]]; then
      stop_next_processes "$wait_secs"
    fi
  else
    info "2. Skipping local process scan."
  fi

  echo ""
  echo "=========================================================="
  echo " Verification & Summary"
  echo "=========================================================="

  if systemd_available; then
    local svc state
    for svc in rpi-stat.service rpi-stat-tunnel.service cloudflared.service; do
      state="$(systemctl is-active "$svc" 2>/dev/null || true)"
      printf "  %-26s : %s\n" "$svc" "${state:-inactive}"
    done
  fi

  if [[ "$DRY_RUN" == true ]]; then
    if (( ACTIONS_TAKEN == 0 )); then
      echo "Dry run complete: no matching rpi_stat services or tunnel processes are running."
    else
      echo "Dry run complete: ${ACTIONS_TAKEN} target(s) would be stopped."
    fi
    return 0
  fi

  if [[ "$STOP_APP" == true ]]; then
    if is_port_in_use "$HOST" "$PORT"; then
      warn "Port ${PORT} on ${HOST} is still in use!"
      if command -v ss >/dev/null 2>&1; then
        local listeners
        listeners="$(ss -H -tlnp "sport = :${PORT}" 2>/dev/null || true)"
        if [[ -n "$listeners" ]]; then
          echo "  Active listener(s) on port ${PORT}:" >&2
          sed 's/^/    /' <<< "$listeners" >&2
        fi
      fi
      HAD_ERRORS=true
    else
      echo "  Port ${HOST}:${PORT}         : closed (free)"
    fi
  fi

  if [[ "$STOP_TUNNEL" == true && "$STOP_LOCAL" == true ]]; then
    if has_running_quick_tunnel; then
      warn "A cloudflared quick tunnel for port ${PORT} is still running!"
      HAD_ERRORS=true
    else
      echo "  Quick tunnel (port ${PORT})   : stopped"
    fi
  fi

  if [[ "$HAD_ERRORS" == true ]]; then
    echo ""
    echo "Finished with warnings/errors. Check messages above." >&2
    exit 1
  fi

  echo ""
  if (( ACTIONS_TAKEN == 0 )); then
    echo "Nothing to stop: rpi_stat and tunnel were already stopped."
  else
    echo "Successfully stopped ${ACTIONS_TAKEN} target(s)."
  fi
}

cleanup_restart_log() {
  if [[ -n "${LOG_PID:-}" ]] && kill -0 "$LOG_PID" 2>/dev/null; then
    kill "$LOG_PID" 2>/dev/null || true
    wait "$LOG_PID" 2>/dev/null || true
  fi
  LOG_PID=""
}

cmd_restart() {
  if [[ "$LOCAL_MODE" == true ]]; then
    cmd_start
    return 0
  fi

  local wait_secs="${TIMEOUT:-180}"
  validate_timeout "$wait_secs"
  systemd_available || die "systemd is not active in this environment (use 'restart --local' for local mode)."

  local svc probe_host
  svc="$(detect_default_service)"
  probe_host="$(resolve_probe_host "$HOST")"
  resolve_public_url

  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] sudo systemctl restart ${svc}"
    if [[ "$WITH_TUNNEL" == true && "$svc" != "rpi-stat-tunnel" ]]; then
      echo "[dry-run] sudo systemctl restart cloudflared"
    fi
    echo "[dry-run] Watch logs until ${probe_host}:${PORT} listens (timeout: ${wait_secs}s)"
    echo "[dry-run] Check http://${probe_host}:${PORT}/${PUBLIC_URL:+ and ${PUBLIC_URL}}"
    return 0
  fi

  trap cleanup_restart_log EXIT INT TERM

  echo "=========================================================="
  echo " 1. Current status of ${svc}"
  echo "=========================================================="
  systemctl status "$svc" --no-pager || true

  echo ""
  echo "=========================================================="
  echo " 2. Restarting ${svc}"
  echo "=========================================================="
  local start_ts
  start_ts="$(date '+%Y-%m-%d %H:%M:%S')"
  run_systemctl restart "$svc"

  if [[ "$WITH_TUNNEL" == true && "$svc" != "rpi-stat-tunnel" ]] && service_exists "cloudflared.service"; then
    info "Restarting cloudflared.service..."
    run_systemctl restart "cloudflared"
  fi

  echo ""
  echo "=========================================================="
  echo " 3. Watching startup logs until ${probe_host}:${PORT} is ready (timeout: ${wait_secs}s)"
  echo "=========================================================="
  journalctl -u "$svc" --since "$start_ts" -f --no-pager &
  LOG_PID=$!

  local elapsed=0
  local ready=false
  while (( elapsed < wait_secs )); do
    if ! systemctl is-active --quiet "$svc"; then
      cleanup_restart_log
      echo ""
      echo "Error: ${svc} failed during startup." >&2
      systemctl status "$svc" --no-pager || true
      exit 1
    fi

    if (: >"/dev/tcp/${probe_host}/${PORT}") 2>/dev/null; then
      ready=true
      sleep 2
      break
    fi

    sleep 2
    elapsed=$((elapsed + 2))
  done

  cleanup_restart_log

  if [[ "$ready" != true ]]; then
    echo ""
    echo "Error: Timed out after ${wait_secs}s waiting for ${probe_host}:${PORT}." >&2
    systemctl status "$svc" --no-pager || true
    exit 1
  fi

  echo ""
  echo "=========================================================="
  echo " 4. Post-restart status"
  echo "=========================================================="
  systemctl status "$svc" --no-pager

  if service_exists "cloudflared.service"; then
    echo ""
    echo "--- cloudflared.service ---"
    systemctl status cloudflared --no-pager -n 5 || true
  fi

  echo ""
  echo "=========================================================="
  echo " 5. Endpoint health checks"
  echo "=========================================================="
  check_http_endpoints
}

cmd_status() {
  echo "=========================================================="
  echo " rpi_stat Status (target: ${HOST}:${PORT})"
  echo "=========================================================="

  if systemd_available; then
    echo "Systemd services:"
    local svc state boot_state
    for svc in rpi-stat.service rpi-stat-tunnel.service cloudflared.service; do
      state="$(systemctl is-active "$svc" 2>/dev/null || true)"
      boot_state="$(systemctl is-enabled "$svc" 2>/dev/null || true)"
      printf "  %-26s : %-10s (boot: %s)\n" "$svc" "${state:-inactive}" "${boot_state:-not-found}"
    done
    echo ""
  fi

  echo "Port & local processes:"
  if is_port_in_use "$HOST" "$PORT"; then
    echo "  Port ${HOST}:${PORT}         : listening"
  else
    echo "  Port ${HOST}:${PORT}         : closed"
  fi

  local found_proc=false proc_dir pid cwd cmdline
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir##*/}"
    [[ -n "${IGNORE_PIDS[$pid]:-}" ]] && continue
    [[ -r "${proc_dir}/cmdline" ]] || continue
    cmdline="$(get_proc_cmdline "$pid")"
    [[ -n "$cmdline" ]] || continue

    if is_matching_quick_tunnel "$cmdline" "$PORT"; then
      echo "  Quick tunnel PID ${pid}     : ${cmdline}"
      found_proc=true
      continue
    fi

    cwd="$(get_proc_cwd "$pid")"
    if is_project_cwd "$cwd" true && [[ "$cmdline" == *"next-server"* || "$cmdline" == *"next dev"* || "$cmdline" == *"next start"* || "$cmdline" == *"next/dist/bin/next"* ]]; then
      echo "  Next.js PID ${pid}          : ${cmdline} (cwd: ${cwd})"
      found_proc=true
    fi
  done
  if [[ "$found_proc" == false ]]; then
    echo "  Local Next.js / tunnels    : none detected"
  fi

  echo ""
  echo "Endpoint health checks:"
  check_http_endpoints
}

cmd_boot_toggle() {
  local action="$1" # enable or disable
  systemd_available || die "systemd is not active in this environment."

  local svc
  svc="$(detect_default_service)"
  local units=()

  if [[ "$STOP_APP" == true ]]; then
    if service_exists "${svc}.service"; then
      units+=("${svc}.service")
    else
      warn "Systemd unit '${svc}.service' is not installed."
    fi
  fi

  if [[ "$STOP_TUNNEL" == true && "$svc" != "rpi-stat-tunnel" ]]; then
    if service_exists "cloudflared.service"; then
      units+=("cloudflared.service")
    elif [[ "$action" == "enable" ]]; then
      warn "Systemd unit 'cloudflared.service' is not installed."
    fi
  fi

  if [[ "${#units[@]}" -eq 0 ]]; then
    die "No matching systemd units found to ${action}."
  fi

  if [[ "$action" == "enable" && "$svc" == "rpi-stat-tunnel" ]]; then
    if [[ "$(systemctl is-enabled rpi-stat.service 2>/dev/null || true)" == "enabled" ]]; then
      warn "rpi-stat.service is also enabled and binds port 3000; disable it first to avoid port conflicts on boot."
    fi
  fi

  local action_verb="Enabling"
  [[ "$action" == "disable" ]] && action_verb="Disabling"

  local unit
  for unit in "${units[@]}"; do
    if [[ "$DRY_RUN" == true ]]; then
      echo "[dry-run] sudo systemctl ${action} ${unit}"
    else
      info "${action_verb} ${unit} on boot..."
      run_systemctl "$action" "$unit"
    fi
  done

  if [[ "$DRY_RUN" == false ]]; then
    echo ""
    echo "Current boot state:"
    for unit in rpi-stat.service rpi-stat-tunnel.service cloudflared.service; do
      local state boot_state
      state="$(systemctl is-active "$unit" 2>/dev/null || true)"
      boot_state="$(systemctl is-enabled "$unit" 2>/dev/null || true)"
      printf "  %-26s : %-10s (boot: %s)\n" "$unit" "${state:-inactive}" "${boot_state:-not-found}"
    done
  fi
}

# --- CLI Argument Parsing ---
if [[ $# -eq 0 ]]; then
  usage
  exit 0
fi

COMMAND="$1"
case "$COMMAND" in
  start|stop|restart|status|enable|disable|build)
    shift
    ;;
  -h|--help|help)
    usage
    exit 0
    ;;
  *)
    die "Unknown command '${COMMAND}'. Expected one of: start, stop, restart, status, enable, disable, build (use --help for usage)."
    ;;
esac

while [[ $# -gt 0 ]]; do
  case "$1" in
    -H|--host)
      [[ $# -ge 2 ]] || die "$1 requires a hostname/IP."
      HOST="$2"
      shift 2
      ;;
    -p|--port)
      [[ $# -ge 2 ]] || die "$1 requires a port number."
      PORT="$2"
      PORT_EXPLICIT=true
      shift 2
      ;;
    --service)
      [[ $# -ge 2 ]] || die "$1 requires a service name."
      SERVICE="$2"
      shift 2
      ;;
    --public-url)
      [[ $# -ge 2 ]] || die "$1 requires a URL."
      PUBLIC_URL="$2"
      shift 2
      ;;
    --timeout)
      [[ $# -ge 2 ]] || die "$1 requires a number of seconds."
      TIMEOUT="$2"
      shift 2
      ;;
    -t|--tunnel)
      WITH_TUNNEL=true
      shift
      ;;
    --build-only)
      BUILD_ONLY=true
      shift
      ;;
    --no-build)
      NO_BUILD=true
      shift
      ;;
    --no-stop)
      STOP_EXISTING=false
      shift
      ;;
    --systemd)
      USE_SYSTEMD=true
      shift
      ;;
    --local)
      LOCAL_MODE=true
      shift
      ;;
    --app-only)
      [[ "$STOP_APP" == false ]] && die "Cannot combine --app-only with --tunnel-only."
      STOP_APP=true
      STOP_TUNNEL=false
      shift
      ;;
    --tunnel-only)
      [[ "$STOP_TUNNEL" == false ]] && die "Cannot combine --tunnel-only with --app-only."
      STOP_APP=false
      STOP_TUNNEL=true
      shift
      ;;
    --keep-cloudflared-service)
      KEEP_CLOUDFLARED_SERVICE=true
      shift
      ;;
    --local-only)
      [[ "$STOP_LOCAL" == false ]] && die "Cannot combine --local-only with --systemd-only."
      STOP_SYSTEMD=false
      STOP_LOCAL=true
      shift
      ;;
    --systemd-only)
      [[ "$STOP_SYSTEMD" == false ]] && die "Cannot combine --systemd-only with --local-only."
      STOP_SYSTEMD=true
      STOP_LOCAL=false
      INCLUDE_SYSTEMD=true
      shift
      ;;
    --include-systemd)
      INCLUDE_SYSTEMD=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "Unknown option: $1 (use --help for usage)"
      ;;
    *)
      if [[ "$PORT_EXPLICIT" == false && "$1" =~ ^[0-9]+$ ]]; then
        PORT="$1"
        PORT_EXPLICIT=true
        shift
      else
        die "Unexpected argument: $1 (use --help for usage)"
      fi
      ;;
  esac
done

validate_port "$PORT"

case "$COMMAND" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  status)  cmd_status ;;
  enable)  cmd_boot_toggle enable ;;
  disable) cmd_boot_toggle disable ;;
  build)   cmd_build ;;
esac
