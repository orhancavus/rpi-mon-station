# Raspberry Pi End-to-End Accessibility — Executive Summary

Introduced in **`v1.23.0`**, the **Accessibility Monitor** (`Apps → Accessibility & Health`) provides continuous, end-to-end reachability monitoring and root-cause diagnostics for the Raspberry Pi and every application exposed through Cloudflare Tunnel. Rather than reporting only that a public URL timed out, it isolates *which layer failed*, persists multi-day uptime history and **Accessibility Incidents**, and pairs on-device diagnostics with off-device alerting.

> **Domain & Architecture References:** [GLOSSARY.md](../GLOSSARY.md) · [ADR 0003 — Unified 4-Layer Accessibility Monitor](adr/0003-accessibility-monitoring.md) · [External Canary Worker](../scripts/external-canary/README.md)

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Host["Raspberry Pi Host (60s Probe Cycle)"]
    L1["1. Wi-Fi / LAN - Interface, RSSI, TX Retries, Gateway RTT/Loss"]
    L2["2. WAN / DNS - External IP Reachability and DNS Latency"]
    L3["3. Cloudflare Tunnel - cloudflared Metrics: HA Connections and Edge PoPs"]
    L4["4. Applications - Dual-Path Probes: Local Origin vs Public URL"]
    Store["Persisted History - 24h Samples, 7d Rollups, 7d Incidents"]
    L1 --> L2 --> L3 --> L4 --> Store
  end

  subgraph External["Off-Device External Canary"]
    Worker["Cloudflare Worker Cron - Polls /api/ping and Public App URLs"]
    Alerts["Alert Channels - Telegram, ntfy.sh, Webhook, Heartbeat"]
    Worker --> Alerts
  end

  Store -->|"Transition Alerts and Heartbeat"| Alerts
  Worker -->|"HTTPS Liveness Probe"| L3
```

---

## 1. 4-Layer Root-Cause Isolation (**Connectivity Layers**)

Every 60 seconds, the Node.js background collector (`lib/accessibility.ts`, started from `instrumentation.ts`) probes four ordered **Connectivity Layers** and attributes degradation or outages to the lowest failing layer:

| Layer | What It Measures | Failure Isolated |
| :--- | :--- | :--- |
| **1. Wi-Fi / LAN** | Active default interface (`wlan0`/`eth0`), `/proc/net/wireless` signal (dBm, link %), TX retries, default gateway ICMP RTT & packet loss | Local radio drops, router congestion, disconnected interface |
| **2. WAN / DNS** | External WAN reachability (`1.1.1.1` RTT & loss), DNS resolution latency, active `/etc/resolv.conf` nameservers | ISP outage, router upstream drop, broken or stalled DNS resolver |
| **3. Cloudflare Tunnel** | Local `cloudflared` Prometheus metrics (`127.0.0.1:20241/metrics`) & `systemd` status: HA connection count (`4/4`), active edge PoPs, request/register errors | Stopped `cloudflared` daemon, dropped tunnel sessions, reduced HA redundancy |
| **4. Applications** | **Dual-Path App Probes** per configured service comparing **Local Origin** (`127.0.0.1:<port>`) vs. **Public Endpoint** (`https://...`) | Distinguishes local process/container crashes from tunnel or external routing issues |

### Dual-Path Diagnostic Matrix

| Local Origin | Public Endpoint | Diagnosis |
| :--- | :--- | :--- |
| Healthy | Healthy | End-to-end healthy |
| Unhealthy | Unhealthy | **Local App Down** — application process or container needs attention |
| Healthy | Unhealthy (Network OK) | **Tunnel / External Down** — local app is running, but public tunnel path failed |
| Healthy | Unhealthy (Wi-Fi/WAN Down) | **Host Network Down** — root cause is local network or ISP connectivity |

---

## 2. Uptime History, Incident Timeline & Dashboard UX

- **Unified Dashboard Screen (`app/components/AccessibilityTab.tsx`):**
  - **Overall Accessibility Banner:** Live status pill, inferred root-cause layer callout, `24h` and `7d` uptime percentages, active incident count, and role-aware actions (**Refresh** for all authenticated users; **Probe Now** via `POST /api/accessibility` for **Admin Profile**).
  - **4-Layer Pipeline Cards:** Side-by-side live telemetry for Wi-Fi/LAN, WAN/DNS, Cloudflare Tunnel, and Applications.
  - **Interactive Uptime Bar Timeline:** Toggleable **24 Hours** (30-minute buckets from 1-minute samples) and **7 Days** (3-hour buckets from hourly rollups) status strips with hover/tap window details.
  - **Dual-Path Application Matrix:** Per-service local vs. public HTTP status, latency, diagnosis banner, error callouts, and bounded response preview.
  - **7-Day Accessibility Incidents:** Reverse-chronological log of state transitions showing severity, root-cause layer, affected apps, start time, and downtime duration.
- **Flash-Friendly Persistence:** Persists atomically (`0600`) to `<RPI_STAT_DATA_DIR>/accessibility-history.json`, flushing every 5 cycles, immediately on incident transitions, and synchronously on graceful shutdown.
- **Hot-Reload Configuration:** New tunneled subdomains or local services are added by editing runtime `config/health-checks.json` (supporting optional `localUrl` alongside `url`) — no rebuild or restart required.

---

## 3. Hybrid Off-Device Alerting (**External Canary** & `/api/ping`)

An on-device monitor can record local outage history, but cannot send notifications if the Raspberry Pi loses power or Wi-Fi completely. `v1.23.0` solves this with a hybrid off-device layer:

- **Zero-Disclosure Liveness Endpoint (`GET /api/ping`):**
  - Implemented in `app/api/ping/route.ts` and exempted from session cookie auth in `proxy.ts`.
  - Returns strictly `{ "ok": true, "ts": "..." }` with `Cache-Control: no-store` and per-IP rate limiting — exposing zero hostname, version, or hardware telemetry.
  - Optionally enforces constant-time bearer validation (`Authorization: Bearer <PING_TOKEN>` or `X-Ping-Token`) when `PING_TOKEN` is set in `.env`.
- **Cloudflare Worker External Canary (`scripts/external-canary/`):**
  - Zero-dependency Cloudflare Worker (`worker.mjs`, `wrangler.toml.example`, `README.md`) running on a 2-minute Cron Trigger (`*/2 * * * *`).
  - Probes all configured public endpoints (such as `/api/ping` and other tunneled application health URLs) from Cloudflare's edge.
  - Uses optional Cloudflare KV (`CANARY_KV`) to track consecutive failures and alert only on `DOWN` / `RECOVERED` transitions (including total outage duration).
- **Supported Notification & Heartbeat Channels** (available in both `rpi_stat` via `.env` and the Cloudflare Worker):
  - **Telegram Bot API** (`ACCESSIBILITY_TELEGRAM_BOT_TOKEN` + `ACCESSIBILITY_TELEGRAM_CHAT_ID`)
  - **ntfy.sh Push** (`ACCESSIBILITY_NTFY_URL` + optional `ACCESSIBILITY_NTFY_TOKEN`)
  - **Generic JSON Webhook** (`ACCESSIBILITY_WEBHOOK_URL`)
  - **Dead-Man's-Switch Heartbeat** (`ACCESSIBILITY_HEARTBEAT_URL`, e.g., Healthchecks.io)

---

## 4. Recommended Host Resilience Baseline (Wi-Fi-Only Deployments)

For Raspberry Pi hosts operating exclusively over Wi-Fi behind Cloudflare Tunnel, pair the **Accessibility Monitor** with these host-level settings to prevent radio sleep and UDP tunnel stalls:

1. **Disable Wi-Fi Power Save:** Set `wifi.powersave = 2` in NetworkManager so the wireless driver does not sleep and drop keepalives or DNS packets.
2. **Use Resilient Upstream DNS:** Configure reliable public resolvers (`1.1.1.1`, `8.8.8.8`) ahead of the local router fallback and remove unneeded `.home` search domains in host/Docker DNS configs.
3. **Prefer HTTP/2 (TCP) for `cloudflared`:** Run `cloudflared` with `--protocol http2` instead of default QUIC (UDP) to tolerate wireless jitter and packet retries cleanly.
4. **Enable Non-Rebooting Wi-Fi Self-Healing:** Install `scripts/rpi-wifi-watchdog.sh` as a `systemd` timer to reconnect `wlan0` via `nmcli` after consecutive gateway probe failures (with cooldown and Ethernet awareness, never forcing a hard reboot).

---

## Key Files & Endpoints

| Component | Path |
| :--- | :--- |
| Background Collector & Alert Dispatcher | `lib/accessibility.ts`, `lib/accessibility-shared.ts` |
| Startup Registration | `instrumentation.ts` |
| Authenticated Status & Probe API | `app/api/accessibility/route.ts` (`GET`, Admin `POST`) |
| Zero-Disclosure Liveness API | `app/api/ping/route.ts` (`GET`) |
| Unified Dashboard UI | `app/components/AccessibilityTab.tsx`, `app/components/navigation.ts` |
| Dual-Path Service Schema | `lib/health.ts`, `config/health-checks.example.json` |
| Cloudflare Worker External Canary | `scripts/external-canary/worker.mjs`, `wrangler.toml.example`, `README.md` |
| Wi-Fi Self-Healing Watchdog | `scripts/rpi-wifi-watchdog.sh` |
| Environment Template | `.env.example` |
