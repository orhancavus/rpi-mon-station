#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

# Privileged helper for Raspberry Pi 5 Onboard LED (ACT & PWR) control.
# Installed to: /usr/local/sbin/rpi-leds-ctl (root:root 0755)

LEDS_BASE="/sys/class/leds"
CONF_FILE="/etc/rpi-leds.conf"
INSTALL_PATH="/usr/local/sbin/rpi-leds-ctl"
SERVICE_FILE="/etc/systemd/system/rpi-leds.service"
SUDOERS_FILE="/etc/sudoers.d/rpi-leds"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "Must be run as root."
  fi
}

validate_led() {
  case "$1" in
    ACT|PWR) ;;
    *) die "Unsupported LED target: $1 (expected ACT or PWR)" ;;
  esac
}

validate_state() {
  case "$1" in
    on|off) ;;
    *) die "Unsupported LED state: $1 (expected on or off)" ;;
  esac
}

validate_username() {
  if [[ ! "$1" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
    die "Invalid Linux username: $1"
  fi
  if ! id -u "$1" >/dev/null 2>&1; then
    die "User does not exist on this system: $1"
  fi
}

trigger_supported() {
  local led="$1"
  local wanted="$2"
  local trigger_file="${LEDS_BASE}/${led}/trigger"
  [ -r "$trigger_file" ] || return 1
  local content
  content="$(cat "$trigger_file")"
  local token
  for token in $content; do
    token="${token#\[}"
    token="${token%\]}"
    if [ "$token" = "$wanted" ]; then
      return 0
    fi
  done
  return 1
}

read_live_led_state() {
  local led="$1"
  local dir="${LEDS_BASE}/${led}"
  if [ ! -d "$dir" ]; then
    echo "off"
    return 0
  fi

  local active_trigger="none"
  if [ -r "${dir}/trigger" ]; then
    local content token
    content="$(cat "${dir}/trigger")"
    for token in $content; do
      case "$token" in
        \[*\])
          active_trigger="${token#\[}"
          active_trigger="${active_trigger%\]}"
          break
          ;;
      esac
    done
  fi

  local brightness=0
  if [ -r "${dir}/brightness" ]; then
    local raw_b
    raw_b="$(tr -d '[:space:]' < "${dir}/brightness")"
    if [[ "$raw_b" =~ ^[0-9]+$ ]]; then
      brightness="$raw_b"
    fi
  fi

  if [ "$active_trigger" != "none" ] || [ "$brightness" -gt 0 ]; then
    echo "on"
  else
    echo "off"
  fi
}

apply_led_hardware() {
  local led="$1"
  local state="$2"
  local dir="${LEDS_BASE}/${led}"

  if [ ! -d "$dir" ]; then
    die "LED sysfs directory not found: ${dir}"
  fi
  if [ ! -w "${dir}/trigger" ] || [ ! -w "${dir}/brightness" ]; then
    die "LED sysfs files are not writable: ${dir}"
  fi

  local max_brightness="1"
  if [ -r "${dir}/max_brightness" ]; then
    local raw_max
    raw_max="$(tr -d '[:space:]' < "${dir}/max_brightness")"
    if [[ "$raw_max" =~ ^[1-9][0-9]*$ ]]; then
      max_brightness="$raw_max"
    fi
  fi

  if [ "$state" = "off" ]; then
    printf '%s\n' "none" > "${dir}/trigger"
    printf '%s\n' "0" > "${dir}/brightness"
    return 0
  fi

  # state == "on"
  if [ "$led" = "ACT" ]; then
    if trigger_supported "$led" "mmc0"; then
      printf '%s\n' "mmc0" > "${dir}/trigger"
    elif trigger_supported "$led" "default-on"; then
      printf '%s\n' "default-on" > "${dir}/trigger"
    else
      printf '%s\n' "none" > "${dir}/trigger"
      printf '%s\n' "$max_brightness" > "${dir}/brightness"
    fi
  else
    # PWR LED: solid red
    if trigger_supported "$led" "default-on"; then
      printf '%s\n' "default-on" > "${dir}/trigger"
    else
      printf '%s\n' "none" > "${dir}/trigger"
      printf '%s\n' "$max_brightness" > "${dir}/brightness"
    fi
  fi
}

CONF_ACT=""
CONF_PWR=""

load_conf() {
  CONF_ACT=""
  CONF_PWR=""
  if [ -f "$CONF_FILE" ]; then
    while IFS='=' read -r key value; do
      key="$(printf '%s' "$key" | tr -d '[:space:]')"
      value="$(printf '%s' "$value" | tr -d '[:space:]')"
      case "$key" in
        ACT)
          if [ "$value" = "on" ] || [ "$value" = "off" ]; then
            CONF_ACT="$value"
          fi
          ;;
        PWR)
          if [ "$value" = "on" ] || [ "$value" = "off" ]; then
            CONF_PWR="$value"
          fi
          ;;
      esac
    done < "$CONF_FILE"
  fi
}

write_conf() {
  local act_state="$1"
  local pwr_state="$2"
  local now_iso
  now_iso="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  local tmp_conf
  tmp_conf="$(mktemp /etc/.rpi-leds.conf.XXXXXX)"
  cat > "$tmp_conf" <<EOF
ACT=${act_state}
PWR=${pwr_state}
UPDATED_AT=${now_iso}
EOF
  chmod 0644 "$tmp_conf"
  mv "$tmp_conf" "$CONF_FILE"
}

ensure_service_unit() {
  local tmp_service
  tmp_service="$(mktemp)"
  cat > "$tmp_service" <<EOF
[Unit]
Description=Restore Raspberry Pi Onboard LED Settings
After=local-fs.target

[Service]
Type=oneshot
ExecStart=${INSTALL_PATH} restore

[Install]
WantedBy=multi-user.target
EOF
  chmod 0644 "$tmp_service"
  mv "$tmp_service" "$SERVICE_FILE"
}

cmd_set() {
  require_root
  if [ "$#" -ne 2 ]; then
    die "Usage: $0 set <ACT|PWR> <on|off>"
  fi

  local led="$1"
  local state="$2"
  validate_led "$led"
  validate_state "$state"

  load_conf
  apply_led_hardware "$led" "$state"

  local act_state="$CONF_ACT"
  local pwr_state="$CONF_PWR"

  if [ "$led" = "ACT" ]; then
    act_state="$state"
    if [ -z "$pwr_state" ]; then
      pwr_state="$(read_live_led_state PWR)"
    fi
  else
    pwr_state="$state"
    if [ -z "$act_state" ]; then
      act_state="$(read_live_led_state ACT)"
    fi
  fi

  write_conf "$act_state" "$pwr_state"
  echo "OK ${led}=${state}"
}

cmd_restore() {
  require_root
  if [ ! -f "$CONF_FILE" ]; then
    exit 0
  fi

  load_conf
  if [ -n "$CONF_ACT" ] && [ -d "${LEDS_BASE}/ACT" ]; then
    apply_led_hardware "ACT" "$CONF_ACT"
  fi
  if [ -n "$CONF_PWR" ] && [ -d "${LEDS_BASE}/PWR" ]; then
    apply_led_hardware "PWR" "$CONF_PWR"
  fi
}

cmd_install() {
  require_root
  local target_user="${1:-${SUDO_USER:-}}"
  if [ -z "$target_user" ]; then
    die "Usage: sudo $0 install <app-linux-user>"
  fi
  validate_username "$target_user"

  local script_src
  script_src="$(readlink -f "$0")"
  if [ "$script_src" != "$INSTALL_PATH" ]; then
    install -o root -g root -m 0755 "$script_src" "$INSTALL_PATH"
  else
    chmod 0755 "$INSTALL_PATH"
    chown root:root "$INSTALL_PATH"
  fi

  ensure_service_unit
  systemctl daemon-reload
  systemctl enable rpi-leds.service

  local tmp_sudoers
  tmp_sudoers="$(mktemp)"
  cat > "$tmp_sudoers" <<EOF
# Managed by rpi_stat onboard LED helper installer
${target_user} ALL=(root) NOPASSWD: ${INSTALL_PATH} set ACT on, ${INSTALL_PATH} set ACT off, ${INSTALL_PATH} set PWR on, ${INSTALL_PATH} set PWR off
EOF
  chmod 0440 "$tmp_sudoers"
  chown root:root "$tmp_sudoers"
  visudo -cf "$tmp_sudoers" >/dev/null
  mv "$tmp_sudoers" "$SUDOERS_FILE"

  echo "Installed ${INSTALL_PATH}, ${SUDOERS_FILE}, and enabled rpi-leds.service for user '${target_user}'."
}

main() {
  local subcmd="${1:-}"
  if [ -z "$subcmd" ]; then
    die "Usage: $0 <set|restore|install> ..."
  fi
  shift

  case "$subcmd" in
    set) cmd_set "$@" ;;
    restore) cmd_restore "$@" ;;
    install) cmd_install "$@" ;;
    *) die "Unknown subcommand: ${subcmd}" ;;
  esac
}

main "$@"
