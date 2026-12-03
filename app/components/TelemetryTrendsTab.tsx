"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  HISTORY_RANGES,
  HISTORY_RANGE_MS,
  HISTORY_SAMPLE_INTERVAL_SEC,
  computeSeriesSummary,
  downsampleIntoSegments,
  filterPointsByRange,
  formatCoverageSpan,
  type HistoryMetricKey,
  type HistoryRangeKey,
  type MetricHistoryPoint,
  type MetricsHistoryPayload,
} from "@/lib/metrics-history-shared";

export interface TelemetryTrendsTabProps {
  historyData: MetricsHistoryPayload | null;
  isPending: boolean;
  error: string | null;
  onRefresh: () => void;
  focusedMetric: HistoryMetricKey | null;
  onClearFocusedMetric?: () => void;
  onBackToTelemetry?: () => void;
}

const emptySubscribe = () => () => {};
function useIsMounted() {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
}

type ChartTone = "rose" | "cyan" | "sky" | "violet";

const CHART_TONES: Record<
  ChartTone,
  {
    stroke: string;
    fillTop: string;
    badge: string;
    ring: string;
    icon: string;
  }
> = {
  rose: {
    stroke: "#f43f5e",
    fillTop: "rgba(244, 63, 94, 0.22)",
    badge:
      "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30 dark:border-rose-500/20",
    ring: "ring-2 ring-rose-500/60 border-rose-500/60 dark:border-rose-500/60",
    icon: "text-rose-500",
  },
  cyan: {
    stroke: "#06b6d4",
    fillTop: "rgba(6, 182, 212, 0.22)",
    badge:
      "bg-cyan-500/15 dark:bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border-cyan-500/30 dark:border-cyan-500/20",
    ring: "ring-2 ring-cyan-500/60 border-cyan-500/60 dark:border-cyan-500/60",
    icon: "text-cyan-500",
  },
  sky: {
    stroke: "#0ea5e9",
    fillTop: "rgba(14, 165, 233, 0.22)",
    badge:
      "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20",
    ring: "ring-2 ring-sky-500/60 border-sky-500/60 dark:border-sky-500/60",
    icon: "text-sky-500",
  },
  violet: {
    stroke: "#8b5cf6",
    fillTop: "rgba(139, 92, 246, 0.22)",
    badge:
      "bg-violet-500/15 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-500/30 dark:border-violet-500/20",
    ring: "ring-2 ring-violet-500/60 border-violet-500/60 dark:border-violet-500/60",
    icon: "text-violet-500",
  },
};

const VIEW_W = 600;
const VIEW_H = 205;
const PAD_LEFT = 46;
const PAD_RIGHT = 14;
const PAD_TOP = 14;
const PAD_BOTTOM = 28;
const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM;
const MAX_CHART_POINTS = 240;
const GAP_THRESHOLD_MS = HISTORY_SAMPLE_INTERVAL_SEC * 3 * 1000;

function formatClock(ts: number, mounted: boolean): string {
  if (!mounted) return "--:--";
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

interface PlottedNode {
  point: MetricHistoryPoint;
  ts: number;
  value: number;
  x: number;
  y: number;
}

interface TrendChartCardProps {
  metricKey: HistoryMetricKey;
  title: string;
  subtitle: string;
  icon: ReactNode;
  tone: ChartTone;
  points: readonly MetricHistoryPoint[];
  windowStartMs: number;
  windowEndMs: number;
  valueSelector: (point: MetricHistoryPoint) => number | null;
  formatValue: (value: number) => string;
  formatAxisTick: (value: number) => string;
  formatInspectDetail: (point: MetricHistoryPoint, value: number) => string;
  fixedYMin?: number;
  fixedYMax?: number;
  autoMinCeiling?: number;
  autoMaxFloor?: number;
  referenceLine?: { value: number; label: string };
  unavailableMessage?: string;
  highlighted: boolean;
  mounted: boolean;
  cardRef: (node: HTMLDivElement | null) => void;
}

function TrendChartCard({
  title,
  subtitle,
  icon,
  tone,
  points,
  windowStartMs,
  windowEndMs,
  valueSelector,
  formatValue,
  formatAxisTick,
  formatInspectDetail,
  fixedYMin,
  fixedYMax,
  autoMinCeiling,
  autoMaxFloor,
  referenceLine,
  unavailableMessage,
  highlighted,
  mounted,
  cardRef,
}: TrendChartCardProps) {
  const gradientId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const styles = CHART_TONES[tone];

  const {
    summary,
    plotted,
    segments,
    yTicks,
    xTicks,
    domainMin,
    domainMax,
  } = useMemo(() => {
    const rawValues = points.map((p) => valueSelector(p));
    const computedSummary = computeSeriesSummary(rawValues);

    const validPoints = points.filter((p) => {
      const v = valueSelector(p);
      return v !== null && Number.isFinite(v);
    });

    const rawSegments = downsampleIntoSegments(
      validPoints,
      MAX_CHART_POINTS,
      GAP_THRESHOLD_MS
    );

    const minVal = computedSummary.min ?? 0;
    const maxVal = computedSummary.max ?? 100;

    let dMin =
      fixedYMin !== undefined
        ? fixedYMin
        : autoMinCeiling !== undefined
          ? Math.min(autoMinCeiling, Math.floor(minVal - 4))
          : Math.max(0, Math.floor(minVal - (maxVal - minVal) * 0.15));

    let dMax =
      fixedYMax !== undefined
        ? fixedYMax
        : autoMaxFloor !== undefined
          ? Math.max(autoMaxFloor, Math.ceil(maxVal + 4))
          : Math.ceil(maxVal + Math.max(4, (maxVal - minVal) * 0.15));

    if (dMax - dMin < 4) {
      dMin = Math.max(0, Math.floor(dMin - 2));
      dMax = Math.ceil(dMax + 2);
    }

    const spanTs = Math.max(1, windowEndMs - windowStartMs);
    const spanY = Math.max(1e-6, dMax - dMin);

    const nodes: PlottedNode[] = [];
    const segs: PlottedNode[][] = [];

    for (const rawSeg of rawSegments) {
      const segNodes: PlottedNode[] = [];
      for (const pt of rawSeg) {
        const val = valueSelector(pt);
        if (val === null || !Number.isFinite(val)) continue;
        const xRatio = Math.min(1, Math.max(0, (pt.ts - windowStartMs) / spanTs));
        const yRatio = Math.min(1, Math.max(0, (val - dMin) / spanY));
        const node: PlottedNode = {
          point: pt,
          ts: pt.ts,
          value: val,
          x: PAD_LEFT + xRatio * PLOT_W,
          y: PAD_TOP + PLOT_H - yRatio * PLOT_H,
        };
        segNodes.push(node);
        nodes.push(node);
      }
      if (segNodes.length > 0) {
        segs.push(segNodes);
      }
    }

    const yTickCount = 4;
    const computedYTicks: Array<{ value: number; y: number }> = [];
    for (let i = 0; i <= yTickCount; i += 1) {
      const frac = i / yTickCount;
      const value = dMin + (dMax - dMin) * frac;
      const y = PAD_TOP + PLOT_H - frac * PLOT_H;
      computedYTicks.push({ value, y });
    }

    const xTickCount = 4;
    const computedXTicks: Array<{ ts: number; x: number }> = [];
    for (let i = 0; i <= xTickCount; i += 1) {
      const frac = i / xTickCount;
      const ts = windowStartMs + spanTs * frac;
      const x = PAD_LEFT + frac * PLOT_W;
      computedXTicks.push({ ts, x });
    }

    return {
      summary: computedSummary,
      plotted: nodes,
      segments: segs,
      yTicks: computedYTicks,
      xTicks: computedXTicks,
      domainMin: dMin,
      domainMax: dMax,
    };
  }, [
    points,
    valueSelector,
    windowStartMs,
    windowEndMs,
    fixedYMin,
    fixedYMax,
    autoMinCeiling,
    autoMaxFloor,
  ]);

  const activeNode =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < plotted.length
      ? plotted[hoverIdx]
      : null;

  const updateHoverFromPointer = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (plotted.length === 0 || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;

    const svgX = ((e.clientX - rect.left) / rect.width) * VIEW_W;
    let nearestIdx = 0;
    let nearestDist = Math.abs(plotted[0].x - svgX);
    for (let i = 1; i < plotted.length; i += 1) {
      const d = Math.abs(plotted[i].x - svgX);
      if (d < nearestDist) {
        nearestDist = d;
        nearestIdx = i;
      }
    }
    setHoverIdx(nearestIdx);
  };

  const refLineY =
    referenceLine &&
    referenceLine.value > domainMin &&
    referenceLine.value < domainMax
      ? PAD_TOP +
        PLOT_H -
        ((referenceLine.value - domainMin) /
          Math.max(1e-6, domainMax - domainMin)) *
          PLOT_H
      : null;

  return (
    <div
      ref={cardRef}
      className={`rounded-2xl bg-white dark:bg-zinc-900/90 border shadow-xs p-4 sm:p-5 flex flex-col justify-between transition-all ${
        highlighted
          ? styles.ring
          : "border-slate-200/90 dark:border-zinc-800"
      }`}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-slate-100 dark:border-zinc-800/80">
        <div className="min-w-0">
          <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
            <span className={styles.icon}>{icon}</span>
            <span>{title}</span>
          </h3>
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            {subtitle}
          </p>
        </div>

        {/* Live or Inspected Readout Pill */}
        <div className="shrink-0 text-right">
          {activeNode ? (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono font-semibold border bg-slate-100 dark:bg-zinc-800 text-zinc-900 dark:text-white border-slate-300 dark:border-zinc-700">
              <span className="text-zinc-500 dark:text-zinc-400">
                {formatClock(activeNode.ts, mounted)}
              </span>
              <span>&bull;</span>
              <span>
                {formatInspectDetail(activeNode.point, activeNode.value)}
              </span>
            </div>
          ) : summary.current !== null ? (
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-mono font-semibold border ${styles.badge}`}
            >
              {formatValue(summary.current)}
            </span>
          ) : (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-mono font-medium bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border border-zinc-500/20">
              N/A
            </span>
          )}
        </div>
      </div>

      {/* SVG Plot Area */}
      <div className="mt-3">
        {unavailableMessage ? (
          <div className="h-44 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-dashed border-slate-200 dark:border-zinc-800 flex flex-col items-center justify-center px-4 text-center">
            <p className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
              {unavailableMessage}
            </p>
          </div>
        ) : plotted.length < 2 ? (
          <div className="h-44 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-dashed border-slate-200 dark:border-zinc-800 flex flex-col items-center justify-center px-4 text-center gap-1">
            <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              {plotted.length === 1
                ? `First sample recorded (${formatValue(plotted[0].value)})`
                : "Collecting 24-hour history…"}
            </p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Samples are captured automatically every 60 seconds.
            </p>
          </div>
        ) : (
          <svg
            ref={svgRef}
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            className="w-full h-44 sm:h-48 select-none touch-none block"
            role="img"
            aria-label={`${title} trend chart`}
            onPointerMove={updateHoverFromPointer}
            onPointerDown={updateHoverFromPointer}
            onPointerLeave={() => setHoverIdx(null)}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={styles.fillTop} />
                <stop offset="100%" stopColor="rgba(0, 0, 0, 0)" />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines + Y-axis labels */}
            {yTicks.map((tick, idx) => (
              <g key={`ytick-${idx}`}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_W - PAD_RIGHT}
                  y1={tick.y}
                  y2={tick.y}
                  className="stroke-slate-200 dark:stroke-zinc-800"
                  strokeWidth="1"
                  strokeDasharray={idx === 0 ? undefined : "3 3"}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  className="fill-zinc-500 dark:fill-zinc-400 text-[10px] font-mono"
                >
                  {formatAxisTick(tick.value)}
                </text>
              </g>
            ))}

            {/* Optional threshold reference line */}
            {refLineY !== null && referenceLine && (
              <g>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_W - PAD_RIGHT}
                  y1={refLineY}
                  y2={refLineY}
                  stroke="#f59e0b"
                  strokeOpacity="0.55"
                  strokeWidth="1"
                  strokeDasharray="4 4"
                />
                <text
                  x={VIEW_W - PAD_RIGHT - 2}
                  y={refLineY - 4}
                  textAnchor="end"
                  className="fill-amber-600 dark:fill-amber-400 text-[9px] font-mono"
                >
                  {referenceLine.label}
                </text>
              </g>
            )}

            {/* Area & Stroke per continuous segment (breaks honestly across offline gaps) */}
            {segments.map((seg, idx) => {
              if (seg.length === 1) {
                return (
                  <circle
                    key={`solo-${idx}`}
                    cx={seg[0].x}
                    cy={seg[0].y}
                    r="2.5"
                    fill={styles.stroke}
                  />
                );
              }
              const linePath = seg
                .map(
                  (pt, i) =>
                    `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`
                )
                .join(" ");
              const baseY = PAD_TOP + PLOT_H;
              const areaPath = `${linePath} L${seg[seg.length - 1].x.toFixed(1)},${baseY} L${seg[0].x.toFixed(1)},${baseY} Z`;

              return (
                <g key={`seg-${idx}`}>
                  <path d={areaPath} fill={`url(#${gradientId})`} />
                  <path
                    d={linePath}
                    fill="none"
                    stroke={styles.stroke}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}

            {/* X-axis wall-clock time labels */}
            {xTicks.map((tick, idx) => (
              <text
                key={`xtick-${idx}`}
                x={tick.x}
                y={VIEW_H - 6}
                textAnchor={
                  idx === 0
                    ? "start"
                    : idx === xTicks.length - 1
                      ? "end"
                      : "middle"
                }
                className="fill-zinc-500 dark:fill-zinc-400 text-[10px] font-mono"
              >
                {formatClock(tick.ts, mounted)}
              </text>
            ))}

            {/* Hover / Touch scrub crosshair */}
            {activeNode && (
              <g>
                <line
                  x1={activeNode.x}
                  x2={activeNode.x}
                  y1={PAD_TOP}
                  y2={PAD_TOP + PLOT_H}
                  className="stroke-zinc-400 dark:stroke-zinc-500"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                <circle
                  cx={activeNode.x}
                  cy={activeNode.y}
                  r="6"
                  fill={styles.stroke}
                  fillOpacity="0.2"
                />
                <circle
                  cx={activeNode.x}
                  cy={activeNode.y}
                  r="3.2"
                  fill={styles.stroke}
                  className="stroke-white dark:stroke-zinc-900"
                  strokeWidth="1.5"
                />
              </g>
            )}
          </svg>
        )}
      </div>

      {/* Min / Avg / Max Footer Strip */}
      <div className="mt-3 pt-3 border-t border-slate-100 dark:border-zinc-800/80 grid grid-cols-3 gap-2">
        <div className="rounded-xl px-2.5 py-1.5 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800/70">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            Min
          </p>
          <p className="text-xs font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-0.5 truncate">
            {summary.min !== null ? formatValue(summary.min) : "—"}
          </p>
        </div>
        <div className="rounded-xl px-2.5 py-1.5 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800/70">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            Avg
          </p>
          <p className="text-xs font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-0.5 truncate">
            {summary.avg !== null ? formatValue(summary.avg) : "—"}
          </p>
        </div>
        <div className="rounded-xl px-2.5 py-1.5 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800/70">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            Max
          </p>
          <p className="text-xs font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-0.5 truncate">
            {summary.max !== null ? formatValue(summary.max) : "—"}
          </p>
        </div>
      </div>
    </div>
  );
}

export function TelemetryTrendsTab({
  historyData,
  isPending,
  error,
  onRefresh,
  focusedMetric,
  onClearFocusedMetric,
  onBackToTelemetry,
}: TelemetryTrendsTabProps) {
  const [selectedRange, setSelectedRange] = useState<HistoryRangeKey>("24h");
  const mounted = useIsMounted();
  const cardRefs = useRef<Record<HistoryMetricKey, HTMLDivElement | null>>({
    "soc-temp": null,
    "cooler-fan": null,
    "cpu-usage": null,
    "memory-usage": null,
  });

  useEffect(() => {
    if (!focusedMetric) return;
    const targetNode = cardRefs.current[focusedMetric];
    if (targetNode) {
      targetNode.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    const timer = setTimeout(() => {
      onClearFocusedMetric?.();
    }, 2200);
    return () => clearTimeout(timer);
  }, [focusedMetric, onClearFocusedMetric]);

  const { filteredPoints, windowStartMs, windowEndMs, hasFanRpm, coverageLabel } =
    useMemo(() => {
      const allPoints = historyData?.points ?? [];
      if (allPoints.length === 0) {
        return {
          filteredPoints: [] as MetricHistoryPoint[],
          windowStartMs: 0,
          windowEndMs: 0,
          hasFanRpm: false,
          coverageLabel: "Warming up",
        };
      }

      const anchorEnd = allPoints[allPoints.length - 1].ts;
      const sliced = filterPointsByRange(allPoints, selectedRange, anchorEnd);
      const effectivePoints = sliced.length > 0 ? sliced : allPoints.slice(-1);

      const rangeDuration = HISTORY_RANGE_MS[selectedRange];
      const firstCapturedTs = effectivePoints[0].ts;
      const spanCaptured = anchorEnd - firstCapturedTs;
      // When less than half of the requested range is captured yet, fit the X-axis cleanly to captured span
      const startMs =
        spanCaptured < rangeDuration * 0.35
          ? firstCapturedTs
          : anchorEnd - rangeDuration;

      const rpmPresent = effectivePoints.some(
        (pt) => pt.fanRpm !== null && pt.fanRpm > 0
      );

      return {
        filteredPoints: effectivePoints,
        windowStartMs: startMs,
        windowEndMs: anchorEnd,
        hasFanRpm: rpmPresent,
        coverageLabel: formatCoverageSpan(allPoints),
      };
    }, [historyData, selectedRange]);

  const fanHasAnyData =
    historyData?.fanAvailable ||
    filteredPoints.some((pt) => pt.fanRpm !== null || pt.fanPwm !== null);

  return (
    <div className="space-y-4 md:space-y-5">
      {/* Header & Range Controls Card */}
      <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                24-Hour Load &amp; Thermal Trends
              </h2>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/25">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                {coverageLabel}
              </span>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Automatic 1-minute server-side sampling persisted across restarts.
              Hover or drag across any chart to inspect exact timestamps.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Time Range Switcher */}
            <div
              role="group"
              aria-label="Chart time range"
              className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/80 dark:bg-zinc-950 border border-slate-300/80 dark:border-zinc-800"
            >
              {HISTORY_RANGES.map((range) => {
                const isSelected = selectedRange === range;
                return (
                  <button
                    key={range}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedRange(range)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold transition-all cursor-pointer active:scale-95 ${
                      isSelected
                        ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                        : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                    }`}
                  >
                    {range}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onRefresh}
              disabled={isPending}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
            >
              <svg
                className={`w-3.5 h-3.5 ${isPending ? "animate-spin" : ""}`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Metadata Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-zinc-800/80 text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              Window:{" "}
              <strong className="text-zinc-800 dark:text-zinc-200">
                Last {selectedRange}
              </strong>
            </span>
            <span>&bull;</span>
            <span>
              Points:{" "}
              <strong className="text-zinc-800 dark:text-zinc-200">
                {filteredPoints.length}
              </strong>{" "}
              / {historyData?.maxPoints ?? 1440}
            </span>
            {historyData?.lastSampleAt && (
              <>
                <span>&bull;</span>
                <span>
                  Last sample:{" "}
                  <strong className="text-zinc-800 dark:text-zinc-200">
                    {formatClock(Date.parse(historyData.lastSampleAt), mounted)}
                  </strong>
                </span>
              </>
            )}
          </div>

          {onBackToTelemetry && (
            <button
              type="button"
              onClick={onBackToTelemetry}
              className="text-xs font-sans font-semibold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer"
            >
              ← Live Telemetry
            </button>
          )}
        </div>
      </div>

      {/* Error Alert */}
      {error && (
        <div className="rounded-2xl bg-rose-500/10 border border-rose-500/30 p-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
            Unable to load 24-hour telemetry history: {error}
          </p>
          <button
            type="button"
            onClick={onRefresh}
            className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white transition-colors cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Initial Loading Skeleton */}
      {!historyData && isPending ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-5 animate-pulse">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={`trend-skel-${i}`}
              className="h-72 rounded-2xl bg-zinc-200/80 dark:bg-zinc-900"
            />
          ))}
        </div>
      ) : (
        /* 2x2 Interactive Trend Charts */
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-5">
          {/* 1. SoC Temperature */}
          <TrendChartCard
            metricKey="soc-temp"
            title="SoC Temperature"
            subtitle="Raspberry Pi thermal profile (°C)"
            tone="rose"
            icon={
              <svg
                className="w-4 h-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z" />
              </svg>
            }
            points={filteredPoints}
            windowStartMs={windowStartMs}
            windowEndMs={windowEndMs}
            valueSelector={(p) => p.tempC}
            formatValue={(v) => `${v.toFixed(1)} °C`}
            formatAxisTick={(v) => `${Math.round(v)}°`}
            formatInspectDetail={(_pt, v) => `${v.toFixed(1)} °C`}
            autoMinCeiling={35}
            autoMaxFloor={75}
            referenceLine={{ value: 75, label: "75°C warm" }}
            highlighted={focusedMetric === "soc-temp"}
            mounted={mounted}
            cardRef={(el) => {
              cardRefs.current["soc-temp"] = el;
            }}
          />

          {/* 2. Cooler Fan */}
          <TrendChartCard
            metricKey="cooler-fan"
            title="Cooler Fan"
            subtitle={
              hasFanRpm
                ? "Active cooler speed (RPM & PWM %)"
                : "Active cooler duty cycle (PWM %)"
            }
            tone="cyan"
            icon={
              <svg
                className="w-4 h-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 12c0-3 2.5-5.5 5.5-5.5S22 8.5 22 11c0 2-1.5 3-3 3h-7" />
                <path d="M12 12c3 0 5.5 2.5 5.5 5.5S15.5 22 13 22c-2 0-3-1.5-3-3v-7" />
                <path d="M12 12c0 3-2.5 5.5-5.5 5.5S2 15.5 2 13c0-2 1.5-3 3-3h7" />
                <path d="M12 12c-3 0-5.5-2.5-5.5-5.5S8.5 2 11 2c2 0 3 1.5 3 3v7" />
                <circle cx="12" cy="12" r="1.5" />
              </svg>
            }
            points={filteredPoints}
            windowStartMs={windowStartMs}
            windowEndMs={windowEndMs}
            valueSelector={(p) => (hasFanRpm ? p.fanRpm : p.fanPwm)}
            formatValue={(v) =>
              hasFanRpm
                ? `${Math.round(v).toLocaleString("en-US")} RPM`
                : `${Math.round(v)}% PWM`
            }
            formatAxisTick={(v) =>
              hasFanRpm
                ? v >= 1000
                  ? `${(v / 1000).toFixed(1)}k`
                  : `${Math.round(v)}`
                : `${Math.round(v)}%`
            }
            formatInspectDetail={(pt) => {
              if (pt.fanRpm !== null && pt.fanPwm !== null) {
                return `${pt.fanRpm.toLocaleString("en-US")} RPM · ${pt.fanPwm}%`;
              }
              if (pt.fanRpm !== null) {
                return `${pt.fanRpm.toLocaleString("en-US")} RPM`;
              }
              return pt.fanPwm !== null ? `${pt.fanPwm}% PWM` : "N/A";
            }}
            fixedYMin={0}
            fixedYMax={hasFanRpm ? undefined : 100}
            autoMaxFloor={hasFanRpm ? 4000 : undefined}
            unavailableMessage={
              !fanHasAnyData && filteredPoints.length > 0
                ? "Cooler fan telemetry is not detected on this Raspberry Pi."
                : undefined
            }
            highlighted={focusedMetric === "cooler-fan"}
            mounted={mounted}
            cardRef={(el) => {
              cardRefs.current["cooler-fan"] = el;
            }}
          />

          {/* 3. CPU Usage */}
          <TrendChartCard
            metricKey="cpu-usage"
            title="CPU Usage"
            subtitle="Interval processor utilization across all cores (%)"
            tone="sky"
            icon={
              <svg
                className="w-4 h-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="4" y="4" width="16" height="16" rx="2" />
                <rect x="9" y="9" width="6" height="6" />
                <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
              </svg>
            }
            points={filteredPoints}
            windowStartMs={windowStartMs}
            windowEndMs={windowEndMs}
            valueSelector={(p) => p.cpuPercent}
            formatValue={(v) => `${v.toFixed(1)}%`}
            formatAxisTick={(v) => `${Math.round(v)}%`}
            formatInspectDetail={(_pt, v) => `${v.toFixed(1)}%`}
            fixedYMin={0}
            fixedYMax={100}
            highlighted={focusedMetric === "cpu-usage"}
            mounted={mounted}
            cardRef={(el) => {
              cardRefs.current["cpu-usage"] = el;
            }}
          />

          {/* 4. Memory Usage */}
          <TrendChartCard
            metricKey="memory-usage"
            title="Memory Usage"
            subtitle="System RAM utilization (% & GB)"
            tone="violet"
            icon={
              <svg
                className="w-4 h-4 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2" y="6" width="20" height="12" rx="2" />
                <path d="M6 10v4M10 10v4M14 10v4M18 10v4" />
              </svg>
            }
            points={filteredPoints}
            windowStartMs={windowStartMs}
            windowEndMs={windowEndMs}
            valueSelector={(p) => p.memPercent}
            formatValue={(v) => `${v.toFixed(1)}%`}
            formatAxisTick={(v) => `${Math.round(v)}%`}
            formatInspectDetail={(pt) =>
              `${pt.memPercent.toFixed(1)}% · ${pt.memUsedGB.toFixed(2)} GB`
            }
            fixedYMin={0}
            fixedYMax={100}
            highlighted={focusedMetric === "memory-usage"}
            mounted={mounted}
            cardRef={(el) => {
              cardRefs.current["memory-usage"] = el;
            }}
          />
        </div>
      )}
    </div>
  );
}
