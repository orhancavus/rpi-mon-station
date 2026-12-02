import crypto from "crypto";
import fs from "fs/promises";
import path from "path";

export type RemoteScanProfile = "quick" | "standard" | "ports";
export type RemoteScanSource = "push" | "agent";
export type RemoteScanStatus = "completed" | "failed";
export type RemoteAgentStatus = "online" | "busy" | "offline";
export type RemoteScanJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "expired";

export type RemoteScanOpenPort = {
  port: number;
  protocol: "tcp" | "udp";
  service?: string;
  banner?: string;
};

export type RemoteScanHost = {
  ip: string;
  mac?: string;
  hostname?: string;
  vendor?: string;
  status?: string;
  latencyMs?: number;
  osGuess?: string;
  openPorts?: RemoteScanOpenPort[];
};

export type RemoteScanSummaryMetrics = {
  hostCount: number;
  activeHostCount: number;
  openPortCount: number;
};

export type RemoteNetworkScanRecord = {
  id: string;
  receivedAt: string;
  scannedAt: string;
  source: RemoteScanSource;
  agentId: string;
  agentName: string;
  agentHostname?: string;
  agentOs?: string;
  networkLabel: string;
  wifiSsid?: string;
  localIp?: string;
  subnetCidr?: string;
  gatewayIp?: string;
  scannerName: string;
  profile?: RemoteScanProfile;
  durationMs?: number;
  status: RemoteScanStatus;
  errorMessage?: string;
  summary: RemoteScanSummaryMetrics;
  hosts: RemoteScanHost[];
  markdown?: string;
  rawOutput?: string;
  jobId?: string;
};

export type RemoteNetworkScanSummary = Omit<
  RemoteNetworkScanRecord,
  "hosts" | "markdown" | "rawOutput"
> & {
  hasHosts: boolean;
  hasMarkdown: boolean;
  hasRawOutput: boolean;
};

export type RemoteAgentRecord = {
  agentId: string;
  name: string;
  hostname?: string;
  platform?: string;
  networkLabel?: string;
  wifiSsid?: string;
  localIp?: string;
  subnetCidr?: string;
  scannerName?: string;
  scannerAvailable: boolean;
  lastSeenAt: string;
  activeJobId?: string;
  status: RemoteAgentStatus;
};

export type RemoteScanJob = {
  jobId: string;
  agentId: string;
  agentName?: string;
  requestedAt: string;
  claimedAt?: string;
  completedAt?: string;
  status: RemoteScanJobStatus;
  networkLabel?: string;
  profile: RemoteScanProfile;
  scanId?: string;
  error?: string;
};

export type RemoteScansOverviewResponse = {
  configured: boolean;
  agents: RemoteAgentRecord[];
  jobs: RemoteScanJob[];
  scans: RemoteNetworkScanSummary[];
  storageDir: string;
  maxStoredScans: number;
};

export class RemoteScanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteScanValidationError";
  }
}

export class RemoteScanPayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteScanPayloadTooLargeError";
  }
}

export class RemoteScanConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteScanConflictError";
  }
}

export class RemoteScanNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteScanNotFoundError";
  }
}

export const MAX_UPLOAD_BODY_BYTES = 512 * 1024; // 512 KiB
export const MAX_POLL_BODY_BYTES = 16 * 1024; // 16 KiB
export const AGENT_POLL_INTERVAL_MS = 5_000;

const DEFAULT_MAX_STORED_SCANS = 50;
const HARD_MAX_STORED_SCANS = 500;
const MAX_HOSTS_PER_SCAN = 512;
const MAX_PORTS_PER_HOST = 128;
const MAX_RAW_OUTPUT_CHARS = 200_000;
const MAX_MARKDOWN_CHARS = 200_000;
const MAX_RECENT_JOBS = 30;
const MAX_TRACKED_AGENTS = 50;

const AGENT_ONLINE_TTL_MS = 45_000;
const AGENT_PRUNE_TTL_MS = 24 * 60 * 60 * 1000;
const JOB_QUEUE_TTL_MS = 60_000;
const JOB_RUNNING_TTL_MS = 180_000;

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const SAFE_AGENT_ID_REGEX = /^[a-zA-Z0-9_.:-]{2,64}$/;
const ALLOWED_PROFILES = new Set<RemoteScanProfile>([
  "quick",
  "standard",
  "ports",
]);

// Strips ANSI/VT100 terminal escape codes from captured CLI output
const ANSI_ESCAPE_REGEX =
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, "");
}

export function getRemoteScansDir(): string {
  const configured = process.env.REMOTE_SCANS_DIR?.trim();
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.join(/*turbopackIgnore: true*/ process.cwd(), configured);
  }
  return path.join(/*turbopackIgnore: true*/ process.cwd(), "remote-scans");
}

export function getMaxStoredScans(): number {
  const raw = process.env.REMOTE_SCANS_MAX_ITEMS?.trim();
  if (!raw) return DEFAULT_MAX_STORED_SCANS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_STORED_SCANS;
  }
  return Math.min(parsed, HARD_MAX_STORED_SCANS);
}

/**
 * Streams a Request JSON body up to `maxBytes`, aborting immediately if exceeded
 * to prevent memory exhaustion on Raspberry Pi.
 */
export async function readBoundedJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = MAX_UPLOAD_BODY_BYTES
): Promise<T> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new RemoteScanPayloadTooLargeError(
        `Request payload exceeds maximum allowed size of ${Math.round(maxBytes / 1024)} KiB.`
      );
    }
  }

  if (!request.body) {
    throw new RemoteScanValidationError("Request body is required.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors
        }
        throw new RemoteScanPayloadTooLargeError(
          `Request payload exceeds maximum allowed size of ${Math.round(maxBytes / 1024)} KiB.`
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors
    }
  }

  if (totalBytes === 0) {
    throw new RemoteScanValidationError("Request body cannot be empty.");
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(combined);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new RemoteScanValidationError("Request body must be a JSON object.");
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof RemoteScanValidationError) throw err;
    throw new RemoteScanValidationError("Invalid JSON request body.");
  }
}

function cleanOptionalString(
  value: unknown,
  maxLength: number
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function cleanOptionalNumber(
  value: unknown,
  min: number,
  max: number
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

function cleanIsoTimestamp(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallback;
  return new Date(parsed).toISOString();
}

export function validateScanProfile(
  value: unknown,
  fallback: RemoteScanProfile = "standard"
): RemoteScanProfile {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase() as RemoteScanProfile;
    if (ALLOWED_PROFILES.has(normalized)) {
      return normalized;
    }
  }
  return fallback;
}

function sanitizeOpenPorts(rawPorts: unknown): RemoteScanOpenPort[] | undefined {
  if (!Array.isArray(rawPorts)) return undefined;
  const ports: RemoteScanOpenPort[] = [];

  for (const entry of rawPorts) {
    if (ports.length >= MAX_PORTS_PER_HOST) break;

    if (typeof entry === "number" && Number.isInteger(entry)) {
      if (entry >= 1 && entry <= 65535) {
        ports.push({ port: entry, protocol: "tcp" });
      }
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const portNum =
      typeof obj.port === "number"
        ? obj.port
        : typeof obj.port === "string"
          ? Number.parseInt(obj.port, 10)
          : NaN;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      continue;
    }
    const protoRaw =
      typeof obj.protocol === "string"
        ? obj.protocol.trim().toLowerCase()
        : "tcp";
    const protocol: "tcp" | "udp" = protoRaw === "udp" ? "udp" : "tcp";
    const service = cleanOptionalString(obj.service, 64);
    const banner = cleanOptionalString(obj.banner, 200);
    ports.push({
      port: portNum,
      protocol,
      ...(service ? { service } : {}),
      ...(banner ? { banner } : {}),
    });
  }

  return ports.length > 0 ? ports : undefined;
}

function sanitizeHosts(rawHosts: unknown): RemoteScanHost[] {
  if (!Array.isArray(rawHosts)) return [];
  const hosts: RemoteScanHost[] = [];

  for (const entry of rawHosts) {
    if (hosts.length >= MAX_HOSTS_PER_SCAN) break;
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const ip = cleanOptionalString(obj.ip ?? obj.address ?? obj.host, 64);
    if (!ip) continue;

    const mac = cleanOptionalString(obj.mac ?? obj.macAddress, 32);
    const hostname = cleanOptionalString(obj.hostname ?? obj.name, 128);
    const vendor = cleanOptionalString(obj.vendor ?? obj.manufacturer, 128);
    const status = cleanOptionalString(obj.status ?? obj.state, 32);
    const latencyMs = cleanOptionalNumber(
      obj.latencyMs ?? obj.latency_ms ?? obj.rttMs,
      0,
      60_000
    );
    const osGuess = cleanOptionalString(obj.osGuess ?? obj.os, 128);
    const openPorts = sanitizeOpenPorts(obj.openPorts ?? obj.ports);

    hosts.push({
      ip,
      ...(mac ? { mac } : {}),
      ...(hostname ? { hostname } : {}),
      ...(vendor ? { vendor } : {}),
      ...(status ? { status } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(osGuess ? { osGuess } : {}),
      ...(openPorts ? { openPorts } : {}),
    });
  }

  return hosts;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function buildGeneratedMarkdown(record: {
  networkLabel: string;
  agentName: string;
  scannedAt: string;
  subnetCidr?: string;
  wifiSsid?: string;
  localIp?: string;
  gatewayIp?: string;
  scannerName: string;
  profile?: RemoteScanProfile;
  durationMs?: number;
  summary: RemoteScanSummaryMetrics;
  hosts: RemoteScanHost[];
}): string {
  const lines: string[] = [];
  lines.push(`# Remote Network Scan: ${record.networkLabel}`);
  lines.push("");
  lines.push(`- **Scanned At (UTC):** ${record.scannedAt}`);
  lines.push(`- **Agent:** ${record.agentName}`);
  lines.push(`- **Scanner:** ${record.scannerName}${record.profile ? ` (${record.profile})` : ""}`);
  if (record.wifiSsid) lines.push(`- **Wi-Fi SSID:** ${record.wifiSsid}`);
  if (record.subnetCidr) lines.push(`- **Subnet:** \`${record.subnetCidr}\``);
  if (record.localIp) lines.push(`- **Scanner Local IP:** \`${record.localIp}\``);
  if (record.gatewayIp) lines.push(`- **Gateway IP:** \`${record.gatewayIp}\``);
  if (record.durationMs !== undefined) {
    lines.push(`- **Duration:** ${(record.durationMs / 1000).toFixed(2)}s`);
  }
  lines.push(
    `- **Summary:** ${record.summary.hostCount} host(s) discovered, ${record.summary.activeHostCount} active, ${record.summary.openPortCount} open port(s)`
  );

  if (record.hosts.length > 0) {
    lines.push("");
    lines.push("## Discovered Hosts");
    lines.push("");
    lines.push("| IP Address | Hostname | MAC | Vendor | Open Ports | Latency |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const host of record.hosts) {
      const portsText = host.openPorts?.length
        ? host.openPorts
            .map((p) =>
              p.service ? `${p.port}/${p.protocol} (${p.service})` : `${p.port}/${p.protocol}`
            )
            .join(", ")
        : "—";
      const latencyText =
        host.latencyMs !== undefined ? `${host.latencyMs.toFixed(1)} ms` : "—";
      lines.push(
        `| \`${escapeMarkdownCell(host.ip)}\` | ${escapeMarkdownCell(host.hostname || "—")} | ${host.mac ? `\`${escapeMarkdownCell(host.mac)}\`` : "—"} | ${escapeMarkdownCell(host.vendor || "—")} | ${escapeMarkdownCell(portsText)} | ${latencyText} |`
      );
    }
  }

  return lines.join("\n");
}

function toScanSummary(
  record: RemoteNetworkScanRecord
): RemoteNetworkScanSummary {
  return {
    id: record.id,
    receivedAt: record.receivedAt,
    scannedAt: record.scannedAt,
    source: record.source,
    agentId: record.agentId,
    agentName: record.agentName,
    ...(record.agentHostname ? { agentHostname: record.agentHostname } : {}),
    ...(record.agentOs ? { agentOs: record.agentOs } : {}),
    networkLabel: record.networkLabel,
    ...(record.wifiSsid ? { wifiSsid: record.wifiSsid } : {}),
    ...(record.localIp ? { localIp: record.localIp } : {}),
    ...(record.subnetCidr ? { subnetCidr: record.subnetCidr } : {}),
    ...(record.gatewayIp ? { gatewayIp: record.gatewayIp } : {}),
    scannerName: record.scannerName,
    ...(record.profile ? { profile: record.profile } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    status: record.status,
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    summary: record.summary,
    ...(record.jobId ? { jobId: record.jobId } : {}),
    hasHosts: record.hosts.length > 0,
    hasMarkdown: Boolean(record.markdown),
    hasRawOutput: Boolean(record.rawOutput),
  };
}

function generateScanId(nowDate: Date): string {
  const stamp = nowDate
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomBytes(4).toString("hex");
  return `scan_${stamp}_${suffix}`;
}

function resolveSafeScanFilePath(scanId: string): string {
  if (!SAFE_ID_REGEX.test(scanId)) {
    throw new RemoteScanValidationError("Invalid scan ID format.");
  }
  const dir = path.resolve(getRemoteScansDir());
  const filePath = path.resolve(dir, `${scanId}.json`);
  if (!filePath.startsWith(`${dir}${path.sep}`)) {
    throw new RemoteScanValidationError("Invalid scan ID path.");
  }
  return filePath;
}

type StoredAgentEntry = {
  agentId: string;
  name: string;
  hostname?: string;
  platform?: string;
  networkLabel?: string;
  wifiSsid?: string;
  localIp?: string;
  subnetCidr?: string;
  scannerName?: string;
  scannerAvailable: boolean;
  lastSeenMs: number;
  activeJobId?: string;
};

type RemoteScansGlobalState = {
  diskHydrated: boolean;
  diskHydratedDir: string | null;
  summaries: Map<string, RemoteNetworkScanSummary>;
  agents: Map<string, StoredAgentEntry>;
  jobs: RemoteScanJob[];
};

const globalForRemoteScans = globalThis as typeof globalThis & {
  __rpiStatRemoteScansState?: RemoteScansGlobalState;
};

const state: RemoteScansGlobalState =
  globalForRemoteScans.__rpiStatRemoteScansState ??
  (globalForRemoteScans.__rpiStatRemoteScansState = {
    diskHydrated: false,
    diskHydratedDir: null,
    summaries: new Map(),
    agents: new Map(),
    jobs: [],
  });

async function ensureDiskHydrated(): Promise<void> {
  const dir = path.resolve(getRemoteScansDir());
  if (state.diskHydrated && state.diskHydratedDir === dir) {
    return;
  }

  state.summaries.clear();
  try {
    const entries = await fs.readdir(dir);
    const jsonFiles = entries.filter(
      (name) =>
        name.endsWith(".json") &&
        !name.startsWith(".tmp-") &&
        SAFE_ID_REGEX.test(name.slice(0, -5))
    );

    const loaded = await Promise.all(
      jsonFiles.map(async (filename) => {
        try {
          const raw = await fs.readFile(path.join(dir, filename), "utf8");
          const parsed = JSON.parse(raw) as RemoteNetworkScanRecord;
          if (parsed && typeof parsed.id === "string" && SAFE_ID_REGEX.test(parsed.id)) {
            return toScanSummary(parsed);
          }
        } catch {
          // Skip unreadable or corrupted scan files
        }
        return null;
      })
    );

    for (const item of loaded) {
      if (item) {
        state.summaries.set(item.id, item);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      console.error("[remote-scans] Failed to hydrate scans directory:", err);
    }
  }

  state.diskHydrated = true;
  state.diskHydratedDir = dir;
}

function getSortedSummaries(): RemoteNetworkScanSummary[] {
  return Array.from(state.summaries.values()).sort((a, b) =>
    b.receivedAt.localeCompare(a.receivedAt)
  );
}

async function pruneStoredScansOnDisk(): Promise<void> {
  const maxStored = getMaxStoredScans();
  const sorted = getSortedSummaries();
  if (sorted.length <= maxStored) return;

  const toDelete = sorted.slice(maxStored);
  for (const item of toDelete) {
    state.summaries.delete(item.id);
    try {
      const filePath = resolveSafeScanFilePath(item.id);
      await fs.unlink(filePath);
    } catch {
      // Ignore already-deleted files
    }
  }
}

function reconcileAgentsAndJobs(nowMs = Date.now()): void {
  // 1. Expire stale queued or stuck running jobs
  for (const job of state.jobs) {
    if (job.status === "queued") {
      const requestedMs = Date.parse(job.requestedAt);
      if (Number.isFinite(requestedMs) && nowMs - requestedMs > JOB_QUEUE_TTL_MS) {
        job.status = "expired";
        job.completedAt = new Date(nowMs).toISOString();
        job.error = "Job expired before the remote agent polled to claim it.";
      }
    } else if (job.status === "running") {
      const claimedMs = Date.parse(job.claimedAt ?? job.requestedAt);
      if (Number.isFinite(claimedMs) && nowMs - claimedMs > JOB_RUNNING_TTL_MS) {
        job.status = "expired";
        job.completedAt = new Date(nowMs).toISOString();
        job.error = "Remote scan timed out waiting for agent results.";
        const agent = state.agents.get(job.agentId);
        if (agent && agent.activeJobId === job.jobId) {
          agent.activeJobId = undefined;
        }
      }
    }
  }

  if (state.jobs.length > MAX_RECENT_JOBS) {
    state.jobs.length = MAX_RECENT_JOBS;
  }

  // 2. Prune very old offline agents
  for (const [agentId, agent] of state.agents.entries()) {
    if (nowMs - agent.lastSeenMs > AGENT_PRUNE_TTL_MS) {
      state.agents.delete(agentId);
    }
  }

  while (state.agents.size > MAX_TRACKED_AGENTS) {
    const oldest = state.agents.keys().next().value;
    if (!oldest) break;
    state.agents.delete(oldest);
  }
}

function toPublicAgent(
  entry: StoredAgentEntry,
  nowMs = Date.now()
): RemoteAgentRecord {
  const isOnline = nowMs - entry.lastSeenMs <= AGENT_ONLINE_TTL_MS;
  let status: RemoteAgentStatus = "offline";
  if (isOnline) {
    status = entry.activeJobId ? "busy" : "online";
  }

  return {
    agentId: entry.agentId,
    name: entry.name,
    ...(entry.hostname ? { hostname: entry.hostname } : {}),
    ...(entry.platform ? { platform: entry.platform } : {}),
    ...(entry.networkLabel ? { networkLabel: entry.networkLabel } : {}),
    ...(entry.wifiSsid ? { wifiSsid: entry.wifiSsid } : {}),
    ...(entry.localIp ? { localIp: entry.localIp } : {}),
    ...(entry.subnetCidr ? { subnetCidr: entry.subnetCidr } : {}),
    ...(entry.scannerName ? { scannerName: entry.scannerName } : {}),
    scannerAvailable: entry.scannerAvailable,
    lastSeenAt: new Date(entry.lastSeenMs).toISOString(),
    ...(entry.activeJobId ? { activeJobId: entry.activeJobId } : {}),
    status,
  };
}

export async function getRemoteScansOverview(
  configured: boolean
): Promise<RemoteScansOverviewResponse> {
  await ensureDiskHydrated();
  const nowMs = Date.now();
  reconcileAgentsAndJobs(nowMs);

  const agents = Array.from(state.agents.values())
    .map((entry) => toPublicAgent(entry, nowMs))
    .sort((a, b) => {
      if (a.status !== b.status) {
        const order: Record<RemoteAgentStatus, number> = {
          online: 0,
          busy: 1,
          offline: 2,
        };
        return order[a.status] - order[b.status];
      }
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });

  return {
    configured,
    agents,
    jobs: state.jobs.map((job) => ({ ...job })),
    scans: getSortedSummaries(),
    storageDir: path.basename(getRemoteScansDir()),
    maxStoredScans: getMaxStoredScans(),
  };
}

export async function getRemoteScanById(
  scanId: string
): Promise<RemoteNetworkScanRecord> {
  const filePath = resolveSafeScanFilePath(scanId);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as RemoteNetworkScanRecord;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new RemoteScanNotFoundError(`Scan '${scanId}' was not found.`);
    }
    throw err;
  }
}

export async function deleteRemoteScanById(scanId: string): Promise<void> {
  await ensureDiskHydrated();
  const filePath = resolveSafeScanFilePath(scanId);
  try {
    await fs.unlink(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      state.summaries.delete(scanId);
      throw new RemoteScanNotFoundError(`Scan '${scanId}' was not found.`);
    }
    throw err;
  }
  state.summaries.delete(scanId);
}

export function pollRemoteAgent(payload: Record<string, unknown>): {
  agent: RemoteAgentRecord;
  job: RemoteScanJob | null;
  pollIntervalMs: number;
} {
  const nowMs = Date.now();
  reconcileAgentsAndJobs(nowMs);

  const agentId = cleanOptionalString(payload.agentId, 64);
  if (!agentId || !SAFE_AGENT_ID_REGEX.test(agentId)) {
    throw new RemoteScanValidationError(
      "Missing or invalid 'agentId' (2-64 chars, letters/digits/._:-)."
    );
  }

  const existing = state.agents.get(agentId);
  const name =
    cleanOptionalString(payload.name, 80) ??
    existing?.name ??
    cleanOptionalString(payload.hostname, 80) ??
    agentId;

  const entry: StoredAgentEntry = {
    agentId,
    name,
    hostname: cleanOptionalString(payload.hostname, 128) ?? existing?.hostname,
    platform: cleanOptionalString(payload.platform, 80) ?? existing?.platform,
    networkLabel:
      cleanOptionalString(payload.networkLabel, 120) ?? existing?.networkLabel,
    wifiSsid: cleanOptionalString(payload.wifiSsid, 120) ?? existing?.wifiSsid,
    localIp: cleanOptionalString(payload.localIp, 64) ?? existing?.localIp,
    subnetCidr:
      cleanOptionalString(payload.subnetCidr, 64) ?? existing?.subnetCidr,
    scannerName:
      cleanOptionalString(payload.scannerName, 64) ??
      existing?.scannerName ??
      "nw-util",
    scannerAvailable:
      typeof payload.scannerAvailable === "boolean"
        ? payload.scannerAvailable
        : (existing?.scannerAvailable ?? true),
    lastSeenMs: nowMs,
    activeJobId: existing?.activeJobId,
  };

  // Re-insert so Map maintains recent ordering
  state.agents.delete(agentId);
  state.agents.set(agentId, entry);

  let claimedJob: RemoteScanJob | null = null;
  if (!entry.activeJobId) {
    // Claim oldest queued job for this agent
    for (let i = state.jobs.length - 1; i >= 0; i--) {
      const candidate = state.jobs[i];
      if (candidate.agentId === agentId && candidate.status === "queued") {
        candidate.status = "running";
        candidate.claimedAt = new Date(nowMs).toISOString();
        candidate.agentName = entry.name;
        entry.activeJobId = candidate.jobId;
        claimedJob = { ...candidate };
        break;
      }
    }
  }

  return {
    agent: toPublicAgent(entry, nowMs),
    job: claimedJob,
    pollIntervalMs: AGENT_POLL_INTERVAL_MS,
  };
}

export function queueRemoteScanJob(payload: Record<string, unknown>): RemoteScanJob {
  const nowMs = Date.now();
  reconcileAgentsAndJobs(nowMs);

  const agentId = cleanOptionalString(payload.agentId, 64);
  if (!agentId || !SAFE_AGENT_ID_REGEX.test(agentId)) {
    throw new RemoteScanValidationError("Missing or invalid 'agentId'.");
  }

  const entry = state.agents.get(agentId);
  if (!entry) {
    throw new RemoteScanNotFoundError(
      `Remote agent '${agentId}' is not registered.`
    );
  }

  const publicAgent = toPublicAgent(entry, nowMs);
  if (publicAgent.status === "offline") {
    throw new RemoteScanConflictError(
      `Remote agent '${entry.name}' is currently offline. Start the agent on your laptop first.`
    );
  }

  const hasPendingJob = state.jobs.some(
    (j) =>
      j.agentId === agentId &&
      (j.status === "queued" || j.status === "running")
  );
  if (hasPendingJob || entry.activeJobId) {
    throw new RemoteScanConflictError(
      `Remote agent '${entry.name}' already has an active scan job in progress.`
    );
  }

  const profile = validateScanProfile(payload.profile, "standard");
  const networkLabel =
    cleanOptionalString(payload.networkLabel, 120) ??
    entry.networkLabel ??
    entry.wifiSsid ??
    "Remote Network";

  const job: RemoteScanJob = {
    jobId: `job_${crypto.randomBytes(6).toString("hex")}`,
    agentId,
    agentName: entry.name,
    requestedAt: new Date(nowMs).toISOString(),
    status: "queued",
    networkLabel,
    profile,
  };

  state.jobs.unshift(job);
  if (state.jobs.length > MAX_RECENT_JOBS) {
    state.jobs.length = MAX_RECENT_JOBS;
  }

  return { ...job };
}

export function failRemoteScanJob(
  jobId: string,
  payload: Record<string, unknown>
): RemoteScanJob {
  const nowMs = Date.now();
  reconcileAgentsAndJobs(nowMs);

  if (!SAFE_ID_REGEX.test(jobId)) {
    throw new RemoteScanValidationError("Invalid jobId format.");
  }

  const job = state.jobs.find((j) => j.jobId === jobId);
  if (!job) {
    throw new RemoteScanNotFoundError(`Job '${jobId}' was not found.`);
  }

  const errorMessage =
    cleanOptionalString(payload.error ?? payload.errorMessage, 500) ??
    "Remote scanner reported an execution error.";

  job.status = "failed";
  job.completedAt = new Date(nowMs).toISOString();
  job.error = errorMessage;

  const agent = state.agents.get(job.agentId);
  if (agent && agent.activeJobId === job.jobId) {
    agent.activeJobId = undefined;
  }

  return { ...job };
}

export async function saveUploadedScan(
  payload: Record<string, unknown>
): Promise<RemoteNetworkScanRecord> {
  await ensureDiskHydrated();
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  reconcileAgentsAndJobs(nowDate.getTime());

  const sourceRaw = cleanOptionalString(payload.source, 16)?.toLowerCase();
  const jobId = cleanOptionalString(payload.jobId, 64);
  if (jobId && !SAFE_ID_REGEX.test(jobId)) {
    throw new RemoteScanValidationError("Invalid 'jobId' format.");
  }

  const source: RemoteScanSource =
    sourceRaw === "agent" || Boolean(jobId) ? "agent" : "push";

  const agentIdRaw = cleanOptionalString(payload.agentId, 64) ?? "cli-push";
  const agentId = SAFE_AGENT_ID_REGEX.test(agentIdRaw)
    ? agentIdRaw
    : "cli-push";
  const agentName =
    cleanOptionalString(payload.agentName, 80) ??
    cleanOptionalString(payload.agentHostname, 80) ??
    (source === "push" ? "CLI Push" : agentId);
  const agentHostname = cleanOptionalString(payload.agentHostname, 128);
  const agentOs = cleanOptionalString(payload.agentOs, 80);

  const wifiSsid = cleanOptionalString(payload.wifiSsid, 120);
  const networkLabel =
    cleanOptionalString(payload.networkLabel, 120) ??
    wifiSsid ??
    "Remote Network";
  const localIp = cleanOptionalString(payload.localIp, 64);
  const subnetCidr = cleanOptionalString(payload.subnetCidr, 64);
  const gatewayIp = cleanOptionalString(payload.gatewayIp, 64);
  const scannerName = cleanOptionalString(payload.scannerName, 64) ?? "nw-util";
  const profile = payload.profile
    ? validateScanProfile(payload.profile, "standard")
    : undefined;
  const durationMs = cleanOptionalNumber(payload.durationMs, 0, 3_600_000);
  const statusRaw = cleanOptionalString(payload.status, 16)?.toLowerCase();
  const status: RemoteScanStatus =
    statusRaw === "failed" ? "failed" : "completed";
  const errorMessage = cleanOptionalString(payload.errorMessage, 1000);

  const hosts = sanitizeHosts(payload.hosts);

  const rawOutputRaw =
    typeof payload.rawOutput === "string"
      ? stripAnsi(payload.rawOutput).trim().slice(0, MAX_RAW_OUTPUT_CHARS)
      : undefined;
  const rawOutput = rawOutputRaw ? rawOutputRaw : undefined;

  const explicitMarkdownRaw =
    typeof payload.markdown === "string"
      ? stripAnsi(payload.markdown).trim().slice(0, MAX_MARKDOWN_CHARS)
      : undefined;

  if (
    status === "completed" &&
    hosts.length === 0 &&
    !rawOutput &&
    !explicitMarkdownRaw
  ) {
    throw new RemoteScanValidationError(
      "Upload must include at least one of 'hosts', 'markdown', or 'rawOutput'."
    );
  }

  const activeHostCount = hosts.filter(
    (h) => !h.status || !["down", "offline", "unreachable"].includes(h.status.toLowerCase())
  ).length;
  const openPortCount = hosts.reduce(
    (acc, h) => acc + (h.openPorts?.length ?? 0),
    0
  );

  const summary: RemoteScanSummaryMetrics = {
    hostCount: hosts.length,
    activeHostCount,
    openPortCount,
  };

  const scannedAt = cleanIsoTimestamp(payload.scannedAt, nowIso);
  const markdown =
    explicitMarkdownRaw ||
    (hosts.length > 0
      ? buildGeneratedMarkdown({
          networkLabel,
          agentName,
          scannedAt,
          subnetCidr,
          wifiSsid,
          localIp,
          gatewayIp,
          scannerName,
          profile,
          durationMs,
          summary,
          hosts,
        })
      : undefined);

  const id = generateScanId(nowDate);
  const record: RemoteNetworkScanRecord = {
    id,
    receivedAt: nowIso,
    scannedAt,
    source,
    agentId,
    agentName,
    ...(agentHostname ? { agentHostname } : {}),
    ...(agentOs ? { agentOs } : {}),
    networkLabel,
    ...(wifiSsid ? { wifiSsid } : {}),
    ...(localIp ? { localIp } : {}),
    ...(subnetCidr ? { subnetCidr } : {}),
    ...(gatewayIp ? { gatewayIp } : {}),
    scannerName,
    ...(profile ? { profile } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    status,
    ...(errorMessage ? { errorMessage } : {}),
    summary,
    hosts,
    ...(markdown ? { markdown } : {}),
    ...(rawOutput ? { rawOutput } : {}),
    ...(jobId ? { jobId } : {}),
  };

  // Persist atomically to disk with restrictive permissions
  const dir = path.resolve(getRemoteScansDir());
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const finalPath = resolveSafeScanFilePath(id);
  const tmpPath = path.join(
    dir,
    `.tmp-${id}-${crypto.randomBytes(4).toString("hex")}.json`
  );
  await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.rename(tmpPath, finalPath);

  state.summaries.set(id, toScanSummary(record));
  await pruneStoredScansOnDisk();

  // Link completed job if jobId was provided
  if (jobId) {
    const job = state.jobs.find((j) => j.jobId === jobId);
    if (job) {
      job.status = status === "failed" ? "failed" : "completed";
      job.completedAt = nowIso;
      job.scanId = id;
      if (errorMessage) {
        job.error = errorMessage;
      }
      const agent = state.agents.get(job.agentId);
      if (agent && agent.activeJobId === job.jobId) {
        agent.activeJobId = undefined;
      }
    }
  }

  return record;
}
