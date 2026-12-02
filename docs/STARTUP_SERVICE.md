# Raspberry Pi Startup Service (`rpi-stat-tunnel`)

This document describes the `systemd` service configured to automatically launch `rpi_stat` (bound to `127.0.0.1` by default) and its Cloudflare Tunnel on Raspberry Pi boot.

> **Security Tip:** Keep `rpi_stat` bound to `127.0.0.1` when serving behind Cloudflare Tunnel and consider placing **Cloudflare Access** (Zero Trust) in front of the tunnel for an extra authentication layer before requests reach your Raspberry Pi.

## Overview

- **Service name:** `rpi-stat-tunnel.service`
- **Unit file:** `/etc/systemd/system/rpi-stat-tunnel.service`
- **Startup script:** `/home/<your-user>/rpi_stat/run_with_tunel.sh` (or custom wrapper script)
- **Runs as:** `<your-user>`
- **Boot target:** `multi-user.target` (waits for `network-online.target`)

## Service Configuration

`/etc/systemd/system/rpi-stat-tunnel.service`:

```ini
[Unit]
Description=rpi_stat and Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<your-user>
Group=<your-user>
WorkingDirectory=/home/<your-user>/rpi_stat
Environment=HOME=/home/<your-user>
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/home/<your-user>/rpi_stat/run_with_tunel.sh
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

## Useful Commands

### Start / Stop / Restart

- **Start the service now:**
  ```bash
  sudo systemctl start rpi-stat-tunnel
  ```
- **Stop the service:**
  ```bash
  sudo systemctl stop rpi-stat-tunnel
  ```
- **Restart the service:(After new changes to the application)**
  ```bash
  sudo systemctl restart rpi-stat-tunnel
  ```

### View Status & Logs

- **Check service status:**
  ```bash
  systemctl status rpi-stat-tunnel
  ```
- **Follow live logs (including the generated `trycloudflare.com` URL):**
  ```bash
  journalctl -u rpi-stat-tunnel -f
  ```
- **View recent logs (last 100 lines):**
  ```bash
  journalctl -u rpi-stat-tunnel -n 100 --no-pager
  ```

### Boot Configuration

- **Check if enabled on boot:**
  ```bash
  systemctl is-enabled rpi-stat-tunnel
  ```
- **Enable on boot:**
  ```bash
  sudo systemctl enable rpi-stat-tunnel
  ```
- **Disable on boot:**
  ```bash
  sudo systemctl disable rpi-stat-tunnel
  ```

### After Editing the Service File

Reload `systemd` and restart the service whenever `/etc/systemd/system/rpi-stat-tunnel.service` is modified:

```bash
sudo systemctl daemon-reload
sudo systemctl restart rpi-stat-tunnel
```
