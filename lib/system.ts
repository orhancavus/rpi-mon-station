import os from "os";
import http from "http";
import { exec, execFile } from "child_process";
import { SingleFlightCache } from "./single-flight-cache";
import { sanitizeHttpUrl } from "./url-validation";
import { readBoundedResponseText } from "./bounded-response";
import { getOnboardLedsState, type OnboardLedsState } from "./leds";
import {
  getTunnelsTelemetry,
  invalidateTunnelsTelemetryCache,
  type DockerContainerForTunnels,
  type TunnelsTelemetry,
} from "./tunnels";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const SBIN_PATHS = ["/usr/local/sbin", "/usr/sbin", "/sbin"];
const currentPathParts = (process.env.PATH || "/usr/local/bin:/usr/bin:/bin")
  .split(":")
  .filter(Boolean);
const MERGED_PATH = [
  ...currentPathParts,
  ...SBIN_PATHS.filter((p) => !currentPathParts.includes(p)),
].join(":");

const EXEC_ENV = {
  ...process.env,
  PATH: MERGED_PATH,
  LC_ALL: "C",
  LANG: "C",
};

function decodeEscapedSsid(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("\\x")) return trimmed;
  const chunks: Buffer[] = [];
  let i = 0;
  while (i < trimmed.length) {
    if (
      trimmed[i] === "\\" &&
      trimmed[i + 1] === "x" &&
      i + 3 < trimmed.length &&
      /^[0-9a-fA-F]{2}$/.test(trimmed.slice(i + 2, i + 4))
    ) {
      chunks.push(Buffer.from([parseInt(trimmed.slice(i + 2, i + 4), 16)]));
      i += 4;
    } else {
      chunks.push(Buffer.from(trimmed[i], "utf8"));
      i += 1;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type FanDetails = {
  available: boolean;
  rpm: number;
  pwm: number;
  pwmPercent: number;
  state: number | null;
  maxState: number | null;
  source: string;
};

export type DiskMount = {
  device: string;
  label: string;
  fsType: string;
  mountPoint: string;
  totalGB: number;
  usedGB: number;
  freeGB: number;
  usedPercent: number;
};

export type DiskIoDevice = {
  device: string;
  readBytes: number;
  writeBytes: number;
  readRateBps: number;
  writeRateBps: number;
};

export type SwapDetails = {
  totalMB: number;
  usedMB: number;
  freeMB: number;
  usedPercent: number;
  cachedMB: number;
  buffersMB: number;
};

export type StorageTelemetry = {
  disks: DiskMount[];
  io: DiskIoDevice[];
  swap: SwapDetails;
};

export type NetworkInterfaceStats = {
  name: string;
  type: "ethernet" | "wifi" | "vpn" | "bridge" | "other";
  operstate: string;
  rxBytes: number;
  txBytes: number;
  rxRateBps: number;
  txRateBps: number;
  rxPackets: number;
  txPackets: number;
  rxDropped: number;
  txDropped: number;
  speedMbps: number | null;
};

export type WifiTelemetry = {
  available: boolean;
  interface: string;
  connected: boolean;
  ssid: string | null;
  rssiDbm: number | null;
  qualityPercent: number | null;
  frequencyMhz: number | null;
  bitrateMbps: number | null;
};

export type IpAddressEntry = {
  interface: string;
  category: "LAN" | "Tailscale / VPN" | "Docker / Bridge" | "Other";
  family: "IPv4" | "IPv6";
  address: string;
  cidr: string | null;
};

export type NetworkTelemetry = {
  interfaces: NetworkInterfaceStats[];
  wifi: WifiTelemetry;
  ipAddresses: IpAddressEntry[];
};

export type ProcessEntry = {
  pid: number;
  user: string;
  command: string;
  cpuPercent: number;
  memPercent: number;
  rssMB: number;
};

export type DockerContainerEntry = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
};

export type DockerTelemetry = {
  available: boolean;
  runningCount: number;
  stoppedCount: number;
  totalCount: number;
  containers: DockerContainerEntry[];
  note?: string;
};

export type SystemdServiceEntry = {
  unit: string;
  active: string;
  sub: string;
  description: string;
};

export type SystemdTelemetry = {
  available: boolean;
  runningCount: number;
  failedCount: number;
  services: SystemdServiceEntry[];
  note?: string;
};

export type OsTelemetry = {
  processes: {
    totalCount: number;
    topCpu: ProcessEntry[];
    topMem: ProcessEntry[];
  };
  docker: DockerTelemetry;
  systemd: SystemdTelemetry;
};

// In-memory rate tracking across polls
const prevNetStats = new Map<
  string,
  { rxBytes: number; txBytes: number; timestampMs: number }
>();
const prevDiskStats = new Map<
  string,
  { readBytes: number; writeBytes: number; timestampMs: number }
>();

async function readIntFile(filePath: string): Promise<number | null> {
  try {
    const raw = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8");
    const parsed = parseInt(raw.trim(), 10);
    return Number.isNaN(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

async function readStringFile(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8");
    return raw.trim();
  } catch {
    return null;
  }
}

export async function getFanSpeed(): Promise<FanDetails> {
  const candidateDirs: string[] = [];

  try {
    const platformHwmon = "/sys/devices/platform/cooling_fan/hwmon";
    const entries = await fs.readdir(/*turbopackIgnore: true*/ platformHwmon);
    for (const entry of entries) {
      if (entry.startsWith("hwmon")) {
        candidateDirs.push(
          path.join(/*turbopackIgnore: true*/ platformHwmon, entry)
        );
      }
    }
  } catch {
    // Ignore if platform cooling_fan path does not exist
  }

  try {
    const classHwmon = "/sys/class/hwmon";
    const entries = await fs.readdir(/*turbopackIgnore: true*/ classHwmon);
    for (const entry of entries) {
      if (entry.startsWith("hwmon")) {
        const fullPath = path.join(/*turbopackIgnore: true*/ classHwmon, entry);
        if (!candidateDirs.includes(fullPath)) {
          candidateDirs.push(fullPath);
        }
      }
    }
  } catch {
    // Ignore if /sys/class/hwmon is not accessible
  }

  let state: number | null = null;
  let maxState: number | null = null;
  try {
    state = await readIntFile("/sys/class/thermal/cooling_device0/cur_state");
    maxState = await readIntFile("/sys/class/thermal/cooling_device0/max_state");
  } catch {
    // Ignore thermal cooling_device errors
  }

  for (const dir of candidateDirs) {
    const rpm = await readIntFile(
      path.join(/*turbopackIgnore: true*/ dir, "fan1_input")
    );
    const pwm = await readIntFile(
      path.join(/*turbopackIgnore: true*/ dir, "pwm1")
    );

    if (rpm !== null || pwm !== null) {
      let deviceName = "hwmon";
      try {
        deviceName = (
          await fs.readFile(
            /*turbopackIgnore: true*/ path.join(
              /*turbopackIgnore: true*/ dir,
              "name"
            ),
            "utf8"
          )
        ).trim();
      } catch {
        // Keep default name
      }

      const safeRpm = rpm ?? 0;
      const safePwm = pwm ?? 0;
      const pwmPercent =
        pwm !== null
          ? Math.min(100, Math.max(0, Math.round((safePwm / 255) * 100)))
          : safeRpm > 0
            ? Math.min(100, Math.round((safeRpm / 8000) * 100))
            : 0;

      return {
        available: true,
        rpm: safeRpm,
        pwm: safePwm,
        pwmPercent,
        state,
        maxState,
        source: `${path.basename(dir)} (${deviceName})`,
      };
    }
  }

  if (state !== null && maxState !== null && maxState > 0) {
    const pwmPercent = Math.min(
      100,
      Math.max(0, Math.round((state / maxState) * 100))
    );
    return {
      available: true,
      rpm: 0,
      pwm: Math.round((pwmPercent / 100) * 255),
      pwmPercent,
      state,
      maxState,
      source: "cooling_device0",
    };
  }

  return {
    available: false,
    rpm: 0,
    pwm: 0,
    pwmPercent: 0,
    state: null,
    maxState: null,
    source: "Not detected",
  };
}

function getFriendlyDiskLabel(device: string, mountPoint: string): string {
  const base = path.basename(device);
  if (base.startsWith("mmcblk")) {
    return mountPoint === "/" || mountPoint === "/etc"
      ? `SD Card / eMMC (${base})`
      : `SD Boot (${base})`;
  }
  if (base.startsWith("nvme")) {
    return `NVMe SSD (${base})`;
  }
  if (base.startsWith("sd")) {
    return `USB / SATA Drive (${base})`;
  }
  return `${base} (${mountPoint})`;
}

export async function getStorageTelemetry(): Promise<StorageTelemetry> {
  const disks: DiskMount[] = [];

  try {
    const { stdout } = await execAsync(
      "df -B1 -T -x tmpfs -x devtmpfs -x squashfs -x overlay",
      { env: EXEC_ENV, timeout: 3000 }
    );
    const lines = stdout.trim().split("\n").slice(1);
    const seenDevices = new Set<string>();

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 7) continue;
      const [device, fsType, totalStr, usedStr, availStr, , mountPoint] = parts;
      if (!device.startsWith("/dev/")) continue;
      if (seenDevices.has(device) && mountPoint !== "/") continue;
      seenDevices.add(device);

      const totalBytes = parseInt(totalStr, 10) || 0;
      const usedBytes = parseInt(usedStr, 10) || 0;
      const freeBytes = parseInt(availStr, 10) || 0;
      if (totalBytes <= 0) continue;

      const normalizedMount = mountPoint === "/etc" ? "/" : mountPoint;
      const totalGB = parseFloat((totalBytes / 1073741824).toFixed(2));
      const usedGB = parseFloat((usedBytes / 1073741824).toFixed(2));
      const freeGB = parseFloat((freeBytes / 1073741824).toFixed(2));
      const usedPercent = parseFloat(
        Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100)).toFixed(1)
      );

      disks.push({
        device,
        label: getFriendlyDiskLabel(device, normalizedMount),
        fsType,
        mountPoint: normalizedMount,
        totalGB,
        usedGB,
        freeGB,
        usedPercent,
      });
    }
  } catch {
    try {
      const stat = await fs.statfs(/*turbopackIgnore: true*/ "/");
      const totalBytes = stat.blocks * stat.bsize;
      const freeBytes = stat.bavail * stat.bsize;
      const usedBytes = totalBytes - freeBytes;
      if (totalBytes > 0) {
        disks.push({
          device: "/dev/root",
          label: "Root Storage (/)",
          fsType: "ext4",
          mountPoint: "/",
          totalGB: parseFloat((totalBytes / 1073741824).toFixed(2)),
          usedGB: parseFloat((usedBytes / 1073741824).toFixed(2)),
          freeGB: parseFloat((freeBytes / 1073741824).toFixed(2)),
          usedPercent: parseFloat(
            ((usedBytes / totalBytes) * 100).toFixed(1)
          ),
        });
      }
    } catch {
      // Ignore statfs error
    }
  }

  // Disk I/O from /proc/diskstats
  const io: DiskIoDevice[] = [];
  try {
    const rawDiskstats = await fs.readFile(
      /*turbopackIgnore: true*/ "/proc/diskstats",
      "utf8"
    );
    const nowMs = performance.now();
    for (const line of rawDiskstats.trim().split("\n")) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const devName = cols[2];
      if (!/^(mmcblk\d+|nvme\d+n\d+|sd[a-z])$/.test(devName)) continue;

      const sectorsRead = parseInt(cols[5], 10) || 0;
      const sectorsWritten = parseInt(cols[9], 10) || 0;
      const readBytes = sectorsRead * 512;
      const writeBytes = sectorsWritten * 512;

      const prev = prevDiskStats.get(devName);
      let readRateBps = 0;
      let writeRateBps = 0;
      if (prev && nowMs > prev.timestampMs) {
        const dtSec = (nowMs - prev.timestampMs) / 1000;
        readRateBps = Math.max(
          0,
          Math.round((readBytes - prev.readBytes) / dtSec)
        );
        writeRateBps = Math.max(
          0,
          Math.round((writeBytes - prev.writeBytes) / dtSec)
        );
      }
      prevDiskStats.set(devName, { readBytes, writeBytes, timestampMs: nowMs });

      io.push({
        device: devName,
        readBytes,
        writeBytes,
        readRateBps,
        writeRateBps,
      });
    }
  } catch {
    // Ignore /proc/diskstats error
  }

  // Swap & Cache from /proc/meminfo
  let swap: SwapDetails = {
    totalMB: 0,
    usedMB: 0,
    freeMB: 0,
    usedPercent: 0,
    cachedMB: 0,
    buffersMB: 0,
  };
  try {
    const meminfo = await fs.readFile(
      /*turbopackIgnore: true*/ "/proc/meminfo",
      "utf8"
    );
    const map: Record<string, number> = {};
    for (const line of meminfo.split("\n")) {
      const match = line.match(/^([A-Za-z_()]+):\s+(\d+)/);
      if (match) {
        map[match[1]] = parseInt(match[2], 10); // in kB
      }
    }
    const swapTotalKB = map["SwapTotal"] || 0;
    const swapFreeKB = map["SwapFree"] || 0;
    const swapUsedKB = Math.max(0, swapTotalKB - swapFreeKB);
    const cachedKB = map["Cached"] || 0;
    const buffersKB = map["Buffers"] || 0;

    swap = {
      totalMB: Math.round(swapTotalKB / 1024),
      usedMB: Math.round(swapUsedKB / 1024),
      freeMB: Math.round(swapFreeKB / 1024),
      usedPercent:
        swapTotalKB > 0
          ? parseFloat(((swapUsedKB / swapTotalKB) * 100).toFixed(1))
          : 0,
      cachedMB: Math.round(cachedKB / 1024),
      buffersMB: Math.round(buffersKB / 1024),
    };
  } catch {
    // Ignore /proc/meminfo error
  }

  return { disks, io, swap };
}

function classifyInterface(
  name: string
): "ethernet" | "wifi" | "vpn" | "bridge" | "other" {
  if (/^(eth|end|enp|eno)\d*/.test(name)) return "ethernet";
  if (/^(wlan|wlp|wlx)\d*/.test(name)) return "wifi";
  if (/^(tailscale|wg|tun|tap|zt)\d*/.test(name)) return "vpn";
  if (/^(docker|br-)/.test(name)) return "bridge";
  return "other";
}

function classifyIpCategory(
  iface: string,
  address: string
): "LAN" | "Tailscale / VPN" | "Docker / Bridge" | "Other" {
  if (
    /^(tailscale|wg|tun|tap|zt)/.test(iface) ||
    address.startsWith("100.") ||
    address.startsWith("fd7a:115c:")
  ) {
    return "Tailscale / VPN";
  }
  if (/^(docker|br-|veth)/.test(iface) || address.startsWith("172.17.") || address.startsWith("172.18.")) {
    return "Docker / Bridge";
  }
  if (/^(eth|end|enp|wlan|wlp)/.test(iface) || address.startsWith("192.168.") || address.startsWith("10.")) {
    return "LAN";
  }
  return "Other";
}

export async function getNetworkTelemetry(): Promise<NetworkTelemetry> {
  const interfaces: NetworkInterfaceStats[] = [];
  const nowMs = performance.now();

  try {
    const netDir = "/sys/class/net";
    const entries = await fs.readdir(/*turbopackIgnore: true*/ netDir);
    const filtered = entries.filter(
      (name) =>
        name !== "lo" &&
        !name.startsWith("veth") &&
        !name.startsWith("br-")
    );

    for (const name of filtered) {
      const baseDir = path.join(/*turbopackIgnore: true*/ netDir, name);
      const statsDir = path.join(
        /*turbopackIgnore: true*/ baseDir,
        "statistics"
      );
      const [
        operstate,
        rxBytes,
        txBytes,
        rxPackets,
        txPackets,
        rxDropped,
        txDropped,
        speedMbps,
      ] = await Promise.all([
        readStringFile(
          path.join(/*turbopackIgnore: true*/ baseDir, "operstate")
        ),
        readIntFile(path.join(/*turbopackIgnore: true*/ statsDir, "rx_bytes")),
        readIntFile(path.join(/*turbopackIgnore: true*/ statsDir, "tx_bytes")),
        readIntFile(
          path.join(/*turbopackIgnore: true*/ statsDir, "rx_packets")
        ),
        readIntFile(
          path.join(/*turbopackIgnore: true*/ statsDir, "tx_packets")
        ),
        readIntFile(
          path.join(/*turbopackIgnore: true*/ statsDir, "rx_dropped")
        ),
        readIntFile(
          path.join(/*turbopackIgnore: true*/ statsDir, "tx_dropped")
        ),
        readIntFile(path.join(/*turbopackIgnore: true*/ baseDir, "speed")),
      ]);

      const safeRx = rxBytes ?? 0;
      const safeTx = txBytes ?? 0;
      const prev = prevNetStats.get(name);
      let rxRateBps = 0;
      let txRateBps = 0;
      if (prev && nowMs > prev.timestampMs) {
        const dtSec = (nowMs - prev.timestampMs) / 1000;
        rxRateBps = Math.max(0, Math.round((safeRx - prev.rxBytes) / dtSec));
        txRateBps = Math.max(0, Math.round((safeTx - prev.txBytes) / dtSec));
      }
      prevNetStats.set(name, {
        rxBytes: safeRx,
        txBytes: safeTx,
        timestampMs: nowMs,
      });

      interfaces.push({
        name,
        type: classifyInterface(name),
        operstate: operstate || "unknown",
        rxBytes: safeRx,
        txBytes: safeTx,
        rxRateBps,
        txRateBps,
        rxPackets: rxPackets ?? 0,
        txPackets: txPackets ?? 0,
        rxDropped: rxDropped ?? 0,
        txDropped: txDropped ?? 0,
        speedMbps: speedMbps !== null && speedMbps > 0 ? speedMbps : null,
      });
    }
  } catch {
    // Ignore /sys/class/net errors
  }

  // Sort so eth0 and wlan0 come first
  interfaces.sort((a, b) => {
    const order = { ethernet: 1, wifi: 2, vpn: 3, bridge: 4, other: 5 };
    return order[a.type] - order[b.type] || a.name.localeCompare(b.name);
  });

  // Wi-Fi Signal Strength (RSSI & Link Quality)
  const wifiIface =
    interfaces.find((i) => i.type === "wifi")?.name || "wlan0";
  const wifiOperUp =
    interfaces.find((i) => i.name === wifiIface)?.operstate === "up";

  const wifi: WifiTelemetry = {
    available: interfaces.some((i) => i.type === "wifi"),
    interface: wifiIface,
    connected: wifiOperUp,
    ssid: null,
    rssiDbm: null,
    qualityPercent: null,
    frequencyMhz: null,
    bitrateMbps: null,
  };

  if (wifi.available) {
    // 1. Try /proc/net/wireless first
    try {
      const wirelessRaw = await fs.readFile(
        /*turbopackIgnore: true*/ "/proc/net/wireless",
        "utf8"
      );
      const lines = wirelessRaw.trim().split("\n").slice(2);
      for (const line of lines) {
        const cleaned = line.trim();
        if (cleaned.startsWith(`${wifiIface}:`)) {
          const cols = cleaned.replace(`${wifiIface}:`, "").trim().split(/\s+/);
          if (cols.length >= 3) {
            const linkQual = parseFloat(cols[1]);
            const levelDbm = parseFloat(cols[2]);
            if (!Number.isNaN(levelDbm)) {
              wifi.rssiDbm = Math.round(levelDbm);
              wifi.connected = true;
            }
            if (!Number.isNaN(linkQual)) {
              wifi.qualityPercent = Math.min(
                100,
                Math.max(0, Math.round((linkQual / 70) * 100))
              );
            }
          }
        }
      }
    } catch {
      // Ignore /proc/net/wireless error
    }

    // 2. Try `iw dev <iface> link` for SSID, signal dBm, frequency, bitrate
    let iwSucceeded = false;
    try {
      const { stdout } = await execFileAsync("iw", ["dev", wifiIface, "link"], {
        env: EXEC_ENV,
        timeout: 2000,
      });
      iwSucceeded = true;
      if (stdout && !stdout.includes("Not connected")) {
        wifi.connected = true;
        const ssidMatch = stdout.match(/SSID:\s*(.+)/);
        if (ssidMatch) {
          const decoded = decodeEscapedSsid(ssidMatch[1]);
          if (decoded) wifi.ssid = decoded;
        }
        const sigMatch = stdout.match(/signal:\s*(-?\d+)\s*dBm/);
        if (sigMatch) wifi.rssiDbm = parseInt(sigMatch[1], 10);
        const freqMatch = stdout.match(/freq:\s*(\d+)/);
        if (freqMatch) wifi.frequencyMhz = parseInt(freqMatch[1], 10);
        const rateMatch = stdout.match(/tx bitrate:\s*([\d.]+)\s*MBit\/s/i);
        if (rateMatch) wifi.bitrateMbps = parseFloat(rateMatch[1]);
      }
    } catch {
      // iw unavailable or failed; fall through to fallbacks
    }

    // 3. Fallback to `iwgetid -r <iface>` if SSID is still unknown
    if (!wifi.ssid) {
      try {
        const { stdout } = await execFileAsync("iwgetid", ["-r", wifiIface], {
          env: EXEC_ENV,
          timeout: 2000,
        });
        const ssid = stdout.trim();
        if (ssid) {
          wifi.ssid = ssid;
          wifi.connected = true;
        }
      } catch {
        // Ignore iwgetid error
      }
    }

    // 4. Fallback to `iwconfig <iface>` if iw failed or key telemetry is still missing
    if (!iwSucceeded || !wifi.ssid || wifi.rssiDbm === null) {
      try {
        const { stdout } = await execFileAsync("iwconfig", [wifiIface], {
          env: EXEC_ENV,
          timeout: 2000,
        });
        const essidMatch = stdout.match(/ESSID:"([^"]+)"/);
        if (essidMatch && !wifi.ssid) {
          wifi.ssid = essidMatch[1].trim();
          wifi.connected = true;
        }
        const qualMatch = stdout.match(/Link Quality=(\d+)\/(\d+)/);
        if (qualMatch && wifi.qualityPercent === null) {
          const cur = parseInt(qualMatch[1], 10);
          const max = parseInt(qualMatch[2], 10) || 70;
          wifi.qualityPercent = Math.min(
            100,
            Math.max(0, Math.round((cur / max) * 100))
          );
        }
        const levelMatch = stdout.match(/Signal level=(-?\d+)\s*dBm/);
        if (levelMatch && wifi.rssiDbm === null) {
          wifi.rssiDbm = parseInt(levelMatch[1], 10);
        }
        const freqMatch = stdout.match(/Frequency[:=]\s*([\d.]+)\s*GHz/i);
        if (freqMatch && wifi.frequencyMhz === null) {
          wifi.frequencyMhz = Math.round(parseFloat(freqMatch[1]) * 1000);
        }
        const rateMatch = stdout.match(/Bit Rate[:=]\s*([\d.]+)\s*Mb\/s/i);
        if (rateMatch && wifi.bitrateMbps === null) {
          wifi.bitrateMbps = parseFloat(rateMatch[1]);
        }
      } catch {
        // Ignore iwconfig error
      }
    }

    // 5. Fallback to NetworkManager (`nmcli`) if SSID is still unknown while connected
    if (!wifi.ssid && wifi.connected) {
      try {
        const { stdout } = await execFileAsync(
          "nmcli",
          ["-t", "-f", "active,ssid,device", "dev", "wifi", "list", "--rescan", "no"],
          {
            env: EXEC_ENV,
            timeout: 2000,
          }
        );
        const prefix = "yes:";
        const suffix = `:${wifiIface}`;
        for (const line of stdout.split("\n")) {
          if (line.startsWith(prefix) && line.endsWith(suffix)) {
            const rawSsid = line.slice(prefix.length, line.length - suffix.length);
            const unescaped = rawSsid.replace(/\\(.)/g, "$1").trim();
            if (unescaped) {
              wifi.ssid = unescaped;
              break;
            }
          }
        }
      } catch {
        // Ignore nmcli error
      }
    }

    // 6. Fallback to `wpa_cli` if SSID is still unknown while connected
    if (!wifi.ssid && wifi.connected) {
      try {
        const { stdout } = await execFileAsync(
          "wpa_cli",
          ["-i", wifiIface, "status"],
          {
            env: EXEC_ENV,
            timeout: 2000,
          }
        );
        const ssidMatch = stdout.match(/^ssid=(.+)$/m);
        if (ssidMatch) {
          const decoded = decodeEscapedSsid(ssidMatch[1]);
          if (decoded) wifi.ssid = decoded;
        }
      } catch {
        // Ignore wpa_cli error
      }
    }

    // Compute qualityPercent from rssiDbm if only dBm was found
    if (wifi.qualityPercent === null && wifi.rssiDbm !== null) {
      wifi.qualityPercent = Math.min(
        100,
        Math.max(0, Math.round(2 * (wifi.rssiDbm + 100)))
      );
    }
  }

  // IP Addresses (Local LAN, Tailscale/VPN, Docker)
  const ipAddresses: IpAddressEntry[] = [];
  const seenIps = new Set<string>();

  try {
    const netIfaces = os.networkInterfaces();
    for (const [ifaceName, addrs] of Object.entries(netIfaces)) {
      if (!addrs || ifaceName === "lo" || ifaceName.startsWith("veth")) continue;
      for (const addr of addrs) {
        if (addr.internal) continue;
        if (addr.family === "IPv6" && addr.address.startsWith("fe80:")) continue;
        const key = `${ifaceName}-${addr.address}`;
        if (seenIps.has(key)) continue;
        seenIps.add(key);

        ipAddresses.push({
          interface: ifaceName,
          category: classifyIpCategory(ifaceName, addr.address),
          family: addr.family === "IPv6" ? "IPv6" : "IPv4",
          address: addr.address,
          cidr: addr.cidr || null,
        });
      }
    }
  } catch {
    // Ignore os.networkInterfaces error
  }

  // Also check `hostname -I` as fallback if running in an environment where os.networkInterfaces() only saw lo
  if (ipAddresses.length === 0) {
    try {
      const { stdout } = await execAsync("hostname -I", {
        env: EXEC_ENV,
        timeout: 2000,
      });
      const ips = stdout.trim().split(/\s+/).filter(Boolean);
      for (const ip of ips) {
        if (ip.startsWith("fe80:") || ip === "127.0.0.1") continue;
        const isV6 = ip.includes(":");
        const ifaceGuess = ip.startsWith("100.")
          ? "tailscale0"
          : ip.startsWith("172.")
            ? "docker0"
            : wifi.connected
              ? wifiIface
              : "eth0";
        ipAddresses.push({
          interface: ifaceGuess,
          category: classifyIpCategory(ifaceGuess, ip),
          family: isV6 ? "IPv6" : "IPv4",
          address: ip,
          cidr: null,
        });
      }
    } catch {
      // Ignore hostname -I error
    }
  }

  return { interfaces, wifi, ipAddresses };
}

const MAX_DOCKER_API_RESPONSE_BYTES = 256 * 1024; // 256 KiB

function parseDockerContainersJson(
  rawBody: string
): DockerContainerForTunnels[] | null {
  try {
    const rawList = JSON.parse(rawBody) as Array<{
      Id?: string;
      Names?: string[];
      Image?: string;
      State?: string;
      Status?: string;
      Command?: string;
    }>;
    if (!Array.isArray(rawList)) {
      return null;
    }
    return rawList.map((c) => ({
      id: (c.Id || "").slice(0, 12),
      name: (c.Names?.[0] || "").replace(/^\//, "") || "container",
      image: c.Image || "unknown",
      state: (c.State || "unknown").toLowerCase(),
      status: c.Status || "",
      ...(typeof c.Command === "string" ? { rawCommand: c.Command } : {}),
    }));
  } catch {
    return null;
  }
}

async function queryDockerProxy(
  rawProxyUrl: string
): Promise<DockerContainerForTunnels[] | null> {
  const safeBaseUrl = sanitizeHttpUrl(rawProxyUrl);
  if (!safeBaseUrl) return null;

  try {
    const endpoint = new URL("/containers/json?all=1", safeBaseUrl).toString();
    const res = await fetch(endpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;

    const { text, truncated } = await readBoundedResponseText(
      res,
      MAX_DOCKER_API_RESPONSE_BYTES
    );
    if (truncated || !text) return null;
    return parseDockerContainersJson(text);
  } catch {
    return null;
  }
}

function queryDockerSocket(): Promise<DockerContainerForTunnels[] | null> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: "/var/run/docker.sock",
        path: "/containers/json?all=1",
        method: "GET",
        timeout: 2000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          resolve(null);
          return;
        }
        let body = "";
        let totalBytes = 0;
        let exceeded = false;
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          totalBytes += Buffer.byteLength(chunk, "utf8");
          if (totalBytes > MAX_DOCKER_API_RESPONSE_BYTES) {
            exceeded = true;
            req.destroy();
            resolve(null);
            return;
          }
          body += chunk;
        });
        res.on("end", () => {
          if (exceeded) return;
          resolve(parseDockerContainersJson(body));
        });
      }
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

async function fetchAllDockerContainers(): Promise<
  DockerContainerForTunnels[] | null
> {
  const dockerProxyUrl = process.env.DOCKER_PROXY_URL?.trim();
  if (dockerProxyUrl) {
    return queryDockerProxy(dockerProxyUrl);
  }

  const fromSocket = await queryDockerSocket();
  if (fromSocket !== null) {
    return fromSocket;
  }

  try {
    const { stdout } = await execAsync(
      "docker ps -a --no-trunc --format '{{json .}}'",
      {
        env: EXEC_ENV,
        timeout: 3000,
      }
    );
    const lines = stdout.trim().split("\n").filter(Boolean);
    return lines.map((line) => {
      const obj = JSON.parse(line);
      return {
        id: String(obj.ID || "").slice(0, 12),
        name: String(obj.Names || "container"),
        image: String(obj.Image || "unknown"),
        state: String(obj.State || "running").toLowerCase(),
        status: String(obj.Status || ""),
        ...(typeof obj.Command === "string"
          ? { rawCommand: obj.Command }
          : {}),
      };
    });
  } catch {
    return null;
  }
}

export async function getOsTelemetry(
  prefetchedContainers?: DockerContainerForTunnels[] | null
): Promise<OsTelemetry> {
  // 1. Top CPU & Memory Processes
  let totalCount = 0;
  let topCpu: ProcessEntry[] = [];
  let topMem: ProcessEntry[] = [];

  try {
    const { stdout } = await execAsync(
      "ps -eo pid,user,comm,%cpu,%mem,rss --no-headers",
      { env: EXEC_ENV, timeout: 3000, maxBuffer: 2 * 1024 * 1024 }
    );
    const lines = stdout.trim().split("\n").filter(Boolean);
    const parsed: ProcessEntry[] = [];

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 6) continue;
      const pid = parseInt(parts[0], 10) || 0;
      const user = parts[1];
      const rssKB = parseInt(parts[parts.length - 1], 10) || 0;
      const memPercent = parseFloat(parts[parts.length - 2]) || 0;
      const cpuPercent = parseFloat(parts[parts.length - 3]) || 0;
      const command = parts.slice(2, parts.length - 3).join(" ");

      if (command === "ps") continue;
      parsed.push({
        pid,
        user,
        command,
        cpuPercent: parseFloat(cpuPercent.toFixed(1)),
        memPercent: parseFloat(memPercent.toFixed(1)),
        rssMB: parseFloat((rssKB / 1024).toFixed(1)),
      });
    }

    totalCount = parsed.length;
    topCpu = [...parsed]
      .sort((a, b) => b.cpuPercent - a.cpuPercent || b.memPercent - a.memPercent)
      .slice(0, 6);
    topMem = [...parsed]
      .sort((a, b) => b.memPercent - a.memPercent || b.rssMB - a.rssMB)
      .slice(0, 6);
  } catch {
    // Ignore ps errors
  }

  // 2. Docker Containers Status
  let docker: DockerTelemetry = {
    available: false,
    runningCount: 0,
    stoppedCount: 0,
    totalCount: 0,
    containers: [],
  };

  const containers =
    prefetchedContainers !== undefined
      ? prefetchedContainers
      : await fetchAllDockerContainers();

  if (containers !== null) {
    const runningCount = containers.filter((c) => c.state === "running").length;
    const stoppedCount = containers.length - runningCount;
    docker = {
      available: true,
      runningCount,
      stoppedCount,
      totalCount: containers.length,
      containers: containers.slice(0, 12).map((c) => ({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.state,
        status: c.status,
      })),
    };
  } else {
    // Check if docker0 and veth interfaces exist in /sys/class/net as a fallback indicator
    try {
      const netEntries = await fs.readdir(
        /*turbopackIgnore: true*/ "/sys/class/net"
      );
      if (netEntries.includes("docker0")) {
        const vethCount = netEntries.filter((n) => n.startsWith("veth")).length;
        docker = {
          available: true,
          runningCount: vethCount,
          stoppedCount: 0,
          totalCount: vethCount,
          containers: [],
          note: `Docker bridge (docker0) active with ${vethCount} virtual interface(s). Configure a read-only Docker socket proxy via DOCKER_PROXY_URL (e.g. http://127.0.0.1:2375) for container details—avoid adding the web app user directly to the docker group.`,
        };
      }
    } catch {
      // Ignore
    }
  }

  // 3. Systemd Services Status
  let systemd: SystemdTelemetry = {
    available: false,
    runningCount: 0,
    failedCount: 0,
    services: [],
  };

  try {
    const { stdout } = await execAsync(
      "systemctl list-units --type=service --state=running,failed --no-pager --no-legend --plain",
      { env: EXEC_ENV, timeout: 3000 }
    );
    const lines = stdout.trim().split("\n").filter(Boolean);
    const services: SystemdServiceEntry[] = [];
    let runningCount = 0;
    let failedCount = 0;

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const unit = parts[0].replace(/\.service$/, "");
      const active = parts[2];
      const sub = parts[3];
      const description = parts.slice(4).join(" ") || unit;

      if (active === "failed" || sub === "failed") {
        failedCount++;
      } else if (sub === "running" || active === "active") {
        runningCount++;
      }

      services.push({ unit, active, sub, description });
    }

    // Put failed services at the top so issues are immediately visible
    services.sort((a, b) => {
      const aFail = a.active === "failed" || a.sub === "failed" ? 0 : 1;
      const bFail = b.active === "failed" || b.sub === "failed" ? 0 : 1;
      return aFail - bFail || a.unit.localeCompare(b.unit);
    });

    systemd = {
      available: true,
      runningCount,
      failedCount,
      services,
    };
  } catch {
    systemd = {
      available: false,
      runningCount: 0,
      failedCount: 0,
      services: [],
      note: "systemctl bus unavailable in current container/namespace.",
    };
  }

  return {
    processes: {
      totalCount,
      topCpu,
      topMem,
    },
    docker,
    systemd,
  };
}

export function getCpuUsage() {
  const cpus = os.cpus();
  return cpus.map((cpu) => {
    const total = Object.values(cpu.times).reduce((acc, tv) => acc + tv, 0);
    const usage = 100 - (100 * cpu.times.idle) / total;
    return usage.toFixed(1);
  });
}

export async function getCpuTemp(): Promise<number> {
  try {
    const { stdout } = await execAsync("vcgencmd measure_temp", {
      env: EXEC_ENV,
      timeout: 2000,
    });
    return parseFloat(stdout.replace("temp=", "").replace("'C", ""));
  } catch {
    try {
      const tempStr = await fs.readFile(
        /*turbopackIgnore: true*/ "/sys/class/thermal/thermal_zone0/temp",
        "utf8"
      );
      return parseFloat((parseFloat(tempStr.trim()) / 1000).toFixed(1));
    } catch {
      return 0;
    }
  }
}

export function bytesToGB(bytes: number) {
  return (bytes / (1024 * 1024 * 1024)).toFixed(2);
}

export type SystemDetails = {
  os: typeof os;
  cpuTemp: number;
  fan: FanDetails;
  cpuUsage: string[];
  memoryUsage: {
    total: number;
    used: number;
    free: number;
  };
  storage: StorageTelemetry;
  network: NetworkTelemetry;
  osTelemetry: OsTelemetry;
  tunnels: TunnelsTelemetry;
  leds: OnboardLedsState;
  systemInfo: {
    hostname: string;
    platform: string;
    arch: string;
    uptime: number;
    release: string;
    loadavg: number[];
    cpuModel: string;
    coreCount: number;
  };
};

export type SerializableSystemDetails = Omit<SystemDetails, "os"> & {
  timestamp: string;
};

export async function getSystemDetails(): Promise<SystemDetails> {
  const cpuUsage = getCpuUsage();

  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;

  const [cpuTemp, fan, storage, network, allDockerContainers, leds] =
    await Promise.all([
      getCpuTemp(),
      getFanSpeed(),
      getStorageTelemetry(),
      getNetworkTelemetry(),
      fetchAllDockerContainers(),
      getOnboardLedsState(),
    ]);

  const [osTelemetry, tunnels] = await Promise.all([
    getOsTelemetry(allDockerContainers),
    getTunnelsTelemetry({
      dockerContainers: allDockerContainers,
      networkInterfaces: network.interfaces,
    }),
  ]);

  return {
    os,
    cpuTemp,
    fan,
    cpuUsage,
    memoryUsage: {
      total: parseFloat(bytesToGB(totalMem)),
      used: parseFloat(bytesToGB(usedMem)),
      free: parseFloat(bytesToGB(freeMem)),
    },
    storage,
    network,
    osTelemetry,
    tunnels,
    leds,
    systemInfo: {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      uptime: Math.floor(os.uptime()),
      release: os.release(),
      loadavg: os.loadavg().map((val) => parseFloat(val.toFixed(2))),
      cpuModel: os.cpus()[0]?.model || "ARM Processor",
      coreCount: os.cpus().length,
    },
  };
}

const SYSTEM_TELEMETRY_CACHE_TTL_MS = 1_500;

const globalForSystemCache = globalThis as typeof globalThis & {
  __rpiStatSystemTelemetryCache?: SingleFlightCache<SerializableSystemDetails>;
};

const systemTelemetryCache =
  globalForSystemCache.__rpiStatSystemTelemetryCache ??
  (globalForSystemCache.__rpiStatSystemTelemetryCache =
    new SingleFlightCache<SerializableSystemDetails>({
      ttlMs: SYSTEM_TELEMETRY_CACHE_TTL_MS,
    }));

async function computeSerializableSystemDetails(): Promise<SerializableSystemDetails> {
  const details = await getSystemDetails();
  return {
    cpuTemp: details.cpuTemp,
    fan: details.fan,
    cpuUsage: details.cpuUsage,
    memoryUsage: details.memoryUsage,
    storage: details.storage,
    network: details.network,
    osTelemetry: details.osTelemetry,
    tunnels: details.tunnels,
    leds: details.leds,
    systemInfo: details.systemInfo,
    timestamp: new Date().toISOString(),
  };
}

export function invalidateSystemTelemetryCache(): void {
  systemTelemetryCache.invalidate();
  invalidateTunnelsTelemetryCache();
}

export async function getSerializableSystemDetails(): Promise<SerializableSystemDetails> {
  return systemTelemetryCache.getOrCompute(computeSerializableSystemDetails);
}
