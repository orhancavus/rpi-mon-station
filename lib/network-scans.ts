import crypto from "crypto";
import dns from "dns/promises";
import fs from "fs/promises";
import net from "net";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { RUNTIME_ENV_KEYS } from "./runtime-paths";

const execFileAsync = promisify(execFile);

export type LocalScanProfile = "quick" | "ports";
export type LocalScannerEngine = "nmap" | "builtin";
export type SecurityFindingSeverity = "high" | "medium" | "info";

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
  mdnsAvailable: boolean;
  defaultInterface: string | null;
  interfaces: LocalNetworkInterfaceInfo[];
};

export type LocalScanOpenPort = {
  port: number;
  protocol: "tcp" | "udp";
  service?: string;
  product?: string;
  version?: string;
};

export type LocalScanHost = {
  ip: string;
  hostname?: string;
  mac?: string;
  vendor?: string;
  isRandomizedMac?: boolean;
  deviceModel?: string;
  osGuess?: string;
  mdnsServices?: string[];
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
  mdnsUsed: boolean;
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

export type LocalSecurityFinding = {
  severity: SecurityFindingSeverity;
  port?: number;
  title: string;
  detail: string;
};

export type LocalHostInspectReport = {
  ip: string;
  inspectedAt: string;
  interfaceName: string;
  scannerEngine: LocalScannerEngine;
  durationMs: number;
  hostname?: string;
  mac?: string;
  vendor?: string;
  isRandomizedMac?: boolean;
  deviceModel?: string;
  osGuess?: string;
  mdnsServices?: string[];
  isLocalHost?: boolean;
  isGateway?: boolean;
  portsScanned: number;
  openPorts: LocalScanOpenPort[];
  findings: LocalSecurityFinding[];
  riskSummary: {
    high: number;
    medium: number;
    info: number;
  };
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
const DEEP_SCAN_TIMEOUT_MS = 95_000;
const INSPECT_TIMEOUT_MS = 35_000;
const MDNS_TIMEOUT_MS = 3_500;
const MAX_PORT_SCAN_HOSTS = 64;
const MAX_REVERSE_DNS_HOSTS = 64;
const HOSTNAME_LOOKUP_TIMEOUT_MS = 900;

// 23 common LAN ports for Deep Scan mode
const DEEP_SCAN_PORTS: ReadonlyArray<{ port: number; service: string }> = [
  { port: 21, service: "ftp" },
  { port: 22, service: "ssh" },
  { port: 23, service: "telnet" },
  { port: 53, service: "dns" },
  { port: 80, service: "http" },
  { port: 111, service: "rpcbind" },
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

// 44 security-relevant TCP ports for Single-Host Inspect mode
const INSPECT_PORTS: ReadonlyArray<{ port: number; service: string }> = [
  { port: 21, service: "ftp" },
  { port: 22, service: "ssh" },
  { port: 23, service: "telnet" },
  { port: 25, service: "smtp" },
  { port: 53, service: "dns" },
  { port: 80, service: "http" },
  { port: 110, service: "pop3" },
  { port: 111, service: "rpcbind" },
  { port: 135, service: "msrpc" },
  { port: 139, service: "netbios-ssn" },
  { port: 143, service: "imap" },
  { port: 443, service: "https" },
  { port: 445, service: "smb" },
  { port: 548, service: "afp" },
  { port: 554, service: "rtsp" },
  { port: 587, service: "submission" },
  { port: 631, service: "ipp" },
  { port: 873, service: "rsync" },
  { port: 1433, service: "mssql" },
  { port: 1883, service: "mqtt" },
  { port: 2049, service: "nfs" },
  { port: 2375, service: "docker" },
  { port: 2376, service: "docker-tls" },
  { port: 3000, service: "http-alt" },
  { port: 3128, service: "http-proxy" },
  { port: 3306, service: "mysql" },
  { port: 3389, service: "rdp" },
  { port: 4444, service: "krb524/backdoor" },
  { port: 5000, service: "upnp/http" },
  { port: 5432, service: "postgresql" },
  { port: 5900, service: "vnc" },
  { port: 6379, service: "redis" },
  { port: 6443, service: "kubernetes-api" },
  { port: 7000, service: "airplay/afs" },
  { port: 8000, service: "http-alt" },
  { port: 8080, service: "http-proxy" },
  { port: 8081, service: "http-alt" },
  { port: 8123, service: "home-assistant" },
  { port: 8443, service: "https-alt" },
  { port: 8883, service: "mqtt-tls" },
  { port: 9000, service: "http-alt" },
  { port: 9200, service: "elasticsearch" },
  { port: 11211, service: "memcached" },
  { port: 27017, service: "mongodb" },
];

const DEEP_PORTS_CSV = DEEP_SCAN_PORTS.map((p) => p.port).join(",");
const INSPECT_PORTS_CSV = INSPECT_PORTS.map((p) => p.port).join(",");

const MDNS_FRIENDLY_LABELS: Record<string, string> = {
  "_http._tcp": "HTTP",
  "_https._tcp": "HTTPS",
  "_ssh._tcp": "SSH",
  "_sftp-ssh._tcp": "SFTP",
  "_smb._tcp": "SMB",
  "_afpovertcp._tcp": "AFP",
  "_airplay._tcp": "AirPlay",
  "_raop._tcp": "AirPlay Audio",
  "_googlecast._tcp": "Chromecast",
  "_ipp._tcp": "Printer (IPP)",
  "_ipps._tcp": "Printer (IPPS)",
  "_printer._tcp": "Printer",
  "_hap._tcp": "HomeKit",
  "_home-assistant._tcp": "Home Assistant",
  "_matter._tcp": "Matter",
  "_rfb._tcp": "VNC",
  "_companion-link._tcp": "Apple Companion",
  "_spotify-connect._tcp": "Spotify",
  "_workstation._tcp": "Workstation",
  "_device-info._tcp": "Device Info",
  "_esphomelib._tcp": "ESPHome",
};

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
  ...RUNTIME_ENV_KEYS,
]);

const SANITIZED_ENV_PREFIXES = ["NEXT_PRIVATE_", "__NEXT_", "npm_"];

type NetworkScanState = {
  running: boolean;
  inspectingIps: Set<string>;
  history: LocalNetworkScanReport[];
  nmapPath: string | null | undefined;
  avahiPath: string | null | undefined;
  getentPath: string | null | undefined;
  ouiMap: Map<string, string> | null | undefined;
};

const globalForNetworkScans = globalThis as typeof globalThis & {
  __rpiLocalNetworkScanState?: NetworkScanState;
};

const scanState: NetworkScanState =
  globalForNetworkScans.__rpiLocalNetworkScanState ?? {
    running: false,
    inspectingIps: new Set<string>(),
    history: [],
    nmapPath: undefined,
    avahiPath: undefined,
    getentPath: undefined,
    ouiMap: undefined,
  };

if (!scanState.inspectingIps) {
  scanState.inspectingIps = new Set<string>();
}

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
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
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

/**
 * Checks IEEE 802.3 locally administered bit (bit 1 of the first octet).
 * Modern iOS, Android, macOS, and Windows devices set this bit for randomized Wi-Fi MACs.
 */
function isLocallyAdministeredMac(mac?: string): boolean {
  if (!mac) return false;
  const firstOctet = Number.parseInt(mac.slice(0, 2), 16);
  if (!Number.isFinite(firstOctet)) return false;
  return (firstOctet & 0x02) !== 0 && (firstOctet & 0x01) === 0;
}

function compareIpv4(a: string, b: string): number {
  const intA = ipv4ToInt(a);
  const intB = ipv4ToInt(b);
  if (intA !== intB) return intA - intB;
  return a.localeCompare(b);
}

async function resolveBinary(
  candidates: readonly string[],
  testArg: string
): Promise<string | null> {
  const env = buildSanitizedEnv();
  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, [testArg], {
        timeout: 2_500,
        env,
      });
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function resolveNmapPath(): Promise<string | null> {
  if (scanState.nmapPath !== undefined) return scanState.nmapPath;
  scanState.nmapPath = await resolveBinary(
    ["/usr/bin/nmap", "/usr/local/bin/nmap", "nmap"],
    "--version"
  );
  return scanState.nmapPath;
}

async function resolveAvahiPath(): Promise<string | null> {
  if (scanState.avahiPath !== undefined) return scanState.avahiPath;
  scanState.avahiPath = await resolveBinary(
    ["/usr/bin/avahi-browse", "/usr/local/bin/avahi-browse", "avahi-browse"],
    "--version"
  );
  return scanState.avahiPath;
}

async function resolveGetentPath(): Promise<string | null> {
  if (scanState.getentPath !== undefined) return scanState.getentPath;
  scanState.getentPath = await resolveBinary(
    ["/usr/bin/getent", "getent"],
    "--version"
  );
  return scanState.getentPath;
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
  const [nmapPath, avahiPath, defaultRoute] = await Promise.all([
    resolveNmapPath(),
    resolveAvahiPath(),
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
    mdnsAvailable: Boolean(avahiPath),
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

function inferOsFromCpeAndBanners(
  cpes: string[],
  ostypes: string[],
  ports: LocalScanOpenPort[],
  deviceModel?: string
): string | undefined {
  for (const osType of ostypes) {
    const clean = osType.trim();
    if (clean) return clean;
  }

  for (const cpe of cpes) {
    const lower = cpe.toLowerCase();
    if (lower.includes("cpe:/o:linux")) return "Linux";
    if (lower.includes("cpe:/o:apple:mac_os") || lower.includes("darwin")) {
      return "macOS";
    }
    if (lower.includes("cpe:/o:apple:iphone_os")) return "iOS";
    if (lower.includes("cpe:/o:microsoft:windows")) return "Windows";
    if (lower.includes("cpe:/o:freebsd")) return "FreeBSD";
    if (lower.includes("cpe:/o:openbsd")) return "OpenBSD";
  }

  const bannerText = ports
    .map((p) => `${p.product ?? ""} ${p.version ?? ""}`.toLowerCase())
    .join(" ");

  if (bannerText.includes("raspbian") || bannerText.includes("raspberry")) {
    return "Raspberry Pi OS / Linux";
  }
  if (bannerText.includes("debian")) return "Debian Linux";
  if (bannerText.includes("ubuntu")) return "Ubuntu Linux";
  if (bannerText.includes("linux")) return "Linux";
  if (bannerText.includes("microsoft") || bannerText.includes("windows")) {
    return "Windows";
  }
  if (bannerText.includes("apple") || bannerText.includes("darwin")) {
    return "macOS / Apple";
  }

  if (deviceModel) {
    const lowerModel = deviceModel.toLowerCase();
    if (lowerModel.startsWith("mac") || lowerModel.includes("imac")) {
      return "macOS";
    }
    if (lowerModel.startsWith("iphone") || lowerModel.startsWith("ipad")) {
      return "iOS / iPadOS";
    }
    if (lowerModel.startsWith("appletv")) return "tvOS";
  }

  return undefined;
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
    const ostypes: string[] = [];
    const cpes: string[] = [];

    const cpeMatches = block.matchAll(/<cpe>([^<]+)<\/cpe>/g);
    for (const m of cpeMatches) {
      cpes.push(unescapeXml(m[1]));
    }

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
      const product = serviceTag
        ? getXmlAttr(serviceTag, "product")
        : undefined;
      const version = serviceTag
        ? getXmlAttr(serviceTag, "version")
        : undefined;
      const osType = serviceTag ? getXmlAttr(serviceTag, "ostype") : undefined;
      if (osType) ostypes.push(osType);

      openPorts.push({
        port: portId,
        protocol,
        ...(service ? { service } : {}),
        ...(product ? { product } : {}),
        ...(version ? { version } : {}),
      });
    }

    openPorts.sort((a, b) => a.port - b.port);
    const osGuess = inferOsFromCpeAndBanners(cpes, ostypes, openPorts);

    hosts.push({
      ip,
      ...(hostname ? { hostname } : {}),
      ...(mac ? { mac } : {}),
      ...(vendor ? { vendor } : {}),
      ...(osGuess ? { osGuess } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(openPorts.length > 0 ? { openPorts } : {}),
    });
  }

  return hosts;
}

type MdnsHostDiscovery = {
  hostname?: string;
  deviceModel?: string;
  services: Set<string>;
};

function unescapeAvahiField(raw: string): string {
  return raw.replace(/\\(\d{3})/g, (_, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 10))
  );
}

function formatMdnsServiceLabel(serviceType: string): string {
  const lower = serviceType.trim().toLowerCase();
  if (MDNS_FRIENDLY_LABELS[lower]) {
    return MDNS_FRIENDLY_LABELS[lower];
  }
  return lower.replace(/^_/, "").replace(/\._(tcp|udp)$/, "");
}

function extractMdnsDeviceModel(txtField: string): string | undefined {
  if (!txtField) return undefined;
  const patterns = [
    /"model=([^"]+)"/i,
    /"am=([^"]+)"/i,
    /"md=([^"]+)"/i,
    /"ty=([^"]+)"/i,
    /"product=([^"]+)"/i,
  ];
  for (const re of patterns) {
    const match = txtField.match(re);
    if (match?.[1]) {
      const value = unescapeAvahiField(match[1]).trim();
      if (value && value.length <= 64) {
        return value;
      }
    }
  }
  return undefined;
}

async function discoverMdnsServices(
  interfaceName: string
): Promise<{ used: boolean; byIp: Map<string, MdnsHostDiscovery> }> {
  const avahiPath = await resolveAvahiPath();
  const byIp = new Map<string, MdnsHostDiscovery>();
  if (!avahiPath) {
    return { used: false, byIp };
  }

  try {
    const { stdout } = await execFileAsync(
      avahiPath,
      ["-a", "-r", "-p", "-t", "-k"],
      {
        timeout: MDNS_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: buildSanitizedEnv(),
      }
    );

    for (const line of stdout.split(/\r?\n/)) {
      if (!line.startsWith("=")) continue;
      const parts = line.split(";");
      if (parts.length < 9) continue;

      const [, iface, proto, , serviceType, , rawHost, ip, , ...txtRest] =
        parts;
      if (proto !== "IPv4" || !net.isIPv4(ip)) continue;
      if (iface && iface !== interfaceName) continue;

      let entry = byIp.get(ip);
      if (!entry) {
        entry = { services: new Set<string>() };
        byIp.set(ip, entry);
      }

      const cleanHost = unescapeAvahiField(rawHost || "").trim();
      if (cleanHost && cleanHost !== ip && !entry.hostname) {
        entry.hostname = cleanHost;
      }

      const label = formatMdnsServiceLabel(serviceType || "");
      if (label && label !== "Device Info") {
        entry.services.add(label);
      }

      if (!entry.deviceModel && txtRest.length > 0) {
        const model = extractMdnsDeviceModel(txtRest.join(";"));
        if (model) {
          entry.deviceModel = model;
        }
      }
    }

    return { used: true, byIp };
  } catch {
    // avahi-daemon may not be running; gracefully fall back
    return { used: false, byIp };
  }
}

async function readNeighborTable(
  interfaceName: string
): Promise<Map<string, string>> {
  const macByIp = new Map<string, string>();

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

  const probeResults = await runWithConcurrency(ips, 64, async (ip) => {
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

function probeTcpPort(
  ip: string,
  port: number,
  timeoutMs = 400
): Promise<boolean> {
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
  hosts: LocalScanHost[],
  portDefs: ReadonlyArray<{ port: number; service: string }>
): Promise<Map<string, LocalScanOpenPort[]>> {
  const portsByIp = new Map<string, LocalScanOpenPort[]>();
  const targets = hosts.slice(0, MAX_PORT_SCAN_HOSTS);

  await runWithConcurrency(targets, 8, async (host) => {
    const openPorts: LocalScanOpenPort[] = [];
    await runWithConcurrency(portDefs, 12, async (entry) => {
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

async function resolveHostname(
  ip: string,
  getentPath: string | null
): Promise<string | undefined> {
  // 1. Try Linux NSS (getent hosts) first — resolves /etc/hosts, mDNS (.local), and DNS
  if (getentPath) {
    try {
      const { stdout } = await execFileAsync(getentPath, ["hosts", ip], {
        timeout: HOSTNAME_LOOKUP_TIMEOUT_MS,
        env: buildSanitizedEnv(),
      });
      const firstLine = stdout.split(/\r?\n/)[0]?.trim();
      if (firstLine) {
        const parts = firstLine.split(/\s+/);
        const candidate = parts[1]?.trim().replace(/\.$/, "");
        if (candidate && candidate !== ip) {
          return candidate;
        }
      }
    } catch {
      // Fall back to Node reverse DNS
    }
  }

  // 2. Reverse PTR DNS fallback
  try {
    const names = await Promise.race([
      dns.reverse(ip),
      new Promise<string[]>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), HOSTNAME_LOOKUP_TIMEOUT_MS)
      ),
    ]);
    const name = names[0]?.trim().replace(/\.$/, "");
    return name && name !== ip ? name : undefined;
  } catch {
    return undefined;
  }
}

function enrichHostMacAndVendor(
  host: LocalScanHost,
  neighborMap: Map<string, string>,
  ouiMap: Map<string, string>
): void {
  if (!host.mac) {
    const arpMac = neighborMap.get(host.ip);
    if (arpMac) host.mac = arpMac;
  }

  if (host.mac) {
    if (!host.vendor) {
      const vendor = lookupVendor(host.mac, ouiMap);
      if (vendor) host.vendor = vendor;
    }
    if (!host.vendor && isLocallyAdministeredMac(host.mac)) {
      host.isRandomizedMac = true;
      host.vendor = "Private / Randomized MAC";
    }
  }
}

function evaluateSecurityFindings(
  openPorts: LocalScanOpenPort[]
): LocalSecurityFinding[] {
  const findings: LocalSecurityFinding[] = [];

  for (const p of openPorts) {
    const svc = [p.product, p.version].filter(Boolean).join(" ") || p.service;
    const svcSuffix = svc ? ` (${svc})` : "";

    switch (p.port) {
      case 2375:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Unencrypted Docker Daemon API exposed",
          detail: `Port 2375${svcSuffix} allows unauthenticated root-equivalent container control on the LAN. Bind to 127.0.0.1 or use TLS (2376).`,
        });
        break;
      case 23:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Cleartext Telnet service open",
          detail: `Port 23${svcSuffix} transmits credentials and sessions without encryption. Disable Telnet and use SSH instead.`,
        });
        break;
      case 21:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Unencrypted FTP service open",
          detail: `Port 21${svcSuffix} sends credentials in cleartext. Prefer SFTP/SSH if file transfer is needed.`,
        });
        break;
      case 6379:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Redis database exposed on LAN",
          detail: `Port 6379${svcSuffix} is often unauthenticated by default. Restrict binding to localhost or enforce ACL/password.`,
        });
        break;
      case 11211:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Memcached exposed on LAN",
          detail: `Port 11211${svcSuffix} has no built-in authentication by default. Bind to 127.0.0.1 unless strictly required.`,
        });
        break;
      case 27017:
        findings.push({
          severity: "high",
          port: p.port,
          title: "MongoDB database exposed on LAN",
          detail: `Port 27017${svcSuffix} is reachable across the local network. Verify authentication and firewall restrictions.`,
        });
        break;
      case 9200:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Elasticsearch HTTP API exposed",
          detail: `Port 9200${svcSuffix} can expose indexed data or cluster controls if security/auth is disabled.`,
        });
        break;
      case 873:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Rsync daemon exposed on LAN",
          detail: `Port 873${svcSuffix} may allow anonymous file access or writes if modules are misconfigured.`,
        });
        break;
      case 4444:
        findings.push({
          severity: "high",
          port: p.port,
          title: "Unusual listener on port 4444",
          detail: `Port 4444${svcSuffix} is commonly associated with debug shells or reverse-shell tools. Verify the owning process.`,
        });
        break;
      case 445:
      case 139:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "SMB / NetBIOS file sharing exposed",
          detail: `Port ${p.port}${svcSuffix} exposes Windows/Samba file shares. Ensure SMBv1 is disabled and guest shares are restricted.`,
        });
        break;
      case 3389:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "Remote Desktop (RDP) exposed",
          detail: `Port 3389${svcSuffix} allows remote desktop login. Require Network Level Authentication (NLA) and strong passwords.`,
        });
        break;
      case 5900:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "VNC remote screen sharing exposed",
          detail: `Port 5900${svcSuffix} may use weak passwords or unencrypted sessions. Prefer tunneling VNC over SSH.`,
        });
        break;
      case 1883:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "Unencrypted MQTT broker open",
          detail: `Port 1883${svcSuffix} carries IoT traffic without TLS. Verify authentication or migrate to MQTTS (8883).`,
        });
        break;
      case 3306:
      case 5432:
      case 1433:
        findings.push({
          severity: "medium",
          port: p.port,
          title: `Database port ${p.port} reachable on LAN`,
          detail: `Database service${svcSuffix} is listening on the network interface. Bind to localhost if only local apps need access.`,
        });
        break;
      case 2049:
      case 111:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "NFS / RPC file service exposed",
          detail: `Port ${p.port}${svcSuffix} exposes network filesystem exports. Verify IP allowlists and root_squash settings.`,
        });
        break;
      case 554:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "RTSP media/camera stream port open",
          detail: `Port 554${svcSuffix} is typically used by IP cameras. Confirm stream authentication is enabled.`,
        });
        break;
      case 3128:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "HTTP Proxy service exposed",
          detail: `Port 3128${svcSuffix} may allow unauthorized proxy relaying if access controls are missing.`,
        });
        break;
      case 6443:
        findings.push({
          severity: "medium",
          port: p.port,
          title: "Kubernetes API server exposed",
          detail: `Port 6443${svcSuffix} exposes cluster management endpoints. Ensure strict RBAC and client certificate auth.`,
        });
        break;
      case 22:
        findings.push({
          severity: "info",
          port: p.port,
          title: "SSH remote administration active",
          detail: `Port 22${svcSuffix} is open. Prefer key-based authentication and disable root password login.`,
        });
        break;
      case 80:
      case 3000:
      case 5000:
      case 8000:
      case 8080:
      case 8081:
      case 8123:
      case 9000:
        findings.push({
          severity: "info",
          port: p.port,
          title: `HTTP web service on port ${p.port}`,
          detail: `Unencrypted web interface${svcSuffix} detected on the local network.`,
        });
        break;
      case 443:
      case 8443:
        findings.push({
          severity: "info",
          port: p.port,
          title: `HTTPS web service on port ${p.port}`,
          detail: `TLS-encrypted web interface${svcSuffix} detected.`,
        });
        break;
      case 53:
        findings.push({
          severity: "info",
          port: p.port,
          title: "Local DNS resolver active",
          detail: `Port 53${svcSuffix} provides DNS services on the LAN.`,
        });
        break;
      case 631:
        findings.push({
          severity: "info",
          port: p.port,
          title: "Network printer service (IPP/CUPS)",
          detail: `Port 631${svcSuffix} advertises printing services.`,
        });
        break;
      default:
        findings.push({
          severity: "info",
          port: p.port,
          title: `Open TCP port ${p.port}`,
          detail: `Listening service${svcSuffix} detected during host inspection.`,
        });
        break;
    }
  }

  const order: Record<SecurityFindingSeverity, number> = {
    high: 0,
    medium: 1,
    info: 2,
  };
  findings.sort((a, b) => {
    const sevDiff = order[a.severity] - order[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return (a.port ?? 0) - (b.port ?? 0);
  });

  if (findings.length === 0) {
    findings.push({
      severity: "info",
      title: "No open ports detected in scanned set",
      detail: `None of the ${INSPECT_PORTS.length} checked common/security TCP ports responded as open on this device.`,
    });
  }

  return findings;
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
    const [nmapPath, getentPath] = await Promise.all([
      resolveNmapPath(),
      resolveGetentPath(),
    ]);
    const scannerEngine: LocalScannerEngine = nmapPath ? "nmap" : "builtin";
    const env = buildSanitizedEnv();

    // 1. Run host discovery + mDNS/DNS-SD discovery in parallel
    const discoveryPromise: Promise<LocalScanHost[]> = nmapPath
      ? execFileAsync(
          nmapPath,
          ["-sn", "-T4", "-oX", "-", targetIface.scanCidr],
          {
            timeout: DISCOVERY_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            env,
          }
        ).then(({ stdout }) => parseNmapXml(stdout))
      : discoverWithBuiltinPing(targetIface.scanCidr);

    const [discovered, mdnsResult] = await Promise.all([
      discoveryPromise,
      discoverMdnsServices(targetIface.interfaceName),
    ]);

    // 2. Read kernel neighbor table (MAC addresses) and OUI vendor database
    const [neighborMap, ouiMap] = await Promise.all([
      readNeighborTable(targetIface.interfaceName),
      loadOuiMap(),
    ]);

    const hostByIp = new Map<string, LocalScanHost>();
    for (const host of discovered) {
      hostByIp.set(host.ip, host);
    }

    // Include reachable ARP/neighbor entries on the scanned subnet
    for (const [ip, mac] of neighborMap.entries()) {
      if (!isIpInCidr(ip, targetIface.scanCidr)) continue;
      const existing = hostByIp.get(ip);
      if (existing) {
        if (!existing.mac) existing.mac = mac;
      } else {
        hostByIp.set(ip, { ip, mac });
      }
    }

    // Merge mDNS/DNS-SD discovered devices, hostnames, models, and services
    for (const [ip, mdnsInfo] of mdnsResult.byIp.entries()) {
      if (!isIpInCidr(ip, targetIface.scanCidr)) continue;
      const host = hostByIp.get(ip) ?? { ip };
      if (!host.hostname && mdnsInfo.hostname) {
        host.hostname = mdnsInfo.hostname;
      }
      if (!host.deviceModel && mdnsInfo.deviceModel) {
        host.deviceModel = mdnsInfo.deviceModel;
      }
      if (mdnsInfo.services.size > 0) {
        host.mdnsServices = Array.from(mdnsInfo.services).sort();
      }
      hostByIp.set(ip, host);
    }

    // Always include this Raspberry Pi itself
    const selfHost = hostByIp.get(targetIface.localIp) ?? {
      ip: targetIface.localIp,
    };
    selfHost.isLocalHost = true;
    if (!selfHost.hostname) selfHost.hostname = network.hostname;
    if (!selfHost.mac && targetIface.mac) selfHost.mac = targetIface.mac;
    hostByIp.set(targetIface.localIp, selfHost);

    // Enrich MAC, Vendor, Randomized MAC, and Gateway flag
    for (const host of hostByIp.values()) {
      enrichHostMacAndVendor(host, neighborMap, ouiMap);
      if (targetIface.gatewayIp && host.ip === targetIface.gatewayIp) {
        host.isGateway = true;
      }
      if (!host.osGuess && host.deviceModel) {
        host.osGuess = inferOsFromCpeAndBanners([], [], [], host.deviceModel);
      }
    }

    // 3. Deep Scan: 23 common ports + light version detection (-sV --version-light)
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
              "-sV",
              "--version-light",
              "-p",
              DEEP_PORTS_CSV,
              "-T4",
              "-Pn",
              "--host-timeout",
              "8s",
              "--open",
              "-oX",
              "-",
              ...targetIps,
            ],
            {
              timeout: DEEP_SCAN_TIMEOUT_MS,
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
            if (!existing.osGuess && ph.osGuess) {
              existing.osGuess = ph.osGuess;
            }
          }
        } catch (err) {
          console.error("[network-scans] nmap deep scan failed:", err);
        }
      } else {
        const portsByIp = await scanPortsWithBuiltin(
          sortedHosts,
          DEEP_SCAN_PORTS
        );
        for (const [ip, ports] of portsByIp.entries()) {
          const existing = hostByIp.get(ip);
          if (existing) {
            existing.openPorts = ports;
          }
        }
      }
    }

    // 4. Resolve remaining hostnames via Linux NSS (getent hosts) + reverse DNS
    const unnamedHosts = sortedHosts
      .filter((h) => !h.hostname)
      .slice(0, MAX_REVERSE_DNS_HOSTS);
    await runWithConcurrency(unnamedHosts, 16, async (host) => {
      const name = await resolveHostname(host.ip, getentPath);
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
      mdnsUsed: mdnsResult.used,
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

export async function inspectLocalHost(options: {
  ip: string;
  interfaceName?: string;
}): Promise<LocalHostInspectReport> {
  const ip = options.ip.trim();
  if (!net.isIPv4(ip) || !isPrivateLanIpv4(ip)) {
    throw new NetworkScanValidationError(
      "Target must be a valid private IPv4 address on this Raspberry Pi's local network."
    );
  }

  const network = await detectLocalNetworkInfo();
  if (network.interfaces.length === 0) {
    throw new NetworkScanValidationError(
      "No active local LAN network interface was detected on this Raspberry Pi."
    );
  }

  const targetIface = options.interfaceName
    ? network.interfaces.find(
        (i) =>
          i.interfaceName === options.interfaceName &&
          isIpInCidr(ip, i.scanCidr)
      )
    : network.interfaces.find((i) => isIpInCidr(ip, i.scanCidr));

  if (!targetIface) {
    throw new NetworkScanValidationError(
      "Target IP is not within this Raspberry Pi's active local subnet."
    );
  }

  if (scanState.inspectingIps.has(ip)) {
    throw new NetworkScanBusyError(
      `Security inspection for ${ip} is already running.`
    );
  }

  scanState.inspectingIps.add(ip);
  const startedAt = performance.now();

  try {
    const [nmapPath, getentPath, neighborMap, ouiMap, mdnsResult] =
      await Promise.all([
        resolveNmapPath(),
        resolveGetentPath(),
        readNeighborTable(targetIface.interfaceName),
        loadOuiMap(),
        discoverMdnsServices(targetIface.interfaceName),
      ]);

    const scannerEngine: LocalScannerEngine = nmapPath ? "nmap" : "builtin";
    const env = buildSanitizedEnv();

    let openPorts: LocalScanOpenPort[] = [];
    let hostname: string | undefined;
    let mac: string | undefined;
    let vendor: string | undefined;
    let osGuess: string | undefined;

    if (nmapPath) {
      const { stdout } = await execFileAsync(
        nmapPath,
        [
          "-sT",
          "-sV",
          "--version-light",
          "-p",
          INSPECT_PORTS_CSV,
          "-T4",
          "-Pn",
          "--host-timeout",
          "20s",
          "--open",
          "-oX",
          "-",
          ip,
        ],
        {
          timeout: INSPECT_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          env,
        }
      );
      const parsed = parseNmapXml(stdout)[0];
      if (parsed) {
        openPorts = parsed.openPorts ?? [];
        hostname = parsed.hostname;
        mac = parsed.mac;
        vendor = parsed.vendor;
        osGuess = parsed.osGuess;
      }
    } else {
      const builtIn = await scanPortsWithBuiltin([{ ip }], INSPECT_PORTS);
      openPorts = builtIn.get(ip) ?? [];
    }

    const mdnsInfo = mdnsResult.byIp.get(ip);
    const deviceModel = mdnsInfo?.deviceModel;
    const mdnsServices =
      mdnsInfo && mdnsInfo.services.size > 0
        ? Array.from(mdnsInfo.services).sort()
        : undefined;

    if (!hostname && mdnsInfo?.hostname) {
      hostname = mdnsInfo.hostname;
    }
    if (!hostname) {
      hostname = await resolveHostname(ip, getentPath);
    }

    const isLocalHost = ip === targetIface.localIp;
    const isGateway = Boolean(
      targetIface.gatewayIp && ip === targetIface.gatewayIp
    );

    const tempHost: LocalScanHost = {
      ip,
      hostname: hostname ?? (isLocalHost ? network.hostname : undefined),
      mac: mac ?? (isLocalHost ? targetIface.mac : undefined),
      vendor,
    };
    enrichHostMacAndVendor(tempHost, neighborMap, ouiMap);

    if (!osGuess) {
      osGuess = inferOsFromCpeAndBanners([], [], openPorts, deviceModel);
    }

    const findings = evaluateSecurityFindings(openPorts);
    const riskSummary = {
      high: findings.filter((f) => f.severity === "high").length,
      medium: findings.filter((f) => f.severity === "medium").length,
      info: findings.filter((f) => f.severity === "info").length,
    };

    return {
      ip,
      inspectedAt: new Date().toISOString(),
      interfaceName: targetIface.interfaceName,
      scannerEngine,
      durationMs: Math.round(performance.now() - startedAt),
      ...(tempHost.hostname ? { hostname: tempHost.hostname } : {}),
      ...(tempHost.mac ? { mac: tempHost.mac } : {}),
      ...(tempHost.vendor ? { vendor: tempHost.vendor } : {}),
      ...(tempHost.isRandomizedMac ? { isRandomizedMac: true } : {}),
      ...(deviceModel ? { deviceModel } : {}),
      ...(osGuess ? { osGuess } : {}),
      ...(mdnsServices ? { mdnsServices } : {}),
      ...(isLocalHost ? { isLocalHost: true } : {}),
      ...(isGateway ? { isGateway: true } : {}),
      portsScanned: INSPECT_PORTS.length,
      openPorts,
      findings,
      riskSummary,
    };
  } finally {
    scanState.inspectingIps.delete(ip);
  }
}
