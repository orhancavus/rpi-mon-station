#!/usr/bin/env bash
set -Eeuo pipefail

# Safe production deployment wrapper for rpi_stat.
#
# Modes:
#   1) Current workspace mode (default):
#      Runs tsc + eslint (unless --skip-checks), restarts via ./restart-tunnel.sh,
#      and verifies live HTML (HTTP 200) + referenced CSS chunk (HTTP 200, text/css).
#
#   2) Release-directory mode (--prod-dir <dir>):
#      Builds the requested git ref into <prod-dir>/releases/<ts>-<sha> while the
#      currently running service stays up, atomically flips <prod-dir>/current,
#      restarts the systemd service, verifies HTML + CSS, and automatically rolls
#      back to the previous release on failure.

SCRIPT_DIR="$(cd -P "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
REPO_ROOT="$(cd -P "${SCRIPT_DIR}/.." && pwd)"

PROD_DIR=""
GIT_REF="HEAD"
SERVICE="${SERVICE:-rpi-stat-tunnel}"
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
  --ref <git-ref>      Git ref to export in --prod-dir mode (default: HEAD)
  --service <name>     systemd service name to restart (default: rpi-stat-tunnel)
  --host <host>        Local host for verification (default: 127.0.0.1)
  --port <port>        Local port for verification (default: 3000)
  --public-url <url>   Optional public HTTPS URL to verify alongside local endpoint
  --keep <N>           Number of historical releases to keep in --prod-dir mode (default: 3)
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

deploy_in_place() {
  read_public_url_from_env "${REPO_ROOT}/.env"
  run_prechecks

  info "Deploying current workspace via ./restart-tunnel.sh (service: ${SERVICE})..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] SERVICE=${SERVICE} HOST=${HOST} PORT=${PORT} ${REPO_ROOT}/restart-tunnel.sh"
    echo "[dry-run] Verify local HTML + CSS on http://${HOST}:${PORT}/"
    if [[ -n "$PUBLIC_URL" ]]; then
      echo "[dry-run] Verify public HTML + CSS on ${PUBLIC_URL}"
    fi
    return 0
  fi

  SERVICE="$SERVICE" HOST="$HOST" PORT="$PORT" PUBLIC_URL="$PUBLIC_URL" \
    "${REPO_ROOT}/restart-tunnel.sh"

  info "Running post-deploy HTML & CSS verification..."
  verify_live_deployment
}

deploy_release_dir() {
  local resolved_sha short_sha release_name release_dir releases_root current_link prev_target shared_env
  resolved_sha="$(git -C "$REPO_ROOT" rev-parse --verify "${GIT_REF}^{commit}")" \
    || die "Invalid git ref: ${GIT_REF}"
  short_sha="${resolved_sha:0:8}"
  release_name="$(date -u +%Y%m%d-%H%M%S)-${short_sha}"
  releases_root="${PROD_DIR}/releases"
  release_dir="${releases_root}/${release_name}"
  current_link="${PROD_DIR}/current"
  shared_env="${PROD_DIR}/shared/.env"

  read_public_url_from_env "$shared_env"
  read_public_url_from_env "${REPO_ROOT}/.env"
  run_prechecks

  info "Release-directory deploy -> ${release_dir} (ref: ${GIT_REF} / ${short_sha})"
  if [[ "$DRY_RUN" == true ]]; then
    echo "[dry-run] mkdir -p ${release_dir}"
    echo "[dry-run] git -C ${REPO_ROOT} archive ${resolved_sha} | tar -x -C ${release_dir}"
    echo "[dry-run] Symlink ${shared_env} -> ${release_dir}/.env (if present)"
    echo "[dry-run] (cd ${release_dir} && npm ci && NODE_ENV=production CI=1 npm run build </dev/null)"
    echo "[dry-run] Verify ${release_dir}/.next/BUILD_ID"
    echo "[dry-run] Atomic swap: ln -sfn ${release_dir} ${current_link}"
    echo "[dry-run] sudo systemctl restart ${SERVICE}"
    echo "[dry-run] Verify HTML + CSS (rollback symlink to previous release on failure)"
    echo "[dry-run] Prune old releases under ${releases_root} (keep ${KEEP_RELEASES})"
    return 0
  fi

  mkdir -p "$release_dir"
  git -C "$REPO_ROOT" archive "$resolved_sha" | tar -x -C "$release_dir"

  if [[ -f "$shared_env" ]]; then
    ln -sfn "$shared_env" "${release_dir}/.env"
  fi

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

  info "Switching ${current_link} -> ${release_dir} and restarting ${SERVICE}..."
  ln -sfn "$release_dir" "$current_link"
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

if [[ -n "$PROD_DIR" ]]; then
  deploy_release_dir
else
  deploy_in_place
fi
