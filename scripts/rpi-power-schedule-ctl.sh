#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

# Privileged helper for Raspberry Pi 5 RTC Power Schedule management.
# Installed to: /usr/local/sbin/rpi-power-schedule-ctl (root:root 0755)

CONF_FILE="/etc/rpi-power-schedule.conf"
SERVICE_FILE="/etc/systemd/system/rpi-power-schedule.service"
TIMER_FILE="/etc/systemd/system/rpi-power-schedule.timer"
WAKEALARM_FILE="/sys/class/rtc/rtc0/wakealarm"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    die "Must be run as root."
  fi
}

validate_bool() {
  case "$1" in
    true|false) ;;
    *) die "Invalid boolean value: $1" ;;
  esac
}

validate_time() {
  if [[ ! "$1" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; then
    die "Invalid HH:MM time format: $1"
  fi
}

validate_timezone() {
  local tz="$1"
  if [[ ! "$tz" =~ ^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+){0,2}$ ]]; then
    die "Invalid timezone format: $tz"
  fi
  if [[ "$tz" == *".."* ]]; then
    die "Invalid timezone path: $tz"
  fi
  if [ ! -f "/usr/share/zoneinfo/${tz}" ]; then
    die "Timezone not found in /usr/share/zoneinfo: $tz"
  fi
}

validate_days() {
  local days="$1"
  if [ "$days" = "daily" ]; then
    return 0
  fi
  if [[ ! "$days" =~ ^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(,(Mon|Tue|Wed|Thu|Fri|Sat|Sun)){0,6}$ ]]; then
    die "Invalid days specification: $days"
  fi
}

load_conf() {
  ENABLED="false"
  SHUTDOWN_TIME="23:30"
  WAKE_TIME="07:00"
  TIMEZONE="Europe/Istanbul"
  DAYS="daily"

  if [ -f "$CONF_FILE" ]; then
    while IFS='=' read -r key value; do
      key="$(echo "$key" | tr -d '[:space:]')"
      value="$(echo "$value" | tr -d '[:space:]')"
      case "$key" in
        ENABLED) ENABLED="$value" ;;
        SHUTDOWN_TIME) SHUTDOWN_TIME="$value" ;;
        WAKE_TIME) WAKE_TIME="$value" ;;
        TIMEZONE) TIMEZONE="$value" ;;
        DAYS) DAYS="$value" ;;
      esac
    done < "$CONF_FILE"
  fi
}

ensure_service_unit() {
  local tmp_service
  tmp_service="$(mktemp)"
  cat > "$tmp_service" <<'EOF'
[Unit]
Description=Raspberry Pi Scheduled RTC Wake & Power Off
After=time-sync.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/rpi-power-schedule-ctl run-sleep
EOF
  chmod 0644 "$tmp_service"
  mv "$tmp_service" "$SERVICE_FILE"
}

cmd_apply() {
  require_root
  if [ "$#" -ne 5 ]; then
    die "Usage: $0 apply <true|false> <shutdown_HH:MM> <wake_HH:MM> <timezone> <days>"
  fi

  local enabled="$1"
  local shutdown_time="$2"
  local wake_time="$3"
  local timezone="$4"
  local days="$5"

  validate_bool "$enabled"
  validate_time "$shutdown_time"
  validate_time "$wake_time"
  validate_timezone "$timezone"
  validate_days "$days"

  if [ "$shutdown_time" = "$wake_time" ]; then
    die "Shutdown time and wake time must not be identical."
  fi

  local calendar_spec
  if [ "$days" = "daily" ]; then
    calendar_spec="*-*-* ${shutdown_time}:00 ${timezone}"
  else
    calendar_spec="${days} *-*-* ${shutdown_time}:00 ${timezone}"
  fi

  # Verify calendar spec with systemd-analyze before writing
  if command -v systemd-analyze >/dev/null 2>&1; then
    systemd-analyze calendar "$calendar_spec" >/dev/null 2>&1 || die "Invalid systemd calendar expression: $calendar_spec"
  fi

  local tmp_conf
  tmp_conf="$(mktemp)"
  cat > "$tmp_conf" <<EOF
ENABLED=${enabled}
SHUTDOWN_TIME=${shutdown_time}
WAKE_TIME=${wake_time}
TIMEZONE=${timezone}
DAYS=${days}
UPDATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
  chmod 0644 "$tmp_conf"
  mv "$tmp_conf" "$CONF_FILE"

  ensure_service_unit

  local tmp_timer
  tmp_timer="$(mktemp)"
  cat > "$tmp_timer" <<EOF
[Unit]
Description=Daily Raspberry Pi Shutdown and RTC Wake Schedule

[Timer]
OnCalendar=${calendar_spec}
AccuracySec=15s
Persistent=false

[Install]
WantedBy=timers.target
EOF
  chmod 0644 "$tmp_timer"
  mv "$tmp_timer" "$TIMER_FILE"

  systemctl daemon-reload

  if [ "$enabled" = "true" ]; then
    systemctl enable --now rpi-power-schedule.timer
  else
    systemctl disable --now rpi-power-schedule.timer 2>/dev/null || true
  fi

  logger -t rpi-power-schedule "Schedule updated: enabled=${enabled} shutdown=${shutdown_time} wake=${wake_time} tz=${timezone} days=${days}"
  echo "OK"
}

compute_next_wake_epoch() {
  local wake_time="$1"
  local tz="$2"
  local now target
  now="$(date +%s)"
  target="$(TZ="$tz" date -d "today ${wake_time}" +%s)"

  # Ensure wake time is at least 90 seconds in the future
  if [ "$target" -le $((now + 90)) ]; then
    target="$(TZ="$tz" date -d "tomorrow ${wake_time}" +%s)"
  fi

  echo "$target"
}

program_wakealarm() {
  local target_epoch="$1"

  if [ ! -w "$WAKEALARM_FILE" ]; then
    die "Hardware RTC wakealarm not available at ${WAKEALARM_FILE}"
  fi

  echo 0 > "$WAKEALARM_FILE"
  echo "$target_epoch" > "$WAKEALARM_FILE"

  local readback
  readback="$(cat "$WAKEALARM_FILE" | tr -d '[:space:]')"
  if [ "$readback" != "$target_epoch" ]; then
    die "RTC wakealarm verification failed (expected ${target_epoch}, got ${readback})"
  fi
}

cmd_run_sleep() {
  require_root
  load_conf

  validate_time "$WAKE_TIME"
  validate_timezone "$TIMEZONE"

  local target_epoch human_wake
  target_epoch="$(compute_next_wake_epoch "$WAKE_TIME" "$TIMEZONE")"
  human_wake="$(TZ="$TIMEZONE" date -d "@${target_epoch}" '+%Y-%m-%d %H:%M:%S %Z')"

  program_wakealarm "$target_epoch"
  if [ -x /usr/local/sbin/rpi-safe-shutdown ]; then
    logger -t rpi-power-schedule "RTC wakealarm set for ${human_wake} (epoch ${target_epoch}); running safe shutdown now."
    /usr/local/sbin/rpi-safe-shutdown --yes
  else
    logger -t rpi-power-schedule "RTC wakealarm set for ${human_wake} (epoch ${target_epoch}); powering off now."
    /sbin/poweroff
  fi
}

cmd_sleep_now() {
  require_root
  load_conf

  local wake_time="${1:-$WAKE_TIME}"
  local tz="${2:-$TIMEZONE}"

  validate_time "$wake_time"
  validate_timezone "$tz"

  local target_epoch human_wake
  target_epoch="$(compute_next_wake_epoch "$wake_time" "$tz")"
  human_wake="$(TZ="$tz" date -d "@${target_epoch}" '+%Y-%m-%d %H:%M:%S %Z')"

  program_wakealarm "$target_epoch"
  logger -t rpi-power-schedule "Manual sleep requested. RTC wakealarm set for ${human_wake} (epoch ${target_epoch}); starting safe shutdown in 3s."

  # Trigger safe shutdown via transient systemd timer so HTTP response completes cleanly
  if [ -x /usr/local/sbin/rpi-safe-shutdown ]; then
    systemd-run --unit=rpi-power-schedule-manual-off --on-active=3s /usr/local/sbin/rpi-safe-shutdown --yes >/dev/null 2>&1
  else
    systemd-run --unit=rpi-power-schedule-manual-off --on-active=3s /sbin/poweroff >/dev/null 2>&1
  fi
  echo "${target_epoch}"
}

cmd_clear_alarm() {
  require_root
  if [ ! -w "$WAKEALARM_FILE" ]; then
    die "Hardware RTC wakealarm not available at ${WAKEALARM_FILE}"
  fi
  echo 0 > "$WAKEALARM_FILE"
  logger -t rpi-power-schedule "RTC wakealarm cleared."
  echo "OK"
}

ACTION="${1:-}"
shift || true

case "$ACTION" in
  apply)
    cmd_apply "$@"
    ;;
  run-sleep)
    cmd_run_sleep "$@"
    ;;
  sleep-now)
    cmd_sleep_now "$@"
    ;;
  clear-alarm)
    cmd_clear_alarm "$@"
    ;;
  *)
    die "Unknown subcommand: ${ACTION}. Expected: apply | run-sleep | sleep-now | clear-alarm"
    ;;
esac
