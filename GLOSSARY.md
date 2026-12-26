# Raspberry Pi System Monitor (`rpi_stat`)

Domain vocabulary for the Raspberry Pi 5 monitoring and host-control dashboard.

## Language

### Hardware & LEDs

**Onboard LED**:
A physical status indicator built into the Raspberry Pi 5 board — either the **ACT LED** or the **PWR LED** — whose state can be read and toggled from the dashboard.
_Avoid_: Board light, status lamp, GPIO LED

**ACT LED**:
The Raspberry Pi 5's green activity **Onboard LED**; turning it on restores default storage-activity blinking, and turning it off makes it dark.
_Avoid_: Activity light, green LED

**PWR LED**:
The Raspberry Pi 5's red power **Onboard LED**; turning it on lights it solid red, and turning it off makes it dark.
_Avoid_: Power light, red LED

### Dashboard & Access

**Telemetry Portlet**:
A reorderable, pinnable, and shrinkable hardware or system card displayed in the System Telemetry view.
_Avoid_: Widget, tile, panel

**Admin Profile**:
The privileged dashboard session role permitted to change host settings, toggle an **Onboard LED**, or execute host actions.
_Avoid_: Superuser, root session, edit mode

**Read-Only Profile**:
The unprivileged dashboard session role that can inspect live telemetry and **Onboard LED** status without modifying host state.
_Avoid_: Normal user, viewer, guest

### Tools & Link Analysis

**Link Analyzer**:
The **Admin Profile**-only `Tools` utility that investigates a public HTTP/HTTPS target URL using the `link-architecture-investigator` workflow and renders the resulting **Architecture Report**.
_Avoid_: URL scanner, link investigator, site scraper

**Link Analysis Job**:
An asynchronous, single-concurrency background execution of local `agy --print` (`stream-json`) running inside an isolated scratch directory with live progress updates, a 5-minute timeout, and cancel support.
_Avoid_: Live scan, sync probe, agent session

**Architecture Report**:
The persisted Markdown output produced by a completed **Link Analysis Job** (stored under `<RPI_STAT_DATA_DIR>/link-analyses/`, retaining up to 20 reports) and displayed in `MarkdownReport` with Rendered/Raw toggle, Mermaid SVG diagrams, Copy, Download `.md`, Re-analyze, and Delete actions.
_Avoid_: Scan log, dump, audit transcript

**Skill Runtime Pack**:
The Git-tracked runtime bundle (`scripts/link-analyzer/`) containing the `link-architecture-investigator` instructions, report template, and `analyze_bundles.py` helper shipped into isolated production releases (overridable via `LINK_ANALYZER_SKILL_DIR`).
_Avoid_: Local skill copy, `.agents` folder

### Tools & Speed Test

**Speed Test**:
The **Admin Profile**-only `Tools` utility that runs local NetDiag network diagnostics (link telemetry, concurrent gateway/external ping, and throughput/loaded-latency testing) and displays each **Speed Test Report**.
_Avoid_: Bandwidth checker, quality tab, netdiag tab

**Speed Test Run**:
An asynchronous, single-concurrency background execution of NetDiag (`netdiag scan --count 20 --output summary.md --md-style basic`) with live stage progress and cancel support.
_Avoid_: Speed scan, live ping job, quality session

**Speed Test Report**:
The persisted redacted Markdown summary produced by a completed **Speed Test Run**, paired with extracted headline metrics and findings.
_Avoid_: Summary dump, netdiag export, speed log

### Release Notes

**Release History**:
The `Tools` view accessible to both **Read-Only Profile** and **Admin Profile** sessions for browsing versioned product updates in either the **Functional Changelog** or **Technical Changelog** edition.
_Avoid_: Version log, update feed, patch list

**Functional Changelog**:
The user-facing release log (`CHANGELOG.functional.md`) describing product capabilities, workflows, and visible fixes in plain language without file paths, APIs, or code identifiers.
_Avoid_: Simple changelog, non-dev notes, summary log

**Technical Changelog**:
The engineering release log (`CHANGELOG.md`) detailing modules, API endpoints, scripts, configuration variables, and security controls introduced in each release.
_Avoid_: Full changelog, dev log, raw changelog

### Accessibility & Connectivity

**Accessibility Monitor**:
The unified `Apps` view (`Accessibility & Health`) and background probe service (`lib/accessibility.ts`) that continuously measures end-to-end reachability of the Raspberry Pi and its hosted applications across four **Connectivity Layers**, retaining 24 hours of 1-minute samples and 7 days of hourly rollups and **Accessibility Incidents**.
_Avoid_: Uptime tracker, ping dashboard, status checker

**Connectivity Layer**:
One of the four ordered layers evaluated on every probe cycle — `Wi-Fi / LAN`, `WAN / DNS`, `Cloudflare Tunnel`, and `Applications` — allowing immediate root-cause isolation between radio drops, ISP/DNS failures, tunnel drops, and local app crashes.
_Avoid_: Network tier, stack level

**Dual-Path App Probe**:
Probing a configured application via both its **Local Origin** (`127.0.0.1:<port>`) and its **Public Endpoint** (Cloudflare Tunnel HTTPS URL) so `rpi_stat` can distinguish a local process crash from a tunnel or external routing outage.
_Avoid_: Double check, internal/external ping

**Accessibility Incident**:
A persisted state-transition record capturing when a **Connectivity Layer** or monitored application degrades or becomes unreachable, its inferred root-cause layer, duration, and recovery timestamp (retained for 7 days under `<RPI_STAT_DATA_DIR>/accessibility-history.json`).
_Avoid_: Outage log, alert event, downtime row

**External Canary**:
An off-device prober (such as the repo-tracked Cloudflare Worker cron job under `scripts/external-canary/` or a third-party uptime monitor) polling `/api/ping` and public app URLs, optionally paired with an outbound **Dead-Man's-Switch Heartbeat**, to alert when the Raspberry Pi itself goes completely unreachable.
_Avoid_: Remote pinger, cloud watchdog

**Active Tunnels Portlet**:
The read-only **Telemetry Portlet** (`active-tunnels`) in `Status → System Telemetry` displaying all discovered **Host Tunnels** and **Container Tunnels** across supported providers (`Cloudflare Tunnel`, `WireGuard`, `Tailscale`, `OpenVPN`, `ZeroTier`), ordered active-first with stopped/failed instances clearly highlighted.
_Avoid_: VPN widget, tunnel list card

**Host Tunnel**:
A tunnel or VPN runtime running directly on the Raspberry Pi OS as a `systemd` service (active, failed, or enabled), a stray foreground process deduplicated against `systemd` and container cgroups, or a standalone kernel VPN interface (`wg*`, `tailscale*`, `tun*`, `zt*`).
_Avoid_: Native VPN, bare-metal tunnel

**Container Tunnel**:
A tunnel or VPN workload running inside a Docker container (running, restarting, or stopped/exited), matched across supported providers from the full unsliced Docker container inventory.
_Avoid_: Docker VPN, sidecar proxy

### Host Power & Safe Shutdown

**Safe Shutdown**:
An **Admin Profile**-only ordered host shutdown sequence (`Tools → Power & Shutdown`, `/usr/local/sbin/rpi-safe-shutdown`) that closes all host and Docker Cloudflare Tunnels, flushes `rpi_stat` persisted state, gracefully stops running Docker containers, clears any armed RTC wakealarm, syncs filesystems, and runs `systemctl poweroff`.
_Avoid_: Hard shutdown, kill switch, force poweroff

**Safe Reboot**:
The reboot counterpart of **Safe Shutdown** (`--reboot`) that executes the same ordered tunnel, service, and container teardown before running `systemctl reboot`, leaving any configured RTC schedule intact.
_Avoid_: Hard reset, force restart

**Shutdown Preflight**:
A read-only host inspection (`--preflight`) listing the active `systemd` tunnels, Docker tunnel containers, watchdog/`rpi-stat` units, remaining running Docker containers, armed RTC wakealarm state, and any pending **Detached Shutdown Job** shown before confirming a **Safe Shutdown** or **Safe Reboot**.
_Avoid_: Dry-run dump, container list

**Detached Shutdown Job**:
A 5-second transient `systemd-run` timer (`rpi-safe-shutdown-job.timer`) scheduled by the privileged helper so the dashboard returns a clean HTTP `202` response and an in-UI Cancel window before `cloudflared.service` and `rpi-stat.service` are stopped outside the web server's cgroup.
_Avoid_: Background shell, delayed poweroff
