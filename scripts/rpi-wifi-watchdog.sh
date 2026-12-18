#!/usr/bin/env bash
set -euo pipefail

# Safe Wi-Fi self-healing watchdog for Raspberry Pi (NetworkManager / wlan0).
# - Never reboots the host.
# - Skips recovery if wired Ethernet (eth0) is connected.
# - Reconnects wlan0 via nmcli only after consecutive gateway probe failures
#   and respects a cooldown period to avoid reconnect thrashing.

IFACE="${WIFI_WATCHDOG_IFACE:-wlan0}"
FAIL_THRESHOLD="${WIFI_WATCHDOG_FAIL_THRESHOLD:-2}"
COOLDOWN_SEC="${WIFI_WATCHDOG_COOLDOWN_SEC:-600}"
STATE_DIR="/run/rpi-wifi-watchdog"
FAIL_FILE="${STATE_DIR}/fails"
LAST_RECOVER_FILE="${STATE_DIR}/last_recover"

mkdir -p "${STATE_DIR}"

log() {
  logger -t rpi-wifi-watchdog "$*" || true
  echo "[rpi-wifi-watchdog] $*"
}

# Skip if wired eth0 is actively connected
if nmcli -t -f DEVICE,STATE dev 2>/dev/null | grep -q "^eth0:connected$"; then
  rm -f "${FAIL_FILE}"
  exit 0
fi

# Skip if wlan0 device does not exist
if ! ip link show "${IFACE}" >/dev/null 2>&1; then
  exit 0
fi

# Determine default gateway (or fallback to router on wlan0 subnet)
GATEWAY="$(ip -4 route show dev "${IFACE}" default 2>/dev/null | awk '/default/ {print $3; exit}')"
if [[ -z "${GATEWAY}" ]]; then
  GATEWAY="$(ip -4 route show default 2>/dev/null | awk '/default/ {print $3; exit}')"
fi

probe_ok=false
if [[ -n "${GATEWAY}" ]]; then
  if ping -I "${IFACE}" -c 3 -W 2 "${GATEWAY}" >/dev/null 2>&1; then
    probe_ok=true
  fi
fi

# Secondary check against Cloudflare DNS if gateway ICMP is blocked or absent
if [[ "${probe_ok}" == "false" ]]; then
  if ping -I "${IFACE}" -c 2 -W 2 1.1.1.1 >/dev/null 2>&1; then
    probe_ok=true
  fi
fi

if [[ "${probe_ok}" == "true" ]]; then
  if [[ -f "${FAIL_FILE}" ]]; then
    prev_fails="$(cat "${FAIL_FILE}" 2>/dev/null || echo 0)"
    if [[ "${prev_fails}" -gt 0 ]]; then
      log "Connectivity restored on ${IFACE} (gateway=${GATEWAY:-unknown}) after ${prev_fails} failed check(s)."
    fi
    rm -f "${FAIL_FILE}"
  fi
  exit 0
fi

fails=0
if [[ -f "${FAIL_FILE}" ]]; then
  fails="$(cat "${FAIL_FILE}" 2>/dev/null || echo 0)"
fi
fails=$((fails + 1))
echo "${fails}" > "${FAIL_FILE}"
log "Gateway/WAN probe failed on ${IFACE} (gateway=${GATEWAY:-none}, consecutive_failures=${fails}/${FAIL_THRESHOLD})."

if [[ "${fails}" -lt "${FAIL_THRESHOLD}" ]]; then
  exit 0
fi

now_ts="$(date +%s)"
last_recover=0
if [[ -f "${LAST_RECOVER_FILE}" ]]; then
  last_recover="$(cat "${LAST_RECOVER_FILE}" 2>/dev/null || echo 0)"
fi

if (( now_ts - last_recover < COOLDOWN_SEC )); then
  remaining=$((COOLDOWN_SEC - (now_ts - last_recover)))
  log "Recovery skipped due to cooldown (${remaining}s remaining)."
  exit 0
fi

echo "${now_ts}" > "${LAST_RECOVER_FILE}"
log "Attempting non-destructive ${IFACE} reconnect via nmcli..."

# Ensure radio is on and try cycling the interface cleanly
nmcli radio wifi on >/dev/null 2>&1 || true
nmcli device disconnect "${IFACE}" >/dev/null 2>&1 || true
sleep 2
if nmcli device connect "${IFACE}" >/dev/null 2>&1; then
  log "Successfully triggered reconnect on ${IFACE}."
  rm -f "${FAIL_FILE}"
else
  log "nmcli device connect ${IFACE} returned non-zero; NetworkManager autoconnect will retry."
fi
