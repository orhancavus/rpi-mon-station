# 🍓 rpi-mon-station - Raspberry Pi System Monitor

A modern, lightweight, real-time system monitoring dashboard built for the **Raspberry Pi** using **Next.js 16 (Turbopack)**, **React 19**, and **Tailwind CSS v4**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/rpi-mon-station-dark-main.png" />
    <source media="(prefers-color-scheme: light)" srcset="public/rpi-mon-station-light-main.png" />
    <img alt="rpi-mon-station — Raspberry Pi System Monitor Dashboard" src="public/rpi-mon-station-dark-main.png" width="100%" />
  </picture>
</p>

<details>
  <summary>📸 View both Dark &amp; Light themes side by side</summary>
  <br />
  <table>
    <thead>
      <tr>
        <th align="center">🌙 Dark Mode</th>
        <th align="center">☀️ Light Mode</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><img src="public/rpi-mon-station-dark.png" alt="rpi-mon-station Dark Mode" width="100%" /></td>
        <td><img src="public/rpi-mon-station-light.png" alt="rpi-mon-station Light Mode" width="100%" /></td>
      </tr>
    </tbody>
  </table>
</details>

---

## ✨ Features

- **🌡️ SoC Temperature Monitoring**:
  - Real-time CPU temperature readings using `vcgencmd measure_temp` with automatic Linux sysfs thermal zone fallback.
  - Dynamic status indicators (*Cool & Optimal*, *Normal*, *Warm*, *Thermal Throttling Alert*).
  - Celsius and Fahrenheit dual display with color-coded threshold gauges.
- **🌀 Cooler Fan Speed Telemetry**:
  - Real-time fan speed in **RPM**, **PWM duty cycle (%)**, and thermal cooling device state from `/sys/devices/platform/cooling_fan/hwmon` / `/sys/class/hwmon`.
  - Dynamic status badge (*Idle (Off)*, *Quiet / Low*, *Active Cooling*, *High Speed*, *Max Cooling*) and animated fan indicator.
- **🩺 Application Health Checks Tab (Zero-Redeploy Config)**:
  - Dedicated **App Health Checks** tab monitoring HTTP/HTTPS endpoints running on or alongside the Raspberry Pi (configure by copying [config/health-checks.example.json](config/health-checks.example.json) to `config/health-checks.json`).
  - Reads `config/health-checks.json` dynamically from disk—add or update services at any time **without rebuilding or redeploying the app**.
  - Displays live HTTP status code, response latency (`ms`), tags, and formatted JSON/text response payload previews.
- **🔐 Role-Based User Profiles & Raspberry Pi Actions Tab**:
  - **Two User Profiles** (authentication required for all telemetry, health checks, and APIs, protected by per-IP and global exponential-backoff rate limiting on `/api/auth`):
    - **Normal (Read-Only)**: Signed in via salted `scrypt` hash `NORMAL_PASSWORD_HASH` (or deprecated `NORMAL_PASSWORD`). Can view all system telemetry and application health checks.
    - **Admin**: Signed in or elevated via salted `scrypt` hash `ADMIN_PASSWORD_HASH` (or deprecated `ADMIN_PASSWORD`), verified server-side with an `httpOnly`, `SameSite=Strict`, HTTPS-aware `Secure` HMAC-SHA256 signed session cookie (with server-side session ID tracking and immediate revocation on logout or downgrade). Can view and execute Raspberry Pi actions and inspect real-time command execution output (`stdout`, `stderr`, exit code, duration).
  - **Hot-Reloadable Actions Menu ([config/actions.example.json](config/actions.example.json))**:
    - Copy `config/actions.example.json` to `config/actions.json` (git-ignored) to configure custom start/stop/restart scripts for your Raspberry Pi services.
    - Reads `config/actions.json` dynamically from disk without rebuilding or redeploying.
- **⚡ CPU Utilization**:
  - Per-core utilization breakdown (Core 0 to Core 3) with animated workload bars.
  - Real-time overall average CPU percentage.
- **🧠 Memory (RAM) Tracking**:
  - Live Total, Used, and Free memory metrics in GB.
  - Utilization percentage and dual-colored progress meters.
- **💾 Storage, Disk I/O & Swap**:
  - Mounted volume usage (SD Card / eMMC, NVMe SSD, USB/SATA drives) with Used, Free, and Total GB plus utilization gauges.
  - Real-time block device Read/Write throughput (`B/s`, `KB/s`, `MB/s`) from `/proc/diskstats`.
  - Swap memory, page cache, and kernel buffers breakdown from `/proc/meminfo`.
- **🌐 Network & Wireless Telemetry**:
  - Live per-interface download/upload rates (`eth0`, `wlan0`, VPN, bridges) and cumulative RX/TX bytes from `/sys/class/net/*/statistics`.
  - Wi-Fi radio telemetry (`wlan0`) including SSID, RSSI signal strength (`dBm`), link quality (`%`), frequency band (`GHz`), and TX bitrate.
  - Local LAN, Tailscale/VPN, and Docker bridge IPv4/IPv6 address discovery.
- **🧩 OS, Processes, Docker & Systemd**:
  - Interactive **Top Processes** monitor sortable by **CPU %** or **RAM %** (`pid`, `user`, `command`, `%CPU`, `%MEM`, `RSS MB`).
  - **Docker Containers** status (via a read-only Docker socket proxy `DOCKER_PROXY_URL` or local Docker API) showing running/stopped counts, images, and states.
  - **Systemd Services** monitor highlighting active running units and surfacing any `failed` services at the top.
- **🌗 Light & Dark Mode**:
  - Instant header theme toggle between **Light Mode** and **Dark Mode** persisted in `localStorage`.
- **🖥️ Hardware & OS Telemetry**:
  - Hostname, CPU Model (e.g. Cortex-A76), Architecture (`arm64`), and Linux Kernel release.
  - Human-readable system uptime (`Xd Xh Xm Xs`).
  - System load averages (1m, 5m, 15m).
- **⏱️ Real-time Polling & Controls**:
  - Configurable polling intervals (`1s`, `2s`, `5s`, or `Pause`).
  - Instant manual "Refresh" button.
  - Hydration-safe client-side timestamps.
- **⚡ Next.js 16 Architecture**:
  - **Partial Prerendering (PPR)** with React `<Suspense>` and skeleton fallbacks for instant initial loads.
  - Tailored for low-overhead local network access on Raspberry Pi OS.

---

## 🛠️ Tech Stack

- **Framework**: [Next.js 16](https://nextjs.org/) (Turbopack, App Router)
- **UI Library**: [React 19](https://react.dev/)
- **Styling**: [Tailwind CSS v4](https://tailwindcss.com/)
- **Language**: [TypeScript](https://www.typescriptlang.org/)
- **Platform**: Raspberry Pi (Raspberry Pi 5 / 4 / 3 running Raspberry Pi OS or Linux)

---

## 🚀 Getting Started

### Prerequisites

- **Node.js**: v20 or higher
- **npm** (or pnpm / yarn)
- **Raspberry Pi OS**: `vcgencmd` is included by default. If running in a minimal container, ensure access to `/sys/class/thermal/thermal_zone0/temp`.

### ⚡ Quick Install (One-Line)

Install or update `rpi-mon-station` in one command (checks prerequisites, clones/updates into `~/rpi-mon-station`, generates `AUTH_SECRET`, hashes your Normal & Admin passwords into a `chmod 600` `.env`, builds for production, and optionally configures a `systemd` service):

```bash
curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash
```

**With custom options** (e.g., direct LAN access + automatic `systemd` service):

```bash
curl -fsSL https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh | bash -s -- --host 0.0.0.0 --port 3000 --service
```

> **Prefer to inspect before running?**
> ```bash
> curl -fsSLO https://raw.githubusercontent.com/orhancavus/rpi-mon-station/main/install.sh
> less install.sh
> bash install.sh
> ```

---

### 1. Manual Installation

```bash
git clone https://github.com/orhancavus/rpi-mon-station.git
cd rpi-mon-station
npm install
```

### 2. Configure Environment (`.env`)

Copy `.env.example` to `.env` and configure a strong `AUTH_SECRET` (at least 32 characters, e.g. `openssl rand -hex 32`) along with salted `scrypt` password hashes for `NORMAL_PASSWORD_HASH` and `ADMIN_PASSWORD_HASH` (generated via `npm run hash-password`). Authentication fails closed if any of these three variables is missing or invalid:

```bash
cp .env.example .env
chmod 600 .env
openssl rand -hex 32    # Copy into AUTH_SECRET
npm run hash-password   # Run once for NORMAL_PASSWORD_HASH, once for ADMIN_PASSWORD_HASH
```

```dotenv
ALLOWED_DEV_ORIGINS=<your-lan-ip>,rpi.example.com
AUTH_SECRET=<output of: openssl rand -hex 32>
NORMAL_PASSWORD_HASH=scrypt:16384:8:1:<saltHex>:<hashHex>
ADMIN_PASSWORD_HASH=scrypt:16384:8:1:<saltHex>:<hashHex>
```

#### Generating Passwords & Salted `scrypt` Hashes

`rpi-mon-station` never requires storing plaintext passwords in `.env`. Instead, generate salted `scrypt` hashes (`scrypt:16384:8:1:<saltHex>:<hashHex>`) using the built-in helper script (`scripts/hash-password.mjs`):

1. **(Optional) Generate strong random passwords** (at least 8 characters; use distinct passwords for Normal and Admin):
   ```bash
   openssl rand -base64 18
   ```
   Save the generated passwords in your password manager—you will enter these when signing in via the browser.

2. **Hash each password interactively (recommended — hides input and keeps passwords out of shell history):**
   ```bash
   npm run hash-password
   ```
   - Enter and confirm your **Normal (Read-Only)** password, then paste the printed `scrypt:...` string into `NORMAL_PASSWORD_HASH=` in `.env`.
   - Run `npm run hash-password` a second time for your **Admin** password, then paste the printed `scrypt:...` string into `ADMIN_PASSWORD_HASH=` in `.env`.

3. **Non-interactive / scripted hashing (`--stdin`):**
   ```bash
   # Example: pipe from a secret manager or file (avoid typing secrets directly on the command line)
   npm run hash-password -- --stdin < /path/to/secret-file
   ```

4. **Lock `.env` permissions and verify your local setup:**
   ```bash
   chmod 600 .env
   node scripts/security-check.mjs --local-audit
   ```
   Restart the server (e.g. `./rpi-stat.sh restart` or `./rpi-stat.sh start`) whenever you update `.env`. Changing a password hash immediately invalidates existing sessions for that role.

> **Migrating from plaintext `NORMAL_PASSWORD` / `ADMIN_PASSWORD`:** Existing `.env` files using plaintext passwords continue to work temporarily with a server-side deprecation warning. Generate hashes with `npm run hash-password`, set `NORMAL_PASSWORD_HASH` and `ADMIN_PASSWORD_HASH`, remove the plaintext `NORMAL_PASSWORD`/`ADMIN_PASSWORD` lines, run `chmod 600 .env`, and restart the server.

> **Brute-force, CSRF, HTTP security headers & DoS protection:** `POST /api/auth` enforces per-IP and global rate limiting with exponential backoff (returning HTTP `429` with `Retry-After`). All state-changing API routes (`POST`/`DELETE`) enforce `SameSite=Strict` cookies, `Sec-Fetch-Site: same-origin`, exact `Origin`/`Referer` validation, and strict `Content-Type: application/json` checks. All responses include `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, and HTTPS-aware `Strict-Transport-Security`. Health check URLs are restricted to `http://` and `https://` schemes with a 16 KiB streaming response cap, and telemetry (`1.5s`) and health checks (`10s`, auto-invalidated on config file changes) use server-side single-flight caching.

#### How and When to Use `AUTH_SECRET`

`AUTH_SECRET` is **not** a login password entered in the browser. It is a server-side signing key used automatically in the background to sign and verify HMAC-SHA256 session cookies and tokens—when signing in through the UI, you only enter your Normal or Admin password.

- **Initial setup / new deployments**: Because `.env` is gitignored, generate a fresh secret on each new host or environment with `openssl rand -hex 32` and add it to `.env` (or your systemd/Docker environment variables), then restart the app.
- **Force-logout all active sessions / key rotation**: If you want to immediately revoke all active Normal and Admin sessions (or suspect a secret leak), replace `AUTH_SECRET` with a newly generated value and restart the server—all previously issued session cookies and tokens become invalid immediately.
- **Security rules**: Must be a high-entropy random string of at least **32 characters** (authentication fails closed if missing or weak). Never commit `.env` or share `AUTH_SECRET`.

### 3. Run Development Server

```bash
npm run dev
```

The application will start on:
- **Local**: `http://localhost:3000`
- **Network**: `http://<your-pi-ip>:3000`

### 4. Production Build

To run the optimized production build (binds to `127.0.0.1:3000` by default for safe reverse-proxy / Cloudflare Tunnel usage; pass `--host 0.0.0.0` only if you want direct LAN HTTP access):

```bash
./rpi-stat.sh start
# Or for direct LAN access:
./rpi-stat.sh start --host 0.0.0.0
# Or with a Cloudflare Quick Tunnel:
./rpi-stat.sh start --tunnel
# Stop / restart / check status:
./rpi-stat.sh stop
./rpi-stat.sh restart
./rpi-stat.sh status
```

> **Public exposure & Docker hardening:**
> - When exposing `rpi-mon-station` via Cloudflare Tunnel (`./rpi-stat.sh start --tunnel`), keep the app bound to `127.0.0.1` and place **Cloudflare Access** (Zero Trust) in front of the tunnel for defense-in-depth.
> - Avoid adding the `rpi-mon-station` service user to the `docker` group (which grants root-equivalent host access). Instead, run a read-only Docker socket proxy bound to `127.0.0.1:2375` (e.g., `tecnativa/docker-socket-proxy` with `CONTAINERS=1` and `POST=0`) and set `DOCKER_PROXY_URL=http://127.0.0.1:2375` in `.env`.

---

## 📁 Project Structure

```text
rpi-mon-station/
├── app/
│   ├── api/
│   │   └── system/
│   │       └── route.ts         # Telemetry JSON API endpoint
│   ├── components/
│   │   └── RaspberryPiStats.tsx # Client-side real-time dashboard UI
│   ├── globals.css              # Tailwind CSS v4 & system font rules
│   ├── layout.tsx               # Root layout with offline-safe font stacks
│   ├── page.tsx                 # PPR-enabled page with Suspense skeleton
│   └── system.ts                # Module re-export
├── lib/
│   └── system.ts                # Hardware metric extraction (CPU, RAM, Temp, OS)
├── public/                      # Static assets & dashboard preview
├── .env.example                 # Environment variable template
├── install.sh                   # One-line installer & updater script
├── rpi-stat.sh                  # Unified start/stop/restart/status/tunnel control CLI
├── LICENSE                      # MIT License
├── next.config.ts               # Next.js & Turbopack configuration
├── package.json
└── tsconfig.json
```

---

## ⚙️ Running as a Background Service (Optional)

### Using PM2

```bash
# Install PM2 globally
npm install -g pm2

# Build and start
npm run build
pm2 start npm --name "rpi-mon-station" -- run start

# Setup PM2 to launch on system boot
pm2 startup
pm2 save
```

### Using systemd

Create `/etc/systemd/system/rpi-mon-station.service`:

```ini
[Unit]
Description=Raspberry Pi System Monitor
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/rpi-mon-station
ExecStart=/usr/bin/npm run start
Restart=always
RestartSec=10
Environment=NODE_ENV=production
Environment=PORT=3000

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```bash
sudo systemctl enable rpi-mon-station
sudo systemctl start rpi-mon-station
```

---

## 📚 Documentation

- [Design & UX Standard](docs/DESIGN_STANDARD.md)
- [Development & Architecture Standard](docs/DEVELOPMENT_STANDARD.md)
- [Testing & Verification Standard](docs/TESTING_STANDARD.md)
- [Release & Deployment Standard](docs/DEPLOYMENT_STANDARD.md)
- [Changelog](CHANGELOG.md)
- [Startup Service & Cloudflare Tunnel Guide](docs/STARTUP_SERVICE.md)
- [Security Hardening Summary (`v1.2.0` – `v1.7.0`)](docs/SECURITY_CHANGELOG.md)

---

## 📜 License

[MIT License](LICENSE). Feel free to use and customize for your Raspberry Pi projects!

