# Changelog

All notable changes to `rpi_stat` (Raspberry Pi System Monitor) are documented in this file.

For detailed security hardening notes (`v1.2.0` – `v1.7.0`), see [docs/SECURITY_CHANGELOG.md](docs/SECURITY_CHANGELOG.md).

## [1.27.1] - 2026-12-30

### Changed
- **Unified App & Tunnel Lifecycle CLI (`rpi-stat.sh`):**
  - Consolidated the root operational scripts (`start-prod.sh`, `run_with_tunel.sh`, `restart-tunnel.sh`) plus graceful stop, status, and boot-service management into a single `rpi-stat.sh` CLI supporting `start` (with `--tunnel`, `--host`, `--port`, `--build-only`, `--no-build`, `--no-stop`, `--systemd`), `stop` (systemd + local wrappers, Next.js servers, and `cloudflared` quick tunnels with `--app-only`, `--tunnel-only`, `--keep-cloudflared-service`, `--local-only`, `--systemd-only`, `--include-systemd`, `--timeout`, `--dry-run`), `restart` (auto-detecting `rpi-stat.service` vs legacy `rpi-stat-tunnel.service`, live `journalctl` wait, and local/`PUBLIC_URL` HTTP checks), `status` (runtime + boot state, listeners, local processes, and HTTP health), `enable`/`disable` (boot auto-start management), and `build`.
  - Updated `package.json` (`start:prod`), `scripts/deploy-prod.sh` (`--in-place`), `scripts/security-check.mjs` (`/rpi-stat.sh` and `/install.sh` probes plus LAN isolation hint), `scripts/setup-prod-env.sh`, `install.sh`, `.env.example`, `README.md`, `docs/STARTUP_SERVICE.md`, `docs/DEPLOYMENT_STANDARD.md`, and `docs/TESTING_STANDARD.md` to use `./rpi-stat.sh`.

## [1.27.0] - 2026-12-27

### Added
- **Functional & Technical Changelog Editions (`Tools → Release History`):**
  - Added root `CHANGELOG.functional.md` with full 1-to-1 version parity (`v1.0.0` – `v1.27.0`) written in plain user-facing English without file paths, API routes, script names, or code identifiers.
  - Extended `lib/changelog.ts` (`getChangelogData()`) to parse both `CHANGELOG.functional.md` and `CHANGELOG.md` and return `defaultEdition` plus `editions: { functional, technical }` (preserving backward-compatible top-level fields) in a single `GET /api/changelog` payload.
  - Added a hydration-safe `Functional` | `Technical` segmented edition switcher (`useSyncExternalStore` + `localStorage`, defaulting to `Functional`) in `app/components/ReleaseHistoryTab.tsx` so search, category filtering, release/change counts, `Raw Markdown`, `Copy`, and `Download (.md)` (`rpi_stat-vX.Y.Z-CHANGELOG.functional.md` vs `rpi_stat-vX.Y.Z-CHANGELOG.md`) switch instantaneously.
  - Updated `app/components/navigation.ts`, `GLOSSARY.md` (**Release History**, **Functional Changelog**, **Technical Changelog**), `docs/DEVELOPMENT_STANDARD.md`, and `docs/DEPLOYMENT_STANDARD.md` so both changelogs stay in lockstep on future releases.

## [1.26.0] - 2026-12-27

### Added
- **Speed Test Tool (`Tools → Speed Test`):**
  - Added an **Admin Profile**-only **Speed Test** sub-tab (`app/components/SpeedTestTab.tsx`, registered as `speed-test` right after `Network Scans` in `app/components/navigation.ts` and wired into `app/components/RaspberryPiStats.tsx`) with a one-click **Run Speed Test** trigger, live progress log, elapsed timer, mid-run **Cancel Run** button, inline dismissible failed/cancelled banner with **Retry**, 4 mobile-friendly KPI cards (Download, Upload, Loaded Latency/RPM, External & Gateway Ping) with run-over-run delta badges, connection/findings summary pills, `MarkdownReport` viewer (`Rendered`/`Raw`, `Copy .md`, timestamped `Download .md`), and selectable 20-report history with delete support.
  - Added asynchronous single-concurrency execution and defensive `--md-style basic` Markdown parsing (`lib/speed-test.ts`, `app/api/speed-test/route.ts`, `app/api/speed-test/[id]/route.ts`, enforced in `proxy.ts`) invoking local `netdiag scan --count 20 --output summary.md --md-style basic` (resolved via `NETDIAG_BIN` → `PATH` → `$HOME/.local/bin/netdiag`, documented in `.env.example` and `lib/runtime-paths.ts`) inside an ephemeral `NETDIAG_EXPORT_DIR` with sanitized environment variables, a 120-second hard timeout, process-group `SIGTERM`/`SIGKILL` cancellation, NetDiag SQLite session sync preserved, and atomic persistence of up to 20 completed **Speed Test Reports** under `<RPI_STAT_DATA_DIR>/speed-tests/`.
  - Updated `GLOSSARY.md` with **Speed Test**, **Speed Test Run**, and **Speed Test Report** vocabulary and recorded `docs/adr/0006-speed-test-via-local-netdiag-cli.md`.

## [1.25.0] - 2026-12-19

### Added
- **Active Tunnels Telemetry Portlet (`Status → System Telemetry`):**
  - Added a read-only **Active Tunnels** portlet (`app/components/ActiveTunnelsPortlet.tsx`, registered as `active-tunnels` in `lib/portlet-layout-shared.ts` and wired into `app/components/RaspberryPiStats.tsx`) visible to both **Read-Only Profile** and **Admin Profile** sessions, with `active/total`, `Failed`, and `Stopped` status pills plus `All` / `System` / `Docker` source filter tabs.
  - Added a multi-provider tunnel & VPN discovery collector (`lib/tunnels.ts`, integrated into `lib/system.ts` → `GET /api/system` with a 5-second `SingleFlightCache`) supporting **Cloudflare Tunnel**, **WireGuard**, **Tailscale**, **OpenVPN**, and **ZeroTier** across active/failed/enabled `systemd` services (using NTP-safe `ActiveEnterTimestampMonotonic` uptime), the full unsliced Docker container inventory, cgroup-deduplicated stray host processes, and kernel VPN network interfaces (`wg*`, `tailscale*`, `tun*`, `zt*`).
  - Enriched active host `cloudflared` entries with local Prometheus HA connection counts and edge PoP codes (`CLOUDFLARED_METRICS_URL`) and allowlisted safe protocol tokens (`http2`, `quic`, `auto`) without ever reading or exposing tunnel tokens, credentials, or raw command lines.
  - Updated `GLOSSARY.md` with **Active Tunnels Portlet**, **Host Tunnel**, and **Container Tunnel** vocabulary and recorded `docs/adr/0005-active-tunnels-telemetry-portlet.md`.

## [1.24.1] - 2026-12-19

### Fixed
- **Preserve Docker `restart: unless-stopped` Auto-Start Across Safe Shutdown (`scripts/safe-shutdown.sh`, `docs/adr/0004-safe-shutdown-detached-helper.md`):**
  - Replaced per-container `docker stop` calls on the default shutdown/reboot/sleep path with graceful `systemctl stop docker.socket docker.service` teardown (when Docker is systemd-managed and `live-restore` is disabled), preventing Docker from marking running containers (including app stacks, databases, and Docker `cloudflared` tunnels) as manually stopped so they automatically start back up on the next Raspberry Pi boot.
  - Scoped stray host `cloudflared` process cleanup (`find_host_cloudflared_pids`) via `/proc/<pid>/cgroup` so containerized `cloudflared` processes are excluded from host `SIGTERM` signals.

## [1.24.0] - 2026-12-19

### Added
- **Safe Shutdown & Safe Reboot Controls (`Tools → Power & Shutdown`):**
  - Added an Admin-only **Safe Shutdown & Safe Reboot** card (`app/components/SafeShutdownCard.tsx`, integrated into `app/components/PowerScheduleTab.tsx` and renamed to **Power & Shutdown** in `app/components/navigation.ts`) with two-step inline confirmation, a live **Shutdown Preflight** view (active `systemd` tunnels, Docker `cloudflared` containers, host services, expandable running Docker containers, and armed RTC wakealarm indicator), a 5-second cancellable countdown banner, and automatic `/api/ping` reconnect polling for **Safe Reboot**.
  - Added backend helper wrapper and Admin-only CSRF-protected API (`lib/safe-shutdown.ts`, `app/api/safe-shutdown/route.ts`, enforced in `proxy.ts`) invoking `/usr/local/sbin/rpi-safe-shutdown` via passwordless allowlisted `sudo -n` with fixed non-parameterized flags (`--preflight`, `--schedule-shutdown`, `--schedule-reboot`, `--cancel-scheduled`).
  - Extended `scripts/safe-shutdown.sh` with structured JSON `--preflight`, `--clear-wakealarm`, 5-second **Detached Shutdown Job** scheduling (`systemd-run --unit=rpi-safe-shutdown-job --on-active=5s`), and `--cancel-scheduled` support so HTTP responses complete cleanly before `cloudflared.service` and `rpi-stat.service` are stopped outside the server's cgroup.
  - Updated `GLOSSARY.md` with canonical Host Power & Safe Shutdown vocabulary and recorded `docs/adr/0004-safe-shutdown-detached-helper.md`.

### Changed
- **Power Schedule Safe Teardown Delegation (`scripts/rpi-power-schedule-ctl.sh`):**
  - Updated scheduled `run-sleep` and manual `sleep-now` to delegate poweroff to `/usr/local/sbin/rpi-safe-shutdown --yes` (preserving the armed hardware RTC wakealarm) when installed, ensuring nightly sleep also closes Cloudflare Tunnels and Docker containers cleanly before powering off.

## [1.23.2] - 2026-12-19

### Added
- **Safe Tunnel & Raspberry Pi Shutdown Script (`scripts/safe-shutdown.sh`):**
  - Added an interactive and automation-ready shutdown helper that closes host `systemd` Cloudflare Tunnels (`cloudflared.service`), dynamically discovers and stops Docker `cloudflared` tunnel containers, stops `rpi-wifi-watchdog` and `rpi-stat.service` cleanly so persisted telemetry/accessibility history flushes on `SIGTERM`, gracefully stops remaining Docker containers with a configurable timeout (default `30s`), syncs filesystems, and runs `systemctl poweroff` (with `--dry-run`, `--stop-only`, `--reboot`, `--skip-docker-apps`, and `--yes` flags).

## [1.23.1] - 2026-12-18

### Added
- **End-to-End Accessibility Documentation (`docs/ACCESSIBILITY_MONITORING.md`):**
  - Added an executive summary document covering the 4-layer **Connectivity Layers** architecture (with Mermaid flowchart), **Dual-Path App Probe** diagnostic matrix, 24h/7d uptime and **Accessibility Incident** persistence, `/api/ping` and Cloudflare Worker **External Canary** alerting, and Wi-Fi-only Raspberry Pi host resilience recommendations.

## [1.23.0] - 2026-12-18

### Added
- **Unified 4-Layer Accessibility Monitor (`Apps → Accessibility & Health`):**
  - Upgraded `Apps → Health Checks` into a modular **Accessibility Monitor** (`app/components/AccessibilityTab.tsx`, registered in `app/components/navigation.ts` and wired into `app/components/RaspberryPiStats.tsx`) tracking end-to-end reachability across four **Connectivity Layers**: `Wi-Fi / LAN` (interface state, signal dBm, TX retries, gateway RTT/loss), `WAN / DNS` (external reachability, DNS resolution latency, resolvers), `Cloudflare Tunnel` (local `cloudflared` Prometheus HA connections, edge PoPs, error counts), and `Applications`.
  - Added a 60-second background probe collector (`lib/accessibility.ts`, `lib/accessibility-shared.ts`, started from `instrumentation.ts`) persisting 24 hours of 1-minute samples, 7 days of hourly uptime rollups, and **Accessibility Incidents** with inferred root-cause layer and duration atomically to `<RPI_STAT_DATA_DIR>/accessibility-history.json` (`lib/runtime-paths.ts`).
  - Added **Dual-Path App Probes** (`lib/health.ts`, `config/health-checks.example.json`) supporting an optional `localUrl` alongside public tunnel `url` per service so the dashboard isolates local app/container crashes from Cloudflare Tunnel or host network outages.
  - Added authenticated `GET /api/accessibility` and Admin-only CSRF-protected `POST /api/accessibility` (`app/api/accessibility/route.ts`, enforced in `proxy.ts`) for live status and on-demand probe triggers.
  - Added optional outbound incident/recovery alerts (**Telegram Bot API**, **ntfy.sh**, **Generic JSON Webhook**) and **Dead-Man's-Switch Heartbeat** support configured strictly via `.env` (`.env.example`).
- **Zero-Disclosure Liveness Endpoint & External Canary (`app/api/ping/route.ts`, `scripts/external-canary/`):**
  - Added `GET /api/ping` (exempted from cookie auth in `proxy.ts`, per-IP rate-limited, `NO_STORE_HEADERS`, optional constant-time `PING_TOKEN` bearer validation) returning only `{ ok, ts }` for off-device reachability probes.
  - Added a zero-dependency Cloudflare Worker **External Canary** (`scripts/external-canary/worker.mjs`, `wrangler.toml.example`, `README.md`) running on a Cron Trigger with optional KV transition tracking and Telegram/ntfy/webhook/heartbeat notifications.
- **Wi-Fi Self-Healing Watchdog & Domain Documentation:**
  - Added `scripts/rpi-wifi-watchdog.sh` for safe, non-rebooting NetworkManager `wlan0` recovery on Wi-Fi-only Raspberry Pi hosts.
  - Updated `GLOSSARY.md` with canonical Accessibility & Connectivity vocabulary and recorded `docs/adr/0003-accessibility-monitoring.md`.

## [1.22.1] - 2026-12-14

### Security
- **Bubblewrap (`bwrap`) Sandboxing for Link Analyzer (`lib/link-analyzer.ts`, `lib/runtime-paths.ts`, `app/components/LinkAnalyzerTab.tsx`):**
  - Wrapped every `agy` execution inside an OS-level `bwrap --unshare-pid --die-with-parent --new-session` filesystem and PID namespace sandbox with read-only `/usr` + minimal `/etc` TLS/DNS/NSS mounts, empty tmpfs `$HOME` and `/tmp`, read-only Skill Runtime Pack + `agy` binary, and read-write access restricted to `$HOME/.gemini/antigravity-cli` and the job's ephemeral temp directory (hiding `/var/lib/rpi_stat/.env`, `~/.ssh`, and host repositories).
  - Fails closed (`bwrapDetected: false`) when `bwrap` is unavailable, adds optional `BWRAP_BIN` configuration (`.env.example`), updates the UI runtime badge (`agy + bwrap Ready`), and updates `docs/adr/0002-link-analyzer-async-agy-execution.md`.
- **Tiered Login Lockout with Restart Persistence (`lib/rate-limit.ts`, `app/api/auth/route.ts`, `lib/runtime-paths.ts`):**
  - Enforced a **5-minute lockout** (`HTTP 429`, `lockoutTier: "short"`, `Retry-After`) after **10 failed login attempts** from an IP, and a **full-day lockout** until local midnight (`lockoutTier: "daily"`) after **20 total unsuccessful attempts** in the same calendar day (alongside global distributed brute-force caps).
  - Persisted lockout state atomically to `<RPI_STAT_DATA_DIR>/auth-rate-limit.json` (`0600`) so active daily bans survive server restarts.

## [1.22.0] - 2026-12-14

### Added
- **Link Analyzer Tool (`Tools → Link Analyzer`):**
  - Added an Admin-only **Link Analyzer** sub-tab (`app/components/LinkAnalyzerTab.tsx`, registered in `app/components/navigation.ts` and `app/components/RaspberryPiStats.tsx`) that investigates public HTTP/HTTPS web URLs using the `link-architecture-investigator` workflow and renders the resulting **Architecture Report** with Rendered/Raw Markdown toggle, Copy `.md`, Download `.md`, Re-analyze, Delete, and up to 20 persisted reports.
  - Added asynchronous single-concurrency job execution (`lib/link-analyzer.ts`, `app/api/link-analyzer/route.ts`, `app/api/link-analyzer/[id]/route.ts`, enforced in `proxy.ts`) invoking local `agy --print --output-format stream-json` inside an ephemeral scratch directory with sanitized environment variables, DNS/IP SSRF blocking, prompt-injection isolation for optional focus notes, live step progress streaming, a 5-minute timeout with process-group cancellation, and automatic recovery for interrupted jobs across restarts.
  - Added Git-tracked **Skill Runtime Pack** (`scripts/link-analyzer/`) containing `SKILL.md`, `references/report-template.md`, and `scripts/analyze_bundles.py` so isolated `/opt/rpi_stat/current` releases stay self-contained (with optional `AGY_BIN` and `LINK_ANALYZER_SKILL_DIR` overrides in `lib/runtime-paths.ts` and `.env.example`).
  - Added client-side **Mermaid Diagram** renderer (`app/components/MermaidDiagram.tsx`, dynamic `mermaid` import in strict mode with `htmlLabels: false`, sanitized DOM SVG mounting with zero `dangerouslySetInnerHTML`, Light/Dark theme tracking, Code/Diagram toggle, Copy button, and raw fallback).
  - Updated `GLOSSARY.md` with canonical Link Analysis domain terms and recorded architectural decision record `docs/adr/0002-link-analyzer-async-agy-execution.md`.

### Changed
- **Richer Markdown Report Rendering (`app/components/MarkdownReport.tsx`):**
  - Extended `MarkdownReport` to parse and render fenced code blocks (with syntax-labeled copyable code blocks and visual Mermaid diagrams), blockquotes, and ordered lists alongside existing headings, tables, status badges, and unordered lists.
- **ESLint Isolated Build Ignore (`eslint.config.mjs`):**
  - Added `.next-*/**` to ESLint global ignores so isolated `.next-dev` builds do not interfere with `npm run lint`.

## [1.21.1] - 2026-12-10

### Added
- **Isolated Production Service Tooling (`scripts/setup-prod-env.sh`, `scripts/start-service.sh`):**
  - Added one-time, idempotent host setup script `scripts/setup-prod-env.sh` to provision `/opt/rpi_stat/releases`, migrate `.env`, `config/*.json`, `data/metrics-history.json`, and `security-reports/*` non-destructively into `/var/lib/rpi_stat`, and install the standalone `rpi-stat.service` unit.
  - Added lightweight `scripts/start-service.sh` launcher for `systemd` that loads NVM and runs prebuilt `next start` directly without rebuilding on restart (< 1s startup).

### Changed
- **Release-Directory Deploy, Instant Rollback & Commit Hash Fallback (`scripts/deploy-prod.sh`, `lib/changelog.ts`):**
  - Enhanced `scripts/deploy-prod.sh` to auto-detect `/opt/rpi_stat/current` (defaulting to `rpi-stat`), write `.release-commit` markers, support `--no-restart` for initial cutover, and provide instant `--rollback` to the previous prebuilt release.
  - Updated `lib/changelog.ts` (`getGitShortCommitHash()`) to fall back to `.release-commit` / `RPI_STAT_COMMIT_HASH` when running from `git archive` release directories without `.git`.
  - Updated `docs/STARTUP_SERVICE.md` and `docs/DEPLOYMENT_STANDARD.md` for the separated `/opt/rpi_stat` + `/var/lib/rpi_stat` + `rpi-stat.service` architecture.

## [1.21.0] - 2026-12-10

### Added
- **Dev / Prod Environment Separation & Isolated Dev Workflow (`lib/runtime-paths.ts`, `next.config.ts`, `package.json`):**
  - Added centralized runtime path and environment resolution (`lib/runtime-paths.ts`) supporting optional `RPI_STAT_CONFIG_DIR`, `RPI_STAT_DATA_DIR`, and `RPI_STAT_ENV` variables with full backward compatibility across `lib/actions.ts`, `lib/health.ts`, `lib/dashboard-layout.ts`, `lib/metrics-history.ts`, `lib/security-check.ts`, and `lib/network-scans.ts` (including child-process environment sanitization).
  - Added validated `NEXT_DIST_DIR` support in `next.config.ts` and an isolated `npm run dev:isolated` script (`127.0.0.1:3001`, `.next-dev/`, `.dev-data/`, `.dev-config/`) so local development never overwrites live production `.next/` assets or runtime data.
  - Added an amber **`DEV`** environment badge in the mobile sticky header, mobile drawer, and desktop top banner (`app/page.tsx`, `app/components/RaspberryPiStats.tsx`) when running in development mode.
- **Safe Production Deploy Script (`scripts/deploy-prod.sh`):**
  - Added `scripts/deploy-prod.sh` with `--dry-run`, automatic `tsc` + `eslint` pre-checks, post-deploy HTML (`HTTP 200`) + `/_next/static/chunks/*.css` (`HTTP 200`, `text/css`) verification, and a `--prod-dir` release-directory mode (`releases/<ts>-<sha>` + atomic `current` symlink swap + automatic rollback on verification failure).
  - Updated `.env.example`, `.gitignore`, `tsconfig.json`, `docs/TESTING_STANDARD.md`, and `docs/DEPLOYMENT_STANDARD.md`.

## [1.20.0] - 2026-12-10

### Added
- **Raspberry Pi 5 Onboard LED Controls (`Status → System Telemetry`):**
  - Added an **Onboard LEDs** standard Telemetry Portlet (`app/components/OnboardLedsPortlet.tsx`, registered as `onboard-leds` in `lib/portlet-layout-shared.ts` and `app/components/RaspberryPiStats.tsx`) with independent **ACT** (green activity, `mmc0`) and **PWR** (red power, `default-on`) On/Off switches, live kernel trigger badges, compact shrunk summary (`ACT On • PWR Off`), graceful read-only/unavailable states, and an inline **Unlock Admin** prompt for Read-Only sessions.
  - Added server-side LED state reader and controller (`lib/leds.ts`), authenticated `GET /api/leds` and Admin-only CSRF-protected `POST /api/leds` (`app/api/leds/route.ts`, enforced in `proxy.ts`), live read-only LED status in `/api/system` (`lib/system.ts`), and a strictly allowlisted root helper (`scripts/rpi-leds-ctl.sh`) with `/etc/rpi-leds.conf` + `rpi-leds.service` reboot persistence.
  - Added project domain vocabulary in `GLOSSARY.md` and architectural decision record `docs/adr/0001-onboard-led-control-via-sysfs-helper.md`.

### Changed
- **Status-Scoped Shrunk Telemetry Bar (`app/components/RaspberryPiStats.tsx`):**
  - Restricted the `"Top Telemetry Metrics"` shrunk-portlet strip to the `Status` navigation group so Telemetry portlets stay hidden when switching to **Apps** or **Tools**.

## [1.19.1] - 2026-12-03

### Changed
- **Updated README Hero Previews & Rounded Screenshot Assets**:
  - Added updated Dark and Light main dashboard screenshots (`public/rpi-mon-station-dark-main.png`, `public/rpi-mon-station-light-main.png`) showcasing the 24-hour inline KPI sparklines and `24h Trends` sub-tab, and updated the theme-aware `<picture>` hero preview in `README.md`.
  - Applied consistent `48px` transparent rounded corners across all README preview images (`public/rpi-mon-station-dark-main.png`, `public/rpi-mon-station-light-main.png`, `public/rpi-mon-station-dark.png`, `public/rpi-mon-station-light.png`).

### Removed
- **Legacy Screenshot Asset**:
  - Removed the unused legacy `public/rpi_system_monitor.png` screenshot.

## [1.19.0] - 2026-12-03

### Added
- **24-Hour Telemetry Trends & Inline KPI Sparklines (`Status → 24h Trends`)**:
  - Added a lightweight server-side 24-hour metrics collector (`lib/metrics-history.ts`, started automatically via Next.js 16 `instrumentation.ts`) sampling **SoC Temp**, **Cooler Fan**, **CPU Usage** (true interval `os.cpus()` tick delta), and **Memory** every 60 seconds (up to 1,440 rolling points) with SD-card-friendly atomic persistence to `data/metrics-history.json` (flushed every 5 minutes and on graceful shutdown).
  - Added authenticated `GET /api/metrics-history` endpoint (`app/api/metrics-history/route.ts`) supporting optional `?range=1h|6h|12h|24h` filtering with `NO_STORE_HEADERS` and SSR preloading in `app/page.tsx`.
  - Embedded compact pure-SVG 24h area sparklines (`app/components/MetricSparkline.tsx`) inside the **SoC Temp**, **Cooler Fan**, **CPU Usage**, and **Memory** KPI portlets with `Min – Max` summaries and click-to-focus navigation into `24h Trends`.
  - Added a dedicated `Status → 24h Trends` sub-page (`app/components/TelemetryTrendsTab.tsx`, registered in `app/components/navigation.ts`) with `1h / 6h / 12h / 24h` range switching, pointer/touch scrub inspection, `MIN / AVG / MAX` summary cards, Light & Dark theme support, and honest offline-gap rendering (`lib/metrics-history-shared.ts`).

## [1.18.0] - 2026-12-03

### Added
- **Enhanced Local LAN Discovery, Single-Host Security Inspect & Watch Mode (`Tools → Network Scans`)**:
  - Added automatic **mDNS / DNS-SD service discovery** (`avahi-browse`) and IEEE 802 **Private / Randomized MAC** detection in `lib/network-scans.ts`, enriching discovered devices with `.local` hostnames, device models, and friendly service badges (`AirPlay`, `Chromecast`, `Home Assistant`, `HomeKit`, `Printer`, `SSH`, `SMB`, `ESPHome`, etc.).
  - Upgraded **Deep Scan** mode with Linux NSS (`getent hosts`) hostname resolution and `nmap -sT -sV --version-light` across 23 common LAN ports for service version detection and banner/CPE OS inference.
  - Added single-host **Security Profile (`Inspect`)** endpoint (`POST /api/network-scans/inspect`, Admin-only + CSRF + local-subnet validated) and modal in `app/components/NetworkScansTab.tsx` scanning 44 security-relevant TCP ports (including Docker API, Telnet, FTP, Redis, MongoDB, Elasticsearch, Memcached, RDP, VNC, SMB) with rule-based `HIGH` / `MEDIUM` / `INFO` findings.
  - Added a non-overlapping **Watch** mode toggle in `app/components/NetworkScansTab.tsx` that periodically compares consecutive scans and reports live `NEW`, `ONLINE`, `OFFLINE`, and `CHANGED` device events.

## [1.17.0] - 2026-12-03

### Changed
- **Simplified Local Raspberry Pi Network Scans (`Tools → Network Scans`)**:
  - Replaced the remote laptop polling/push agent workflow with a direct, zero-config local LAN scanner (`lib/network-scans.ts`) that automatically detects the Raspberry Pi's active network interface, subnet, gateway, and optional Wi-Fi SSID.
  - Supports **Quick (Active Devices)** and **Full (Devices + Common Open Ports)** modes using local `nmap` XML parsing with a built-in Linux `ping`/ARP/TCP fallback, automatic MAC/vendor enrichment via `ip neigh` and OUI lookup, `This Pi`/`Gateway` badges, search filtering, and CSV/JSON export in `app/components/NetworkScansTab.tsx`.
  - Consolidated the network scan backend into a single Admin-only `GET`/`POST /api/network-scans` route (`app/api/network-scans/route.ts`).

### Removed
- **Remote Laptop Agent Machinery**:
  - Removed `scripts/remote-scan-agent.py`, `scripts/generate-agent-token.mjs`, `lib/remote-scans.ts`, `lib/remote-scan-auth.ts`, the `/api/network-scans/agent/*` and `/api/network-scans/jobs` endpoints, and the `REMOTE_SCAN_AGENT_TOKEN_HASH` proxy/env configuration.

## [1.16.0] - 2026-12-03

### Added
- **Power Schedule Control Panel (`Tools → Power Schedule`)**:
  - Added an Admin-only **Power Schedule** tab (`app/components/PowerScheduleTab.tsx`, registered in `app/components/navigation.ts` and `app/components/RaspberryPiStats.tsx`) to configure automated daily/weekday shutdowns via `systemd` timers and hardware RTC power-on via Raspberry Pi 5 `/sys/class/rtc/rtc0/wakealarm`.
  - Added server-side schedule management (`lib/power-schedule.ts`), Admin-protected API endpoint (`app/api/power-schedule/route.ts`, enforced in `proxy.ts` with CSRF + `no-store` headers), and a strictly validated privileged system helper (`scripts/rpi-power-schedule-ctl.sh`) supporting schedule updates, clearing pending RTC wake alarms, immediate confirmed sleep with RTC wake, and recent `journalctl` activity logs.

## [1.15.0] - 2026-12-03

### Added
- **One-Line Installer & Updater (`install.sh`)**:
  - Added an idempotent `install.sh` script supporting `curl -fsSL ... | bash` installation and updates with prerequisite checks (`git`, `openssl`, `node >= 20`, `npm`), interactive `/dev/tty` salted `scrypt` password hashing into a `chmod 600` `.env`, clean production builds, and optional `systemd` service configuration (`--host`, `--port`, `--dir`, `--service`, `--no-service`, `--service-name`, `--skip-build`).
  - Documented the **Quick Install (One-Line)** workflow and download-before-running alternative in `README.md`.

## [1.14.1] - 2026-12-03

### Changed
- **README Theme Previews & `rpi-mon-station` Branding Polish**:
  - Added theme-aware Dark and Light dashboard screenshots (`public/rpi-mon-station-dark.png`, `public/rpi-mon-station-light.png`) with an automatic `<picture>` hero preview and a collapsible side-by-side comparison table in `README.md`.
  - Updated remaining public-facing documentation examples (PM2, systemd, project tree) in `README.md` and placeholder URLs/service references in `app/components/NetworkScansTab.tsx` and `scripts/generate-agent-token.mjs` to `rpi-mon-station`.

## [1.14.0] - 2026-12-02

### Changed
- **Public Repository Release (`rpi-mon-station`)**:
  - Published the sanitized codebase as a public GitHub repository (`https://github.com/orhancavus/rpi-mon-station`) with a clean commit history and `main` as the default branch.
  - Updated repository URLs and clone instructions in `README.md`, `package.json`, and `docs/DEPLOYMENT_STANDARD.md`, and replaced example LAN IP values in `README.md` and `.env.example` with `<your-lan-ip>` placeholders.

## [1.13.1] - 2026-12-02

### Security
- **Public-Release Privacy Sanitization**:
  - Replaced remaining personal domain examples in `app/components/SecurityCheckTab.tsx` and `lib/security-check.ts` with generic `https://rpi.example.com` placeholders.
  - Updated `restart-tunnel.sh` to read `PUBLIC_URL` dynamically from the shell environment or local gitignored `.env` instead of using a hardcoded default, and documented the optional `PUBLIC_URL` variable in `.env.example`.

## [1.13.0] - 2026-12-02

### Added
- **Release History Update Check & Cache-Clearing Refresh**:
  - Added client-side version/build comparison and cache-busting reload helpers in `lib/client-refresh.ts` (`compareAppVersions`, `refreshAppWithCacheBust`, `cleanupCacheBustParams`) that clear browser Cache Storage entries, update/unregister Service Workers, force-revalidate the document with `cache: "reload"`, and navigate with cache-busting parameters before cleaning the URL.
  - Added a **`Check for Updates`** action and an automatic **`New version available`** banner with **`Update & Refresh`** in `app/components/ReleaseHistoryTab.tsx`, wired to the loaded client version in `app/components/RaspberryPiStats.tsx`.

## [1.12.0] - 2026-12-02

### Added
- **Server-Persisted Dashboard Layout & Portlet Organizer**:
  - Added authenticated `GET` / `PUT` / `DELETE /api/layout` endpoint (`app/api/layout/route.ts`) with CSRF protection, payload size limits, and atomic per-profile (`normal` / `admin`) persistence in `lib/dashboard-layout.ts` (`config/dashboard-layout.json`, template in `config/dashboard-layout.example.json`).
  - Added `app/components/PortletOrderModal.tsx` and `app/components/useDashboardLayout.ts` for reordering, pinning, shrinking, and resetting telemetry portlets across devices, with SSR initial layout loading in `app/page.tsx`.

### Changed
- **Uniform-Width Shrunk Portlets (Mobile & Desktop)**:
  - Replaced variable-width `flex-wrap` metric pills in the `Top Telemetry Metrics` bar with an adaptive equal-width responsive CSS grid (`app/components/RaspberryPiStats.tsx`) so both single-shrink and `Shrink All` states align cleanly to full container width on mobile and uniform 1–4 columns on desktop.
  - Aligned `System Telemetry Main Metrics` cards to the same responsive grid with dedicated sub-metric lines to prevent main value truncation, and refined compact shrunk portlet strip cards so titles and controls never wrap awkwardly in narrow columns.

## [1.11.2] - 2026-12-01

### Changed
- **Theme-Aware Dual App Icons (Light & Dark)**:
  - Added a dedicated Light Mode twin icon (`public/brand-icon-light.png`, `public/icon-light.png`) matching the Dark Hardware Telemetry emblem on a clean white-to-soft-slate surface.
  - Wired automatic CSS theme switching (`block dark:hidden` / `hidden dark:block`) in the mobile and desktop headers plus `prefers-color-scheme` favicon icons in `app/layout.tsx`.

## [1.11.1] - 2026-12-01

### Changed
- **Dark Hardware Telemetry App Icon & Branding**:
  - Replaced the default favicon and header SVG mark with the custom Dark Hardware Telemetry icon (`app/icon.png`, `app/apple-icon.png`, `app/favicon.ico`, and `public/brand-icon.png`) across both the mobile sticky header and desktop header.

## [1.11.0] - 2026-12-01

### Added
- **In-App Release History (`Tools → Releases / Release History`)**:
  - Added server-side Keep a Changelog parser and short git commit lookup in `lib/changelog.ts` and authenticated endpoint `GET /api/changelog`.
  - Added `app/components/ReleaseHistoryTab.tsx` with live search (version, date, or change), category filtering, `Raw Markdown` toggle, `Copy` and `Download (.md)` actions, active release highlight, and color-coded category badges in Light and Dark themes.
  - Made the `vX.Y.Z` header version pill clickable on both desktop and mobile to jump directly to Release History, and opened `Tools → Releases` to Normal (Read-Only) users while keeping Admin utilities locked with in-place unlock prompts.
- **Project Engineering Standards (`docs/`)**:
  - Added `docs/DESIGN_STANDARD.md`, `docs/DEVELOPMENT_STANDARD.md`, `docs/TESTING_STANDARD.md`, and `docs/DEPLOYMENT_STANDARD.md` defining UI/UX, architecture, security, isolated testing, and post-deploy verification standards, linked from `README.md`.
- **Full Historical Changelog**:
  - Backfilled `CHANGELOG.md` with complete release history from `v1.0.0` through `v1.11.0`.

## [1.10.0] - 2026-12-01

### Added
- **Mobile-First 3-Group Navigation (`Status` / `Apps` / `Tools`)**:
  - Added a centralized, extensible navigation registry in `app/components/navigation.ts` (`NAV_GROUPS`, `NAV_SUB_ITEMS`) so new features under `Apps` and `Tools` can be added in one place.
  - Added a fixed bottom tab bar (`< md`) with iOS `safe-area-inset-bottom` support, thumb-zone ergonomics, active top accent indicators, and glanceable status badges.
  - Added a horizontal scrollable sub-menu pill strip for `Apps` (`Health Checks`, `RPi Actions`) and `Tools` (`Security`, `Network Scans`) while keeping `Status` (`System Telemetry`) distraction-free.
  - Added per-group active tab memory (`lastTabByGroup`) and a clean `Admin Utilities Locked` gate card when accessing Admin tools in Read-Only mode.
- **Compact Sticky Mobile Header (`< md`)**:
  - Replaced the tall mobile banner with a ~56px sticky top bar displaying `RPi Monitor`, live polling indicator, hostname & CPU temperature, one-tap refresh, theme toggle, and an expandable `Admin ▾` / `RO ▾` drawer.
- **Desktop 2-Tier Navigation (`>= md`)**:
  - Upgraded desktop navigation to the `Status` / `Apps` / `Tools` primary group bar paired with a secondary horizontal sub-menu pill strip.
- **Viewport & Layout Polish**:
  - Exported Next.js `viewport` with `viewportFit: "cover"` in `app/layout.tsx`, added `.no-scrollbar` in `app/globals.css`, and added mobile footer clearance in `app/page.tsx`.

## [1.9.0] - 2026-12-01

### Added
- **Remote Network Scans (`Network Scans` tab):** Added remote network scan upload endpoint, polling agent workflow, job management API, and Admin UI tab.
- **Tunnel Restart & Status Helper:** Added `restart-tunnel.sh` and Next.js process monitoring in `run_with_tunel.sh`.

### Security
- **Dedicated Security Reports Storage:** Updated `scripts/security-check.mjs` to save reports into `security-reports/` with enhanced password handling instructions.

## [1.8.0] - 2026-11-23

### Added
- **Security Posture Check Suite (`Security Check` tab):** Added `scripts/security-check.mjs`, `/api/security-check` API, and Admin UI tab with Markdown & JSON report output.
- **Deep TLS & Transport Audits:** Added raw HTTPS request handling, CSP audits, error leakage detection, and CSRF enforcement verification.

### Changed
- **Cloudflare Tunnel Script:** Improved host resolution and startup setup in `run_with_tunel.sh`.

## [1.7.0] - 2026-11-22

### Security
- **Loopback-First Binding:** Changed `start-prod.sh` and `run_with_tunel.sh` to bind `127.0.0.1:3000` by default (opt-in `--host 0.0.0.0` for direct LAN access).
- **Read-Only Docker Socket Proxy:** Added `DOCKER_PROXY_URL` support with `256 KiB` bounded reads in `lib/system.ts` to avoid root-equivalent Docker group exposure.

## [1.6.0] - 2026-11-22

### Security
- **Git-Ignored Deployment Configs:** Untracked `config/actions.json` and `config/health-checks.json` and added sanitized `*.example.json` templates.
- **Infrastructure Hygiene:** Scrubbed personal usernames, LAN IPs, production domains, and absolute paths from config, scripts, and API responses.
- **Narrowed `allowedDevOrigins`:** Restricted dev origins to loopback and explicit non-wildcard `ALLOWED_DEV_ORIGINS`.

## [1.5.0] - 2026-11-22

### Security
- **Single-Flight Server-Side Caching:** Added `lib/single-flight-cache.ts` (`1.5s` TTL for telemetry, `10s` mtime-keyed TTL for health checks) to prevent subprocess exhaustion and outbound amplification.
- **Bounded Response Streaming:** Added `lib/bounded-response.ts` capping health-check HTTP bodies at `16 KiB` to prevent OOM.

## [1.4.0] - 2026-11-22

### Security
- **Standard HTTP Security Headers:** Added `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, and HTTPS-only `HSTS` in `lib/security-headers.ts` and `proxy.ts`.
- **Health Check URL Validation:** Restricted health-check URLs to `http://` and `https://` in `lib/url-validation.ts` to prevent `javascript:`/`data:` XSS.

## [1.3.0] - 2026-11-22

### Security
- **Cookie-Only Revocable Sessions:** Removed `localStorage` tokens, enforced `HttpOnly` + `SameSite=Strict` + `Secure` cookies, and added immediate server-side session revocation in `lib/session-store.ts`.
- **Defense-in-Depth CSRF Guards:** Added `lib/csrf.ts` checking `Sec-Fetch-Site`, `Origin`/`Referer`, and strict `Content-Type: application/json`.

## [1.2.0] - 2026-11-22

### Security
- **Brute-Force Rate Limiting:** Added per-IP and global sliding-window rate limiting with exponential backoff (`HTTP 429`) on `POST /api/auth` in `lib/rate-limit.ts`.
- **Salted `scrypt` Password Hashes:** Added `ADMIN_PASSWORD_HASH` / `NORMAL_PASSWORD_HASH` support with `npm run hash-password` (`scripts/hash-password.mjs`) and constant-time HMAC comparison in `lib/password.ts`.

## [1.1.0] - 2026-11-21

### Added
- **Application Versioning & Wi-Fi Telemetry:** Added `lib/version.ts` version display in the header and enhanced Wi-Fi radio / SSID reporting.
- **Role-Based Auth & RPi Actions:** Added Normal (Read-Only) and Admin profiles with whitelisted Raspberry Pi action execution.

## [1.0.0] - 2026-11-14

### Added
- **Initial System Telemetry Dashboard:** Real-time CPU, SoC temperature, cooler fan, memory, swap, storage, network traffic, top processes, Docker containers, and systemd services monitoring.
- **Dark Mode & App Health Checks:** Added Light/Dark theme switcher and configurable HTTP/TCP application health checks.
