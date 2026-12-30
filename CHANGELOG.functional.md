# Functional Changelog

Plain-language release notes for **Raspberry Pi System Monitor** focused on user-visible features, dashboard workflows, improvements, and protections.

For detailed engineering notes (modules, endpoints, scripts, and architecture), see the Technical Changelog (`CHANGELOG.md`).

## [1.27.1] - 2026-12-30

### Changed
- **Unified App & Tunnel Control Command:**
  - Replaced the separate startup, tunnel, and restart helper scripts with a single unified command for starting, stopping, restarting, building, checking status, and toggling boot auto-start for both the dashboard and its Cloudflare Tunnel.
  - Added automatic service detection, safe port-conflict checks before rebuilding, graceful shutdown with dry-run previews, and a combined status view showing runtime health, boot startup state, and endpoint reachability.

## [1.27.0] - 2026-12-27

### Added
- **Functional & Technical Release Notes Switcher (Tools → Release History):**
  - Added plain-language Functional release notes covering every release since version 1.0.0 alongside the detailed Technical release notes.
  - Added a Functional / Technical toggle at the top of Release History (defaulting to Functional and remembering your choice), with instant switching across search, category filters, raw view, copy, and Markdown downloads.

## [1.26.0] - 2026-12-27

### Added
- **Speed Test Tool (Tools → Speed Test):**
  - Measure your Raspberry Pi's download speed, upload speed, loaded latency/responsiveness, and gateway/external ping with a single click.
  - Watch live progress stages and elapsed time while a test runs, cancel mid-run if needed, and see run-over-run speed and latency deltas on headline summary cards.
  - Review, copy, or download up to 20 saved Speed Test reports with automatic privacy redaction.

## [1.25.0] - 2026-12-19

### Added
- **Active Tunnels Telemetry Card (Status → System Telemetry):**
  - View all active, stopped, and failed tunnels and VPN connections on the Raspberry Pi—across Cloudflare Tunnel, WireGuard, Tailscale, OpenVPN, and ZeroTier—covering both host services and Docker containers.
  - Filter between All, System, and Docker sources, spot silent tunnel outages at a glance, and see Cloudflare Tunnel connection counts and edge locations.

## [1.24.1] - 2026-12-19

### Fixed
- **Automatic Container Recovery After Safe Shutdown:**
  - Containers configured to restart automatically (including apps, databases, and tunnel containers) now start back up reliably on the next Raspberry Pi boot after using Safe Shutdown or Safe Reboot.

## [1.24.0] - 2026-12-19

### Added
- **Safe Shutdown & Safe Reboot (Tools → Power & Shutdown):**
  - Safely power off or reboot the Raspberry Pi from the dashboard with a preflight checklist showing active tunnels, running Docker containers, host services, and any armed wake alarm.
  - Includes a two-step confirmation, a 5-second cancel window before shutdown begins, and automatic reconnection polling during a reboot.

### Changed
- **Safer Scheduled Sleep:**
  - Automated nightly sleep now follows the same graceful tunnel and container shutdown sequence before powering off while keeping the scheduled wake alarm intact.

## [1.23.2] - 2026-12-19

### Added
- **Graceful Host Shutdown Workflow:**
  - Added a guided shutdown routine that cleanly closes Cloudflare Tunnels, saves recent dashboard history, stops Docker containers safely, and flushes disks before powering off the Raspberry Pi.

## [1.23.1] - 2026-12-18

### Added
- **Accessibility Monitoring Guide:**
  - Added a clear overview guide explaining how 4-layer connectivity monitoring, dual-path app checks, incident history, and external uptime alerts work together.

## [1.23.0] - 2026-12-18

### Added
- **4-Layer Accessibility Monitor (Apps → Accessibility & Health):**
  - Continuously monitors connectivity across four layers—Wi-Fi/LAN, Internet/DNS, Cloudflare Tunnel, and hosted applications—so you can immediately tell whether an outage is Wi-Fi, ISP, tunnel, or a local app crash.
  - Checks apps via both local address and public tunnel URL, keeps 24 hours of minute-by-minute samples and 7 days of hourly uptime and incident history, and supports on-demand refresh.
  - Supports optional outage and recovery notifications via Telegram, ntfy, custom webhooks, and dead-man's-switch heartbeats.
- **External Uptime Canary Support:**
  - Added a lightweight liveness endpoint and an optional off-device cloud checker so you still receive alerts even if the Raspberry Pi goes completely offline.
- **Wi-Fi Self-Healing Protection:**
  - Added an automatic Wi-Fi recovery monitor for wireless Raspberry Pi setups to restore dropped connections without rebooting.

## [1.22.1] - 2026-12-14

### Security
- **Sandboxed Link Analysis:**
  - Isolated every Link Analyzer run in a restricted system sandbox so external web investigations cannot read dashboard secrets, SSH keys, or host projects.
- **Stronger Login Lockout Protection:**
  - Added tiered brute-force protection: a 5-minute cooldown after 10 failed sign-in attempts and a full-day lockout after 20 failed attempts, preserved across server restarts.

## [1.22.0] - 2026-12-14

### Added
- **Link Analyzer Tool (Tools → Link Analyzer):**
  - Investigate any public web application URL to generate an architecture report covering hosting, backend APIs, media servers, and frontend structure, complete with visual Mermaid architecture diagrams.
  - Track live investigation progress, cancel running jobs, copy or download reports as Markdown, re-run checks, and browse up to 20 saved reports.

### Changed
- **Richer Report Viewing:**
  - Reports now render formatted code blocks with copy buttons, interactive visual diagrams, blockquotes, and numbered lists cleanly in both Light and Dark themes.

## [1.21.1] - 2026-12-10

### Added
- **Zero-Downtime Updates & Instant Rollback:**
  - Production updates now build in the background while the dashboard stays online, restart in under a second, and support one-step rollback to the previous release.

## [1.21.0] - 2026-12-10

### Added
- **Development Environment Indicator & Isolation:**
  - Local development sessions now run completely isolated from live production data and display a clear amber DEV badge in the header so test and live dashboards are never confused.

## [1.20.0] - 2026-12-10

### Added
- **Onboard LED Controls (Status → System Telemetry):**
  - Inspect and toggle the Raspberry Pi 5's green activity (ACT) and red power (PWR) board LEDs directly from the telemetry dashboard, with settings preserved across reboots.

### Changed
- **Cleaner Navigation Context:**
  - Shrunk telemetry summary cards now stay scoped to the Status tab instead of taking up space while using Apps or Tools.

## [1.19.1] - 2026-12-03

### Changed
- **Updated Documentation Previews:**
  - Refreshed the project's Light and Dark dashboard preview screenshots to showcase 24-hour trends and inline sparklines.

### Removed
- **Outdated Screenshot Asset:**
  - Removed the older legacy dashboard preview image.

## [1.19.0] - 2026-12-03

### Added
- **24-Hour Telemetry Trends & Sparklines (Status → 24h Trends):**
  - Added a dedicated 24-hour Trends screen for SoC temperature, cooler fan speed, CPU load, and memory usage with 1h, 6h, 12h, and 24h time ranges, touch/mouse scrub inspection, and min/average/max summaries.
  - Embedded compact 24-hour sparkline charts directly inside the main telemetry KPI cards with one-tap navigation into detailed trends.

## [1.18.0] - 2026-12-03

### Added
- **Smarter Network Discovery, Device Inspect & Watch Mode (Tools → Network Scans):**
  - Automatically identifies local smart-home and network services (AirPlay, Chromecast, Home Assistant, HomeKit, printers, SSH, SMB, and more) along with private/randomized MAC addresses.
  - Added single-device Security Inspect to check a chosen LAN host for risky open services with prioritized findings.
  - Added live Watch Mode to detect newly joined, online, offline, and changed devices across consecutive scans.

## [1.17.0] - 2026-12-03

### Changed
- **Direct Local Network Scanning (Tools → Network Scans):**
  - Simplified Network Scans to run directly from the Raspberry Pi with zero extra setup, offering Quick (active devices) and Full (devices + open ports) modes, vendor identification, search, and CSV/JSON export.

### Removed
- **External Remote Scan Agent:**
  - Retired the separate laptop scanning agent now that the Raspberry Pi scans the local network directly.

## [1.16.0] - 2026-12-03

### Added
- **Daily Power & Sleep Schedule (Tools → Power & Shutdown):**
  - Configure automatic daily or weekday Raspberry Pi shutdown and hardware-clock wake-up times directly from the dashboard, trigger an immediate timed sleep, clear pending wake alarms, and review schedule logs.

## [1.15.0] - 2026-12-03

### Added
- **One-Line Quick Installer:**
  - Added a guided one-line install and update flow that checks prerequisites, prompts safely for dashboard passwords, builds the app, and optionally sets up automatic startup on boot.

## [1.14.1] - 2026-12-03

### Changed
- **Documentation & Branding Polish:**
  - Added matching Light and Dark dashboard preview images and aligned project documentation examples under the public repository name.

## [1.14.0] - 2026-12-02

### Changed
- **Public Open-Source Release:**
  - Published Raspberry Pi System Monitor as a public open-source project with clean setup instructions and placeholder configuration examples.

## [1.13.1] - 2026-12-02

### Security
- **Privacy Cleanup:**
  - Removed all personal host and domain examples from templates and tools in favor of neutral placeholders.

## [1.13.0] - 2026-12-02

### Added
- **In-App Update Check & Clean Refresh (Tools → Release History):**
  - Added a Check for Updates button and an automatic "New version available" banner with one-click cache-clearing refresh whenever a newer release is deployed.

## [1.12.0] - 2026-12-02

### Added
- **Customizable Dashboard Layout:**
  - Reorder, pin, shrink, or reset telemetry cards to suit your workflow, with your layout saved per profile (Read-Only and Admin) across devices.

### Changed
- **Cleaner Compact Metric Grid:**
  - Aligned shrunk telemetry cards into a uniform responsive grid on both mobile and desktop so titles and numbers stay crisp without awkward wrapping.

## [1.11.2] - 2026-12-01

### Changed
- **Theme-Aware App Icons:**
  - Added a matching Light Mode app icon that switches automatically alongside Dark Mode in both the header and browser tab.

## [1.11.1] - 2026-12-01

### Changed
- **Custom Hardware Telemetry Icon:**
  - Introduced the custom Raspberry Pi System Monitor app emblem across the header, browser favicon, and home-screen shortcut icon.

## [1.11.0] - 2026-12-01

### Added
- **In-App Release History (Tools → Release History):**
  - Browse the full version history right inside the dashboard with live search, category filtering, Raw Markdown view, Copy, and Download actions, accessible to both Read-Only and Admin sessions.
  - Tap the version badge in the header to jump straight to Release History.

## [1.10.0] - 2026-12-01

### Added
- **Mobile-First 3-Group Navigation (Status / Apps / Tools):**
  - Reorganized the dashboard into three clear groups with a thumb-friendly bottom navigation bar on mobile, scrollable sub-menu pills, a compact sticky mobile header with an expandable info drawer, and a two-tier desktop navigation bar.
  - Remembers your last visited sub-tab in each group and displays a clean unlock prompt when viewing Admin tools in Read-Only mode.

## [1.9.0] - 2026-12-01

### Added
- **Network Scans Tool:**
  - Introduced the initial Network Scans tab under Tools for viewing discovered local network devices and scan reports.

### Security
- **Dedicated Security Report Storage:**
  - Saved security audit reports into a dedicated folder with safer credential handling guidance.

## [1.8.0] - 2026-11-23

### Added
- **Security Check Tool (Tools → Security Check):**
  - Run automated security posture audits against public HTTPS endpoints directly from the dashboard and view pass/warn/fail findings as readable Markdown reports.

## [1.7.0] - 2026-11-22

### Security
- **Local-Only Default Access:**
  - Locked the dashboard to local loopback access by default for safer operation behind a Cloudflare Tunnel, with optional support for a read-only Docker proxy.

## [1.6.0] - 2026-11-22

### Security
- **Safer Configuration Hygiene:**
  - Separated private deployment configurations from example templates and removed sensitive host details from shared files and responses.

## [1.5.0] - 2026-11-22

### Security
- **Faster, Safer Telemetry & Health Checks:**
  - Added short-lived response caching and strict download size limits to keep the Raspberry Pi responsive and protected against overload.

## [1.4.0] - 2026-11-22

### Security
- **Browser Security Hardening:**
  - Enabled modern browser security headers and strict web-address validation for health check links to prevent unsafe redirects or script injection.

## [1.3.0] - 2026-11-22

### Security
- **Instant Session Lock & Cross-Site Request Protection:**
  - Upgraded login sessions to secure cookies that revoke immediately on Lock or Sign Out, alongside strict cross-site request checks on every action.

## [1.2.0] - 2026-11-22

### Security
- **Login Rate Limiting & Salted Password Storage:**
  - Added automatic slowdown and lockout protection against repeated failed sign-in attempts, and upgraded password verification to salted cryptographic hashes.

## [1.1.0] - 2026-11-21

### Added
- **Read-Only & Admin Profiles + RPi Actions:**
  - Introduced separate Read-Only and Admin sign-in profiles, allowlisted Raspberry Pi system actions, version display in the header, and Wi-Fi signal reporting.

## [1.0.0] - 2026-11-14

### Added
- **Initial Raspberry Pi System Monitor Dashboard:**
  - Live monitoring for CPU load, SoC temperature, cooler fan speed, memory, swap, storage, network traffic, top processes, Docker containers, and systemd services.
  - Included Light and Dark themes plus configurable application health checks.
