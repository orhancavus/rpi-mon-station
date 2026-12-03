export type HistoryMetricKey =
  | "soc-temp"
  | "cooler-fan"
  | "cpu-usage"
  | "memory-usage";

export type HistoryRangeKey = "1h" | "6h" | "12h" | "24h";

export const HISTORY_RANGES: readonly HistoryRangeKey[] = [
  "1h",
  "6h",
  "12h",
  "24h",
] as const;

export const HISTORY_RETENTION_HOURS = 24 as const;
export const HISTORY_SAMPLE_INTERVAL_SEC = 60 as const;
export const HISTORY_MAX_POINTS =
  (HISTORY_RETENTION_HOURS * 3600) / HISTORY_SAMPLE_INTERVAL_SEC; // 1,440

export const HISTORY_RANGE_MS: Record<HistoryRangeKey, number> = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "12h": 12 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

export interface MetricHistoryPoint {
  ts: number; // Unix timestamp in milliseconds
  tempC: number; // SoC temperature in °C (1 decimal)
  fanRpm: number | null; // Cooler fan RPM (null when unavailable)
  fanPwm: number | null; // Cooler fan PWM % 0..100 (null when unavailable)
  cpuPercent: number; // Interval CPU load % 0..100 (1 decimal)
  memPercent: number; // Used RAM % 0..100 (1 decimal)
  memUsedGB: number; // Used RAM in GB (2 decimals)
  memTotalGB: number; // Total RAM in GB (2 decimals)
}

export interface MetricSeriesSummary {
  current: number | null;
  min: number | null;
  avg: number | null;
  max: number | null;
}

export interface MetricsHistoryPayload {
  retentionHours: typeof HISTORY_RETENTION_HOURS;
  sampleIntervalSec: typeof HISTORY_SAMPLE_INTERVAL_SEC;
  maxPoints: typeof HISTORY_MAX_POINTS;
  collectorStartedAt: string;
  lastSampleAt: string | null;
  sampleCount: number;
  fanAvailable: boolean;
  points: MetricHistoryPoint[];
}

export function isValidHistoryRange(
  value: string | null | undefined
): value is HistoryRangeKey {
  return (
    value === "1h" || value === "6h" || value === "12h" || value === "24h"
  );
}

export function filterPointsByRange(
  points: readonly MetricHistoryPoint[],
  range: HistoryRangeKey,
  nowMs: number = Date.now()
): MetricHistoryPoint[] {
  if (points.length === 0) return [];
  const cutoff = nowMs - HISTORY_RANGE_MS[range];
  return points.filter((pt) => pt.ts >= cutoff);
}

export function computeSeriesSummary(
  values: readonly (number | null)[]
): MetricSeriesSummary {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  let current: number | null = null;

  for (const val of values) {
    if (val === null || !Number.isFinite(val)) continue;
    if (val < min) min = val;
    if (val > max) max = val;
    sum += val;
    count += 1;
    current = val;
  }

  if (count === 0) {
    return { current: null, min: null, avg: null, max: null };
  }

  return {
    current,
    min,
    avg: sum / count,
    max,
  };
}

/**
 * Splits a chronologically sorted series into continuous segments whenever the
 * gap between adjacent points exceeds maxGapMs (e.g. Raspberry Pi powered off).
 */
export function splitIntoContinuousSegments<T extends { ts: number }>(
  points: readonly T[],
  maxGapMs: number = HISTORY_SAMPLE_INTERVAL_SEC * 3 * 1000
): T[][] {
  if (points.length === 0) return [];
  const segments: T[][] = [];
  let current: T[] = [points[0]];

  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (curr.ts - prev.ts > maxGapMs) {
      segments.push(current);
      current = [curr];
    } else {
      current.push(curr);
    }
  }

  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

/**
 * Downsamples a continuous segment to at most maxCount points while keeping
 * both endpoints intact and preserving temporal order.
 */
function downsampleSegment(
  segment: readonly MetricHistoryPoint[],
  maxCount: number
): MetricHistoryPoint[] {
  if (segment.length <= maxCount || maxCount < 3) {
    return [...segment];
  }

  const result: MetricHistoryPoint[] = [segment[0]];
  const innerTarget = maxCount - 2;
  const innerSourceLen = segment.length - 2;
  const bucketSize = innerSourceLen / innerTarget;

  for (let i = 0; i < innerTarget; i += 1) {
    const startIdx = 1 + Math.floor(i * bucketSize);
    const endIdx = Math.min(
      segment.length - 1,
      Math.max(startIdx + 1, 1 + Math.floor((i + 1) * bucketSize))
    );
    const slice = segment.slice(startIdx, endIdx);
    if (slice.length === 0) continue;

    const mid = slice[Math.floor(slice.length / 2)];
    let tempSum = 0;
    let cpuSum = 0;
    let memPctSum = 0;
    let memUsedSum = 0;
    let memTotalSum = 0;
    let fanRpmSum = 0;
    let fanRpmCount = 0;
    let fanPwmSum = 0;
    let fanPwmCount = 0;

    for (const p of slice) {
      tempSum += p.tempC;
      cpuSum += p.cpuPercent;
      memPctSum += p.memPercent;
      memUsedSum += p.memUsedGB;
      memTotalSum += p.memTotalGB;
      if (p.fanRpm !== null) {
        fanRpmSum += p.fanRpm;
        fanRpmCount += 1;
      }
      if (p.fanPwm !== null) {
        fanPwmSum += p.fanPwm;
        fanPwmCount += 1;
      }
    }

    const n = slice.length;
    result.push({
      ts: mid.ts,
      tempC: Math.round((tempSum / n) * 10) / 10,
      fanRpm: fanRpmCount > 0 ? Math.round(fanRpmSum / fanRpmCount) : null,
      fanPwm: fanPwmCount > 0 ? Math.round(fanPwmSum / fanPwmCount) : null,
      cpuPercent: Math.round((cpuSum / n) * 10) / 10,
      memPercent: Math.round((memPctSum / n) * 10) / 10,
      memUsedGB: Math.round((memUsedSum / n) * 100) / 100,
      memTotalGB: Math.round((memTotalSum / n) * 100) / 100,
    });
  }

  result.push(segment[segment.length - 1]);
  return result;
}

/**
 * Splits raw points into continuous segments using maxGapMs (before
 * downsampling, so real offline gaps are detected accurately) and downsamples
 * each segment proportionally so the total plotted point count stays <= maxCount.
 */
export function downsampleIntoSegments(
  points: readonly MetricHistoryPoint[],
  maxCount: number,
  maxGapMs: number = HISTORY_SAMPLE_INTERVAL_SEC * 3 * 1000
): MetricHistoryPoint[][] {
  if (points.length === 0) return [];
  const segments = splitIntoContinuousSegments(points, maxGapMs);
  if (points.length <= maxCount || maxCount < 3) {
    return segments;
  }

  const totalLen = points.length;
  return segments.map((seg) => {
    if (seg.length <= 2) return [...seg];
    const share = Math.max(
      3,
      Math.round((seg.length / totalLen) * maxCount)
    );
    return downsampleSegment(seg, share);
  });
}

/**
 * Downsamples points while preserving offline gaps by downsampling each
 * contiguous segment proportionally.
 */
export function downsamplePoints(
  points: readonly MetricHistoryPoint[],
  maxCount: number,
  maxGapMs: number = HISTORY_SAMPLE_INTERVAL_SEC * 3 * 1000
): MetricHistoryPoint[] {
  return downsampleIntoSegments(points, maxCount, maxGapMs).flat();
}

export function formatCoverageSpan(
  points: readonly MetricHistoryPoint[]
): string {
  if (points.length === 0) return "Warming up";
  if (points.length === 1) return "< 1m captured";

  const spanMs = Math.max(0, points[points.length - 1].ts - points[0].ts);
  const totalMinutes = Math.max(1, Math.round(spanMs / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes}m captured`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours >= 24) {
    return "24h captured";
  }
  return mins > 0 ? `${hours}h ${mins}m captured` : `${hours}h captured`;
}
