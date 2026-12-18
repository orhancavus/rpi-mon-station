import crypto from "crypto";
import dns from "dns/promises";
import { execFile } from "child_process";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { promisify } from "util";
import { readBoundedResponseText } from "./bounded-response";
import {
  checkSingleService,
  loadHealthChecksConfig,
  type HealthCheckResult,
  type HealthServiceConfig,
} from "./health";
import { getAccessibilityHistoryPath } from "./runtime-paths";
import { sanitizeHttpUrl } from "./url-validation";
import {
  ACCESSIBILITY_24H_MAX_SAMPLES,
  ACCESSIBILITY_7D_MAX_HOURS,
  ACCESSIBILITY_MAX_INCIDENTS,
  ACCESSIBILITY_SAMPLE_INTERVAL_SEC,
  computeHourlyUptimePct,
  computeSampleUptimePct,
  getLayerLabel,
  type AccessibilityHourlyRollup,
  type AccessibilityIncident,
  type AccessibilityPayload,
  type AccessibilitySample,
  type AppRootCause,
  type ConnectivityLayerId,
  type ConnectivityStatus,
  type DualPathAppResult,
  type EndpointProbeSnapshot,
  type NotificationChannelsStatus,
  type TunnelLayerSnapshot,
  type WanDnsLayerSnapshot,
  type WifiLanLayerSnapshot,
} from "./accessibility-shared";

const execFileAsync = promisify(execFile);

interface PersistedAccessibilitySchema {
  version: 1;
  updatedAt: string;
  samples24h: AccessibilitySample[];
  hourly7d: AccessibilityHourlyRollup[];
  incidents: AccessibilityIncident[];
}

interface AccessibilityCollectorState {
  startedAt: string;
  samples24h: AccessibilitySample[];
  hourly7d: AccessibilityHourlyRollup[];
  incidents: AccessibilityIncident[];
  latestSnapshot: Omit<
    AccessibilityPayload,
    | "collectorStartedAt"
    | "sampleIntervalSec"
    | "uptime24hPct"
    | "uptime7dPct"
    | "samples24h"
    | "hourly7d"
    | "incidents"
    | "channels"
  > | null;
  consecutiveDegradedCount: number;
  unsavedSamples: number;
  hasFlushedOnce: boolean;
  probeInFlight: Promise<void> | null;
  lastManualProbeAtMs: number;
  timer: ReturnType<typeof setInterval> | null;
  initPromise: Promise<void> | null;
  writeQueue: Promise<void>;
  shutdownHookRegistered: boolean;
}

const MAX_HISTORY_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_METRICS_RESPONSE_BYTES = 256 * 1024; // 256 KiB
const SAMPLE_INTERVAL_MS = ACCESSIBILITY_SAMPLE_INTERVAL_SEC * 1000;
const RETENTION_24H_MS = 24 * 60 * 60 * 1000;
const RETENTION_7D_MS = 7 * 24 * 60 * 60 * 1000;
const FLUSH_EVERY_N_SAMPLES = 5;
const FUTURE_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const MANUAL_PROBE_COOLDOWN_MS = 5_000;
const DEFAULT_CLOUDFLARED_METRICS_URL = "http://127.0.0.1:20241/metrics";
const DEFAULT_WAN_PING_TARGET = "1.1.1.1";
const DEFAULT_DNS_TEST_HOST = "cloudflare.com";

const globalForAccessibility = globalThis as typeof globalThis & {
  __rpiStatAccessibilityState?: AccessibilityCollectorState;
};

function getCollectorState(): AccessibilityCollectorState {
  if (!globalForAccessibility.__rpiStatAccessibilityState) {
    globalForAccessibility.__rpiStatAccessibilityState = {
      startedAt: new Date().toISOString(),
      samples24h: [],
      hourly7d: [],
      incidents: [],
      latestSnapshot: null,
      consecutiveDegradedCount: 0,
      unsavedSamples: 0,
      hasFlushedOnce: false,
      probeInFlight: null,
      lastManualProbeAtMs: 0,
      timer: null,
      initPromise: null,
      writeQueue: Promise.resolve(),
      shutdownHookRegistered: false,
    };
  }
  return globalForAccessibility.__rpiStatAccessibilityState;
}

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function floorToUtcHourMs(tsMs: number): number {
  return Math.floor(tsMs / 3_600_000) * 3_600_000;
}

function isConnectivityStatus(val: unknown): val is ConnectivityStatus {
  return (
    val === "healthy" ||
    val === "degraded" ||
    val === "unreachable" ||
    val === "unknown"
  );
}

function isConnectivityLayerId(val: unknown): val is ConnectivityLayerId {
  return (
    val === "wifi_lan" ||
    val === "wan_dns" ||
    val === "tunnel" ||
    val === "apps"
  );
}

function parseOptionalNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function sanitizeSample(raw: unknown): AccessibilitySample | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const ts = typeof obj.ts === "number" ? obj.ts : Number.NaN;
  if (
    !Number.isFinite(ts) ||
    ts <= 0 ||
    !isConnectivityStatus(obj.overall) ||
    !isConnectivityStatus(obj.wifiLan) ||
    !isConnectivityStatus(obj.wanDns) ||
    !isConnectivityStatus(obj.tunnel) ||
    !isConnectivityStatus(obj.apps)
  ) {
    return null;
  }
  return {
    ts: Math.round(ts),
    overall: obj.overall,
    wifiLan: obj.wifiLan,
    wanDns: obj.wanDns,
    tunnel: obj.tunnel,
    apps: obj.apps,
    gatewayLatencyMs: parseOptionalNumber(obj.gatewayLatencyMs),
    gatewayLossPct: parseOptionalNumber(obj.gatewayLossPct),
    wanLatencyMs: parseOptionalNumber(obj.wanLatencyMs),
    dnsLatencyMs: parseOptionalNumber(obj.dnsLatencyMs),
    haConnections: parseOptionalNumber(obj.haConnections),
    appsHealthy: Math.max(0, Math.round(Number(obj.appsHealthy) || 0)),
    appsTotal: Math.max(0, Math.round(Number(obj.appsTotal) || 0)),
  };
}

function sanitizeRollup(raw: unknown): AccessibilityHourlyRollup | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const hourTs = typeof obj.hourTs === "number" ? obj.hourTs : Number.NaN;
  const totalSamples =
    typeof obj.totalSamples === "number" ? obj.totalSamples : Number.NaN;
  if (!Number.isFinite(hourTs) || hourTs <= 0 || !Number.isFinite(totalSamples) || totalSamples <= 0) {
    return null;
  }
  return {
    hourTs: floorToUtcHourMs(hourTs),
    totalSamples: Math.max(1, Math.round(totalSamples)),
    healthySamples: Math.max(0, Math.round(Number(obj.healthySamples) || 0)),
    degradedSamples: Math.max(0, Math.round(Number(obj.degradedSamples) || 0)),
    unreachableSamples: Math.max(
      0,
      Math.round(Number(obj.unreachableSamples) || 0)
    ),
    avgGatewayLatencyMs: parseOptionalNumber(obj.avgGatewayLatencyMs),
    avgWanLatencyMs: parseOptionalNumber(obj.avgWanLatencyMs),
    minHaConnections: parseOptionalNumber(obj.minHaConnections),
  };
}

function sanitizeIncident(raw: unknown): AccessibilityIncident | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id.trim() ||
    typeof obj.startedAt !== "string" ||
    (obj.severity !== "degraded" && obj.severity !== "unreachable") ||
    !isConnectivityLayerId(obj.rootCauseLayer) ||
    typeof obj.summary !== "string"
  ) {
    return null;
  }
  return {
    id: obj.id.slice(0, 64),
    startedAt: obj.startedAt,
    resolvedAt: typeof obj.resolvedAt === "string" ? obj.resolvedAt : null,
    durationSec: parseOptionalNumber(obj.durationSec),
    severity: obj.severity,
    rootCauseLayer: obj.rootCauseLayer,
    summary: obj.summary.slice(0, 300),
    affectedApps: Array.isArray(obj.affectedApps)
      ? obj.affectedApps
          .filter((item): item is string => typeof item === "string")
          .slice(0, 20)
      : [],
  };
}

function pruneSamples24h(
  samples: readonly AccessibilitySample[],
  nowMs: number = Date.now()
): AccessibilitySample[] {
  const cutoff = nowMs - RETENTION_24H_MS;
  const maxFuture = nowMs + FUTURE_SKEW_TOLERANCE_MS;
  const sorted = samples
    .filter((s) => s.ts >= cutoff && s.ts <= maxFuture)
    .sort((a, b) => a.ts - b.ts);
  if (sorted.length > ACCESSIBILITY_24H_MAX_SAMPLES) {
    return sorted.slice(sorted.length - ACCESSIBILITY_24H_MAX_SAMPLES);
  }
  return sorted;
}

function pruneHourly7d(
  rollups: readonly AccessibilityHourlyRollup[],
  nowMs: number = Date.now()
): AccessibilityHourlyRollup[] {
  const cutoff = floorToUtcHourMs(nowMs - RETENTION_7D_MS);
  const maxFuture = nowMs + FUTURE_SKEW_TOLERANCE_MS;
  const byHour = new Map<number, AccessibilityHourlyRollup>();
  for (const r of rollups) {
    if (r.hourTs >= cutoff && r.hourTs <= maxFuture) {
      byHour.set(r.hourTs, r);
    }
  }
  const sorted = Array.from(byHour.values()).sort(
    (a, b) => a.hourTs - b.hourTs
  );
  if (sorted.length > ACCESSIBILITY_7D_MAX_HOURS) {
    return sorted.slice(sorted.length - ACCESSIBILITY_7D_MAX_HOURS);
  }
  return sorted;
}

function pruneIncidents7d(
  incidents: readonly AccessibilityIncident[],
  nowMs: number = Date.now()
): AccessibilityIncident[] {
  const cutoff = nowMs - RETENTION_7D_MS;
  const filtered = incidents.filter((inc) => {
    if (inc.resolvedAt === null) return true;
    const resolvedMs = Date.parse(inc.resolvedAt);
    return Number.isFinite(resolvedMs) && resolvedMs >= cutoff;
  });
  filtered.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return filtered.slice(0, ACCESSIBILITY_MAX_INCIDENTS);
}

function upsertHourlyRollup(
  existing: readonly AccessibilityHourlyRollup[],
  sample: AccessibilitySample,
  nowMs: number
): AccessibilityHourlyRollup[] {
  const hourTs = floorToUtcHourMs(sample.ts);
  const next = existing.map((r) => ({ ...r }));
  let bucket = next.find((r) => r.hourTs === hourTs);
  if (!bucket) {
    bucket = {
      hourTs,
      totalSamples: 0,
      healthySamples: 0,
      degradedSamples: 0,
      unreachableSamples: 0,
      avgGatewayLatencyMs: null,
      avgWanLatencyMs: null,
      minHaConnections: null,
    };
    next.push(bucket);
  }

  const prevTotal = bucket.totalSamples;
  bucket.totalSamples += 1;
  if (sample.overall === "healthy") {
    bucket.healthySamples += 1;
  } else if (sample.overall === "degraded") {
    bucket.degradedSamples += 1;
  } else if (sample.overall === "unreachable") {
    bucket.unreachableSamples += 1;
  }

  if (sample.gatewayLatencyMs !== null) {
    bucket.avgGatewayLatencyMs =
      bucket.avgGatewayLatencyMs === null
        ? sample.gatewayLatencyMs
        : roundTo(
            (bucket.avgGatewayLatencyMs * prevTotal + sample.gatewayLatencyMs) /
              bucket.totalSamples,
            1
          );
  }

  if (sample.wanLatencyMs !== null) {
    bucket.avgWanLatencyMs =
      bucket.avgWanLatencyMs === null
        ? sample.wanLatencyMs
        : roundTo(
            (bucket.avgWanLatencyMs * prevTotal + sample.wanLatencyMs) /
              bucket.totalSamples,
            1
          );
  }

  if (sample.haConnections !== null) {
    bucket.minHaConnections =
      bucket.minHaConnections === null
        ? sample.haConnections
        : Math.min(bucket.minHaConnections, sample.haConnections);
  }

  return pruneHourly7d(next, nowMs);
}

async function readPersistedHistory(
  filePath: string = getAccessibilityHistoryPath(),
  nowMs: number = Date.now()
): Promise<{
  samples24h: AccessibilitySample[];
  hourly7d: AccessibilityHourlyRollup[];
  incidents: AccessibilityIncident[];
}> {
  try {
    const stat = await fsp.stat(/*turbopackIgnore: true*/ filePath);
    if (stat.size > MAX_HISTORY_FILE_BYTES) {
      console.warn(
        `[accessibility] History file exceeded ${MAX_HISTORY_FILE_BYTES} bytes; starting fresh.`
      );
      return { samples24h: [], hourly7d: [], incidents: [] };
    }
    const raw = await fsp.readFile(/*turbopackIgnore: true*/ filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { samples24h: [], hourly7d: [], incidents: [] };
    }

    const samples24h = Array.isArray(parsed.samples24h)
      ? parsed.samples24h
          .map(sanitizeSample)
          .filter((item): item is AccessibilitySample => item !== null)
      : [];
    const hourly7d = Array.isArray(parsed.hourly7d)
      ? parsed.hourly7d
          .map(sanitizeRollup)
          .filter((item): item is AccessibilityHourlyRollup => item !== null)
      : [];
    const incidents = Array.isArray(parsed.incidents)
      ? parsed.incidents
          .map(sanitizeIncident)
          .filter((item): item is AccessibilityIncident => item !== null)
      : [];

    return {
      samples24h: pruneSamples24h(samples24h, nowMs),
      hourly7d: pruneHourly7d(hourly7d, nowMs),
      incidents: pruneIncidents7d(incidents, nowMs),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn(
        "[accessibility] Failed to read persisted history; starting fresh.",
        error instanceof Error ? error.message : String(error)
      );
    }
    return { samples24h: [], hourly7d: [], incidents: [] };
  }
}

async function writeHistoryAtomically(
  payload: PersistedAccessibilitySchema,
  filePath: string = getAccessibilityHistoryPath()
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString("hex");
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`
  );
  try {
    await fsp.writeFile(tempPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    await fsp.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fsp.unlink(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }
}

function flushSyncOnShutdown(
  state: AccessibilityCollectorState,
  filePath: string = getAccessibilityHistoryPath()
): void {
  if (state.unsavedSamples <= 0 && state.hasFlushedOnce) return;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = crypto.randomBytes(4).toString("hex");
    const tempPath = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`
    );
    const nowMs = Date.now();
    const payload: PersistedAccessibilitySchema = {
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      samples24h: pruneSamples24h(state.samples24h, nowMs),
      hourly7d: pruneHourly7d(state.hourly7d, nowMs),
      incidents: pruneIncidents7d(state.incidents, nowMs),
    };
    fs.writeFileSync(tempPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tempPath, filePath);
    state.unsavedSamples = 0;
  } catch {
    // Best-effort flush during shutdown
  }
}

function enqueuePersist(
  state: AccessibilityCollectorState,
  filePath: string = getAccessibilityHistoryPath()
): Promise<void> {
  const nowMs = Date.now();
  const snapshot: PersistedAccessibilitySchema = {
    version: 1,
    updatedAt: new Date(nowMs).toISOString(),
    samples24h: [...state.samples24h],
    hourly7d: [...state.hourly7d],
    incidents: [...state.incidents],
  };
  const next = state.writeQueue
    .catch(() => undefined)
    .then(async () => {
      await writeHistoryAtomically(snapshot, filePath);
      state.hasFlushedOnce = true;
    })
    .catch((error) => {
      console.warn(
        "[accessibility] Failed to persist history file:",
        error instanceof Error ? error.message : String(error)
      );
    });
  state.writeQueue = next;
  return next;
}

function parseHexLittleEndianIpv4(hexIp: string): string | null {
  if (!/^[0-9a-fA-F]{8}$/.test(hexIp)) return null;
  const octets = [
    parseInt(hexIp.slice(6, 8), 16),
    parseInt(hexIp.slice(4, 6), 16),
    parseInt(hexIp.slice(2, 4), 16),
    parseInt(hexIp.slice(0, 2), 16),
  ];
  if (octets.some((o) => Number.isNaN(o))) return null;
  return octets.join(".");
}

async function readDefaultRoute(): Promise<{
  interfaceName: string | null;
  gatewayIp: string | null;
}> {
  try {
    const raw = await fsp.readFile("/proc/net/route", "utf8");
    const lines = raw.trim().split("\n").slice(1);
    let best: { iface: string; gw: string; metric: number } | null = null;
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8) continue;
      const iface = cols[0];
      const dest = cols[1];
      const gateway = cols[2];
      const flags = parseInt(cols[3], 16);
      const metric = parseInt(cols[6], 10);
      // Destination 00000000 and RTF_UP (0x1) & RTF_GATEWAY (0x2)
      if (dest === "00000000" && (flags & 0x3) === 0x3) {
        const gwIp = parseHexLittleEndianIpv4(gateway);
        if (gwIp && (best === null || metric < best.metric)) {
          best = { iface, gw: gwIp, metric: Number.isFinite(metric) ? metric : 0 };
        }
      }
    }
    return best
      ? { interfaceName: best.iface, gatewayIp: best.gw }
      : { interfaceName: null, gatewayIp: null };
  } catch {
    return { interfaceName: null, gatewayIp: null };
  }
}

async function readWifiStats(iface: string): Promise<{
  linkQuality: number | null;
  linkQualityPercent: number | null;
  signalDbm: number | null;
  txRetries: number | null;
}> {
  try {
    const raw = await fsp.readFile("/proc/net/wireless", "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith(`${iface}:`)) continue;
      const afterColon = trimmed.slice(iface.length + 1).trim();
      const parts = afterColon.split(/\s+/);
      // status, link, level, noise, nwid, crypt, frag, retry, misc, beacon
      if (parts.length < 8) continue;
      const linkVal = Number.parseFloat(parts[1]);
      const levelVal = Number.parseFloat(parts[2]);
      const retryVal = Number.parseInt(parts[7], 10);

      const linkQuality = Number.isFinite(linkVal) ? Math.round(linkVal) : null;
      const linkQualityPercent =
        linkQuality !== null
          ? Math.min(100, Math.max(0, Math.round((linkQuality / 70) * 100)))
          : null;
      const signalDbm = Number.isFinite(levelVal) ? Math.round(levelVal) : null;
      const txRetries = Number.isFinite(retryVal) ? Math.max(0, retryVal) : null;
      return { linkQuality, linkQualityPercent, signalDbm, txRetries };
    }
  } catch {
    // Non-wireless or unavailable
  }
  return {
    linkQuality: null,
    linkQualityPercent: null,
    signalDbm: null,
    txRetries: null,
  };
}

async function runPingProbe(target: string): Promise<{
  reachable: boolean;
  packetLossPct: number | null;
  avgLatencyMs: number | null;
}> {
  if (!/^[0-9a-zA-Z.-]+$/.test(target)) {
    return { reachable: false, packetLossPct: null, avgLatencyMs: null };
  }
  try {
    const { stdout } = await execFileAsync(
      "ping",
      ["-n", "-c", "3", "-i", "0.3", "-W", "2", target],
      { timeout: 6000, maxBuffer: 64 * 1024 }
    );
    return parsePingOutput(stdout);
  } catch (err) {
    const stdout =
      err && typeof err === "object" && "stdout" in err
        ? String((err as { stdout?: unknown }).stdout ?? "")
        : "";
    if (stdout) {
      const parsed = parsePingOutput(stdout);
      if (parsed.packetLossPct !== null) return parsed;
    }
    return { reachable: false, packetLossPct: 100, avgLatencyMs: null };
  }
}

function parsePingOutput(stdout: string): {
  reachable: boolean;
  packetLossPct: number | null;
  avgLatencyMs: number | null;
} {
  const lossMatch = stdout.match(/(\d+(?:\.\d+)?)%\s+packet loss/i);
  const packetLossPct = lossMatch ? roundTo(Number.parseFloat(lossMatch[1]), 1) : null;

  const rttMatch = stdout.match(
    /(?:rtt|round-trip)\s+min\/avg\/max\/[a-z]+\s*=\s*[\d.]+\/([\d.]+)\//i
  );
  const avgLatencyMs = rttMatch ? roundTo(Number.parseFloat(rttMatch[1]), 1) : null;

  const reachable =
    packetLossPct !== null ? packetLossPct < 100 : avgLatencyMs !== null;
  return { reachable, packetLossPct, avgLatencyMs };
}

async function probeWifiLanLayer(): Promise<WifiLanLayerSnapshot> {
  const { interfaceName, gatewayIp } = await readDefaultRoute();
  if (!interfaceName || !gatewayIp) {
    return {
      status: "unreachable",
      interfaceName,
      connectionType: "none",
      signalDbm: null,
      linkQuality: null,
      linkQualityPercent: null,
      txRetries: null,
      gatewayIp,
      gatewayLatencyMs: null,
      gatewayPacketLossPct: null,
      summary: "No active default network interface or gateway route",
    };
  }

  const connectionType: WifiLanLayerSnapshot["connectionType"] =
    interfaceName.startsWith("wl")
      ? "wifi"
      : interfaceName.startsWith("eth") || interfaceName.startsWith("en")
        ? "ethernet"
        : "other";

  const [wifiStats, pingResult] = await Promise.all([
    connectionType === "wifi"
      ? readWifiStats(interfaceName)
      : Promise.resolve({
          linkQuality: null,
          linkQualityPercent: null,
          signalDbm: null,
          txRetries: null,
        }),
    runPingProbe(gatewayIp),
  ]);

  let status: ConnectivityStatus = "healthy";
  let summary = `${interfaceName} connected to gateway (${pingResult.avgLatencyMs ?? "?"} ms, 0% loss)`;

  if (!pingResult.reachable || pingResult.packetLossPct === 100) {
    status = "unreachable";
    summary = `Local gateway unreachable via ${interfaceName} (100% packet loss)`;
  } else if (
    (pingResult.packetLossPct !== null && pingResult.packetLossPct > 0) ||
    (pingResult.avgLatencyMs !== null && pingResult.avgLatencyMs >= 50) ||
    (wifiStats.signalDbm !== null && wifiStats.signalDbm <= -75)
  ) {
    status = "degraded";
    const reasons: string[] = [];
    if (pingResult.packetLossPct !== null && pingResult.packetLossPct > 0) {
      reasons.push(`${pingResult.packetLossPct}% packet loss`);
    }
    if (pingResult.avgLatencyMs !== null && pingResult.avgLatencyMs >= 50) {
      reasons.push(`${pingResult.avgLatencyMs} ms gateway RTT`);
    }
    if (wifiStats.signalDbm !== null && wifiStats.signalDbm <= -75) {
      reasons.push(`weak Wi-Fi (${wifiStats.signalDbm} dBm)`);
    }
    summary = `Degraded ${interfaceName} link: ${reasons.join(", ")}`;
  }

  return {
    status,
    interfaceName,
    connectionType,
    signalDbm: wifiStats.signalDbm,
    linkQuality: wifiStats.linkQuality,
    linkQualityPercent: wifiStats.linkQualityPercent,
    txRetries: wifiStats.txRetries,
    gatewayIp,
    gatewayLatencyMs: pingResult.avgLatencyMs,
    gatewayPacketLossPct: pingResult.packetLossPct,
    summary,
  };
}

async function readDnsServers(): Promise<string[]> {
  try {
    const raw = await fsp.readFile("/etc/resolv.conf", "utf8");
    const servers: string[] = [];
    for (const line of raw.split("\n")) {
      const match = line.match(/^\s*nameserver\s+([^\s#]+)/);
      if (match?.[1]) {
        servers.push(match[1]);
      }
    }
    return servers.slice(0, 6);
  } catch {
    return [];
  }
}

async function probeDnsResolution(hostname: string): Promise<{
  resolved: boolean;
  latencyMs: number | null;
}> {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      dns.lookup(hostname),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out")), 4000);
        timer.unref?.();
      }),
    ]);
    return { resolved: true, latencyMs: roundTo(performance.now() - start, 1) };
  } catch {
    return { resolved: false, latencyMs: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeWanDnsLayer(): Promise<WanDnsLayerSnapshot> {
  const wanTarget =
    process.env.ACCESSIBILITY_WAN_PING_TARGET?.trim() || DEFAULT_WAN_PING_TARGET;
  const dnsTestHost =
    process.env.ACCESSIBILITY_DNS_TEST_HOST?.trim() || DEFAULT_DNS_TEST_HOST;

  const [wanPing, dnsProbe, dnsServers] = await Promise.all([
    runPingProbe(wanTarget),
    probeDnsResolution(dnsTestHost),
    readDnsServers(),
  ]);

  let status: ConnectivityStatus = "healthy";
  let summary = `WAN reachable (${wanPing.avgLatencyMs ?? "?"} ms, 0% loss) · DNS ${dnsProbe.latencyMs ?? "?"} ms`;

  if (!wanPing.reachable && !dnsProbe.resolved) {
    status = "unreachable";
    summary = `Internet unreachable (${wanTarget} 100% loss) and DNS resolution failed`;
  } else if (!dnsProbe.resolved) {
    status = "degraded";
    summary = `WAN reachable (${wanPing.avgLatencyMs ?? "?"} ms), but DNS resolution failed`;
  } else if (!wanPing.reachable) {
    status = "degraded";
    summary = `DNS resolved (${dnsProbe.latencyMs ?? "?"} ms), but ICMP to ${wanTarget} failed`;
  } else if (
    (wanPing.packetLossPct !== null && wanPing.packetLossPct > 0) ||
    (wanPing.avgLatencyMs !== null && wanPing.avgLatencyMs >= 150) ||
    (dnsProbe.latencyMs !== null && dnsProbe.latencyMs >= 500)
  ) {
    status = "degraded";
    const reasons: string[] = [];
    if (wanPing.packetLossPct !== null && wanPing.packetLossPct > 0) {
      reasons.push(`${wanPing.packetLossPct}% WAN loss`);
    }
    if (wanPing.avgLatencyMs !== null && wanPing.avgLatencyMs >= 150) {
      reasons.push(`${wanPing.avgLatencyMs} ms WAN RTT`);
    }
    if (dnsProbe.latencyMs !== null && dnsProbe.latencyMs >= 500) {
      reasons.push(`${dnsProbe.latencyMs} ms DNS`);
    }
    summary = `Degraded WAN / DNS: ${reasons.join(", ")}`;
  }

  return {
    status,
    wanReachable: wanPing.reachable,
    wanTarget,
    wanLatencyMs: wanPing.avgLatencyMs,
    wanPacketLossPct: wanPing.packetLossPct,
    dnsResolved: dnsProbe.resolved,
    dnsLatencyMs: dnsProbe.latencyMs,
    dnsServers,
    summary,
  };
}

async function checkCloudflaredServiceActive(): Promise<boolean | null> {
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      ["is-active", "cloudflared.service"],
      { timeout: 2500, maxBuffer: 8 * 1024 }
    );
    return stdout.trim() === "active";
  } catch (err) {
    const stdout =
      err && typeof err === "object" && "stdout" in err
        ? String((err as { stdout?: unknown }).stdout ?? "").trim()
        : "";
    if (stdout === "inactive" || stdout === "failed" || stdout === "activating") {
      return false;
    }
    return null;
  }
}

function parseCloudflaredPrometheusMetrics(text: string): {
  haConnections: number | null;
  edgeLocations: string[];
  requestErrors: number | null;
  totalRequests: number | null;
  registerFailures: number | null;
} {
  let haConnections: number | null = null;
  let requestErrors: number | null = null;
  let totalRequests: number | null = null;
  let registerFailuresSum = 0;
  let sawRegisterFailures = false;
  const activeEdges = new Set<string>();

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("cloudflared_tunnel_ha_connections ")) {
      const val = Number.parseFloat(trimmed.split(/\s+/)[1]);
      if (Number.isFinite(val)) haConnections = Math.round(val);
    } else if (trimmed.startsWith("cloudflared_tunnel_request_errors ")) {
      const val = Number.parseFloat(trimmed.split(/\s+/)[1]);
      if (Number.isFinite(val)) requestErrors = Math.round(val);
    } else if (trimmed.startsWith("cloudflared_tunnel_total_requests ")) {
      const val = Number.parseFloat(trimmed.split(/\s+/)[1]);
      if (Number.isFinite(val)) totalRequests = Math.round(val);
    } else if (trimmed.startsWith("cloudflared_tunnel_tunnel_register_fail{")) {
      const parts = trimmed.split(/\s+/);
      const val = Number.parseFloat(parts[parts.length - 1]);
      if (Number.isFinite(val)) {
        registerFailuresSum += Math.round(val);
        sawRegisterFailures = true;
      }
    } else if (trimmed.startsWith("cloudflared_tunnel_server_locations{")) {
      const parts = trimmed.split(/\s+/);
      const val = Number.parseFloat(parts[parts.length - 1]);
      if (val >= 1) {
        const edgeMatch = trimmed.match(/edge_location="([^"]+)"/);
        if (edgeMatch?.[1]) {
          activeEdges.add(edgeMatch[1]);
        }
      }
    }
  }

  return {
    haConnections,
    edgeLocations: Array.from(activeEdges).sort(),
    requestErrors,
    totalRequests,
    registerFailures: sawRegisterFailures ? registerFailuresSum : 0,
  };
}

async function probeTunnelLayer(): Promise<TunnelLayerSnapshot> {
  const envUrl = process.env.CLOUDFLARED_METRICS_URL?.trim();
  if (envUrl?.toLowerCase() === "none" || envUrl?.toLowerCase() === "disabled") {
    return {
      status: "unknown",
      configured: false,
      haConnections: null,
      edgeLocations: [],
      requestErrors: null,
      totalRequests: null,
      registerFailures: null,
      serviceActive: null,
      summary: "Cloudflare Tunnel metrics monitoring disabled",
    };
  }

  const metricsUrl = sanitizeHttpUrl(envUrl || DEFAULT_CLOUDFLARED_METRICS_URL);
  const serviceActive = await checkCloudflaredServiceActive();

  if (!metricsUrl) {
    return {
      status: "unknown",
      configured: false,
      haConnections: null,
      edgeLocations: [],
      requestErrors: null,
      totalRequests: null,
      registerFailures: null,
      serviceActive,
      summary: "Invalid CLOUDFLARED_METRICS_URL configuration",
    };
  }

  try {
    const response = await fetch(metricsUrl, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const { text } = await readBoundedResponseText(
      response,
      MAX_METRICS_RESPONSE_BYTES
    );
    const parsed = parseCloudflaredPrometheusMetrics(text);

    let status: ConnectivityStatus = "healthy";
    let summary =
      parsed.haConnections !== null
        ? `${parsed.haConnections} active HA connections${parsed.edgeLocations.length > 0 ? ` (${parsed.edgeLocations.join(", ")})` : ""}`
        : "Tunnel metrics reachable";

    if (serviceActive === false || parsed.haConnections === 0) {
      status = "unreachable";
      summary =
        serviceActive === false
          ? "cloudflared.service is not active"
          : "0 active Cloudflare Tunnel HA connections";
    } else if (parsed.haConnections !== null && parsed.haConnections < 4) {
      status = "degraded";
      summary = `Reduced tunnel redundancy: ${parsed.haConnections}/4 HA connections${parsed.edgeLocations.length > 0 ? ` (${parsed.edgeLocations.join(", ")})` : ""}`;
    }

    return {
      status,
      configured: true,
      haConnections: parsed.haConnections,
      edgeLocations: parsed.edgeLocations,
      requestErrors: parsed.requestErrors,
      totalRequests: parsed.totalRequests,
      registerFailures: parsed.registerFailures,
      serviceActive,
      summary,
    };
  } catch {
    if (serviceActive === false) {
      return {
        status: "unreachable",
        configured: true,
        haConnections: 0,
        edgeLocations: [],
        requestErrors: null,
        totalRequests: null,
        registerFailures: null,
        serviceActive: false,
        summary: "cloudflared.service is stopped and metrics endpoint is unreachable",
      };
    }
    return {
      status: serviceActive === true ? "degraded" : "unknown",
      configured: true,
      haConnections: null,
      edgeLocations: [],
      requestErrors: null,
      totalRequests: null,
      registerFailures: null,
      serviceActive,
      summary:
        serviceActive === true
          ? "cloudflared.service is active, but local metrics endpoint is unreachable"
          : "Local cloudflared metrics endpoint unavailable",
    };
  }
}

function toEndpointProbeSnapshot(res: HealthCheckResult): EndpointProbeSnapshot {
  return {
    url: res.url,
    status: res.status,
    statusCode: res.statusCode,
    statusText: res.statusText,
    latencyMs: res.latencyMs,
    ...(res.error ? { error: res.error } : {}),
    responsePreview: res.responsePreview,
  };
}

function classifyDualPathApp(
  service: HealthServiceConfig,
  index: number,
  localResult: HealthCheckResult | null,
  publicResult: HealthCheckResult | null,
  wifiLan: WifiLanLayerSnapshot,
  wanDns: WanDnsLayerSnapshot,
  tunnel: TunnelLayerSnapshot
): DualPathAppResult {
  const id =
    service.id ||
    service.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") ||
    `service-${index + 1}`;
  const method = service.method || "GET";
  const expectedStatus = service.expectedStatus ?? 200;
  const tags = Array.isArray(service.tags) ? service.tags : [];
  const enabled = service.enabled !== false;
  const checkedAt =
    publicResult?.checkedAt ?? localResult?.checkedAt ?? new Date().toISOString();

  if (!enabled) {
    return {
      id,
      name: service.name,
      description: service.description,
      tags,
      enabled: false,
      method,
      expectedStatus,
      local: localResult ? toEndpointProbeSnapshot(localResult) : null,
      public: publicResult ? toEndpointProbeSnapshot(publicResult) : null,
      overallStatus: "disabled",
      rootCause: "disabled",
      diagnosis: "Monitoring disabled in runtime configuration",
      checkedAt,
    };
  }

  const localSnap = localResult ? toEndpointProbeSnapshot(localResult) : null;
  const publicSnap = publicResult ? toEndpointProbeSnapshot(publicResult) : null;
  const networkDown =
    wifiLan.status === "unreachable" || wanDns.status === "unreachable";
  const tunnelDown = tunnel.status === "unreachable";

  let overallStatus: ConnectivityStatus = "healthy";
  let rootCause: AppRootCause = "healthy";
  let diagnosis = localSnap
    ? "Both Local Origin and Public Endpoint are healthy"
    : "Public Endpoint is healthy";

  if (localSnap && localSnap.status === "unhealthy") {
    overallStatus = "unreachable";
    rootCause = "app_down";
    diagnosis = `Local origin failed (${localSnap.statusText}); application process or container needs attention`;
  } else if (publicSnap && publicSnap.status === "unhealthy") {
    overallStatus = "unreachable";
    if (localSnap && (localSnap.status === "healthy" || localSnap.status === "degraded")) {
      if (networkDown) {
        rootCause = "network_down";
        diagnosis =
          "Local origin is healthy, but host Wi-Fi/WAN connectivity is down";
      } else {
        rootCause = "tunnel_or_external_down";
        diagnosis = `Local origin is healthy (${localSnap.latencyMs ?? "?"} ms), but public tunnel URL failed (${publicSnap.statusText})`;
      }
    } else if (networkDown) {
      rootCause = "network_down";
      diagnosis = "Public endpoint unreachable due to host Wi-Fi/WAN outage";
    } else if (tunnelDown) {
      rootCause = "tunnel_or_external_down";
      diagnosis = "Public endpoint unreachable while Cloudflare Tunnel is down";
    } else {
      rootCause = "app_down";
      diagnosis = `Public endpoint failed (${publicSnap.statusText}); add localUrl for local-vs-tunnel isolation`;
    }
  } else if (
    localSnap?.status === "degraded" ||
    publicSnap?.status === "degraded"
  ) {
    overallStatus = "degraded";
    rootCause = "degraded";
    diagnosis = "Endpoint responded slowly or reported a degraded body status";
  }

  return {
    id,
    name: service.name,
    description: service.description,
    tags,
    enabled: true,
    method,
    expectedStatus,
    local: localSnap,
    public: publicSnap,
    overallStatus,
    rootCause,
    diagnosis,
    checkedAt,
  };
}

async function probeApplicationsLayer(
  wifiLan: WifiLanLayerSnapshot,
  wanDns: WanDnsLayerSnapshot,
  tunnel: TunnelLayerSnapshot
): Promise<{
  appsStatus: ConnectivityStatus;
  apps: DualPathAppResult[];
  appsSummary: AccessibilityPayload["appsSummary"];
  configPath: string;
  configError?: string;
}> {
  const { config, configPath, error } = await loadHealthChecksConfig();
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 5000;

  const apps = await Promise.all(
    config.services.map(async (service, index) => {
      if (service.enabled === false) {
        const disabledPublic = await checkSingleService(
          service,
          index,
          defaultTimeoutMs
        );
        return classifyDualPathApp(
          service,
          index,
          null,
          disabledPublic,
          wifiLan,
          wanDns,
          tunnel
        );
      }

      const hasLocal =
        typeof service.localUrl === "string" && service.localUrl.trim().length > 0;
      const localService: HealthServiceConfig | null = hasLocal
        ? { ...service, url: service.localUrl!.trim() }
        : null;

      const [localResult, publicResult] = await Promise.all([
        localService
          ? checkSingleService(localService, index, defaultTimeoutMs)
          : Promise.resolve(null),
        checkSingleService(service, index, defaultTimeoutMs),
      ]);

      return classifyDualPathApp(
        service,
        index,
        localResult,
        publicResult,
        wifiLan,
        wanDns,
        tunnel
      );
    })
  );

  const appsSummary = {
    total: apps.length,
    healthy: apps.filter((a) => a.overallStatus === "healthy").length,
    degraded: apps.filter((a) => a.overallStatus === "degraded").length,
    unreachable: apps.filter((a) => a.overallStatus === "unreachable").length,
    disabled: apps.filter((a) => a.overallStatus === "disabled").length,
  };

  const enabledApps = apps.filter((a) => a.enabled);
  let appsStatus: ConnectivityStatus = "healthy";
  if (enabledApps.length === 0) {
    appsStatus = "unknown";
  } else if (appsSummary.unreachable > 0) {
    appsStatus = "unreachable";
  } else if (appsSummary.degraded > 0) {
    appsStatus = "degraded";
  }

  return {
    appsStatus,
    apps,
    appsSummary,
    configPath: path.basename(configPath),
    ...(error ? { configError: error } : {}),
  };
}

function evaluateOverallAndRootCause(
  wifiLan: WifiLanLayerSnapshot,
  wanDns: WanDnsLayerSnapshot,
  tunnel: TunnelLayerSnapshot,
  appsStatus: ConnectivityStatus,
  apps: readonly DualPathAppResult[]
): {
  overallStatus: ConnectivityStatus;
  rootCauseLayer: ConnectivityLayerId | null;
  rootCauseSummary: string;
} {
  const orderedLayers: Array<{
    id: ConnectivityLayerId;
    status: ConnectivityStatus;
    summary: string;
  }> = [
    { id: "wifi_lan", status: wifiLan.status, summary: wifiLan.summary },
    { id: "wan_dns", status: wanDns.status, summary: wanDns.summary },
    { id: "tunnel", status: tunnel.status, summary: tunnel.summary },
    {
      id: "apps",
      status: appsStatus,
      summary: (() => {
        const bad = apps.filter(
          (a) =>
            a.enabled &&
            (a.overallStatus === "unreachable" || a.overallStatus === "degraded")
        );
        if (bad.length === 0) return "All monitored applications are healthy";
        return bad.map((a) => `${a.name}: ${a.diagnosis}`).join("; ");
      })(),
    },
  ];

  const firstUnreachable = orderedLayers.find((l) => l.status === "unreachable");
  if (firstUnreachable) {
    return {
      overallStatus: "unreachable",
      rootCauseLayer: firstUnreachable.id,
      rootCauseSummary: `${getLayerLabel(firstUnreachable.id)}: ${firstUnreachable.summary}`,
    };
  }

  const firstDegraded = orderedLayers.find((l) => l.status === "degraded");
  if (firstDegraded) {
    return {
      overallStatus: "degraded",
      rootCauseLayer: firstDegraded.id,
      rootCauseSummary: `${getLayerLabel(firstDegraded.id)}: ${firstDegraded.summary}`,
    };
  }

  return {
    overallStatus: "healthy",
    rootCauseLayer: null,
    rootCauseSummary: "All connectivity layers and monitored applications are reachable",
  };
}

export function getNotificationChannelsStatus(): NotificationChannelsStatus {
  const heartbeatUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_HEARTBEAT_URL);
  const webhookUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_WEBHOOK_URL);
  const telegramToken = process.env.ACCESSIBILITY_TELEGRAM_BOT_TOKEN?.trim();
  const telegramChatId = process.env.ACCESSIBILITY_TELEGRAM_CHAT_ID?.trim();
  const ntfyUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_NTFY_URL);
  const pingToken = process.env.PING_TOKEN?.trim();

  return {
    heartbeatConfigured: Boolean(heartbeatUrl),
    webhookConfigured: Boolean(webhookUrl),
    telegramConfigured: Boolean(telegramToken && telegramChatId),
    ntfyConfigured: Boolean(ntfyUrl),
    pingTokenRequired: Boolean(pingToken),
  };
}

async function sendDeadMansSwitchHeartbeat(overallStatus: ConnectivityStatus): Promise<void> {
  const heartbeatUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_HEARTBEAT_URL);
  if (!heartbeatUrl) return;
  // Only ping the dead-man's-switch when overall connectivity is healthy or degraded (not unreachable)
  if (overallStatus === "unreachable") return;

  try {
    await fetch(heartbeatUrl, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn(
      "[accessibility] Heartbeat request failed:",
      err instanceof Error ? err.message : "unknown error"
    );
  }
}

async function dispatchIncidentAlert(
  eventType: "opened" | "resolved",
  incident: AccessibilityIncident
): Promise<void> {
  const title =
    eventType === "opened"
      ? `[RPi Accessibility] ${incident.severity.toUpperCase()} — ${getLayerLabel(incident.rootCauseLayer)}`
      : `[RPi Accessibility] RECOVERED — ${getLayerLabel(incident.rootCauseLayer)}`;

  const lines = [
    title,
    `Summary: ${incident.summary}`,
    incident.affectedApps.length > 0
      ? `Affected apps: ${incident.affectedApps.join(", ")}`
      : null,
    eventType === "resolved" && incident.durationSec !== null
      ? `Downtime duration: ${incident.durationSec}s`
      : `Started at: ${incident.startedAt}`,
  ].filter(Boolean);
  const messageText = lines.join("\n");

  const tasks: Promise<void>[] = [];

  // 1. Telegram Bot API
  const tgToken = process.env.ACCESSIBILITY_TELEGRAM_BOT_TOKEN?.trim();
  const tgChatId = process.env.ACCESSIBILITY_TELEGRAM_CHAT_ID?.trim();
  if (tgToken && tgChatId) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: tgChatId,
          text: messageText,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(6000),
      })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[accessibility] Telegram alert returned HTTP ${res.status}`);
          }
        })
        .catch(() => {
          console.warn("[accessibility] Failed to dispatch Telegram alert");
        })
    );
  }

  // 2. ntfy.sh
  const ntfyUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_NTFY_URL);
  if (ntfyUrl) {
    const ntfyToken = process.env.ACCESSIBILITY_NTFY_TOKEN?.trim();
    const headers: Record<string, string> = {
      Title: title,
      Priority:
        eventType === "resolved"
          ? "default"
          : incident.severity === "unreachable"
            ? "high"
            : "default",
      Tags: eventType === "resolved" ? "white_check_mark" : "warning",
    };
    if (ntfyToken) {
      headers.Authorization = `Bearer ${ntfyToken}`;
    }
    tasks.push(
      fetch(ntfyUrl, {
        method: "POST",
        headers,
        body: messageText,
        signal: AbortSignal.timeout(6000),
      })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[accessibility] ntfy alert returned HTTP ${res.status}`);
          }
        })
        .catch(() => {
          console.warn("[accessibility] Failed to dispatch ntfy alert");
        })
    );
  }

  // 3. Generic JSON Webhook
  const webhookUrl = sanitizeHttpUrl(process.env.ACCESSIBILITY_WEBHOOK_URL);
  if (webhookUrl) {
    tasks.push(
      fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "rpi_stat",
          event: eventType,
          incident,
          message: messageText,
          timestamp: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(6000),
      })
        .then((res) => {
          if (!res.ok) {
            console.warn(`[accessibility] Webhook alert returned HTTP ${res.status}`);
          }
        })
        .catch(() => {
          console.warn("[accessibility] Failed to dispatch webhook alert");
        })
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

async function runSingleProbeCycleInternal(
  state: AccessibilityCollectorState,
  filePath: string = getAccessibilityHistoryPath()
): Promise<void> {
  const [wifiLan, wanDns, tunnel] = await Promise.all([
    probeWifiLanLayer(),
    probeWanDnsLayer(),
    probeTunnelLayer(),
  ]);

  const { appsStatus, apps, appsSummary, configPath, configError } =
    await probeApplicationsLayer(wifiLan, wanDns, tunnel);

  const { overallStatus, rootCauseLayer, rootCauseSummary } =
    evaluateOverallAndRootCause(wifiLan, wanDns, tunnel, appsStatus, apps);

  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  state.latestSnapshot = {
    checkedAt,
    overallStatus,
    rootCauseLayer,
    rootCauseSummary,
    layers: { wifiLan, wanDns, tunnel },
    appsSummary,
    apps,
    configPath,
    ...(configError ? { configError } : {}),
  };

  const sample: AccessibilitySample = {
    ts: nowMs,
    overall: overallStatus,
    wifiLan: wifiLan.status,
    wanDns: wanDns.status,
    tunnel: tunnel.status,
    apps: appsStatus,
    gatewayLatencyMs: wifiLan.gatewayLatencyMs,
    gatewayLossPct: wifiLan.gatewayPacketLossPct,
    wanLatencyMs: wanDns.wanLatencyMs,
    dnsLatencyMs: wanDns.dnsLatencyMs,
    haConnections: tunnel.haConnections,
    appsHealthy: appsSummary.healthy,
    appsTotal: apps.filter((a) => a.enabled).length,
  };

  state.samples24h = pruneSamples24h([...state.samples24h, sample], nowMs);
  state.hourly7d = upsertHourlyRollup(state.hourly7d, sample, nowMs);
  state.unsavedSamples += 1;

  // Incident state machine
  let incidentChanged = false;
  const openIncident = state.incidents.find((inc) => inc.resolvedAt === null) ?? null;
  const affectedApps = apps
    .filter(
      (a) =>
        a.enabled &&
        (a.overallStatus === "unreachable" || a.overallStatus === "degraded")
    )
    .map((a) => a.name);

  if (overallStatus === "healthy") {
    state.consecutiveDegradedCount = 0;
    if (openIncident) {
      const startedMs = Date.parse(openIncident.startedAt);
      openIncident.resolvedAt = checkedAt;
      openIncident.durationSec = Number.isFinite(startedMs)
        ? Math.max(1, Math.round((nowMs - startedMs) / 1000))
        : null;
      incidentChanged = true;
      void dispatchIncidentAlert("resolved", { ...openIncident });
    }
  } else if (overallStatus === "unreachable" || overallStatus === "degraded") {
    state.consecutiveDegradedCount =
      overallStatus === "degraded" ? state.consecutiveDegradedCount + 1 : 2;
    const shouldOpen =
      overallStatus === "unreachable" || state.consecutiveDegradedCount >= 2;

    if (!openIncident && shouldOpen && rootCauseLayer) {
      const created: AccessibilityIncident = {
        id: `inc-${nowMs}-${crypto.randomBytes(3).toString("hex")}`,
        startedAt: checkedAt,
        resolvedAt: null,
        durationSec: null,
        severity: overallStatus,
        rootCauseLayer,
        summary: rootCauseSummary,
        affectedApps,
      };
      state.incidents = pruneIncidents7d([created, ...state.incidents], nowMs);
      incidentChanged = true;
      void dispatchIncidentAlert("opened", { ...created });
    } else if (openIncident && rootCauseLayer) {
      // Escalate severity if degraded worsened to unreachable
      if (
        openIncident.severity === "degraded" &&
        overallStatus === "unreachable"
      ) {
        openIncident.severity = "unreachable";
        openIncident.rootCauseLayer = rootCauseLayer;
        openIncident.summary = rootCauseSummary;
        openIncident.affectedApps = affectedApps;
        incidentChanged = true;
      }
    }
  }

  state.incidents = pruneIncidents7d(state.incidents, nowMs);

  if (
    incidentChanged ||
    state.unsavedSamples >= FLUSH_EVERY_N_SAMPLES ||
    !state.hasFlushedOnce
  ) {
    state.unsavedSamples = 0;
    void enqueuePersist(state, filePath);
  }

  void sendDeadMansSwitchHeartbeat(overallStatus);
}

export async function runAccessibilityProbeNow(): Promise<void> {
  const state = getCollectorState();
  if (state.probeInFlight) {
    return state.probeInFlight;
  }
  const job = runSingleProbeCycleInternal(state).finally(() => {
    state.probeInFlight = null;
  });
  state.probeInFlight = job;
  return job;
}

export async function ensureAccessibilityCollectorStarted(): Promise<void> {
  const state = getCollectorState();
  if (state.initPromise) {
    return state.initPromise;
  }

  state.initPromise = (async () => {
    const loaded = await readPersistedHistory(getAccessibilityHistoryPath());
    if (loaded.samples24h.length > 0 || loaded.hourly7d.length > 0 || loaded.incidents.length > 0) {
      state.samples24h = pruneSamples24h([...loaded.samples24h, ...state.samples24h]);
      state.hourly7d = pruneHourly7d([...loaded.hourly7d, ...state.hourly7d]);
      state.incidents = pruneIncidents7d([...loaded.incidents, ...state.incidents]);
      state.hasFlushedOnce = true;
    }

    if (!state.latestSnapshot) {
      await runAccessibilityProbeNow();
    }

    if (state.timer === null) {
      state.timer = setInterval(() => {
        void runAccessibilityProbeNow();
      }, SAMPLE_INTERVAL_MS);
      state.timer.unref?.();
    }

    if (!state.shutdownHookRegistered) {
      state.shutdownHookRegistered = true;
      const onShutdown = () => {
        flushSyncOnShutdown(state, getAccessibilityHistoryPath());
      };
      process.once("SIGTERM", onShutdown);
      process.once("SIGINT", onShutdown);
      process.once("beforeExit", onShutdown);
    }
  })();

  return state.initPromise;
}

export async function getAccessibilityStatus(options?: {
  forceProbe?: boolean;
}): Promise<AccessibilityPayload> {
  await ensureAccessibilityCollectorStarted();
  const state = getCollectorState();

  if (options?.forceProbe) {
    const now = Date.now();
    if (now - state.lastManualProbeAtMs >= MANUAL_PROBE_COOLDOWN_MS) {
      state.lastManualProbeAtMs = now;
      await runAccessibilityProbeNow();
    }
  } else if (!state.latestSnapshot) {
    await runAccessibilityProbeNow();
  }

  const nowMs = Date.now();
  state.samples24h = pruneSamples24h(state.samples24h, nowMs);
  state.hourly7d = pruneHourly7d(state.hourly7d, nowMs);
  state.incidents = pruneIncidents7d(state.incidents, nowMs);

  const snap = state.latestSnapshot;
  const fallbackCheckedAt = new Date(nowMs).toISOString();

  return {
    checkedAt: snap?.checkedAt ?? fallbackCheckedAt,
    collectorStartedAt: state.startedAt,
    sampleIntervalSec: ACCESSIBILITY_SAMPLE_INTERVAL_SEC,
    overallStatus: snap?.overallStatus ?? "unknown",
    rootCauseLayer: snap?.rootCauseLayer ?? null,
    rootCauseSummary:
      snap?.rootCauseSummary ?? "Initial accessibility probe in progress",
    uptime24hPct: computeSampleUptimePct(state.samples24h),
    uptime7dPct: computeHourlyUptimePct(state.hourly7d),
    layers: snap?.layers ?? {
      wifiLan: {
        status: "unknown",
        interfaceName: null,
        connectionType: "none",
        signalDbm: null,
        linkQuality: null,
        linkQualityPercent: null,
        txRetries: null,
        gatewayIp: null,
        gatewayLatencyMs: null,
        gatewayPacketLossPct: null,
        summary: "Pending initial probe",
      },
      wanDns: {
        status: "unknown",
        wanReachable: false,
        wanTarget: DEFAULT_WAN_PING_TARGET,
        wanLatencyMs: null,
        wanPacketLossPct: null,
        dnsResolved: false,
        dnsLatencyMs: null,
        dnsServers: [],
        summary: "Pending initial probe",
      },
      tunnel: {
        status: "unknown",
        configured: false,
        haConnections: null,
        edgeLocations: [],
        requestErrors: null,
        totalRequests: null,
        registerFailures: null,
        serviceActive: null,
        summary: "Pending initial probe",
      },
    },
    appsSummary: snap?.appsSummary ?? {
      total: 0,
      healthy: 0,
      degraded: 0,
      unreachable: 0,
      disabled: 0,
    },
    apps: snap?.apps ?? [],
    samples24h: state.samples24h,
    hourly7d: state.hourly7d,
    incidents: state.incidents,
    channels: getNotificationChannelsStatus(),
    configPath: snap?.configPath ?? "health-checks.json",
    ...(snap?.configError ? { configError: snap.configError } : {}),
  };
}
