import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { getCpuTemp, getFanSpeed } from "./system";
import {
  HISTORY_MAX_POINTS,
  HISTORY_RANGE_MS,
  HISTORY_RETENTION_HOURS,
  HISTORY_SAMPLE_INTERVAL_SEC,
  filterPointsByRange,
  type HistoryRangeKey,
  type MetricHistoryPoint,
  type MetricsHistoryPayload,
} from "./metrics-history-shared";

interface PersistedHistorySchema {
  version: 1;
  updatedAt: string;
  points: MetricHistoryPoint[];
}

interface CpuTotals {
  idle: number;
  total: number;
}

interface CollectorState {
  startedAt: string;
  points: MetricHistoryPoint[];
  prevCpuTotals: CpuTotals | null;
  unsavedSamples: number;
  hasFlushedOnce: boolean;
  samplingInFlight: boolean;
  timer: ReturnType<typeof setInterval> | null;
  initPromise: Promise<void> | null;
  writeQueue: Promise<void>;
  shutdownHookRegistered: boolean;
}

const DEFAULT_HISTORY_FILE_PATH = path.join(
  process.cwd(),
  "data",
  "metrics-history.json"
);
const MAX_HISTORY_FILE_BYTES = 512 * 1024; // 512 KiB
const SAMPLE_INTERVAL_MS = HISTORY_SAMPLE_INTERVAL_SEC * 1000;
const RETENTION_MS = HISTORY_RANGE_MS["24h"];
const FLUSH_EVERY_N_SAMPLES = 5; // Write every 5 minutes to protect SD card
const INITIAL_SAMPLE_STALE_MS = 45_000;
const FUTURE_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

const globalForMetricsHistory = globalThis as typeof globalThis & {
  __rpiStatMetricsHistoryState?: CollectorState;
};

function getCollectorState(): CollectorState {
  if (!globalForMetricsHistory.__rpiStatMetricsHistoryState) {
    globalForMetricsHistory.__rpiStatMetricsHistoryState = {
      startedAt: new Date().toISOString(),
      points: [],
      prevCpuTotals: null,
      unsavedSamples: 0,
      hasFlushedOnce: false,
      samplingInFlight: false,
      timer: null,
      initPromise: null,
      writeQueue: Promise.resolve(),
      shutdownHookRegistered: false,
    };
  }
  return globalForMetricsHistory.__rpiStatMetricsHistoryState;
}

function readCpuTotals(): CpuTotals {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function computeCpuPercentFromDelta(
  prev: CpuTotals,
  curr: CpuTotals
): number | null {
  const deltaTotal = curr.total - prev.total;
  const deltaIdle = curr.idle - prev.idle;
  if (deltaTotal <= 0) return null;
  const busyRatio = 1 - deltaIdle / deltaTotal;
  const clamped = Math.min(100, Math.max(0, busyRatio * 100));
  return Math.round(clamped * 10) / 10;
}

function computeFallbackCpuPercent(totals: CpuTotals): number {
  if (totals.total <= 0) return 0;
  const busyRatio = 1 - totals.idle / totals.total;
  const clamped = Math.min(100, Math.max(0, busyRatio * 100));
  return Math.round(clamped * 10) / 10;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function sanitizePoint(raw: unknown): MetricHistoryPoint | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  const ts = typeof obj.ts === "number" ? obj.ts : Number.NaN;
  const tempC = typeof obj.tempC === "number" ? obj.tempC : Number.NaN;
  const cpuPercent =
    typeof obj.cpuPercent === "number" ? obj.cpuPercent : Number.NaN;
  const memPercent =
    typeof obj.memPercent === "number" ? obj.memPercent : Number.NaN;
  const memUsedGB =
    typeof obj.memUsedGB === "number" ? obj.memUsedGB : Number.NaN;
  const memTotalGB =
    typeof obj.memTotalGB === "number" ? obj.memTotalGB : Number.NaN;

  if (
    !Number.isFinite(ts) ||
    ts <= 0 ||
    !Number.isFinite(tempC) ||
    !Number.isFinite(cpuPercent) ||
    !Number.isFinite(memPercent) ||
    !Number.isFinite(memUsedGB) ||
    !Number.isFinite(memTotalGB)
  ) {
    return null;
  }

  const fanRpm =
    obj.fanRpm === null || obj.fanRpm === undefined
      ? null
      : typeof obj.fanRpm === "number" && Number.isFinite(obj.fanRpm)
        ? Math.max(0, Math.round(obj.fanRpm))
        : null;

  const fanPwm =
    obj.fanPwm === null || obj.fanPwm === undefined
      ? null
      : typeof obj.fanPwm === "number" && Number.isFinite(obj.fanPwm)
        ? Math.min(100, Math.max(0, Math.round(obj.fanPwm)))
        : null;

  return {
    ts: Math.round(ts),
    tempC: roundTo(Math.min(150, Math.max(-20, tempC)), 1),
    fanRpm,
    fanPwm,
    cpuPercent: roundTo(Math.min(100, Math.max(0, cpuPercent)), 1),
    memPercent: roundTo(Math.min(100, Math.max(0, memPercent)), 1),
    memUsedGB: roundTo(Math.max(0, memUsedGB), 2),
    memTotalGB: roundTo(Math.max(0, memTotalGB), 2),
  };
}

export function pruneHistoryPoints(
  points: readonly MetricHistoryPoint[],
  nowMs: number = Date.now()
): MetricHistoryPoint[] {
  const cutoff = nowMs - RETENTION_MS;
  const maxFuture = nowMs + FUTURE_SKEW_TOLERANCE_MS;
  const filtered = points
    .filter((pt) => pt.ts >= cutoff && pt.ts <= maxFuture)
    .sort((a, b) => a.ts - b.ts);

  // Deduplicate identical timestamps (keep latest entry)
  const deduped: MetricHistoryPoint[] = [];
  for (const pt of filtered) {
    if (deduped.length > 0 && deduped[deduped.length - 1].ts === pt.ts) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }

  if (deduped.length > HISTORY_MAX_POINTS) {
    return deduped.slice(deduped.length - HISTORY_MAX_POINTS);
  }
  return deduped;
}

export async function readMetricsHistoryFile(
  filePath: string = DEFAULT_HISTORY_FILE_PATH,
  nowMs: number = Date.now()
): Promise<MetricHistoryPoint[]> {
  try {
    const stat = await fsp.stat(/*turbopackIgnore: true*/ filePath);
    if (stat.size > MAX_HISTORY_FILE_BYTES) {
      console.warn(
        `[metrics-history] History file exceeded ${MAX_HISTORY_FILE_BYTES} bytes; starting fresh.`
      );
      return [];
    }

    const raw = await fsp.readFile(/*turbopackIgnore: true*/ filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.points)) {
      return [];
    }

    const valid: MetricHistoryPoint[] = [];
    for (const entry of parsed.points) {
      const sanitized = sanitizePoint(entry);
      if (sanitized) valid.push(sanitized);
    }
    return pruneHistoryPoints(valid, nowMs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn(
        "[metrics-history] Failed to read persisted history; starting fresh.",
        error instanceof Error ? error.message : String(error)
      );
    }
    return [];
  }
}

export async function writeMetricsHistoryAtomically(
  points: readonly MetricHistoryPoint[],
  filePath: string = DEFAULT_HISTORY_FILE_PATH
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });

  const suffix = crypto.randomBytes(6).toString("hex");
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`
  );

  const payload: PersistedHistorySchema = {
    version: 1,
    updatedAt: new Date().toISOString(),
    points: [...points],
  };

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
      // Ignore temp cleanup errors
    }
    throw error;
  }
}

function flushHistorySyncOnShutdown(
  state: CollectorState,
  filePath: string = DEFAULT_HISTORY_FILE_PATH
): void {
  if (state.unsavedSamples <= 0 || state.points.length === 0) return;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const suffix = crypto.randomBytes(4).toString("hex");
    const tempPath = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`
    );
    const payload: PersistedHistorySchema = {
      version: 1,
      updatedAt: new Date().toISOString(),
      points: pruneHistoryPoints(state.points),
    };
    fs.writeFileSync(tempPath, JSON.stringify(payload), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tempPath, filePath);
    state.unsavedSamples = 0;
  } catch {
    // Best-effort flush during shutdown; ignore errors
  }
}

function enqueuePersist(
  state: CollectorState,
  filePath: string = DEFAULT_HISTORY_FILE_PATH
): Promise<void> {
  const snapshot = [...state.points];
  const next = state.writeQueue
    .catch(() => undefined)
    .then(async () => {
      await writeMetricsHistoryAtomically(snapshot, filePath);
      state.hasFlushedOnce = true;
    })
    .catch((error) => {
      console.warn(
        "[metrics-history] Failed to persist history file:",
        error instanceof Error ? error.message : String(error)
      );
    });
  state.writeQueue = next;
  return next;
}

export async function collectSingleMetricSample(
  state: CollectorState = getCollectorState(),
  filePath: string = DEFAULT_HISTORY_FILE_PATH
): Promise<MetricHistoryPoint | null> {
  if (state.samplingInFlight) return null;
  state.samplingInFlight = true;

  try {
    let cpuPercent: number;
    if (state.prevCpuTotals === null) {
      const first = readCpuTotals();
      await sleepMs(250);
      const second = readCpuTotals();
      state.prevCpuTotals = second;
      cpuPercent =
        computeCpuPercentFromDelta(first, second) ??
        computeFallbackCpuPercent(second);
    } else {
      const current = readCpuTotals();
      const deltaPct = computeCpuPercentFromDelta(state.prevCpuTotals, current);
      state.prevCpuTotals = current;
      cpuPercent = deltaPct ?? computeFallbackCpuPercent(current);
    }

    const [cpuTemp, fan] = await Promise.all([getCpuTemp(), getFanSpeed()]);

    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
    const gbDivisor = 1024 * 1024 * 1024;
    const memTotalGB = roundTo(totalMemBytes / gbDivisor, 2);
    const memUsedGB = roundTo(usedMemBytes / gbDivisor, 2);
    const memPercent =
      totalMemBytes > 0
        ? roundTo(
            Math.min(100, Math.max(0, (usedMemBytes / totalMemBytes) * 100)),
            1
          )
        : 0;

    const nowMs = Date.now();
    const point: MetricHistoryPoint = {
      ts: nowMs,
      tempC: roundTo(Number.isFinite(cpuTemp) ? cpuTemp : 0, 1),
      fanRpm: fan.available ? Math.max(0, Math.round(fan.rpm)) : null,
      fanPwm: fan.available
        ? Math.min(100, Math.max(0, Math.round(fan.pwmPercent)))
        : null,
      cpuPercent,
      memPercent,
      memUsedGB,
      memTotalGB,
    };

    state.points = pruneHistoryPoints([...state.points, point], nowMs);
    state.unsavedSamples += 1;

    if (
      state.unsavedSamples >= FLUSH_EVERY_N_SAMPLES ||
      !state.hasFlushedOnce
    ) {
      state.unsavedSamples = 0;
      void enqueuePersist(state, filePath);
    }

    return point;
  } catch (error) {
    console.warn(
      "[metrics-history] Failed to collect sample:",
      error instanceof Error ? error.message : String(error)
    );
    return null;
  } finally {
    state.samplingInFlight = false;
  }
}

export async function ensureMetricsHistoryCollectorStarted(): Promise<void> {
  const state = getCollectorState();
  if (state.initPromise) {
    return state.initPromise;
  }

  state.initPromise = (async () => {
    const loaded = await readMetricsHistoryFile(DEFAULT_HISTORY_FILE_PATH);
    if (loaded.length > 0) {
      state.points = pruneHistoryPoints([...loaded, ...state.points]);
      state.hasFlushedOnce = true;
    }

    const latestTs =
      state.points.length > 0 ? state.points[state.points.length - 1].ts : 0;
    const isStale = Date.now() - latestTs >= INITIAL_SAMPLE_STALE_MS;

    if (isStale) {
      await collectSingleMetricSample(state, DEFAULT_HISTORY_FILE_PATH);
    } else if (state.prevCpuTotals === null) {
      state.prevCpuTotals = readCpuTotals();
    }

    if (state.timer === null) {
      state.timer = setInterval(() => {
        void collectSingleMetricSample(state, DEFAULT_HISTORY_FILE_PATH);
      }, SAMPLE_INTERVAL_MS);
      state.timer.unref?.();
    }

    if (!state.shutdownHookRegistered) {
      state.shutdownHookRegistered = true;
      const onShutdown = () => {
        flushHistorySyncOnShutdown(state, DEFAULT_HISTORY_FILE_PATH);
      };
      process.once("SIGTERM", onShutdown);
      process.once("SIGINT", onShutdown);
      process.once("beforeExit", onShutdown);
    }
  })();

  return state.initPromise;
}

export async function getMetricsHistory(
  range: HistoryRangeKey = "24h"
): Promise<MetricsHistoryPayload> {
  await ensureMetricsHistoryCollectorStarted();
  const state = getCollectorState();
  const nowMs = Date.now();
  const pruned = pruneHistoryPoints(state.points, nowMs);
  state.points = pruned;

  const filtered =
    range === "24h" ? pruned : filterPointsByRange(pruned, range, nowMs);

  const fanAvailable = filtered.some(
    (pt) => pt.fanRpm !== null || pt.fanPwm !== null
  );
  const lastPoint =
    filtered.length > 0 ? filtered[filtered.length - 1] : null;

  return {
    retentionHours: HISTORY_RETENTION_HOURS,
    sampleIntervalSec: HISTORY_SAMPLE_INTERVAL_SEC,
    maxPoints: HISTORY_MAX_POINTS,
    collectorStartedAt: state.startedAt,
    lastSampleAt: lastPoint ? new Date(lastPoint.ts).toISOString() : null,
    sampleCount: filtered.length,
    fanAvailable,
    points: filtered,
  };
}
