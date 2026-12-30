#!/usr/bin/env bash
set -Eeuo pipefail

# Safe production deployment wrapper for rpi_stat.
#
# Modes:
#   1) Release-directory mode (auto-selected when /opt/rpi_stat/current exists,
#      or explicitly via --prod-dir <dir>):
#      Exports the requested git ref into <prod-dir>/releases/<ts>-<sha>,
#      writes .release-commit, runs npm ci + next build while live production
#      continues serving, atomically flips <prod-dir>/current, restarts the
#      systemd service (< 1s restart), verifies HTML (HTTP 200) + CSS chunk
#      (HTTP 200, text/css), and automatically rolls back on failure.
#
#   2) Rollback mode (--rollback):
#      Instantly switches <prod-dir>/current back to the previous release,
#      restarts the systemd service, and verifies HTML + CSS.
#
#   3) Legacy in-place mode (--in-place, or default when /opt/rpi_stat/current
#      is not yet set up):
#      Runs tsc + eslint (unless --skip-checks), restarts via ./rpi-stat.sh restart,
#      and verifies live HTML + CSS.

export NVM_DIR="${HOME}/.nvm"
if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR}/nvm.sh"
fi

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
REPO_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"

DEFAULT_PROD_DIR="/opt/rpi_stat"
STATE_ENV_FILE="/var/lib/rpi_stat/.env"

PROD_DIR=""
IN_PLACE=false
ROLLBACK=false
NO_RESTART=false
GIT_REF="HEAD"
SERVICE="${SERVICE:-}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"
PUBLIC_URL="${PUBLIC_URL:-}"
KEEP_RELEASES=3
WAIT_TIMEOUT=60
SKIP_CHECKS=false
DRY_RUN=false

usage() {
  cat <<'HELP'
Usage: scripts/deploy-prod.sh [OPTIONS]

Options:
  --prod-dir <dir>     Deploy into an isolated release directory (<dir>/releases + current symlink)
  --in-place           Force legacy single-directory deploy via ./rpi-stat.sh restart
  --rollback           Roll back <prod-dir>/current to the previous release and restart
  --no-restart         Build release and update current symlink without restarting systemd (for initial cutover)
  --ref <git-ref>      Git ref to export in release-directory mode (default: HEAD)
  --service <name>     systemd service name (default: rpi-stat in release mode, rpi-stat-tunnel in-place)
  --host <host>        Local host for verification (default: 127.0.0.1)
  --port <port>        Local port for verification (default: 3000)
  --public-url <url>   Optional public HTTPS URL to verify alongside local endpoint
  --keep <N>           Number of historical releases to keep (default: 3)
  --skip-checks        Skip npx tsc --noEmit and npm run lint pre-checks
  --dry-run            Print planned steps without modifying files or restarting services
  -h, --help           Show this help message
HELP
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

info() {
  echo "==> $*"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prod-dir)
      [[ $# -ge 2 ]] || die "--prod-dir requires a path."
      PROD_DIR="$2"
      shift 2
      ;;
    --in-place)
      IN_PLACE=true
      shift
      ;;
    --rollback)
      ROLLBACK=true
      shift
      ;;
    --no-restart)
      NO_RESTART=true
      shift
      ;;
    --ref)
      [[ $# -ge 2 ]] || die "--ref requires a git ref."
      GIT_REF="$2"
      shift 2
      ;;
    --service)
      [[ $# -ge 2 ]] || die "--service requires a service name."
      SERVICE="$2"
      shift 2
      ;;
    --host)
      [[ $# -ge 2 ]] || die "--host requires a hostname/IP."
      HOST="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a port number."
      PORT="$2"
      shift 2
      ;;
    --public-url)
      [[ $# -ge 2 ]] || die "--public-url requires a URL."
      PUBLIC_URL="$2"
      shift 2
      ;;
    --keep)
      [[ $# -ge 2 && "$2" =~ ^[1-9][0-9]*$ ]] || die "--keep requires a positive integer."
      KEEP_RELEASES="$2"
      shift 2
      ;;
    --skip-checks)
      SKIP_CHECKS=true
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
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

# Auto-detect separated production directory when /opt/rpi_stat/current exists
if [[ "$IN_PLACE" == false && -z "$PROD_DIR" ]]; then
  if [[ "$ROLLBACK" == true || -L "${DEFAULT_PROD_DIR}/current" ]]; then
    PROD_DIR="$DEFAULT_PROD_DIR"
  fi
fi

if [[ -z "$SERVICE" ]]; then
  if [[ -n "$PROD_DIR" ]]; then
    SERVICE="rpi-stat"
  else
    SERVICE="rpi-stat-tunnel"
  fi
fi

read_public_url_from_env() {
  local env_file="$1"
  if [[ -z "$PUBLIC_URL" && -f "$env_file" ]]; then
    PUBLIC_URL="$(grep -E '^PUBLIC_URL=' "$env_file" | tail -n 1 | cut -d '=' -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" | tr -d '\r' || true)"
  fi
}

wait_for_port() {
  local elapsed=0
  while (( elapsed < WAIT_TIMEOUT )); do
    if (echo >"/dev/tcp/${HOST}/${PORT}") 2>/dev/null; then
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  return 1
}

verify_endpoint() {
  local label="$1"
  local base_url="${2%/}"
  local tmp_html
  tmp_html="$(mktemp)"

  local html_code
  html_code="$(curl -sS -o "$tmp_html" -w '%{http_code}' --max-time 10 "${base_url}/" || echo "000")"
  if [[ "$html_code" != "200" ]]; then
    rm -f "$tmp_html"
    echo "FAIL [${label}]: GET ${base_url}/ returned HTTP ${html_code}" >&2
    return 1
  fi

  local css_path
  css_path="$(grep -oE '/_next/static/chunks/[^"]+\.css' "$tmp_html" | head -n 1 || true)"
  rm -f "$tmp_html"

  if [[ -z "$css_path" ]]; then
    echo "FAIL [${label}]: Could not find /_next/static/chunks/*.css reference in HTML." >&2
    return 1
  fi

  local css_meta css_code css_type
  css_meta="$(curl -sS -o /dev/null -w '%{http_code} %{content_type}' --max-time 10 "${base_url}${css_path}" || echo "000 none")"
  css_code="${css_meta%% *}"
  css_type="${css_meta#* }"

  if [[ "$css_code" != "200" ]] || [[ "$css_type" != *text/css* ]]; then
    echo "FAIL [${label}]: GET ${base_url}${css_path} returned HTTP ${css_code} (${css_type})" >&2
    return 1
  fi

  echo "PASS [${label}]: HTML HTTP 200 | CSS ${css_path} HTTP 200 (${css_type})"
  return 0
}

verify_live_deployment() {
  command -v curl >/dev/null 2>&1 || die "curl is required for post-deploy verification."

  if ! systemctl is-active --quiet "$SERVICE"; then
    echo "FAIL: systemd service '${SERVICE}' is not active." >&2
    return 1
  fi

  verify_endpoint "local" "http://${HOST}:${PORT}" || return 1

  if [[ -n "$PUBLIC_URL" ]]; then
    verify_endpoint "public" "$PUBLIC_URL" || return 1
  fi

  return 0
}

run_prechecks() {
  if [[ "$SKIP_CHECKS" == true ]]; then
    info "Skipping pre-deploy tsc/lint checks (--skip-checks)."
    return 0
  fi
  info "Running pre-deploy quality gates (tsc + eslint)..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] (cd ${REPO_ROOT} && npx tsc --noEmit && npm run lint)"
    return 0
  fi
  (
    cd "$REPO_ROOT"
    npx tsc --noEmit
    npm run lint
  )
}

rollback_release_dir() {
  [[ -n "$PROD_DIR" ]] || die "--rollback requires a release directory (e.g. /opt/rpi_stat)."
  local releases_root="${PROD_DIR}/releases"
  local current_link="${PROD_DIR}/current"
  [[ -d "$releases_root" ]] || die "Releases directory not found: ${releases_root}"

  local current_target=""
  if [[ -L "$current_link" ]]; then
    current_target="$(readlink -f "$current_link" || true)"
  fi

  local candidate=""
  local dir
  while IFS= read -r dir; do
    dir="${dir%/}"
    if [[ -n "$dir" && "$dir" != "$current_target" && -f "${dir}/.next/BUILD_ID" ]]; then
      candidate="$dir"
      break
    fi
  done < <(ls -1dt "${releases_root}"/*/ 2>/dev/null || true)

  [[ -n "$candidate" ]] || die "No previous release with a valid .next/BUILD_ID found under ${releases_root}."

  read_public_url_from_env "$STATE_ENV_FILE"
  info "Rolling back ${current_link} -> ${candidate} (service: ${SERVICE})..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] ln -sfn ${candidate} ${current_link}"
    echo "[dry-run] sudo systemctl restart ${SERVICE}"
    echo "[dry-run] Verify HTML + CSS on http://${HOST}:${PORT}/"
    return 0
  fi

  ln -sfn "$candidate" "$current_link"
  sudo systemctl restart "$SERVICE"
  wait_for_port || die "Service ${SERVICE} did not become ready on ${HOST}:${PORT} after rollback."
  verify_live_deployment
  info "Rollback complete -> ${candidate}"
}

deploy_in_place() {
  read_public_url_from_env "${REPO_ROOT}/.env"
  run_prechecks

  info "Deploying current workspace via ./rpi-stat.sh restart (service: ${SERVICE})..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] SERVICE=${SERVICE} HOST=${HOST} PORT=${PORT} ${REPO_ROOT}/rpi-stat.sh restart"
    echo "[dry-run] Verify local HTML + CSS on http://${HOST}:${PORT}/"
    if [[ -n "$PUBLIC_URL" ]]; then
      echo "[dry-run] Verify public HTML + CSS on ${PUBLIC_URL}"
    fi
    return 0
  fi

  SERVICE="$SERVICE" HOST="$HOST" PORT="$PORT" PUBLIC_URL="$PUBLIC_URL" \
    "${REPO_ROOT}/rpi-stat.sh" restart

  info "Running post-deploy HTML & CSS verification..."
  verify_live_deployment
}

deploy_release_dir() {
  local resolved_sha short_sha release_name release_dir releases_root current_link prev_target
  resolved_sha="$(git -C "$REPO_ROOT" rev-parse --verify "${GIT_REF}^{commit}")" \
    || die "Invalid git ref: ${GIT_REF}"
  short_sha="${resolved_sha:0:8}"
  release_name="$(date -u +%Y%m%d-%H%M%S)-${short_sha}"
  releases_root="${PROD_DIR}/releases"
  release_dir="${releases_root}/${release_name}"
  current_link="${PROD_DIR}/current"

  read_public_url_from_env "$STATE_ENV_FILE"
  read_public_url_from_env "${REPO_ROOT}/.env"
  run_prechecks

  info "Release-directory deploy -> ${release_dir} (ref: ${GIT_REF} / ${short_sha}, service: ${SERVICE})"
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] mkdir -p ${release_dir}"
    echo "[dry-run] git -C ${REPO_ROOT} archive ${resolved_sha} | tar -x -C ${release_dir}"
    echo "[dry-run] Write ${short_sha} -> ${release_dir}/.release-commit"
    echo "[dry-run] (cd ${release_dir} && npm ci && NODE_ENV=production CI=1 npm run build </dev/null)"
    echo "[dry-run] Verify ${release_dir}/.next/BUILD_ID"
    echo "[dry-run] Atomic swap: ln -sfn ${release_dir} ${current_link}"
    if [[ "$NO_RESTART" == true ]]; then
      echo "[dry-run] Skipping service restart (--no-restart)"
    else
      echo "[dry-run] sudo systemctl restart ${SERVICE}"
      echo "[dry-run] Verify HTML + CSS (rollback symlink to previous release on failure)"
    fi
    echo "[dry-run] Prune old releases under ${releases_root} (keep ${KEEP_RELEASES})"
    return 0
  fi

  mkdir -p "$release_dir"
  git -C "$REPO_ROOT" archive "$resolved_sha" | tar -x -C "$release_dir"
  printf '%s\n' "$short_sha" > "${release_dir}/.release-commit"

  info "Installing dependencies and building in staging release (live prod stays up)..."
  (
    cd "$release_dir"
    npm ci
    unset APP_DIR
    NODE_ENV=production CI=1 npm run build </dev/null
  )

  [[ -f "${release_dir}/.next/BUILD_ID" ]] \
    || die "Build did not produce ${release_dir}/.next/BUILD_ID; live release untouched."

  prev_target=""
  if [[ -L "$current_link" ]]; then
    prev_target="$(readlink -f "$current_link" || true)"
  fi

  info "Switching ${current_link} -> ${release_dir}..."
  ln -sfn "$release_dir" "$current_link"

  if [[ "$NO_RESTART" == true ]]; then
    info "Release ${release_name} built and linked (--no-restart specified)."
    return 0
  fi

  info "Restarting ${SERVICE}..."
  sudo systemctl restart "$SERVICE"

  if ! wait_for_port || ! verify_live_deployment; then
    echo "ERROR: Post-deploy verification failed!" >&2
    if [[ -n "$prev_target" && -d "$prev_target" ]]; then
      echo "Rolling back ${current_link} -> ${prev_target}..." >&2
      ln -sfn "$prev_target" "$current_link"
      sudo systemctl restart "$SERVICE" || true
      wait_for_port || true
    fi
    exit 1
  fi

  info "Pruning old releases (keeping latest ${KEEP_RELEASES})..."
  local old_releases
  mapfile -t old_releases < <(ls -1dt "${releases_root}"/*/ 2>/dev/null | tail -n "+$((KEEP_RELEASES + 1))" || true)
  for old_dir in "${old_releases[@]}"; do
    old_dir="${old_dir%/}"
    if [[ "$old_dir" != "$release_dir" && "$old_dir" != "$(readlink -f "$current_link")" ]]; then
      rm -rf "$old_dir"
    fi
  done

  info "Release ${release_name} deployed and verified."
}

if [[ "$ROLLBACK" == true ]]; then
  rollback_release_dir
elif [[ -n "$PROD_DIR" ]]; then
  deploy_release_dir
else
  deploy_in_place
fi
