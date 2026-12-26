import crypto from "crypto";
import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import os from "os";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { getSpeedTestsDir, RUNTIME_ENV_KEYS } from "./runtime-paths";

export type SpeedTestProgressStep = {
  at: string;
  label: string;
};

export type SpeedTestConnectionMetrics = {
  interfaceName: string | null;
  interfaceType: string | null;
  linkSpeedMbps: number | null;
  raw: string;
};

export type SpeedTestWifiMetrics = {
  phy: string | null;
  channel: string | null;
  rssiDbm: number | null;
  snrDb: number | null;
  txRateMbps: number | null;
  raw: string;
};

export type SpeedTestPingMetrics = {
  avgMs: number | null;
  p95Ms: number | null;
  lossPct: number | null;
  received: number | null;
  transmitted: number | null;
  raw: string;
};

export type SpeedTestQualityMetrics = {
  downloadMbps: number | null;
  uploadMbps: number | null;
  idleMs: number | null;
  loadedMs: number | null;
  responsiveness: string | null;
  rpm: number | null;
  status: "ok" | "error" | "skipped" | "unknown";
  errorMessage?: string;
  raw: string;
};

export type SpeedTestFinding = {
  severity: "pass" | "warn" | "info";
  title: string;
  detail: string;
  nextStep?: string;
};

export type SpeedTestParsedMetrics = {
  reportedAtUtc: string | null;
  netdiagVersion: string | null;
  platform: string | null;
  connection: SpeedTestConnectionMetrics | null;
  wifi: SpeedTestWifiMetrics | null;
  gatewayPing: SpeedTestPingMetrics | null;
  externalPing: SpeedTestPingMetrics | null;
  quality: SpeedTestQualityMetrics | null;
  findings: SpeedTestFinding[];
  findingCounts: {
    pass: number;
    warn: number;
    info: number;
  };
  overallStatus: "pass" | "warn" | "info";
};

export type SpeedTestActiveJob = {
  id: string;
  status: "running";
  startedAt: string;
  steps: SpeedTestProgressStep[];
  currentStep: string;
};

export type SpeedTestLastOutcome = {
  id: string;
  status: "failed" | "cancelled";
  message: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
};

export type SpeedTestReport = {
  id: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  markdown: string;
  metrics: SpeedTestParsedMetrics;
  netdiagSessionId?: number;
};

export type SpeedTestAvailability = {
  available: boolean;
  netdiagDetected: boolean;
  reason?: string;
};

export type SpeedTestOverviewResponse = {
  availability: SpeedTestAvailability;
  activeJob: SpeedTestActiveJob | null;
  lastOutcome: SpeedTestLastOutcome | null;
  history: SpeedTestReport[];
};

const MAX_HISTORY_ITEMS = 20;
const MAX_PROGRESS_STEPS = 25;
const HARD_JOB_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 3_000;
const MAX_MARKDOWN_BYTES = 512 * 1024; // 512 KiB safety cap
const REPORT_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

const NETDIAG_SCAN_ARGS = [
  "scan",
  "--count",
  "20",
  "--output",
  "summary.md",
  "--md-style",
  "basic",
] as const;

const SANITIZED_EXACT_ENV_KEYS = new Set<string>([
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
  "NETDIAG_EXPORT_DIR",
  ...RUNTIME_ENV_KEYS,
]);

const SANITIZED_ENV_PREFIXES = ["NEXT_PRIVATE_", "__NEXT_", "npm_"];

// Strip ANSI escape codes from Rich / CLI stdout lines
const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export class SpeedTestBusyError extends Error {
  constructor() {
    super(
      "A Speed Test Run is already in progress. Wait for it to finish or cancel it first."
    );
    this.name = "SpeedTestBusyError";
  }
}

export class SpeedTestUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeedTestUnavailableError";
  }
}

export class SpeedTestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeedTestValidationError";
  }
}

export class SpeedTestNotFoundError extends Error {
  constructor(message = "Speed Test Report not found.") {
    super(message);
    this.name = "SpeedTestNotFoundError";
  }
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^n\/a$/i.test(trimmed) || /^none$/i.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseConnectionValue(raw: string): SpeedTestConnectionMetrics {
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^([^\s(]+)\s*\(([^)]+)\)(?:,\s*([\d.]+)\s*Mbps)?/i
  );
  if (!match) {
    return {
      interfaceName: trimmed && trimmed.toLowerCase() !== "unknown" ? trimmed : null,
      interfaceType: null,
      linkSpeedMbps: null,
      raw: trimmed,
    };
  }
  return {
    interfaceName: match[1].trim() || null,
    interfaceType: match[2].trim().toLowerCase() || null,
    linkSpeedMbps: parseOptionalNumber(match[3]),
    raw: trimmed,
  };
}

function parseWifiValue(raw: string): SpeedTestWifiMetrics {
  const trimmed = raw.trim();
  const rssiMatch = trimmed.match(/RSSI\s+(-?[\d.]+)\s*dBm/i);
  const snrMatch = trimmed.match(/SNR\s+(-?[\d.]+)\s*dB/i);
  const txMatch = trimmed.match(/Tx\s+([\d.]+)\s*Mbps/i);

  const prefix = trimmed.split(/,\s*RSSI\b/i)[0] ?? "";
  const firstComma = prefix.indexOf(",");
  let phy: string | null = null;
  let channel: string | null = null;

  if (firstComma !== -1) {
    const rawPhy = prefix.slice(0, firstComma).trim();
    const rawChannel = prefix.slice(firstComma + 1).trim();
    phy = rawPhy && !/^unknown\b/i.test(rawPhy) ? rawPhy : null;
    channel = rawChannel && !/^unknown\b/i.test(rawChannel) ? rawChannel : null;
  } else if (prefix.trim() && !/^unknown\b/i.test(prefix.trim())) {
    phy = prefix.trim();
  }

  return {
    phy,
    channel,
    rssiDbm: parseOptionalNumber(rssiMatch?.[1]),
    snrDb: parseOptionalNumber(snrMatch?.[1]),
    txRateMbps: parseOptionalNumber(txMatch?.[1]),
    raw: trimmed,
  };
}

function parsePingValue(raw: string): SpeedTestPingMetrics {
  const trimmed = raw.trim();
  const avgMatch = trimmed.match(/avg\s+([\d.]+)\s*ms/i);
  const p95Match = trimmed.match(/p95\s+([\d.]+)\s*ms/i);
  const lossMatch = trimmed.match(/loss\s+([\d.]+)%/i);
  const countMatch = trimmed.match(/\((\d+)\s*\/\s*(\d+)\)/);

  return {
    avgMs: parseOptionalNumber(avgMatch?.[1]),
    p95Ms: parseOptionalNumber(p95Match?.[1]),
    lossPct: parseOptionalNumber(lossMatch?.[1]),
    received: countMatch ? Number(countMatch[1]) : null,
    transmitted: countMatch ? Number(countMatch[2]) : null,
    raw: trimmed,
  };
}

function parseQualityValue(raw: string): SpeedTestQualityMetrics {
  const trimmed = raw.trim();
  const errMatch = trimmed.match(/^Error\s*\((.+)\)$/i);
  if (errMatch) {
    return {
      downloadMbps: null,
      uploadMbps: null,
      idleMs: null,
      loadedMs: null,
      responsiveness: null,
      rpm: null,
      status: "error",
      errorMessage: errMatch[1].trim(),
      raw: trimmed,
    };
  }

  const skipMatch = trimmed.match(/^Skipped\s*\((.+)\)$/i);
  if (skipMatch) {
    return {
      downloadMbps: null,
      uploadMbps: null,
      idleMs: null,
      loadedMs: null,
      responsiveness: null,
      rpm: null,
      status: "skipped",
      errorMessage: skipMatch[1].trim(),
      raw: trimmed,
    };
  }

  const speedMatch = trimmed.match(
    /↓\s*([\d.]+|n\/a)\s*\/\s*↑\s*([\d.]+|n\/a)\s*Mbps/i
  );
  const latencyMatch = trimmed.match(
    /idle\s+([\d.]+|n\/a)\s*\/\s*loaded\s+([\d.]+|n\/a)\s*ms/i
  );
  const respMatch = trimmed.match(
    /,\s*(High|Medium|Low)\s*\((\d+|None|n\/a)\s*RPM\)/i
  );

  const downloadMbps = parseOptionalNumber(speedMatch?.[1]);
  const uploadMbps = parseOptionalNumber(speedMatch?.[2]);
  const idleMs = parseOptionalNumber(latencyMatch?.[1]);
  const loadedMs = parseOptionalNumber(latencyMatch?.[2]);
  const responsiveness = respMatch?.[1] ?? null;
  const rpm = parseOptionalNumber(respMatch?.[2]);

  const hasAnyMetric =
    downloadMbps !== null ||
    uploadMbps !== null ||
    idleMs !== null ||
    loadedMs !== null;

  return {
    downloadMbps,
    uploadMbps,
    idleMs,
    loadedMs,
    responsiveness,
    rpm,
    status: hasAnyMetric ? "ok" : "unknown",
    raw: trimmed,
  };
}

export function parseNetdiagBasicMarkdown(
  markdown: string
): SpeedTestParsedMetrics {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");

  let reportedAtUtc: string | null = null;
  let netdiagVersion: string | null = null;
  let platform: string | null = null;
  let connection: SpeedTestConnectionMetrics | null = null;
  let wifi: SpeedTestWifiMetrics | null = null;
  let gatewayPing: SpeedTestPingMetrics | null = null;
  let externalPing: SpeedTestPingMetrics | null = null;
  let quality: SpeedTestQualityMetrics | null = null;
  const findings: SpeedTestFinding[] = [];

  let section: "header" | "summary" | "findings" | "other" = "header";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^##\s+Summary\b/i.test(trimmed)) {
      section = "summary";
      continue;
    }
    if (/^##\s+Findings\b/i.test(trimmed)) {
      section = "findings";
      continue;
    }
    if (/^##\s+/.test(trimmed) || /^-{3,}$/.test(trimmed)) {
      section = "other";
      continue;
    }

    if (section === "header") {
      const dateMatch = trimmed.match(/^-\s+Date\s*\(UTC\):\s*(.+)$/i);
      if (dateMatch) {
        reportedAtUtc = dateMatch[1].trim();
        continue;
      }
      const versionMatch = trimmed.match(/^-\s+Version:\s*(.+)$/i);
      if (versionMatch) {
        netdiagVersion = versionMatch[1].trim();
        continue;
      }
      const platformMatch = trimmed.match(/^-\s+Platform:\s*(.+)$/i);
      if (platformMatch) {
        platform = platformMatch[1].trim();
        continue;
      }
    } else if (section === "summary" && trimmed.startsWith("|")) {
      const cells = trimmed
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
      if (cells.length < 2) continue;
      const metricKey = cells[0].toLowerCase();
      const value = cells.slice(1).join(" | ").trim();
      if (!metricKey || metricKey === "metric" || /^:?-{3,}:?$/.test(metricKey)) {
        continue;
      }

      if (metricKey === "connection") {
        connection = parseConnectionValue(value);
      } else if (metricKey === "wi-fi" || metricKey === "wifi") {
        wifi = parseWifiValue(value);
      } else if (metricKey === "gateway ping") {
        gatewayPing = parsePingValue(value);
      } else if (metricKey === "external ping") {
        externalPing = parsePingValue(value);
      } else if (metricKey === "quality test") {
        quality = parseQualityValue(value);
      }
    } else if (section === "findings" && trimmed.startsWith("-")) {
      const match = trimmed.match(
        /^-\s+\*\*(PASS|WARN|INFO)\s*(?:—|--|-)\s*([^*]+)\*\*:\s*(.+)$/i
      );
      if (!match) continue;
      const severity = match[1].toLowerCase() as "pass" | "warn" | "info";
      const title = match[2].trim();
      let detail = match[3].trim();
      let nextStep: string | undefined;

      const nextMatch = detail.match(/\s*_\(Next:\s*(.+?)\)_\s*$/i);
      if (nextMatch) {
        nextStep = nextMatch[1].trim();
        detail = detail.slice(0, nextMatch.index).trim();
      }

      findings.push({
        severity,
        title,
        detail,
        nextStep,
      });
    }
  }

  const findingCounts = {
    pass: findings.filter((f) => f.severity === "pass").length,
    warn: findings.filter((f) => f.severity === "warn").length,
    info: findings.filter((f) => f.severity === "info").length,
  };

  const overallStatus: "pass" | "warn" | "info" =
    findingCounts.warn > 0
      ? "warn"
      : findingCounts.pass > 0
      ? "pass"
      : "info";

  return {
    reportedAtUtc,
    netdiagVersion,
    platform,
    connection,
    wifi,
    gatewayPing,
    externalPing,
    quality,
    findings,
    findingCounts,
    overallStatus,
  };
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function resolveNetdiagBinary(): Promise<string | null> {
  const candidates: string[] = [];
  const explicit = process.env.NETDIAG_BIN?.trim();
  if (explicit) {
    candidates.push(explicit);
  }

  const envPath = process.env.PATH ?? "";
  for (const segment of envPath.split(path.delimiter)) {
    const trimmed = segment.trim();
    if (trimmed) {
      candidates.push(path.join(trimmed, "netdiag"));
    }
  }

  candidates.push(
    path.join(os.homedir(), ".local", "bin", "netdiag"),
    "/usr/local/bin/netdiag",
    "/usr/bin/netdiag"
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (await isExecutableFile(normalized)) {
      return normalized;
    }
  }

  return null;
}

export async function getSpeedTestAvailability(): Promise<SpeedTestAvailability> {
  const binPath = await resolveNetdiagBinary();
  if (!binPath) {
    return {
      available: false,
      netdiagDetected: false,
      reason:
        "NetDiag CLI ('netdiag') was not found on this host. Install netdiag-tui in ~/.local/bin or set NETDIAG_BIN.",
    };
  }
  return {
    available: true,
    netdiagDetected: true,
  };
}

function buildSanitizedEnv(exportDir: string): NodeJS.ProcessEnv {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SANITIZED_EXACT_ENV_KEYS.has(key)) continue;
    if (SANITIZED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    sanitized[key] = value;
  }

  const homeDir = sanitized.HOME || os.homedir();
  sanitized.HOME = homeDir;

  // Ensure standard system network tools (ip, iw, ping) and user-local bin are in PATH
  const requiredPathEntries = [
    path.join(homeDir, ".local", "bin"),
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ];
  const existingPathEntries = (sanitized.PATH || "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const mergedPath = Array.from(
    new Set([...existingPathEntries, ...requiredPathEntries])
  );
  sanitized.PATH = mergedPath.join(path.delimiter);

  sanitized.NETDIAG_EXPORT_DIR = exportDir;
  sanitized.PYTHONUNBUFFERED = "1";
  sanitized.NO_COLOR = "1";
  sanitized.TERM = "dumb";

  return sanitized as NodeJS.ProcessEnv;
}

function sanitizeProgressLine(rawLine: string): {
  label: string | null;
  sessionId?: number;
} {
  const cleaned = rawLine.replace(ANSI_ESCAPE_REGEX, "").trim();
  if (!cleaned) return { label: null };

  const sessionMatch = cleaned.match(/^Saved session #(\d+)$/i);
  if (sessionMatch) {
    return {
      label: `Saved NetDiag session #${sessionMatch[1]}`,
      sessionId: Number(sessionMatch[1]),
    };
  }

  // Never leak local filesystem export paths to client progress steps
  if (/^Exported:/i.test(cleaned)) {
    return { label: "Generated redacted summary.md report" };
  }

  if (/^Error:/i.test(cleaned)) {
    return { label: "NetDiag reported an execution error" };
  }

  return {
    label: cleaned.slice(0, 140),
  };
}

function getReportsFilePath(): string {
  return path.join(getSpeedTestsDir(), "reports.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePersistedReport(raw: unknown): SpeedTestReport | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.startedAt !== "string" ||
    typeof raw.completedAt !== "string" ||
    typeof raw.markdown !== "string"
  ) {
    return null;
  }

  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? Math.max(0, Math.round(raw.durationMs))
      : 0;

  const metrics = isRecord(raw.metrics)
    ? (raw.metrics as SpeedTestParsedMetrics)
    : parseNetdiagBasicMarkdown(raw.markdown);

  const report: SpeedTestReport = {
    id: raw.id,
    startedAt: raw.startedAt,
    completedAt: raw.completedAt,
    durationMs,
    markdown: raw.markdown,
    metrics,
  };

  if (
    typeof raw.netdiagSessionId === "number" &&
    Number.isInteger(raw.netdiagSessionId) &&
    raw.netdiagSessionId > 0
  ) {
    report.netdiagSessionId = raw.netdiagSessionId;
  }

  return report;
}

type GlobalSpeedTestState = {
  loaded: boolean;
  loadingPromise: Promise<void> | null;
  history: SpeedTestReport[];
  activeJob: SpeedTestActiveJob | null;
  activeChild: ChildProcess | null;
  activeCancelRequested: boolean;
  activeTimeoutHandle: ReturnType<typeof setTimeout> | null;
  activeKillHandle: ReturnType<typeof setTimeout> | null;
  lastOutcome: SpeedTestLastOutcome | null;
  writeChain: Promise<void>;
};

const globalForSpeedTest = globalThis as typeof globalThis & {
  __rpiStatSpeedTestState?: GlobalSpeedTestState;
};

const state: GlobalSpeedTestState =
  globalForSpeedTest.__rpiStatSpeedTestState ??
  (globalForSpeedTest.__rpiStatSpeedTestState = {
    loaded: false,
    loadingPromise: null,
    history: [],
    activeJob: null,
    activeChild: null,
    activeCancelRequested: false,
    activeTimeoutHandle: null,
    activeKillHandle: null,
    lastOutcome: null,
    writeChain: Promise.resolve(),
  });

async function ensureLoaded(): Promise<void> {
  if (state.loaded) return;
  if (state.loadingPromise) {
    await state.loadingPromise;
    return;
  }

  state.loadingPromise = (async () => {
    try {
      const raw = await fs.readFile(getReportsFilePath(), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.reports)
        ? parsed.reports
        : [];

      const valid: SpeedTestReport[] = [];
      for (const item of items) {
        const normalized = normalizePersistedReport(item);
        if (normalized) {
          valid.push(normalized);
        }
        if (valid.length >= MAX_HISTORY_ITEMS) break;
      }

      state.history = valid;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        console.error("[speed-test] Failed to load persisted reports:", error);
      }
      state.history = [];
    } finally {
      state.loaded = true;
      state.loadingPromise = null;
    }
  })();

  await state.loadingPromise;
}

function persistHistory(): Promise<void> {
  const snapshot = state.history.slice(0, MAX_HISTORY_ITEMS);
  state.writeChain = state.writeChain
    .catch(() => undefined)
    .then(async () => {
      const dir = getSpeedTestsDir();
      await fs.mkdir(dir, { recursive: true });
      const targetPath = getReportsFilePath();
      const tmpPath = `${targetPath}.tmp.${crypto.randomUUID()}`;
      const payload = JSON.stringify({ reports: snapshot }, null, 2);
      await fs.writeFile(tmpPath, payload, "utf8");
      await fs.rename(tmpPath, targetPath);
    });
  return state.writeChain;
}

function pushProgressStep(label: string): void {
  if (!state.activeJob) return;
  const trimmed = label.trim();
  if (!trimmed) return;

  state.activeJob.currentStep = trimmed;
  const last = state.activeJob.steps[state.activeJob.steps.length - 1];
  if (last && last.label === trimmed) return;

  state.activeJob.steps.push({
    at: new Date().toISOString(),
    label: trimmed,
  });
  if (state.activeJob.steps.length > MAX_PROGRESS_STEPS) {
    state.activeJob.steps = state.activeJob.steps.slice(-MAX_PROGRESS_STEPS);
  }
}

function clearTimers(): void {
  if (state.activeTimeoutHandle) {
    clearTimeout(state.activeTimeoutHandle);
    state.activeTimeoutHandle = null;
  }
  if (state.activeKillHandle) {
    clearTimeout(state.activeKillHandle);
    state.activeKillHandle = null;
  }
}

function killChildProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals
): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback to killing the direct child if not a process group leader
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may have already exited
  }
}

function terminateActiveChild(): void {
  const child = state.activeChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  killChildProcessGroup(child, "SIGTERM");
  if (state.activeKillHandle) {
    clearTimeout(state.activeKillHandle);
  }
  state.activeKillHandle = setTimeout(() => {
    if (
      state.activeChild === child &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      killChildProcessGroup(child, "SIGKILL");
    }
  }, KILL_GRACE_MS);
}

function cloneActiveJob(
  job: SpeedTestActiveJob | null
): SpeedTestActiveJob | null {
  if (!job) return null;
  return {
    ...job,
    steps: job.steps.map((step) => ({ ...step })),
  };
}

export async function getSpeedTestOverview(): Promise<SpeedTestOverviewResponse> {
  await ensureLoaded();
  const availability = await getSpeedTestAvailability();

  // Safety guard: if an activeJob somehow lacks a live child handle, reset cleanly
  if (state.activeJob && !state.activeChild) {
    const now = new Date().toISOString();
    const startTs = Date.parse(state.activeJob.startedAt);
    state.lastOutcome = {
      id: state.activeJob.id,
      status: "failed",
      message: "Speed Test Run was interrupted by a server restart.",
      startedAt: state.activeJob.startedAt,
      endedAt: now,
      durationMs: Number.isFinite(startTs) ? Math.max(0, Date.now() - startTs) : 0,
    };
    state.activeJob = null;
  }

  return {
    availability,
    activeJob: cloneActiveJob(state.activeJob),
    lastOutcome: state.lastOutcome ? { ...state.lastOutcome } : null,
    history: [...state.history],
  };
}

export async function startSpeedTestRun(): Promise<SpeedTestActiveJob> {
  await ensureLoaded();

  if (state.activeJob) {
    throw new SpeedTestBusyError();
  }

  const netdiagPath = await resolveNetdiagBinary();
  if (!netdiagPath) {
    throw new SpeedTestUnavailableError(
      "NetDiag CLI ('netdiag') is not available on this host. Install netdiag-tui or set NETDIAG_BIN."
    );
  }

  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "rpi-stat-netdiag-")
  );
  const jobId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const startPerf = performance.now();

  const job: SpeedTestActiveJob = {
    id: jobId,
    status: "running",
    startedAt,
    steps: [{ at: startedAt, label: "Launching NetDiag scan (20 ping samples + quality test)..." }],
    currentStep: "Launching NetDiag scan (20 ping samples + quality test)...",
  };

  state.activeJob = job;
  state.activeCancelRequested = false;
  state.lastOutcome = null;

  let child: ChildProcess;
  try {
    child = spawn(/*turbopackIgnore: true*/ netdiagPath, [...NETDIAG_SCAN_ARGS], {
      cwd: tempDir,
      env: buildSanitizedEnv(tempDir),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (spawnErr) {
    state.activeJob = null;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    console.error("[speed-test] Failed to spawn netdiag:", spawnErr);
    throw new SpeedTestUnavailableError(
      "Failed to launch NetDiag CLI process."
    );
  }

  state.activeChild = child;

  let stdoutBuffer = "";
  let stderrTail = "";
  let capturedSessionId: number | undefined;
  let timedOut = false;
  let finalized = false;

  const finalizeFailure = async (
    status: "failed" | "cancelled",
    message: string
  ) => {
    if (finalized) return;
    finalized = true;
    clearTimers();
    const endedAt = new Date().toISOString();
    const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
    state.activeChild = null;
    state.activeJob = null;
    state.activeCancelRequested = false;
    state.lastOutcome = {
      id: jobId,
      status,
      message,
      startedAt,
      endedAt,
      durationMs,
    };
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  };

  state.activeTimeoutHandle = setTimeout(() => {
    if (state.activeChild === child) {
      timedOut = true;
      pushProgressStep("Timed out after 120s — stopping NetDiag...");
      terminateActiveChild();
    }
  }, HARD_JOB_TIMEOUT_MS);

  const processStdoutChunk = (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const parsed = sanitizeProgressLine(line);
      if (parsed.sessionId !== undefined) {
        capturedSessionId = parsed.sessionId;
      }
      if (parsed.label) {
        pushProgressStep(parsed.label);
      }
    }
  };

  child.stdout?.on("data", (buf: Buffer) => {
    processStdoutChunk(buf.toString("utf8"));
  });

  child.stderr?.on("data", (buf: Buffer) => {
    stderrTail = (stderrTail + buf.toString("utf8")).slice(-2048);
  });

  child.on("error", (err) => {
    console.error("[speed-test] NetDiag child process error:", err);
    void finalizeFailure(
      "failed",
      "NetDiag process failed to start or crashed unexpectedly."
    );
  });

  child.on("close", (code, signal) => {
    if (stdoutBuffer.trim()) {
      const parsed = sanitizeProgressLine(stdoutBuffer);
      if (parsed.sessionId !== undefined) {
        capturedSessionId = parsed.sessionId;
      }
      if (parsed.label) {
        pushProgressStep(parsed.label);
      }
      stdoutBuffer = "";
    }

    if (finalized) return;

    const wasCancelled = state.activeCancelRequested;
    if (wasCancelled) {
      void finalizeFailure("cancelled", "Speed Test Run was cancelled.");
      return;
    }

    if (timedOut) {
      void finalizeFailure(
        "failed",
        `Speed Test Run timed out after ${Math.round(HARD_JOB_TIMEOUT_MS / 1000)} seconds.`
      );
      return;
    }

    if (code !== 0) {
      console.error(
        `[speed-test] netdiag exited with code=${String(code)} signal=${String(signal)}`,
        stderrTail ? `stderr=${stderrTail.trim()}` : ""
      );
      void finalizeFailure(
        "failed",
        "NetDiag exited with an error before producing a summary report. Check host logs for details."
      );
      return;
    }

    void (async () => {
      try {
        const outputPath = path.join(tempDir, "summary.md");
        const stat = await fs.stat(outputPath);
        if (stat.size > MAX_MARKDOWN_BYTES) {
          throw new Error("Generated summary.md exceeded safety size limit.");
        }
        const markdown = await fs.readFile(outputPath, "utf8");
        if (!markdown.trim()) {
          throw new Error("Generated summary.md was empty.");
        }

        const metrics = parseNetdiagBasicMarkdown(markdown);
        const completedAt = new Date().toISOString();
        const durationMs = Math.max(
          0,
          Math.round(performance.now() - startPerf)
        );

        const report: SpeedTestReport = {
          id: jobId,
          startedAt,
          completedAt,
          durationMs,
          markdown,
          metrics,
          ...(capturedSessionId !== undefined
            ? { netdiagSessionId: capturedSessionId }
            : {}),
        };

        finalized = true;
        clearTimers();
        state.activeChild = null;
        state.activeJob = null;
        state.activeCancelRequested = false;
        state.lastOutcome = null;

        state.history.unshift(report);
        if (state.history.length > MAX_HISTORY_ITEMS) {
          state.history.length = MAX_HISTORY_ITEMS;
        }
        await persistHistory();
      } catch (err) {
        console.error("[speed-test] Failed to read or persist summary.md:", err);
        await finalizeFailure(
          "failed",
          "NetDiag finished, but summary.md could not be read or saved."
        );
      } finally {
        await fs
          .rm(tempDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    })();
  });

  return cloneActiveJob(job) as SpeedTestActiveJob;
}

export async function cancelActiveSpeedTestRun(): Promise<{
  cancelled: boolean;
}> {
  await ensureLoaded();
  if (!state.activeJob || !state.activeChild) {
    return { cancelled: false };
  }
  state.activeCancelRequested = true;
  pushProgressStep("Cancelling NetDiag run...");
  terminateActiveChild();
  return { cancelled: true };
}

export async function deleteSpeedTestReport(
  id: string
): Promise<{ deletedId: string }> {
  await ensureLoaded();
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (!REPORT_ID_REGEX.test(trimmed)) {
    throw new SpeedTestValidationError("Invalid Speed Test Report ID.");
  }

  const index = state.history.findIndex((item) => item.id === trimmed);
  if (index === -1) {
    throw new SpeedTestNotFoundError();
  }

  state.history.splice(index, 1);
  await persistHistory();
  return { deletedId: trimmed };
}
