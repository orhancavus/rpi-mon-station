import crypto from "crypto";
import dns from "dns/promises";
import fs from "fs/promises";
import net from "net";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export type LocalScanProfile = "quick" | "ports";
export type LocalScannerEngine = "nmap" | "builtin";

export type LocalNetworkInterfaceInfo = {
  interfaceName: string;
  localIp: string;
  netmask: string;
  mac?: string;
  subnetCidr: string;
  scanCidr: string;
  clampedTo24: boolean;
  gatewayIp?: string;
  wifiSsid?: string;
  isDefault: boolean;
};

export type LocalNetworkInfo = {
  hostname: string;
  scannerEngine: LocalScannerEngine;
  defaultInterface: string | null;
  interfaces: LocalNetworkInterfaceInfo[];
};

export type LocalScanOpenPort = {
  port: number;
  protocol: "tcp" | "udp";
  service?: string;
};

export type LocalScanHost = {
  ip: string;
  hostname?: string;
  mac?: string;
  vendor?: string;
  latencyMs?: number;
  isLocalHost?: boolean;
  isGateway?: boolean;
  openPorts?: LocalScanOpenPort[];
};

export type LocalNetworkScanReport = {
  id: string;
  scannedAt: string;
  interfaceName: string;
  localIp: string;
  subnetCidr: string;
  gatewayIp?: string;
  wifiSsid?: string;
  profile: LocalScanProfile;
  scannerEngine: LocalScannerEngine;
  durationMs: number;
  summary: {
    hostCount: number;
    openPortCount: number;
  };
  hosts: LocalScanHost[];
};

export type LocalNetworkScansResponse = {
  running: boolean;
  network: LocalNetworkInfo;
  history: LocalNetworkScanReport[];
};

export class NetworkScanBusyError extends Error {
  constructor(message = "A local network scan is already in progress.") {
    super(message);
    this.name = "NetworkScanBusyError";
  }
}

export class NetworkScanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkScanValidationError";
  }
}

const MAX_HISTORY_ITEMS = 10;
const DISCOVERY_TIMEOUT_MS = 45_000;
const PORT_SCAN_TIMEOUT_MS = 90_000;
const MAX_PORT_SCAN_HOSTS = 64;
const MAX_REVERSE_DNS_HOSTS = 64;
const REVERSE_DNS_TIMEOUT_MS = 800;

const COMMON_PORTS: ReadonlyArray<{ port: number; service: string }> = [
  { port: 22, service: "ssh" },
  { port: 53, service: "dns" },
  { port: 80, service: "http" },
  { port: 139, service: "netbios-ssn" },
  { port: 443, service: "https" },
  { port: 445, service: "smb" },
  { port: 548, service: "afp" },
  { port: 631, service: "ipp" },
  { port: 1883, service: "mqtt" },
  { port: 3000, service: "http-alt" },
  { port: 3306, service: "mysql" },
  { port: 3389, service: "rdp" },
  { port: 5000, service: "upnp/http" },
  { port: 5432, service: "postgresql" },
  { port: 5900, service: "vnc" },
  { port: 6379, service: "redis" },
  { port: 8000, service: "http-alt" },
  { port: 8080, service: "http-proxy" },
  { port: 8443, service: "https-alt" },
  { port: 9000, service: "http-alt" },
];

const VIRTUAL_INTERFACE_PREFIXES = [
  "lo",
  "docker",
  "br-",
  "veth",
  "virbr",
  "cni",
  "flannel",
  "podman",
  "kube",
];

const SANITIZED_EXACT_ENV_KEYS = new Set([
  "APP_DIR",
  "PORT",
  "NODE_ENV",
  "ADMIN_PASSWORD",
  "ADMIN_PASSWORD_HASH",
  "NORMAL_PASSWORD",
  "NORMAL_PASSWORD_HASH",
  "USER_PASSWORD",
  "USER_PASSWORD_HASH",
  "AUTH_SECRET",
  "FORCE_SECURE_COOKIES",
  "ACTIONS_CONFIG",
  "HEALTH_CHECKS_CONFIG",
  "ALLOWED_DEV_ORIGINS",
  "ALLOWED_ORIGINS",
  "DOCKER_PROXY_URL",
  "REMOTE_SCAN_AGENT_TOKEN",
  "REMOTE_SCAN_AGENT_TOKEN_HASH",
  "REMOTE_SCANS_DIR",
  "REMOTE_SCANS_MAX_ITEMS",
  "NEXT_RUNTIME",
  "INIT_CWD",
]);

const SANITIZED_ENV_PREFIXES = ["NEXT_PRIVATE_", "__NEXT_", "npm_"];

type NetworkScanState = {
  running: boolean;
  history: LocalNetworkScanReport[];
  nmapPath: string | null | undefined;
  ouiMap: Map<string, string> | null | undefined;
};

const globalForNetworkScans = globalThis as typeof globalThis & {
  __rpiLocalNetworkScanState?: NetworkScanState;
};

const scanState: NetworkScanState =
  globalForNetworkScans.__rpiLocalNetworkScanState ?? {
    running: false,
    history: [],
    nmapPath: undefined,
    ouiMap: undefined,
  };

globalForNetworkScans.__rpiLocalNetworkScanState = scanState;

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SANITIZED_EXACT_ENV_KEYS.has(key)) continue;
    if (SANITIZED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    sanitized[key] = value;
  }
  if (!sanitized.HOME) {
    sanitized.HOME = os.homedir();
  }
  return sanitized as NodeJS.ProcessEnv;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (
    parts.length !== 4 ||
    parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)
  ) {
    return -1;
  }
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function intToIpv4(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join(".");
}

function netmaskToPrefix(mask: string): number {
  const maskInt = ipv4ToInt(mask);
  if (maskInt < 0) return 24;
  let prefix = 0;
  for (let bit = 31; bit >= 0; bit--) {
    if (((maskInt >>> bit) & 1) === 1) {
      prefix += 1;
    } else {
      break;
    }
  }
  return prefix;
}

function computeCidr(ip: string, prefix: number): string {
  const clampedPrefix = Math.max(0, Math.min(32, prefix));
  const ipInt = ipv4ToInt(ip);
  const maskInt =
    clampedPrefix === 0 ? 0 : (0xffffffff << (32 - clampedPrefix)) >>> 0;
  const networkInt = (ipInt & maskInt) >>> 0;
  return `${intToIpv4(networkInt)}/${clampedPrefix}`;
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (
    parts.length !== 4 ||
    parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)
  ) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (Tailscale/CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  return false;
}

function isVirtualInterface(name: string): boolean {
  const lower = name.toLowerCase();
  return VIRTUAL_INTERFACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isIpInCidr(ip: string, cidr: string): boolean {
  const [netIp, prefixStr] = cidr.split("/");
  const prefix = Number.parseInt(prefixStr ?? "", 10);
  if (!netIp || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(netIp);
  if (ipInt < 0 || netInt < 0) return false;
  const maskInt = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipInt & maskInt) >>> 0) === ((netInt & maskInt) >>> 0);
}

function enumerateHostIps(cidr: string): string[] {
  const [netIp, prefixStr] = cidr.split("/");
  const prefix = Number.parseInt(prefixStr ?? "", 10);
  if (!netIp || !Number.isInteger(prefix) || prefix < 24 || prefix > 30) {
    return [];
  }
  const netInt = ipv4ToInt(netIp);
  if (netInt < 0) return [];
  const maskInt = (0xffffffff << (32 - prefix)) >>> 0;
  const startInt = (netInt & maskInt) >>> 0;
  const hostCount = (1 << (32 - prefix)) - 2;
  const ips: string[] = [];
  for (let i = 1; i <= hostCount; i++) {
    ips.push(intToIpv4((startInt + i) >>> 0));
  }
  return ips;
}

function normalizeMac(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/-/g, ":");
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(cleaned)) {
    return undefined;
  }
  if (cleaned === "00:00:00:00:00:00" || cleaned === "FF:FF:FF:FF:FF:FF") {
    return undefined;
  }
  return cleaned;
}

function compareIpv4(a: string, b: string): number {
  const intA = ipv4ToInt(a);
  const intB = ipv4ToInt(b);
  if (intA !== intB) return intA - intB;
  return a.localeCompare(b);
}

async function resolveNmapPath(): Promise<string | null> {
  if (scanState.nmapPath !== undefined) {
    return scanState.nmapPath;
  }

  for (const candidate of ["/usr/bin/nmap", "/usr/local/bin/nmap", "nmap"]) {
    try {
      await execFileAsync(candidate, ["--version"], {
        timeout: 3_000,
        env: buildSanitizedEnv(),
      });
      scanState.nmapPath = candidate;
      return candidate;
    } catch {
      // Try next candidate
    }
  }

  scanState.nmapPath = null;
  return null;
}

async function loadOuiMap(): Promise<Map<string, string>> {
  if (scanState.ouiMap !== undefined) {
    return scanState.ouiMap ?? new Map();
  }

  const map = new Map<string, string>();
  const paths = [
    "/usr/share/nmap/nmap-mac-prefixes",
    "/usr/local/share/nmap/nmap-mac-prefixes",
  ];

  for (const filePath of paths) {
    try {
      const content = await fs.readFile(filePath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const spaceIdx = line.indexOf(" ");
        if (spaceIdx !== 6) continue;
        const prefix = line.slice(0, 6).toUpperCase();
        const vendor = line.slice(7).trim();
        if (vendor) {
          map.set(prefix, vendor);
        }
      }
      if (map.size > 0) break;
    } catch {
      // Optional OUI database not present
    }
  }

  scanState.ouiMap = map;
  return map;
}

function lookupVendor(
  mac: string | undefined,
  ouiMap: Map<string, string>
): string | undefined {
  if (!mac || ouiMap.size === 0) return undefined;
  const prefix = mac.replace(/:/g, "").slice(0, 6).toUpperCase();
  return ouiMap.get(prefix);
}

async function detectDefaultRoute(): Promise<{
  interfaceName?: string;
  gatewayIp?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      "ip",
      ["-4", "route", "show", "default"],
      {
        timeout: 3_000,
        env: buildSanitizedEnv(),
      }
    );
    const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (!firstLine) return {};
    const gwMatch = firstLine.match(/\bvia\s+(\d+\.\d+\.\d+\.\d+)\b/);
    const devMatch = firstLine.match(/\bdev\s+(\S+)\b/);
    return {
      gatewayIp: gwMatch?.[1],
      interfaceName: devMatch?.[1],
    };
  } catch {
    return {};
  }
}

async function detectWifiSsid(interfaceName: string): Promise<string | undefined> {
  if (!/^wl/i.test(interfaceName)) return undefined;
  try {
    const { stdout } = await execFileAsync("iwgetid", [interfaceName, "-r"], {
      timeout: 2_000,
      env: buildSanitizedEnv(),
    });
    const ssid = stdout.trim();
    return ssid || undefined;
  } catch {
    return undefined;
  }
}

export async function detectLocalNetworkInfo(): Promise<LocalNetworkInfo> {
  const [nmapPath, defaultRoute] = await Promise.all([
    resolveNmapPath(),
    detectDefaultRoute(),
  ]);

  const rawIfaces = os.networkInterfaces();
  const candidates: LocalNetworkInterfaceInfo[] = [];

  for (const [ifaceName, entries] of Object.entries(rawIfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== "IPv4") continue;
      if (!isPrivateLanIpv4(entry.address)) continue;
      if (isVirtualInterface(ifaceName) && ifaceName !== defaultRoute.interfaceName) {
        continue;
      }

      const prefix = netmaskToPrefix(entry.netmask);
      const subnetCidr = computeCidr(entry.address, prefix);
      const clampedTo24 = prefix < 24;
      const scanCidr = clampedTo24
        ? computeCidr(entry.address, 24)
        : prefix > 30
          ? computeCidr(entry.address, 24)
          : subnetCidr;
      const isDefault = ifaceName === defaultRoute.interfaceName;
      const wifiSsid = await detectWifiSsid(ifaceName);

      candidates.push({
        interfaceName: ifaceName,
        localIp: entry.address,
        netmask: entry.netmask,
        mac: normalizeMac(entry.mac),
        subnetCidr,
        scanCidr,
        clampedTo24,
        gatewayIp:
          isDefault &&
          defaultRoute.gatewayIp &&
          isIpInCidr(defaultRoute.gatewayIp, subnetCidr)
            ? defaultRoute.gatewayIp
            : undefined,
        wifiSsid,
        isDefault,
      });
      // One IPv4 entry per interface is sufficient for LAN scanning
      break;
    }
  }

  candidates.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const rank = (name: string): number => {
      if (/^(eth|en)/i.test(name)) return 0;
      if (/^wl/i.test(name)) return 1;
      return 2;
    };
    const rDiff = rank(a.interfaceName) - rank(b.interfaceName);
    if (rDiff !== 0) return rDiff;
    return a.interfaceName.localeCompare(b.interfaceName);
  });

  if (candidates.length > 0 && !candidates.some((c) => c.isDefault)) {
    candidates[0].isDefault = true;
  }

  return {
    hostname: os.hostname(),
    scannerEngine: nmapPath ? "nmap" : "builtin",
    defaultInterface: candidates[0]?.interfaceName ?? null,
    interfaces: candidates,
  };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function getXmlAttr(tag: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}="([^"]*)"`);
  const match = tag.match(re);
  return match ? unescapeXml(match[1]) : undefined;
}

function parseNmapXml(xml: string): LocalScanHost[] {
  const hosts: LocalScanHost[] = [];
  const hostBlocks = xml.match(/<host\b[\s\S]*?<\/host>/g) ?? [];

  for (const block of hostBlocks) {
    const statusTag = block.match(/<status\b[^>]*>/);
    if (!statusTag || getXmlAttr(statusTag[0], "state") !== "up") {
      continue;
    }

    let ip: string | undefined;
    let mac: string | undefined;
    let vendor: string | undefined;

    const addressTags = block.match(/<address\b[^>]*>/g) ?? [];
    for (const tag of addressTags) {
      const addrType = getXmlAttr(tag, "addrtype");
      const addr = getXmlAttr(tag, "addr");
      if (addrType === "ipv4" && addr && net.isIPv4(addr)) {
        ip = addr;
      } else if (addrType === "mac" && addr) {
        mac = normalizeMac(addr);
        vendor = getXmlAttr(tag, "vendor");
      }
    }

    if (!ip) continue;

    let hostname: string | undefined;
    const hostnameTag = block.match(/<hostname\b[^>]*>/);
    if (hostnameTag) {
      const name = getXmlAttr(hostnameTag[0], "name")?.trim();
      if (name && name !== ip) {
        hostname = name;
      }
    }

    let latencyMs: number | undefined;
    const timesTag = block.match(/<times\b[^>]*>/);
    if (timesTag) {
      const srttRaw = getXmlAttr(timesTag[0], "srtt");
      if (srttRaw) {
        const srttUs = Number.parseInt(srttRaw, 10);
        if (Number.isFinite(srttUs) && srttUs >= 0) {
          latencyMs = Math.round((srttUs / 1000) * 10) / 10;
        }
      }
    }

    const openPorts: LocalScanOpenPort[] = [];
    const portBlocks = block.match(/<port\b[\s\S]*?<\/port>/g) ?? [];
    for (const portBlock of portBlocks) {
      const openTag = portBlock.match(/<port\b[^>]*>/)?.[0] ?? "";
      const stateTag = portBlock.match(/<state\b[^>]*>/)?.[0] ?? "";
      if (getXmlAttr(stateTag, "state") !== "open") continue;

      const portId = Number.parseInt(getXmlAttr(openTag, "portid") ?? "", 10);
      const protocol =
        getXmlAttr(openTag, "protocol") === "udp" ? "udp" : "tcp";
      if (!Number.isInteger(portId) || portId < 1 || portId > 65535) continue;

      const serviceTag = portBlock.match(/<service\b[^>]*>/)?.[0];
      const service = serviceTag ? getXmlAttr(serviceTag, "name") : undefined;

      openPorts.push({
        port: portId,
        protocol,
        ...(service ? { service } : {}),
      });
    }

    openPorts.sort((a, b) => a.port - b.port);

    hosts.push({
      ip,
      ...(hostname ? { hostname } : {}),
      ...(mac ? { mac } : {}),
      ...(vendor ? { vendor } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(openPorts.length > 0 ? { openPorts } : {}),
    });
  }

  return hosts;
}

async function readNeighborTable(
  interfaceName: string
): Promise<Map<string, string>> {
  const macByIp = new Map<string, string>();

  // 1. ip -4 neigh show dev <interfaceName>
  try {
    const { stdout } = await execFileAsync(
      "ip",
      ["-4", "neigh", "show", "dev", interfaceName],
      {
        timeout: 3_000,
        env: buildSanitizedEnv(),
      }
    );
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.match(
        /^(\d+\.\d+\.\d+\.\d+)\s+lladdr\s+([0-9a-fA-F:]{17})\b(.*)$/
      );
      if (!match) continue;
      const [, ip, rawMac, rest] = match;
      if (/\b(FAILED|INCOMPLETE)\b/i.test(rest)) continue;
      const mac = normalizeMac(rawMac);
      if (mac && net.isIPv4(ip)) {
        macByIp.set(ip, mac);
      }
    }
  } catch {
    // Fallback to /proc/net/arp below
  }

  // 2. /proc/net/arp complement
  try {
    const arpText = await fs.readFile("/proc/net/arp", "utf8");
    const lines = arpText.split(/\r?\n/).slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 6) continue;
      const [ip, , flags, rawMac, , dev] = cols;
      if (dev !== interfaceName) continue;
      if (flags === "0x0") continue;
      const mac = normalizeMac(rawMac);
      if (mac && net.isIPv4(ip) && !macByIp.has(ip)) {
        macByIp.set(ip, mac);
      }
    }
  } catch {
    // Ignore if /proc/net/arp is unavailable
  }

  return macByIp;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  async function runWorker(): Promise<void> {
    while (nextIdx < items.length) {
      const current = nextIdx++;
      results[current] = await worker(items[current]);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function discoverWithBuiltinPing(
  scanCidr: string
): Promise<LocalScanHost[]> {
  const ips = enumerateHostIps(scanCidr);
  const env = buildSanitizedEnv();

  const probeResults = await runWithConcurrency(ips, 32, async (ip) => {
    try {
      const { stdout } = await execFileAsync(
        "ping",
        ["-c", "1", "-W", "1", ip],
        {
          timeout: 2_000,
          env,
        }
      );
      const timeMatch = stdout.match(/time[=<]\s*([\d.]+)\s*ms/i);
      const latencyMs = timeMatch
        ? Math.round(Number.parseFloat(timeMatch[1]) * 10) / 10
        : undefined;
      return {
        ip,
        ...(latencyMs !== undefined && Number.isFinite(latencyMs)
          ? { latencyMs }
          : {}),
      } satisfies LocalScanHost;
    } catch {
      return null;
    }
  });

  return probeResults.filter((h): h is LocalScanHost => h !== null);
}

function probeTcpPort(ip: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, ip);
  });
}

async function scanPortsWithBuiltin(
  hosts: LocalScanHost[]
): Promise<Map<string, LocalScanOpenPort[]>> {
  const portsByIp = new Map<string, LocalScanOpenPort[]>();
  const targets = hosts.slice(0, MAX_PORT_SCAN_HOSTS);

  await runWithConcurrency(targets, 8, async (host) => {
    const openPorts: LocalScanOpenPort[] = [];
    await runWithConcurrency(COMMON_PORTS, 10, async (entry) => {
      const isOpen = await probeTcpPort(host.ip, entry.port, 400);
      if (isOpen) {
        openPorts.push({
          port: entry.port,
          protocol: "tcp",
          service: entry.service,
        });
      }
    });
    openPorts.sort((a, b) => a.port - b.port);
    if (openPorts.length > 0) {
      portsByIp.set(host.ip, openPorts);
    }
  });

  return portsByIp;
}

async function reverseDnsWithTimeout(ip: string): Promise<string | undefined> {
  try {
    const names = await Promise.race([
      dns.reverse(ip),
      new Promise<string[]>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), REVERSE_DNS_TIMEOUT_MS)
      ),
    ]);
    const name = names[0]?.trim().replace(/\.$/, "");
    return name && name !== ip ? name : undefined;
  } catch {
    return undefined;
  }
}

export async function getLocalNetworkScansOverview(): Promise<LocalNetworkScansResponse> {
  const network = await detectLocalNetworkInfo();
  return {
    running: scanState.running,
    network,
    history: scanState.history,
  };
}

export async function runLocalNetworkScan(options: {
  profile?: LocalScanProfile;
  interfaceName?: string;
} = {}): Promise<{
  report: LocalNetworkScanReport;
  network: LocalNetworkInfo;
  history: LocalNetworkScanReport[];
}> {
  if (scanState.running) {
    throw new NetworkScanBusyError();
  }

  const profile: LocalScanProfile =
    options.profile === "ports" ? "ports" : "quick";

  const network = await detectLocalNetworkInfo();
  if (network.interfaces.length === 0) {
    throw new NetworkScanValidationError(
      "No active local LAN network interface was detected on this Raspberry Pi."
    );
  }

  let targetIface: LocalNetworkInterfaceInfo | undefined;
  if (options.interfaceName) {
    targetIface = network.interfaces.find(
      (i) => i.interfaceName === options.interfaceName
    );
    if (!targetIface) {
      throw new NetworkScanValidationError(
        "Selected network interface is not available on this Raspberry Pi."
      );
    }
  } else {
    targetIface = network.interfaces[0];
  }

  scanState.running = true;
  const startedAt = performance.now();

  try {
    const nmapPath = await resolveNmapPath();
    const scannerEngine: LocalScannerEngine = nmapPath ? "nmap" : "builtin";
    const env = buildSanitizedEnv();

    // 1. Discover live hosts on the Raspberry Pi's connected subnet
    let discovered: LocalScanHost[] = [];
    if (nmapPath) {
      const { stdout } = await execFileAsync(
        nmapPath,
        ["-sn", "-T4", "-oX", "-", targetIface.scanCidr],
        {
          timeout: DISCOVERY_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          env,
        }
      );
      discovered = parseNmapXml(stdout);
    } else {
      discovered = await discoverWithBuiltinPing(targetIface.scanCidr);
    }

    // 2. Merge with kernel neighbor table (MAC addresses) and local Raspberry Pi entry
    const [neighborMap, ouiMap] = await Promise.all([
      readNeighborTable(targetIface.interfaceName),
      loadOuiMap(),
    ]);

    const hostByIp = new Map<string, LocalScanHost>();
    for (const host of discovered) {
      hostByIp.set(host.ip, host);
    }

    // Include reachable neighbors on the scanned subnet even if ICMP/TCP ping was firewalled
    for (const [ip, mac] of neighborMap.entries()) {
      if (!isIpInCidr(ip, targetIface.scanCidr)) continue;
      const existing = hostByIp.get(ip);
      if (existing) {
        if (!existing.mac) existing.mac = mac;
      } else {
        hostByIp.set(ip, { ip, mac });
      }
    }

    // Always include this Raspberry Pi itself
    const selfHost = hostByIp.get(targetIface.localIp) ?? {
      ip: targetIface.localIp,
    };
    selfHost.isLocalHost = true;
    if (!selfHost.hostname) selfHost.hostname = network.hostname;
    if (!selfHost.mac && targetIface.mac) selfHost.mac = targetIface.mac;
    hostByIp.set(targetIface.localIp, selfHost);

    // Enrich MAC, Vendor, and Gateway flag
    for (const host of hostByIp.values()) {
      if (!host.mac) {
        const arpMac = neighborMap.get(host.ip);
        if (arpMac) host.mac = arpMac;
      }
      if (!host.vendor && host.mac) {
        const vendor = lookupVendor(host.mac, ouiMap);
        if (vendor) host.vendor = vendor;
      }
      if (targetIface.gatewayIp && host.ip === targetIface.gatewayIp) {
        host.isGateway = true;
      }
    }

    // 3. Optional port scan on discovered active hosts
    const sortedHosts = Array.from(hostByIp.values()).sort((a, b) =>
      compareIpv4(a.ip, b.ip)
    );

    if (profile === "ports" && sortedHosts.length > 0) {
      if (nmapPath) {
        const targetIps = sortedHosts
          .slice(0, MAX_PORT_SCAN_HOSTS)
          .map((h) => h.ip);
        try {
          const { stdout } = await execFileAsync(
            nmapPath,
            [
              "-sT",
              "-Pn",
              "--top-ports",
              "25",
              "-T4",
              "--open",
              "-oX",
              "-",
              ...targetIps,
            ],
            {
              timeout: PORT_SCAN_TIMEOUT_MS,
              maxBuffer: 8 * 1024 * 1024,
              env,
            }
          );
          const portHosts = parseNmapXml(stdout);
          for (const ph of portHosts) {
            const existing = hostByIp.get(ph.ip);
            if (!existing) continue;
            if (ph.openPorts && ph.openPorts.length > 0) {
              existing.openPorts = ph.openPorts;
            }
            if (!existing.hostname && ph.hostname) {
              existing.hostname = ph.hostname;
            }
          }
        } catch (err) {
          console.error("[network-scans] nmap port scan failed:", err);
        }
      } else {
        const portsByIp = await scanPortsWithBuiltin(sortedHosts);
        for (const [ip, ports] of portsByIp.entries()) {
          const existing = hostByIp.get(ip);
          if (existing) {
            existing.openPorts = ports;
          }
        }
      }
    }

    // 4. Reverse DNS enrichment for hosts without a resolved name
    const unnamedHosts = sortedHosts
      .filter((h) => !h.hostname)
      .slice(0, MAX_REVERSE_DNS_HOSTS);
    await runWithConcurrency(unnamedHosts, 16, async (host) => {
      const name = await reverseDnsWithTimeout(host.ip);
      if (name) {
        host.hostname = name;
      }
    });

    const finalHosts = Array.from(hostByIp.values()).sort((a, b) =>
      compareIpv4(a.ip, b.ip)
    );
    const openPortCount = finalHosts.reduce(
      (sum, h) => sum + (h.openPorts?.length ?? 0),
      0
    );

    const report: LocalNetworkScanReport = {
      id: crypto.randomUUID(),
      scannedAt: new Date().toISOString(),
      interfaceName: targetIface.interfaceName,
      localIp: targetIface.localIp,
      subnetCidr: targetIface.scanCidr,
      ...(targetIface.gatewayIp ? { gatewayIp: targetIface.gatewayIp } : {}),
      ...(targetIface.wifiSsid ? { wifiSsid: targetIface.wifiSsid } : {}),
      profile,
      scannerEngine,
      durationMs: Math.round(performance.now() - startedAt),
      summary: {
        hostCount: finalHosts.length,
        openPortCount,
      },
      hosts: finalHosts,
    };

    scanState.history = [report, ...scanState.history].slice(
      0,
      MAX_HISTORY_ITEMS
    );

    return {
      report,
      network,
      history: scanState.history,
    };
  } finally {
    scanState.running = false;
  }
}
