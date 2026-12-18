"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatIncidentDuration,
  getAppRootCauseLabel,
  getLayerLabel,
  type AccessibilityHourlyRollup,
  type AccessibilityPayload,
  type AccessibilitySample,
  type AppRootCause,
  type ConnectivityStatus,
  type EndpointProbeSnapshot,
} from "@/lib/accessibility-shared";

interface AccessibilityTabProps {
  isAdmin: boolean;
  refreshSignal: number;
  autoRefreshMs: number;
  onSummaryChange?: (summary: {
    healthy: number;
    total: number;
    degraded: number;
    unreachable: number;
    overallStatus: ConnectivityStatus;
  }) => void;
  onUnauthorized: () => void;
}

type TimelineRange = "24h" | "7d";

interface TimelineSlot {
  key: string;
  label: string;
  status: ConnectivityStatus;
  detail: string;
}

function getStatusBadgeClasses(status: ConnectivityStatus | "disabled"): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/35 dark:border-emerald-500/25";
    case "degraded":
      return "bg-amber-500/15 dark:bg-amber-500/10 text-amber-800 dark:text-amber-400 border-amber-500/35 dark:border-amber-500/25";
    case "unreachable":
      return "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/25";
    case "disabled":
    case "unknown":
      return "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-700 dark:text-zinc-400 border-zinc-400/35 dark:border-zinc-700";
  }
}

function getStatusDotClasses(status: ConnectivityStatus | "disabled"): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-500";
    case "degraded":
      return "bg-amber-500";
    case "unreachable":
      return "bg-rose-500";
    case "disabled":
    case "unknown":
      return "bg-zinc-400 dark:bg-zinc-600";
  }
}

function getStatusLabel(status: ConnectivityStatus | "disabled"): string {
  switch (status) {
    case "healthy":
      return "Healthy";
    case "degraded":
      return "Degraded";
    case "unreachable":
      return "Unreachable";
    case "disabled":
      return "Disabled";
    case "unknown":
      return "Unknown";
  }
}

function getRootCauseBadgeClasses(rootCause: AppRootCause): string {
  switch (rootCause) {
    case "healthy":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30";
    case "degraded":
      return "bg-amber-500/15 text-amber-800 dark:text-amber-400 border-amber-500/30";
    case "tunnel_or_external_down":
      return "bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40";
    case "app_down":
    case "network_down":
      return "bg-rose-500/15 text-rose-700 dark:text-rose-400 border-rose-500/30";
    case "disabled":
      return "bg-zinc-500/15 text-zinc-600 dark:text-zinc-400 border-zinc-400/30";
  }
}

function isSafeDisplayHref(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatShortTime(isoOrTs: string | number): string {
  const date = typeof isoOrTs === "number" ? new Date(isoOrTs) : new Date(isoOrTs);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatShortDateTime(isoOrTs: string | number): string {
  const date = typeof isoOrTs === "number" ? new Date(isoOrTs) : new Date(isoOrTs);
  if (Number.isNaN(date.getTime())) return "--";
  return date.toLocaleString([], {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function build24hSlots(samples: readonly AccessibilitySample[]): TimelineSlot[] {
  if (samples.length === 0) return [];
  const nowMs = Date.now();
  const slotCount = 48; // 30-minute buckets over 24h
  const bucketMs = 30 * 60 * 1000;
  const endMs = Math.ceil(nowMs / bucketMs) * bucketMs;
  const startMs = endMs - slotCount * bucketMs;

  const buckets: AccessibilitySample[][] = Array.from(
    { length: slotCount },
    () => []
  );

  for (const sample of samples) {
    const idx = Math.floor((sample.ts - startMs) / bucketMs);
    if (idx >= 0 && idx < slotCount) {
      buckets[idx].push(sample);
    }
  }

  return buckets.map((items, idx) => {
    const slotStart = startMs + idx * bucketMs;
    const slotEnd = slotStart + bucketMs;
    const label = `${formatShortTime(slotStart)}–${formatShortTime(slotEnd)}`;
    if (items.length === 0) {
      return {
        key: `24h-${slotStart}`,
        label,
        status: "unknown",
        detail: `${label} · No samples recorded`,
      };
    }

    const unreachable = items.filter((s) => s.overall === "unreachable").length;
    const degraded = items.filter((s) => s.overall === "degraded").length;
    const status: ConnectivityStatus =
      unreachable > 0
        ? "unreachable"
        : degraded > 0
          ? "degraded"
          : "healthy";

    const gwVals = items
      .map((s) => s.gatewayLatencyMs)
      .filter((v): v is number => v !== null);
    const wanVals = items
      .map((s) => s.wanLatencyMs)
      .filter((v): v is number => v !== null);
    const avgGw =
      gwVals.length > 0
        ? Math.round((gwVals.reduce((a, b) => a + b, 0) / gwVals.length) * 10) / 10
        : null;
    const avgWan =
      wanVals.length > 0
        ? Math.round((wanVals.reduce((a, b) => a + b, 0) / wanVals.length) * 10) / 10
        : null;

    const parts = [
      label,
      `${items.length} sample${items.length === 1 ? "" : "s"}`,
      unreachable > 0 ? `${unreachable} down` : null,
      degraded > 0 ? `${degraded} degraded` : null,
      avgGw !== null ? `GW ${avgGw}ms` : null,
      avgWan !== null ? `WAN ${avgWan}ms` : null,
    ].filter(Boolean);

    return {
      key: `24h-${slotStart}`,
      label,
      status,
      detail: parts.join(" · "),
    };
  });
}

function build7dSlots(rollups: readonly AccessibilityHourlyRollup[]): TimelineSlot[] {
  if (rollups.length === 0) return [];
  const nowMs = Date.now();
  const slotCount = 56; // 3-hour buckets over 7d
  const bucketMs = 3 * 60 * 60 * 1000;
  const endMs = Math.ceil(nowMs / bucketMs) * bucketMs;
  const startMs = endMs - slotCount * bucketMs;

  const buckets: AccessibilityHourlyRollup[][] = Array.from(
    { length: slotCount },
    () => []
  );

  for (const rollup of rollups) {
    const idx = Math.floor((rollup.hourTs - startMs) / bucketMs);
    if (idx >= 0 && idx < slotCount) {
      buckets[idx].push(rollup);
    }
  }

  return buckets.map((items, idx) => {
    const slotStart = startMs + idx * bucketMs;
    const label = formatShortDateTime(slotStart);
    if (items.length === 0) {
      return {
        key: `7d-${slotStart}`,
        label,
        status: "unknown",
        detail: `${label} · No samples recorded`,
      };
    }

    let total = 0;
    let healthy = 0;
    let degraded = 0;
    let unreachable = 0;
    let minHa: number | null = null;
    for (const r of items) {
      total += r.totalSamples;
      healthy += r.healthySamples;
      degraded += r.degradedSamples;
      unreachable += r.unreachableSamples;
      if (r.minHaConnections !== null) {
        minHa = minHa === null ? r.minHaConnections : Math.min(minHa, r.minHaConnections);
      }
    }

    const status: ConnectivityStatus =
      unreachable > 0
        ? "unreachable"
        : degraded > 0
          ? "degraded"
          : "healthy";
    const uptimePct =
      total > 0 ? Math.round(((healthy + degraded) / total) * 1000) / 10 : 0;

    const parts = [
      label,
      `${uptimePct}% uptime (${total} samples)`,
      unreachable > 0 ? `${unreachable} down` : null,
      minHa !== null ? `min HA ${minHa}` : null,
    ].filter(Boolean);

    return {
      key: `7d-${slotStart}`,
      label,
      status,
      detail: parts.join(" · "),
    };
  });
}

function EndpointBox({
  label,
  probe,
  allowLink,
}: {
  label: string;
  probe: EndpointProbeSnapshot | null;
  allowLink: boolean;
}) {
  if (!probe) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/40 p-3">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
          {label}
        </div>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-500">
          Not configured — add <code className="font-mono">localUrl</code> in{" "}
          <code className="font-mono">health-checks.json</code> for local-vs-tunnel isolation.
        </p>
      </div>
    );
  }

  const mappedStatus: ConnectivityStatus | "disabled" =
    probe.status === "unhealthy" ? "unreachable" : probe.status;

  return (
    <div className="rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
          {label}
        </span>
        <span
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-semibold rounded-full border ${getStatusBadgeClasses(
            mappedStatus
          )}`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${getStatusDotClasses(
              mappedStatus
            )}`}
          />
          {probe.statusCode ? `HTTP ${probe.statusCode}` : probe.statusText}
          {probe.latencyMs !== null ? ` · ${probe.latencyMs}ms` : ""}
        </span>
      </div>

      <div className="text-xs font-mono truncate">
        {allowLink && isSafeDisplayHref(probe.url) ? (
          <a
            href={probe.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-700 dark:text-sky-400 hover:underline"
          >
            {probe.url}
          </a>
        ) : (
          <span className="text-zinc-700 dark:text-zinc-300">{probe.url}</span>
        )}
      </div>

      {probe.error && (
        <div className="text-xs font-mono text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-2.5 py-1.5 break-words">
          {probe.error}
        </div>
      )}

      {probe.responsePreview && !probe.error && (
        <pre className="text-[11px] font-mono text-zinc-600 dark:text-zinc-400 bg-white dark:bg-zinc-900/90 border border-slate-200/80 dark:border-zinc-800 rounded-lg p-2 max-h-24 overflow-auto whitespace-pre-wrap break-words">
          {probe.responsePreview}
        </pre>
      )}
    </div>
  );
}

export function AccessibilityTab({
  isAdmin,
  refreshSignal,
  autoRefreshMs,
  onSummaryChange,
  onUnauthorized,
}: AccessibilityTabProps) {
  const [data, setData] = useState<AccessibilityPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [probingNow, setProbingNow] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [timelineRange, setTimelineRange] = useState<TimelineRange>("24h");
  const [selectedSlot, setSelectedSlot] = useState<TimelineSlot | null>(null);
  const [showConfigGuide, setShowConfigGuide] = useState<boolean>(false);

  const reportSummary = useCallback(
    (payload: AccessibilityPayload) => {
      onSummaryChange?.({
        healthy: payload.appsSummary.healthy,
        total: payload.appsSummary.total,
        degraded: payload.appsSummary.degraded,
        unreachable: payload.appsSummary.unreachable,
        overallStatus: payload.overallStatus,
      });
    },
    [onSummaryChange]
  );

  const fetchAccessibility = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const res = await fetch("/api/accessibility", { cache: "no-store" });
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const payload = (await res.json()) as AccessibilityPayload;
        setData(payload);
        setError(null);
        reportSummary(payload);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load accessibility status"
        );
      } finally {
        setLoading(false);
        if (!silent) setRefreshing(false);
      }
    },
    [onUnauthorized, reportSummary]
  );

  const handleProbeNow = useCallback(async () => {
    if (!isAdmin || probingNow) return;
    setProbingNow(true);
    try {
      const res = await fetch("/api/accessibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        cache: "no-store",
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(errBody?.error || `HTTP ${res.status}`);
      }
      const payload = (await res.json()) as AccessibilityPayload;
      setData(payload);
      setError(null);
      reportSummary(payload);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to trigger live probe"
      );
    } finally {
      setProbingNow(false);
    }
  }, [isAdmin, probingNow, onUnauthorized, reportSummary]);

  // Initial load + respond to header quick-refresh signal
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/accessibility", { cache: "no-store" });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const payload = (await res.json()) as AccessibilityPayload;
        if (!active) return;
        setData(payload);
        setError(null);
        reportSummary(payload);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load accessibility status"
        );
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshSignal, onUnauthorized, reportSummary]);

  // Auto-refresh polling
  useEffect(() => {
    if (autoRefreshMs <= 0) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchAccessibility(true);
    }, Math.max(10_000, autoRefreshMs));
    return () => clearInterval(id);
  }, [autoRefreshMs, fetchAccessibility]);

  const timelineSlots = useMemo(() => {
    if (!data) return [];
    return timelineRange === "24h"
      ? build24hSlots(data.samples24h)
      : build7dSlots(data.hourly7d);
  }, [data, timelineRange]);

  const activeIncidentCount = useMemo(() => {
    if (!data) return 0;
    return data.incidents.filter((inc) => inc.resolvedAt === null).length;
  }, [data]);

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-32 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 animate-pulse" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-36 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 animate-pulse"
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-4 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 dark:border-rose-500/30 text-rose-700 dark:text-rose-400 text-sm flex items-center justify-between gap-4">
          <span>Accessibility probe error: {error}</span>
          <button
            type="button"
            onClick={() => void fetchAccessibility()}
            className="underline hover:text-rose-800 dark:hover:text-rose-300 font-medium cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {data?.configError && (
        <div className="p-4 rounded-xl bg-amber-500/15 dark:bg-amber-500/10 border border-amber-500/35 dark:border-amber-500/30 text-amber-800 dark:text-amber-400 text-xs font-mono">
          {data.configError}
        </div>
      )}

      {data && (
        <>
          {/* HERO: OVERALL ACCESSIBILITY SUMMARY */}
          <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div className="space-y-1.5 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-full border ${getStatusBadgeClasses(
                      data.overallStatus
                    )}`}
                  >
                    <span
                      className={`w-2 h-2 rounded-full ${getStatusDotClasses(
                        data.overallStatus
                      )}`}
                    />
                    {data.overallStatus === "healthy"
                      ? "All Systems Accessible"
                      : data.overallStatus === "degraded"
                        ? "Degraded Accessibility"
                        : data.overallStatus === "unreachable"
                          ? "Accessibility Outage"
                          : "Status Pending"}
                  </span>
                  {data.rootCauseLayer && (
                    <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/25">
                      Root Cause: {getLayerLabel(data.rootCauseLayer)}
                    </span>
                  )}
                  <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                    60s probe · Last: {formatShortTime(data.checkedAt)}
                  </span>
                </div>

                <h2 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                  Raspberry Pi End-to-End Accessibility
                </h2>
                <p className="text-xs sm:text-sm text-zinc-600 dark:text-zinc-400">
                  {data.rootCauseSummary}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void fetchAccessibility()}
                  disabled={refreshing}
                  className="px-3 py-2 text-xs font-semibold rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800/80 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-50 active:scale-95"
                >
                  {refreshing ? "Refreshing..." : "Refresh"}
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => void handleProbeNow()}
                    disabled={probingNow}
                    className="px-3.5 py-2 text-xs font-semibold rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs transition-colors cursor-pointer disabled:opacity-50 active:scale-95"
                  >
                    {probingNow ? "Probing..." : "Probe Now"}
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 dark:border-zinc-800/80">
              <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 p-3 border border-slate-200/70 dark:border-zinc-800/80">
                <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  24h Uptime
                </div>
                <div className="mt-1 text-xl font-extrabold font-mono text-emerald-700 dark:text-emerald-400">
                  {data.uptime24hPct !== null ? `${data.uptime24hPct}%` : "--"}
                </div>
              </div>
              <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 p-3 border border-slate-200/70 dark:border-zinc-800/80">
                <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  7d Uptime
                </div>
                <div className="mt-1 text-xl font-extrabold font-mono text-sky-700 dark:text-sky-400">
                  {data.uptime7dPct !== null ? `${data.uptime7dPct}%` : "--"}
                </div>
              </div>
              <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 p-3 border border-slate-200/70 dark:border-zinc-800/80">
                <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  Apps Healthy
                </div>
                <div className="mt-1 text-xl font-extrabold font-mono text-zinc-900 dark:text-white">
                  {data.appsSummary.healthy}/
                  {data.appsSummary.total - data.appsSummary.disabled}
                </div>
              </div>
              <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 p-3 border border-slate-200/70 dark:border-zinc-800/80">
                <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  7d Incidents
                </div>
                <div
                  className={`mt-1 text-xl font-extrabold font-mono ${
                    activeIncidentCount > 0
                      ? "text-rose-700 dark:text-rose-400"
                      : "text-zinc-900 dark:text-white"
                  }`}
                >
                  {data.incidents.length}
                  {activeIncidentCount > 0 && (
                    <span className="ml-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400">
                      ({activeIncidentCount} open)
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 4-LAYER CONNECTIVITY PIPELINE */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Layer 1: Wi-Fi / LAN */}
            <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 shadow-xs flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    1. Wi-Fi / LAN
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full border ${getStatusBadgeClasses(
                      data.layers.wifiLan.status
                    )}`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${getStatusDotClasses(
                        data.layers.wifiLan.status
                      )}`}
                    />
                    {getStatusLabel(data.layers.wifiLan.status)}
                  </span>
                </div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-white font-mono">
                  {data.layers.wifiLan.interfaceName || "No interface"}{" "}
                  {data.layers.wifiLan.connectionType !== "none" && (
                    <span className="text-xs font-normal text-zinc-500 dark:text-zinc-400">
                      ({data.layers.wifiLan.connectionType})
                    </span>
                  )}
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  {data.layers.wifiLan.summary}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800 text-xs font-mono">
                <div>
                  <span className="text-[10px] text-zinc-500 block">GW RTT</span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.wifiLan.gatewayLatencyMs !== null
                      ? `${data.layers.wifiLan.gatewayLatencyMs} ms`
                      : "--"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-500 block">Loss</span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.wifiLan.gatewayPacketLossPct !== null
                      ? `${data.layers.wifiLan.gatewayPacketLossPct}%`
                      : "--"}
                  </span>
                </div>
                {data.layers.wifiLan.signalDbm !== null && (
                  <div>
                    <span className="text-[10px] text-zinc-500 block">Signal</span>
                    <span className="text-zinc-900 dark:text-zinc-200">
                      {data.layers.wifiLan.signalDbm} dBm
                      {data.layers.wifiLan.linkQualityPercent !== null
                        ? ` (${data.layers.wifiLan.linkQualityPercent}%)`
                        : ""}
                    </span>
                  </div>
                )}
                {data.layers.wifiLan.txRetries !== null && (
                  <div>
                    <span className="text-[10px] text-zinc-500 block">
                      TX Retries
                    </span>
                    <span className="text-zinc-900 dark:text-zinc-200">
                      {data.layers.wifiLan.txRetries}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Layer 2: WAN / DNS */}
            <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 shadow-xs flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    2. WAN / DNS
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full border ${getStatusBadgeClasses(
                      data.layers.wanDns.status
                    )}`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${getStatusDotClasses(
                        data.layers.wanDns.status
                      )}`}
                    />
                    {getStatusLabel(data.layers.wanDns.status)}
                  </span>
                </div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-white font-mono">
                  {data.layers.wanDns.wanTarget}
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  {data.layers.wanDns.summary}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800 text-xs font-mono">
                <div>
                  <span className="text-[10px] text-zinc-500 block">WAN RTT</span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.wanDns.wanLatencyMs !== null
                      ? `${data.layers.wanDns.wanLatencyMs} ms`
                      : "--"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-500 block">DNS</span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.wanDns.dnsResolved
                      ? `${data.layers.wanDns.dnsLatencyMs ?? "?"} ms`
                      : "Failed"}
                  </span>
                </div>
                <div className="col-span-2 truncate">
                  <span className="text-[10px] text-zinc-500 block">
                    Resolvers
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.wanDns.dnsServers.length > 0
                      ? data.layers.wanDns.dnsServers.join(", ")
                      : "--"}
                  </span>
                </div>
              </div>
            </div>

            {/* Layer 3: Cloudflare Tunnel */}
            <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 shadow-xs flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    3. Cloudflare Tunnel
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full border ${getStatusBadgeClasses(
                      data.layers.tunnel.status
                    )}`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${getStatusDotClasses(
                        data.layers.tunnel.status
                      )}`}
                    />
                    {getStatusLabel(data.layers.tunnel.status)}
                  </span>
                </div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-white font-mono">
                  {data.layers.tunnel.haConnections !== null
                    ? `${data.layers.tunnel.haConnections}/4 HA Connections`
                    : "Host cloudflared"}
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  {data.layers.tunnel.summary}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800 text-xs font-mono">
                <div className="col-span-2 truncate">
                  <span className="text-[10px] text-zinc-500 block">
                    Edge PoPs
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.tunnel.edgeLocations.length > 0
                      ? data.layers.tunnel.edgeLocations.join(", ")
                      : "--"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-500 block">
                    Req Errors
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.tunnel.requestErrors ?? "--"}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-zinc-500 block">
                    Reg Fails
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.layers.tunnel.registerFailures ?? "--"}
                  </span>
                </div>
              </div>
            </div>

            {/* Layer 4: Applications */}
            <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 shadow-xs flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    4. Applications
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full border ${getStatusBadgeClasses(
                      data.appsSummary.unreachable > 0
                        ? "unreachable"
                        : data.appsSummary.degraded > 0
                          ? "degraded"
                          : data.appsSummary.total - data.appsSummary.disabled > 0
                            ? "healthy"
                            : "unknown"
                    )}`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${getStatusDotClasses(
                        data.appsSummary.unreachable > 0
                          ? "unreachable"
                          : data.appsSummary.degraded > 0
                            ? "degraded"
                            : data.appsSummary.total - data.appsSummary.disabled >
                                0
                              ? "healthy"
                              : "unknown"
                      )}`}
                    />
                    {data.appsSummary.unreachable > 0
                      ? `${data.appsSummary.unreachable} Down`
                      : data.appsSummary.degraded > 0
                        ? `${data.appsSummary.degraded} Slow`
                        : "Healthy"}
                  </span>
                </div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-white font-mono">
                  {data.appsSummary.healthy} Healthy /{" "}
                  {data.appsSummary.total - data.appsSummary.disabled} Active
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Dual-Path App Probes compare local origins against public
                  Cloudflare Tunnel URLs.
                </p>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800 text-xs font-mono">
                <div>
                  <span className="text-[10px] text-emerald-600 dark:text-emerald-400 block">
                    Up
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.appsSummary.healthy}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-amber-600 dark:text-amber-400 block">
                    Slow
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.appsSummary.degraded}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] text-rose-600 dark:text-rose-400 block">
                    Down
                  </span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {data.appsSummary.unreachable}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* UPTIME BAR TIMELINE (24h / 7d) */}
          <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                  Accessibility Uptime Timeline
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  {timelineRange === "24h"
                    ? "Last 24 hours in 30-minute windows (1-minute probe resolution)"
                    : "Last 7 days in 3-hour windows (hourly persisted rollups)"}
                </p>
              </div>
              <div
                role="tablist"
                aria-label="Uptime timeline range"
                className="inline-flex rounded-xl bg-slate-100 dark:bg-zinc-950 p-1 border border-slate-200 dark:border-zinc-800 self-start sm:self-auto"
              >
                {(["24h", "7d"] as const).map((range) => (
                  <button
                    key={range}
                    type="button"
                    role="tab"
                    aria-selected={timelineRange === range}
                    onClick={() => {
                      setTimelineRange(range);
                      setSelectedSlot(null);
                    }}
                    className={`px-3 py-1 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                      timelineRange === range
                        ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                        : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                    }`}
                  >
                    {range === "24h" ? "24 Hours" : "7 Days"}
                  </button>
                ))}
              </div>
            </div>

            {timelineSlots.length === 0 ? (
              <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800 p-4 text-xs text-zinc-500 dark:text-zinc-400">
                Collecting initial samples — timeline bars appear after the first
                probe cycle.
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-end gap-[2px] sm:gap-1 h-10 w-full">
                  {timelineSlots.map((slot) => {
                    const barColor =
                      slot.status === "healthy"
                        ? "bg-emerald-500 hover:bg-emerald-400"
                        : slot.status === "degraded"
                          ? "bg-amber-500 hover:bg-amber-400"
                          : slot.status === "unreachable"
                            ? "bg-rose-500 hover:bg-rose-400"
                            : "bg-slate-200 dark:bg-zinc-800 hover:bg-slate-300 dark:hover:bg-zinc-700";
                    const isSelected = selectedSlot?.key === slot.key;
                    return (
                      <button
                        key={slot.key}
                        type="button"
                        title={slot.detail}
                        aria-label={slot.detail}
                        onClick={() => setSelectedSlot(slot)}
                        className={`flex-1 h-full rounded-xs transition-all cursor-pointer ${barColor} ${
                          isSelected
                            ? "ring-2 ring-sky-500 ring-offset-1 dark:ring-offset-zinc-900"
                            : ""
                        }`}
                      />
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                  <span>{timelineRange === "24h" ? "24h ago" : "7d ago"}</span>
                  <span className="text-zinc-700 dark:text-zinc-300 text-center">
                    {selectedSlot
                      ? selectedSlot.detail
                      : "Tap or hover any bar for window metrics"}
                  </span>
                  <span>Now</span>
                </div>
              </div>
            )}
          </div>

          {/* DUAL-PATH APPLICATION MATRIX */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                  Dual-Path Application Probes
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Local origin vs. public Cloudflare Tunnel endpoint per service
                </p>
              </div>
              <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                {data.configPath}
              </span>
            </div>

            {data.apps.length === 0 ? (
              <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
                No applications configured in{" "}
                <code className="font-mono">{data.configPath}</code>.
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {data.apps.map((app) => (
                  <div
                    key={app.id}
                    className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 sm:p-5 shadow-xs space-y-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white">
                            {app.name}
                          </h4>
                          <span
                            className={`px-2 py-0.5 text-[10px] font-semibold rounded-full border ${getRootCauseBadgeClasses(
                              app.rootCause
                            )}`}
                          >
                            {getAppRootCauseLabel(app.rootCause)}
                          </span>
                        </div>
                        {app.description && (
                          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                            {app.description}
                          </p>
                        )}
                      </div>
                      <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                        {app.method} · {app.expectedStatus}
                      </span>
                    </div>

                    <p className="text-xs text-zinc-700 dark:text-zinc-300 bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800/80 rounded-xl px-3 py-2">
                      {app.diagnosis}
                    </p>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <EndpointBox
                        label="Local Origin"
                        probe={app.local}
                        allowLink={false}
                      />
                      <EndpointBox
                        label="Public Endpoint"
                        probe={app.public}
                        allowLink={true}
                      />
                    </div>

                    {app.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {app.tags.map((tag) => (
                          <span
                            key={tag}
                            className="px-2 py-0.5 text-[10px] font-mono rounded-md bg-slate-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 7-DAY ACCESSIBILITY INCIDENTS */}
          <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                  Accessibility Incidents (7 Days)
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Recorded state transitions with inferred root-cause layer and
                  recovery duration
                </p>
              </div>
              <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                {data.incidents.length} recorded
              </span>
            </div>

            {data.incidents.length === 0 ? (
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-4 text-xs text-emerald-800 dark:text-emerald-300">
                No accessibility incidents recorded in the last 7 days.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                {data.incidents.slice(0, 20).map((inc) => (
                  <div
                    key={inc.id}
                    className="py-3 first:pt-1 last:pb-1 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-2 py-0.5 text-[10px] font-semibold uppercase rounded-full border ${getStatusBadgeClasses(
                            inc.severity
                          )}`}
                        >
                          {inc.severity}
                        </span>
                        <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-slate-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                          {getLayerLabel(inc.rootCauseLayer)}
                        </span>
                        {inc.resolvedAt === null && (
                          <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-rose-500 text-white">
                            Ongoing
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-zinc-800 dark:text-zinc-200 break-words">
                        {inc.summary}
                      </p>
                      {inc.affectedApps.length > 0 && (
                        <div className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                          Apps: {inc.affectedApps.join(", ")}
                        </div>
                      )}
                    </div>
                    <div className="text-xs font-mono text-zinc-500 dark:text-zinc-400 sm:text-right shrink-0">
                      <div>{formatShortDateTime(inc.startedAt)}</div>
                      <div className="text-[11px] text-zinc-700 dark:text-zinc-300">
                        Duration: {formatIncidentDuration(inc.durationSec)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* EXTERNAL CANARY & HOT-RELOAD CONFIG */}
          <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider rounded bg-sky-500/15 text-sky-700 dark:text-sky-400 border border-sky-500/25">
                    External Canary & Alerts
                  </span>
                  <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                    Offline Detection & Hot-Reload Config
                  </h3>
                </div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  Point an external prober (such as the Cloudflare Worker in{" "}
                  <code className="font-mono">scripts/external-canary/</code>) at{" "}
                  <code className="font-mono">/api/ping</code>, and edit{" "}
                  <code className="font-mono">{data.configPath}</code> to add more
                  applications without redeploying.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowConfigGuide((prev) => !prev)}
                className="text-xs font-medium px-3 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors self-start sm:self-auto shrink-0 cursor-pointer"
              >
                {showConfigGuide ? "Hide Config Schema" : "View Config Schema"}
              </button>
            </div>

            <div className="flex flex-wrap gap-2 text-[11px] font-semibold">
              {[
                {
                  label: "Dead-Man's-Switch Heartbeat",
                  active: data.channels.heartbeatConfigured,
                },
                { label: "Telegram Alerts", active: data.channels.telegramConfigured },
                { label: "ntfy.sh Push", active: data.channels.ntfyConfigured },
                { label: "Generic Webhook", active: data.channels.webhookConfigured },
                {
                  label: data.channels.pingTokenRequired
                    ? "/api/ping: Bearer Token"
                    : "/api/ping: Public Liveness",
                  active: true,
                },
              ].map((ch) => (
                <span
                  key={ch.label}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border ${
                    ch.active
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25"
                      : "bg-slate-100 dark:bg-zinc-800/80 text-zinc-500 dark:text-zinc-400 border-slate-200 dark:border-zinc-700"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      ch.active ? "bg-emerald-500" : "bg-zinc-400 dark:bg-zinc-600"
                    }`}
                  />
                  {ch.label}
                </span>
              ))}
            </div>

            {showConfigGuide && (
              <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-2">
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Add dual-path services to{" "}
                  <code className="font-mono">config/health-checks.json</code>{" "}
                  (or <code className="font-mono">HEALTH_CHECKS_CONFIG</code>):
                </p>
                <pre className="p-4 rounded-xl bg-slate-100 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 text-xs font-mono overflow-x-auto border border-slate-200 dark:border-zinc-800">
                  {`{
  "refreshIntervalMs": 30000,
  "defaultTimeoutMs": 5000,
  "services": [
    {
      "id": "sample-api",
      "name": "Sample API",
      "description": "Dual-path local + Cloudflare Tunnel probe",
      "localUrl": "http://127.0.0.1:8080/api/v1/health",
      "url": "https://app.example.com/api/v1/health",
      "method": "GET",
      "expectedStatus": 200,
      "timeoutMs": 5000,
      "enabled": true,
      "tags": ["raspberry-pi", "api"]
    }
  ]
}`}
                </pre>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
