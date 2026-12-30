#!/usr/bin/env bash
set -euo pipefail

# rpi-mon-station — One-line installer & updater for Raspberry Pi / Linux
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash -s -- --host 0.0.0.0 --port 3000

REPO_URL="${REPO_URL:-https://github.com/orhancavus/rpi-mon-station.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/rpi-mon-station}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3000}"
SERVICE_NAME="${SERVICE_NAME:-rpi-mon-station}"
SETUP_SERVICE="ask" # ask | yes | no
SKIP_BUILD=false

RED=""
GREEN=""
YELLOW=""
BLUE=""
BOLD=""
RESET=""
if [[ -t 1 ]]; then
  RED=$'\033[0;31m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[1;33m'
  BLUE=$'\033[0;34m'
  BOLD=$'\033[1m'
  RESET=$'\033[0m'
fi

info()  { printf '%s[INFO]%s %s\n'  "$BLUE"   "$RESET" "$*"; }
ok()    { printf '%s[OK]%s   %s\n'  "$GREEN"  "$RESET" "$*"; }
warn()  { printf '%s[WARN]%s %s\n'  "$YELLOW" "$RESET" "$*" >&2; }
err()   { printf '%s[ERR]%s  %s\n'  "$RED"    "$RESET" "$*" >&2; }
die()   { err "$*"; exit 1; }

usage() {
  cat <<EOF
${BOLD}rpi-mon-station Installer & Updater${RESET}

Usage:
  install.sh [options]

Options:
  --dir <path>           Installation directory (default: \$HOME/rpi-mon-station)
  --branch <name>        Git branch to install/update (default: main)
  --host <host>          Bind address for systemd service (default: 127.0.0.1; use 0.0.0.0 for LAN)
  --port <port>          Port for systemd service (default: 3000)
  --service              Automatically configure and start the systemd service
  --no-service           Skip systemd service setup
  --service-name <name>  systemd service name (default: rpi-mon-station)
  --skip-build           Skip production build step
  -h, --help             Show this help message

Examples:
  curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash -s -- --host 0.0.0.0 --service
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      [[ $# -ge 2 ]] || die "--dir requires a path argument."
      INSTALL_DIR="$2"
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || die "--branch requires a branch name."
      BRANCH="$2"
      shift 2
      ;;
    --host)
      [[ $# -ge 2 ]] || die "--host requires a host/IP value."
      HOST="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a port number."
      PORT="$2"
      shift 2
      ;;
    --service)
      SETUP_SERVICE="yes"
      shift
      ;;
    --no-service)
      SETUP_SERVICE="no"
      shift
      ;;
    --service-name)
      [[ $# -ge 2 ]] || die "--service-name requires a name."
      SERVICE_NAME="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  die "Invalid port number: $PORT"
fi

if ! [[ "$SERVICE_NAME" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  die "Invalid systemd service name: $SERVICE_NAME"
fi

has_tty() {
  [[ -r /dev/tty && -w /dev/tty ]]
}

check_prerequisites() {
  info "Checking prerequisites..."

  local missing=()
  for cmd in git openssl node npm; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      missing+=("$cmd")
    fi
  done

  if (( ${#missing[@]} > 0 )); then
    err "Missing required command(s): ${missing[*]}"
    echo ""
    echo "On Raspberry Pi OS / Debian / Ubuntu, install them with:"
    echo "  sudo apt update && sudo apt install -y git curl openssl ca-certificates"
    echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -"
    echo "  sudo apt install -y nodejs"
    exit 1
  fi

  local node_ver node_major
  node_ver="$(node -v | sed 's/^v//')"
  node_major="${node_ver%%.*}"
  if ! [[ "$node_major" =~ ^[0-9]+$ ]] || (( node_major < 20 )); then
    die "Node.js v20 or higher is required (found v${node_ver})."
  fi

  ok "Prerequisites satisfied (Node.js v${node_ver}, npm $(npm -v), git, openssl)."
}

clone_or_update_repo() {
  if [[ -d "$INSTALL_DIR/.git" ]]; then
    info "Existing installation detected at ${INSTALL_DIR}. Checking for updates..."
    if [[ -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
      warn "Local uncommitted changes detected in ${INSTALL_DIR}; skipping git pull to preserve your edits."
    else
      git -C "$INSTALL_DIR" fetch origin "$BRANCH"
      git -C "$INSTALL_DIR" checkout "$BRANCH"
      git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
      ok "Repository updated to latest '${BRANCH}'."
    fi
  elif [[ -e "$INSTALL_DIR" ]]; then
    if [[ -d "$INSTALL_DIR" && -z "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
      info "Cloning rpi-mon-station into empty directory ${INSTALL_DIR}..."
      git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
      ok "Repository cloned."
    else
      die "Target path '${INSTALL_DIR}' already exists and is not an empty directory or git repository."
    fi
  else
    info "Cloning rpi-mon-station into ${INSTALL_DIR}..."
    mkdir -p "$(dirname "$INSTALL_DIR")"
    git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
    ok "Repository cloned."
  fi
}

install_dependencies() {
  info "Installing Node.js dependencies..."
  cd "$INSTALL_DIR"
  if [[ -f package-lock.json ]]; then
    npm ci
  else
    npm install
  fi
  ok "Dependencies installed."
}

prompt_password_tty() {
  local label="$1"
  local pass1=""
  local pass2=""

  while true; do
    printf '%s' "Enter ${label} password (min 8 chars): " >/dev/tty
    IFS= read -r -s pass1 </dev/tty
    printf '\n' >/dev/tty

    if (( ${#pass1} < 8 )); then
      printf '%s\n' "Password must be at least 8 characters. Please try again." >/dev/tty
      continue
    fi

    printf '%s' "Confirm ${label} password: " >/dev/tty
    IFS= read -r -s pass2 </dev/tty
    printf '\n' >/dev/tty

    if [[ "$pass1" != "$pass2" ]]; then
      printf '%s\n' "Passwords do not match. Please try again." >/dev/tty
      continue
    fi

    printf '%s' "$pass1"
    return 0
  done
}

set_env_var() {
  local env_file="$1"
  local key="$2"
  local value="$3"

  ENV_FILE="$env_file" ENV_KEY="$key" ENV_VAL="$value" node -e '
    const fs = require("fs");
    const file = process.env.ENV_FILE;
    const key = process.env.ENV_KEY;
    const val = process.env.ENV_VAL;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    let replaced = false;
    const out = lines.map((line) => {
      if (line.startsWith(key + "=")) {
        replaced = true;
        return `${key}=${val}`;
      }
      return line;
    });
    if (!replaced) out.push(`${key}=${val}`);
    fs.writeFileSync(file, out.join("\n"), { mode: 0o600 });
  '
}

configure_env() {
  cd "$INSTALL_DIR"

  if [[ -f ".env" ]]; then
    chmod 600 .env
    ok "Existing .env preserved (permissions locked to 600)."
    return 0
  fi

  info "Creating .env with salted scrypt password hashes..."
  [[ -f ".env.example" ]] || die ".env.example not found in ${INSTALL_DIR}."

  install -m 600 .env.example .env

  local auth_secret normal_pass admin_pass normal_hash admin_hash generated_notice=false
  auth_secret="$(openssl rand -hex 32)"

  if has_tty; then
    echo "" >/dev/tty
    echo "${BOLD}Configure dashboard login passwords (stored only as salted scrypt hashes):${RESET}" >/dev/tty
    normal_pass="$(prompt_password_tty "Normal (Read-Only)")"
    admin_pass="$(prompt_password_tty "Admin")"
  else
    warn "No interactive TTY detected — generating random Normal and Admin passwords."
    normal_pass="$(openssl rand -base64 18)"
    admin_pass="$(openssl rand -base64 18)"
    generated_notice=true
  fi

  normal_hash="$(printf '%s' "$normal_pass" | node scripts/hash-password.mjs --stdin)"
  admin_hash="$(printf '%s' "$admin_pass" | node scripts/hash-password.mjs --stdin)"

  set_env_var ".env" "AUTH_SECRET" "$auth_secret"
  set_env_var ".env" "NORMAL_PASSWORD_HASH" "$normal_hash"
  set_env_var ".env" "ADMIN_PASSWORD_HASH" "$admin_hash"
  chmod 600 .env

  ok ".env created and locked (chmod 600)."

  if [[ "$generated_notice" == true ]]; then
    echo ""
    echo "${YELLOW}${BOLD}Save these generated one-time passwords now (only hashes are stored in .env):${RESET}"
    echo "  Normal (Read-Only): ${normal_pass}"
    echo "  Admin:              ${admin_pass}"
    echo ""
  fi
}

build_app() {
  if [[ "$SKIP_BUILD" == true ]]; then
    warn "Skipping production build (--skip-build)."
    return 0
  fi

  info "Running clean production build (Next.js)..."
  cd "$INSTALL_DIR"
  CI=1 npm run build </dev/null
  ok "Production build completed."
}

setup_systemd_service() {
  if [[ "$SETUP_SERVICE" == "no" ]]; then
    return 0
  fi

  if ! command -v systemctl >/dev/null 2>&1 || [[ ! -d /run/systemd/system ]]; then
    if [[ "$SETUP_SERVICE" == "yes" ]]; then
      warn "systemd is not active on this host; skipping service installation."
    fi
    return 0
  fi

  if [[ "$SETUP_SERVICE" == "ask" ]]; then
    if ! has_tty; then
      return 0
    fi
    local answer=""
    printf '\n%s' "Install and start '${SERVICE_NAME}.service' via systemd (binds to ${HOST}:${PORT})? [Y/n]: " >/dev/tty
    IFS= read -r answer </dev/tty || true
    case "${answer:-Y}" in
      y|Y|yes|YES)
        SETUP_SERVICE="yes"
        ;;
      *)
        info "Skipping systemd service setup."
        return 0
        ;;
    esac
  fi

  info "Configuring systemd service '${SERVICE_NAME}.service'..."

  local run_user node_bin_dir npm_bin unit_file
  run_user="${SUDO_USER:-$(id -un)}"
  node_bin_dir="$(dirname "$(command -v node)")"
  npm_bin="$(command -v npm)"
  unit_file="/etc/systemd/system/${SERVICE_NAME}.service"

  sudo tee "$unit_file" >/dev/null <<EOF
[Unit]
Description=rpi-mon-station — Raspberry Pi System Monitor
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${run_user}
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
Environment=HOST=${HOST}
Environment=PORT=${PORT}
Environment=PATH=${node_bin_dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${npm_bin} run start -- -H ${HOST} -p ${PORT}
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

  sudo systemctl daemon-reload
  sudo systemctl enable "${SERVICE_NAME}.service"
  sudo systemctl restart "${SERVICE_NAME}.service"
  ok "systemd service '${SERVICE_NAME}.service' is enabled and started."
}

print_summary() {
  local display_host="$HOST"
  if [[ "$HOST" == "0.0.0.0" ]]; then
    display_host="<your-pi-ip>"
  fi

  echo ""
  echo "${GREEN}${BOLD}==========================================================${RESET}"
  echo "${GREEN}${BOLD} rpi-mon-station installation complete!${RESET}"
  echo "${GREEN}${BOLD}==========================================================${RESET}"
  echo "  Install directory : ${INSTALL_DIR}"
  echo "  Environment file  : ${INSTALL_DIR}/.env"
  if [[ "$SETUP_SERVICE" == "yes" ]]; then
    echo "  Service status    : sudo systemctl status ${SERVICE_NAME}"
    echo "  Live logs         : journalctl -u ${SERVICE_NAME} -f"
    echo "  Dashboard URL     : http://${display_host}:${PORT}"
  else
    echo "  Start manually    : cd ${INSTALL_DIR} && ./rpi-stat.sh start --host ${HOST} --port ${PORT}"
    echo "  Dashboard URL     : http://${display_host}:${PORT}"
  fi
  echo ""
  echo "Tip: Keep the server bound to 127.0.0.1 when exposing it via Cloudflare Tunnel"
  echo "     or a reverse proxy, or pass --host 0.0.0.0 for direct LAN access."
}

main() {
  echo "${BOLD}🍓 rpi-mon-station Installer${RESET}"
  echo ""
  check_prerequisites
  clone_or_update_repo
  install_dependencies
  configure_env
  build_app
  setup_systemd_service
  print_summary
}

main
