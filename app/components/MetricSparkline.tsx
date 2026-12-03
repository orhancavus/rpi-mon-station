"use client";

import { useId, useMemo } from "react";
import {
  HISTORY_SAMPLE_INTERVAL_SEC,
  computeSeriesSummary,
  downsampleIntoSegments,
  type HistoryMetricKey,
  type MetricHistoryPoint,
} from "@/lib/metrics-history-shared";

export type SparklineTone = "rose" | "cyan" | "sky" | "violet";

export interface MetricSparklineProps {
  metricKey: HistoryMetricKey;
  label: string;
  points: readonly MetricHistoryPoint[];
  valueSelector: (point: MetricHistoryPoint) => number | null;
  formatValue: (value: number) => string;
  tone: SparklineTone;
  yMin?: number;
  yMax?: number;
  onOpenTrends: (metricKey: HistoryMetricKey) => void;
}

const TONE_STYLES: Record<
  SparklineTone,
  {
    stroke: string;
    fillFrom: string;
    dot: string;
    hoverBorder: string;
    badgeText: string;
  }
> = {
  rose: {
    stroke: "#f43f5e",
    fillFrom: "rgba(244, 63, 94, 0.24)",
    dot: "#f43f5e",
    hoverBorder: "hover:border-rose-500/40 dark:hover:border-rose-500/40",
    badgeText: "text-rose-600 dark:text-rose-400",
  },
  cyan: {
    stroke: "#06b6d4",
    fillFrom: "rgba(6, 182, 212, 0.24)",
    dot: "#06b6d4",
    hoverBorder: "hover:border-cyan-500/40 dark:hover:border-cyan-500/40",
    badgeText: "text-cyan-600 dark:text-cyan-400",
  },
  sky: {
    stroke: "#0ea5e9",
    fillFrom: "rgba(14, 165, 233, 0.24)",
    dot: "#0ea5e9",
    hoverBorder: "hover:border-sky-500/40 dark:hover:border-sky-500/40",
    badgeText: "text-sky-600 dark:text-sky-400",
  },
  violet: {
    stroke: "#8b5cf6",
    fillFrom: "rgba(139, 92, 246, 0.24)",
    dot: "#8b5cf6",
    hoverBorder: "hover:border-violet-500/40 dark:hover:border-violet-500/40",
    badgeText: "text-violet-600 dark:text-violet-400",
  },
};

const SVG_WIDTH = 220;
const SVG_HEIGHT = 40;
const PAD_Y = 4;
const MAX_SPARKLINE_POINTS = 72;
const GAP_THRESHOLD_MS = HISTORY_SAMPLE_INTERVAL_SEC * 3 * 1000;

interface PlottedPoint {
  ts: number;
  value: number;
  x: number;
  y: number;
}

export function MetricSparkline({
  metricKey,
  label,
  points,
  valueSelector,
  formatValue,
  tone,
  yMin,
  yMax,
  onOpenTrends,
}: MetricSparklineProps) {
  const gradientId = useId();
  const styles = TONE_STYLES[tone];

  const { summary, segments, latestPoint, hasSeries } = useMemo(() => {
    const rawValues = points.map((p) => valueSelector(p));
    const computedSummary = computeSeriesSummary(rawValues);

    const validSource = points.filter((p) => {
      const v = valueSelector(p);
      return v !== null && Number.isFinite(v);
    });

    if (validSource.length < 2) {
      return {
        summary: computedSummary,
        segments: [] as PlottedPoint[][],
        latestPoint: null as PlottedPoint | null,
        hasSeries: false,
      };
    }

    const rawSegments = downsampleIntoSegments(
      validSource,
      MAX_SPARKLINE_POINTS,
      GAP_THRESHOLD_MS
    );

    const firstTs = validSource[0].ts;
    const lastTs = validSource[validSource.length - 1].ts;
    const spanTs = Math.max(1, lastTs - firstTs);

    const minData = computedSummary.min ?? 0;
    const maxData = computedSummary.max ?? 100;
    let domainMin = yMin !== undefined ? yMin : minData;
    let domainMax = yMax !== undefined ? yMax : maxData;

    if (domainMax - domainMin < 1) {
      const center = (domainMax + domainMin) / 2;
      domainMin = Math.max(0, center - 2);
      domainMax = center + 2;
    } else if (yMin === undefined && yMax === undefined) {
      const pad = (domainMax - domainMin) * 0.12;
      domainMin = Math.max(0, domainMin - pad);
      domainMax = domainMax + pad;
    }

    const domainSpan = Math.max(1e-6, domainMax - domainMin);
    const innerH = SVG_HEIGHT - PAD_Y * 2;

    const segs: PlottedPoint[][] = [];
    let totalPlotted = 0;
    let last: PlottedPoint | null = null;

    for (const rawSeg of rawSegments) {
      const plottedSeg: PlottedPoint[] = [];
      for (const pt of rawSeg) {
        const val = valueSelector(pt);
        if (val === null || !Number.isFinite(val)) continue;
        const x = ((pt.ts - firstTs) / spanTs) * SVG_WIDTH;
        const clampedVal = Math.min(domainMax, Math.max(domainMin, val));
        const y =
          PAD_Y + innerH - ((clampedVal - domainMin) / domainSpan) * innerH;
        const node = { ts: pt.ts, value: val, x, y };
        plottedSeg.push(node);
        last = node;
        totalPlotted += 1;
      }
      if (plottedSeg.length > 0) {
        segs.push(plottedSeg);
      }
    }

    return {
      summary: computedSummary,
      segments: segs,
      latestPoint: last,
      hasSeries: totalPlotted >= 2,
    };
  }, [points, valueSelector, yMin, yMax]);

  return (
    <button
      type="button"
      onClick={() => onOpenTrends(metricKey)}
      aria-label={`Open 24-hour ${label} trend chart`}
      title={`View 24-hour ${label} trend chart`}
      className={`group mt-4 w-full text-left rounded-xl px-2.5 py-2 bg-slate-50/90 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 ${styles.hoverBorder} transition-all active:scale-[0.99] cursor-pointer`}
    >
      <div className="flex items-center justify-between gap-1.5 mb-1.5 min-w-0">
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 whitespace-nowrap shrink-0">
          <span>24h</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[10px] font-mono text-zinc-600 dark:text-zinc-400 whitespace-nowrap truncate">
          {summary.min !== null && summary.max !== null ? (
            <span className="truncate">
              {formatValue(summary.min)} – {formatValue(summary.max)}
            </span>
          ) : (
            <span>Warming up</span>
          )}
          <svg
            className={`w-3 h-3 shrink-0 ${styles.badgeText} transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="7" y1="17" x2="17" y2="7" />
            <polyline points="7 7 17 7 17 17" />
          </svg>
        </span>
      </div>

      {hasSeries ? (
        <svg
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          className="w-full h-9 overflow-visible block"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={styles.fillFrom} />
              <stop offset="100%" stopColor="rgba(0, 0, 0, 0)" />
            </linearGradient>
          </defs>

          {segments.map((seg, idx) => {
            if (seg.length < 2) return null;
            const linePath = seg
              .map(
                (pt, i) =>
                  `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`
              )
              .join(" ");
            const first = seg[0];
            const last = seg[seg.length - 1];
            const areaPath = `${linePath} L${last.x.toFixed(1)},${SVG_HEIGHT} L${first.x.toFixed(1)},${SVG_HEIGHT} Z`;

            return (
              <g key={`seg-${idx}`}>
                <path d={areaPath} fill={`url(#${gradientId})`} />
                <path
                  d={linePath}
                  fill="none"
                  stroke={styles.stroke}
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}

          {latestPoint && (
            <circle
              cx={latestPoint.x}
              cy={latestPoint.y}
              r="2.5"
              fill={styles.dot}
            />
          )}
        </svg>
      ) : (
        <div className="h-9 flex items-center justify-center rounded-lg border border-dashed border-slate-200 dark:border-zinc-800 text-[10px] font-mono text-zinc-500 dark:text-zinc-500">
          {points.length === 1
            ? "1 sample collected · building 24h curve"
            : "Collecting 24h history…"}
        </div>
      )}
    </button>
  );
}
