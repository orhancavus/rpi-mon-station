# Raspberry Pi Startup Service (`rpi-stat`)

This document describes the `systemd` production service configured to run `rpi_stat` from an isolated release directory (`/opt/rpi_stat/current`) with persistent runtime configuration and data under `/var/lib/rpi_stat`, behind the standalone `cloudflared.service` named tunnel.

> **Security Tip:** Keep `rpi_stat` bound to `127.0.0.1:3000` when serving behind Cloudflare Tunnel and consider placing **Cloudflare Access** (Zero Trust) in front of the tunnel for an extra authentication layer before requests reach your Raspberry Pi.

## Overview

- **Service name:** `rpi-stat.service`
- **Unit file:** `/etc/systemd/system/rpi-stat.service`
- **Release directory:** `/opt/rpi_stat/current` (symlink to `/opt/rpi_stat/releases/<timestamp>-<sha>`)
- **Persistent state:** `/var/lib/rpi_stat/` (`.env`, `config/`, `data/`, `data/security-reports/`)
- **Startup script:** `/opt/rpi_stat/current/scripts/start-service.sh` (loads NVM and runs prebuilt `next start`; never rebuilds on restart)
- **Public tunnel:** `cloudflared.service` (independent named Cloudflare Tunnel forwarding to `http://127.0.0.1:3000`)
- **Runs as:** `<your-user>`

## One-Time Host Setup

```bash
sudo ./scripts/setup-prod-env.sh <your-user>
```

This creates `/opt/rpi_stat/releases`, `/var/lib/rpi_stat/{config,data,data/security-reports}`, copies existing runtime files non-destructively, and installs `/etc/systemd/system/rpi-stat.service`.

## Service Configuration

`/etc/systemd/system/rpi-stat.service`:

```ini
[Unit]
Description=rpi_stat Production Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<your-user>
Group=<your-user>
WorkingDirectory=/opt/rpi_stat/current
EnvironmentFile=/var/lib/rpi_stat/.env
Environment=HOME=/home/<your-user>
Environment=HOST=127.0.0.1
Environment=PORT=3000
Environment=NODE_ENV=production
Environment=RPI_STAT_ENV=production
Environment=RPI_STAT_CONFIG_DIR=/var/lib/rpi_stat/config
Environment=RPI_STAT_DATA_DIR=/var/lib/rpi_stat/data
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/opt/rpi_stat/current/scripts/start-service.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

## Useful Commands

### Deploy & Rollback

```bash
# Build a new release while prod stays up, swap symlink, restart (< 1s), and verify HTML+CSS:
./scripts/deploy-prod.sh

# Instant rollback to the previous release under /opt/rpi_stat/releases/:
./scripts/deploy-prod.sh --rollback
```

### Start / Stop / Restart, Boot & Logs

```bash
# Unified control CLI (auto-detects rpi-stat.service + cloudflared.service):
./rpi-stat.sh status
./rpi-stat.sh enable      # Enable app + tunnel on boot
./rpi-stat.sh disable     # Disable app + tunnel on boot
./rpi-stat.sh restart     # Restart service with live log watch & HTTP check
./rpi-stat.sh stop        # Stop app + tunnel (systemd & local)

# Direct systemd commands:
sudo systemctl status rpi-stat cloudflared
sudo systemctl restart rpi-stat
journalctl -u rpi-stat -f
journalctl -u rpi-stat -n 100 --no-pager
```

> **Legacy service note:** The older `rpi-stat-tunnel.service` (which rebuilt in-place and ran a `trycloudflare` Quick Tunnel via `ExecStart=<repo>/rpi-stat.sh start --tunnel`) is superseded by `rpi-stat.service` + `cloudflared.service` enabled on boot. Keep only one of `rpi-stat.service` or `rpi-stat-tunnel.service` enabled so they do not conflict on port `3000`.
