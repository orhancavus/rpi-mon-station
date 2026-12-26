"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SpeedTestActiveJob,
  SpeedTestAvailability,
  SpeedTestLastOutcome,
  SpeedTestOverviewResponse,
  SpeedTestReport,
} from "@/lib/speed-test";
import { MarkdownReport } from "./MarkdownReport";

interface SpeedTestTabProps {
  onUnauthorized: () => void;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

function formatCompactDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatNumber(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "n/a";
  }
  return value.toFixed(digits);
}

function formatDownloadFilename(iso: string): string {
  const ts = Date.parse(iso);
  const d = Number.isFinite(ts) ? new Date(ts) : new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  const sec = String(d.getUTCSeconds()).padStart(2, "0");
  return `speed-test-${yyyy}-${mm}-${dd}_${hh}${min}${sec}.md`;
}

function getOverallBadgeStyle(status: "pass" | "warn" | "info"): {
  badgeClass: string;
  dotClass: string;
  label: string;
} {
  switch (status) {
    case "pass":
      return {
        badgeClass:
          "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        dotClass: "bg-emerald-500",
        label: "Healthy",
      };
    case "warn":
      return {
        badgeClass:
          "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35",
        dotClass: "bg-amber-500",
        label: "Warnings",
      };
    default:
      return {
        badgeClass:
          "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
        dotClass: "bg-sky-500",
        label: "Info",
      };
  }
}

interface DeltaBadgeProps {
  current: number | null | undefined;
  previous: number | null | undefined;
  unit: string;
  higherIsBetter: boolean;
  digits?: number;
}

function DeltaBadge({
  current,
  previous,
  unit,
  higherIsBetter,
  digits = 1,
}: DeltaBadgeProps) {
  if (
    current === null ||
    current === undefined ||
    previous === null ||
    previous === undefined ||
    !Number.isFinite(current) ||
    !Number.isFinite(previous)
  ) {
    return null;
  }

  const diff = current - previous;
  const threshold = Math.pow(10, -digits) / 2;
  if (Math.abs(diff) < threshold) {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-slate-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
        ±0 {unit}
      </span>
    );
  }

  const improved = higherIsBetter ? diff > 0 : diff < 0;
  const sign = diff > 0 ? "+" : "";
  const colorClass = improved
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
    : "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/25";

  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold border ${colorClass}`}
      title="Change compared to previous Speed Test Report"
    >
      {sign}
      {diff.toFixed(digits)} {unit}
    </span>
  );
}

export function SpeedTestTab({ onUnauthorized }: SpeedTestTabProps) {
  const [availability, setAvailability] =
    useState<SpeedTestAvailability | null>(null);
  const [activeJob, setActiveJob] = useState<SpeedTestActiveJob | null>(null);
  const [lastOutcome, setLastOutcome] = useState<SpeedTestLastOutcome | null>(
    null
  );
  const [dismissedOutcomeId, setDismissedOutcomeId] = useState<string | null>(
    null
  );
  const [history, setHistory] = useState<SpeedTestReport[]>([]);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isCancelling, setIsCancelling] = useState<boolean>(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState<boolean>(false);
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  const prevActiveJobIdRef = useRef<string | null>(null);

  const applyOverview = useCallback((data: SpeedTestOverviewResponse) => {
    setAvailability(data.availability);
    setActiveJob(data.activeJob);
    setLastOutcome(data.lastOutcome ?? null);

    const nextHistory = data.history ?? [];
    setHistory(nextHistory);

    const prevJobId = prevActiveJobIdRef.current;
    const nextJobId = data.activeJob?.id ?? null;

    if (prevJobId && !nextJobId) {
      // A running Speed Test Run just completed: auto-select its new report if present
      const finished = nextHistory.find((item) => item.id === prevJobId);
      if (finished) {
        setSelectedReportId(finished.id);
      }
    } else if (nextHistory.length > 0) {
      setSelectedReportId((current) => {
        if (current && nextHistory.some((item) => item.id === current)) {
          return current;
        }
        return nextHistory[0].id;
      });
    } else {
      setSelectedReportId(null);
    }

    prevActiveJobIdRef.current = nextJobId;
  }, []);

  // Initial load
  useEffect(() => {
    let active = true;

    void (async () => {
      try {
        const res = await fetch("/api/speed-test", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          setError(
            payload.error || `Failed to load Speed Test (HTTP ${res.status})`
          );
          return;
        }
        const data = (await res.json()) as SpeedTestOverviewResponse;
        if (!active) return;
        applyOverview(data);
      } catch {
        if (active) {
          setError("Unable to reach Speed Test API.");
        }
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [applyOverview, onUnauthorized]);

  // Poll while a Speed Test Run is active
  const activeJobId = activeJob?.id ?? null;
  const activeJobStartedAt = activeJob?.startedAt ?? null;

  useEffect(() => {
    if (!activeJobId) return;
    let active = true;

    const poll = async () => {
      try {
        const res = await fetch("/api/speed-test", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as SpeedTestOverviewResponse;
        if (!active) return;
        applyOverview(data);
      } catch {
        // Retry on next poll interval
      }
    };

    const intervalId = setInterval(() => {
      void poll();
    }, 1500);

    return () => {
      active = false;
      clearInterval(intervalId);
    };
  }, [activeJobId, applyOverview, onUnauthorized]);

  // Live 1-second elapsed timer for active run
  useEffect(() => {
    if (!activeJobStartedAt) return;
    const startTs = Date.parse(activeJobStartedAt);
    if (!Number.isFinite(startTs)) return;

    const tick = () => {
      setElapsedMs(Math.max(0, Date.now() - startTs));
    };
    const initTimeout = setTimeout(tick, 0);
    const intervalId = setInterval(tick, 1000);
    return () => {
      clearTimeout(initTimeout);
      clearInterval(intervalId);
    };
  }, [activeJobStartedAt]);

  const handleStartRun = useCallback(async () => {
    setError(null);
    setDismissedOutcomeId(null);
    setIsSubmitting(true);

    try {
      const res = await fetch("/api/speed-test", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      if (res.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await res.json()) as SpeedTestOverviewResponse & {
        error?: string;
      };

      if (!res.ok) {
        throw new Error(
          payload.error || `Failed to start Speed Test Run (HTTP ${res.status})`
        );
      }

      applyOverview(payload);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to start Speed Test Run."
      );
    } finally {
      setIsSubmitting(false);
    }
  }, [applyOverview, onUnauthorized]);

  const handleCancelRun = useCallback(async () => {
    if (!activeJob) return;
    setIsCancelling(true);
    setError(null);

    try {
      const res = await fetch("/api/speed-test", {
        method: "DELETE",
        credentials: "same-origin",
      });

      if (res.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await res.json()) as SpeedTestOverviewResponse & {
        error?: string;
      };

      if (!res.ok) {
        throw new Error(
          payload.error ||
            `Failed to cancel Speed Test Run (HTTP ${res.status})`
        );
      }

      applyOverview(payload);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to cancel Speed Test Run."
      );
    } finally {
      setIsCancelling(false);
    }
  }, [activeJob, applyOverview, onUnauthorized]);

  const handleDeleteReport = useCallback(
    async (id: string) => {
      setDeletingId(id);
      setError(null);

      try {
        const res = await fetch(`/api/speed-test/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "same-origin",
        });

        if (res.status === 401) {
          onUnauthorized();
          return;
        }

        const payload = (await res.json()) as SpeedTestOverviewResponse & {
          error?: string;
        };

        if (!res.ok) {
          throw new Error(
            payload.error ||
              `Failed to delete Speed Test Report (HTTP ${res.status})`
          );
        }

        applyOverview(payload);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to delete Speed Test Report."
        );
      } finally {
        setDeletingId(null);
      }
    },
    [applyOverview, onUnauthorized]
  );

  const selectedIndex = selectedReportId
    ? history.findIndex((item) => item.id === selectedReportId)
    : -1;
  const selectedReport =
    selectedIndex >= 0 ? history[selectedIndex] : history[0] ?? null;
  const effectiveIndex = selectedReport
    ? history.findIndex((item) => item.id === selectedReport.id)
    : -1;
  const previousReport =
    effectiveIndex >= 0 && effectiveIndex + 1 < history.length
      ? history[effectiveIndex + 1]
      : null;

  const handleCopyMarkdown = useCallback(async () => {
    if (!selectedReport?.markdown) return;
    try {
      await navigator.clipboard.writeText(selectedReport.markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Failed to copy Markdown to clipboard.");
    }
  }, [selectedReport]);

  const handleDownloadMarkdown = useCallback(() => {
    if (!selectedReport?.markdown) return;
    const blob = new Blob([selectedReport.markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = formatDownloadFilename(selectedReport.completedAt);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [selectedReport]);

  const isRunning = Boolean(activeJob);
  const runtimeReady = availability?.available ?? false;
  const visibleOutcome =
    lastOutcome && lastOutcome.id !== dismissedOutcomeId && !isRunning
      ? lastOutcome
      : null;

  if (isLoading) {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-5 sm:p-6 shadow-xs animate-pulse space-y-4">
          <div className="h-5 w-44 rounded bg-slate-200 dark:bg-zinc-800" />
          <div className="h-4 w-72 max-w-full rounded bg-slate-100 dark:bg-zinc-800/70" />
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-2">
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* HEADER & LAUNCH CARD */}
      <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-6 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2.5 rounded-xl bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/30 shrink-0">
              <svg
                className="w-5 h-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M22 12a10 10 0 1 0-17.07 7.07" />
                <path d="M12 12l4.5-4.5" />
                <circle cx="12" cy="12" r="1.5" />
                <path d="M19.07 19.07A10 10 0 0 0 22 12" />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                  Speed Test
                </h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25">
                  NetDiag
                </span>
              </div>
              <p className="text-xs sm:text-sm text-zinc-600 dark:text-zinc-400 mt-0.5">
                Measures Raspberry Pi link telemetry, concurrent gateway &amp;
                external ping (20 samples), download/upload throughput, and
                loaded responsiveness (~30–40s).
              </p>
              <p className="text-[11px] font-mono text-zinc-500 dark:text-zinc-500 mt-1 break-all">
                netdiag scan --count 20 --output summary.md --md-style basic
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isRunning ? (
              <button
                type="button"
                disabled={isCancelling}
                onClick={() => void handleCancelRun()}
                className="w-full sm:w-auto px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
              >
                {isCancelling ? "Cancelling..." : "Cancel Run"}
              </button>
            ) : (
              <button
                type="button"
                disabled={isSubmitting || !runtimeReady}
                onClick={() => void handleStartRun()}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-semibold bg-sky-600 hover:bg-sky-500 text-white shadow-xs transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
              >
                <svg
                  className="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polygon points="5 3 19 12 5 21 5 3" />
                </svg>
                {isSubmitting ? "Starting..." : "Run Speed Test"}
              </button>
            )}
          </div>
        </div>

        {/* AVAILABILITY WARNING */}
        {availability && !availability.available && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3.5 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
            <svg
              className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <div>
              <p className="font-semibold">NetDiag CLI Not Available</p>
              <p className="mt-0.5 opacity-90">
                {availability.reason ||
                  "Install netdiag-tui on this host or configure NETDIAG_BIN."}
              </p>
            </div>
          </div>
        )}

        {/* API ERROR BANNER */}
        {error && (
          <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-3.5 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="text-[11px] font-semibold underline cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* FAILED / CANCELLED INLINE BANNER (NOT STORED IN HISTORY) */}
        {visibleOutcome && (
          <div
            className={`rounded-xl border p-3.5 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
              visibleOutcome.status === "cancelled"
                ? "bg-amber-500/10 border-amber-500/30 text-amber-800 dark:text-amber-200"
                : "bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300"
            }`}
          >
            <div className="space-y-0.5">
              <div className="font-semibold flex items-center gap-2">
                <span>
                  {visibleOutcome.status === "cancelled"
                    ? "Last Speed Test Run Cancelled"
                    : "Last Speed Test Run Failed"}
                </span>
                <span className="font-mono text-[11px] opacity-80">
                  ({formatDuration(visibleOutcome.durationMs)})
                </span>
              </div>
              <p className="opacity-90">{visibleOutcome.message}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {runtimeReady && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleStartRun()}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/80 dark:bg-zinc-900/80 border border-current/25 hover:bg-white dark:hover:bg-zinc-900 transition-colors cursor-pointer"
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                onClick={() => setDismissedOutcomeId(visibleOutcome.id)}
                className="px-2.5 py-1.5 rounded-lg text-xs font-semibold opacity-80 hover:opacity-100 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* LIVE ACTIVE JOB PROGRESS */}
        {activeJob && (
          <div className="rounded-xl border border-sky-500/30 bg-sky-500/5 dark:bg-sky-950/20 p-4 space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="inline-block w-2.5 h-2.5 rounded-full bg-sky-500 animate-pulse shrink-0" />
                <span className="text-xs sm:text-sm font-semibold text-zinc-900 dark:text-white truncate">
                  {activeJob.currentStep}
                </span>
              </div>
              <span className="px-2 py-0.5 rounded-md text-xs font-mono font-semibold bg-white dark:bg-zinc-900 border border-sky-500/25 text-sky-700 dark:text-sky-300 shrink-0">
                {formatDuration(elapsedMs)}
              </span>
            </div>

            {activeJob.steps.length > 0 && (
              <div className="rounded-lg bg-slate-50/90 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-zinc-800 p-3 max-h-40 overflow-y-auto">
                <ol className="space-y-1 text-[11px] font-mono text-zinc-600 dark:text-zinc-400">
                  {activeJob.steps.map((step, idx) => (
                    <li key={`${step.at}-${idx}`} className="flex gap-2">
                      <span className="text-zinc-400 dark:text-zinc-500 shrink-0">
                        [{formatShortTime(step.at)}]
                      </span>
                      <span className="break-words">{step.label}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        )}
      </div>

      {/* SELECTED REPORT: KPI CARDS + LINK STRIP + MARKDOWN REPORT */}
      {selectedReport ? (
        <>
          {/* KPI SUMMARY CARDS */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {/* Download Card */}
            <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 shadow-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Download
                </span>
                <DeltaBadge
                  current={selectedReport.metrics.quality?.downloadMbps}
                  previous={previousReport?.metrics.quality?.downloadMbps}
                  unit="Mbps"
                  higherIsBetter={true}
                />
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-xl sm:text-2xl font-bold font-mono text-zinc-900 dark:text-white">
                  {formatNumber(selectedReport.metrics.quality?.downloadMbps)}
                </span>
                <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                  Mbps
                </span>
              </div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                {selectedReport.metrics.quality?.status === "error"
                  ? `Probe error: ${selectedReport.metrics.quality.errorMessage ?? "unavailable"}`
                  : selectedReport.metrics.quality?.status === "skipped"
                  ? "Quality probe skipped"
                  : "HTTPS downlink capacity"}
              </div>
            </div>

            {/* Upload Card */}
            <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 shadow-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Upload
                </span>
                <DeltaBadge
                  current={selectedReport.metrics.quality?.uploadMbps}
                  previous={previousReport?.metrics.quality?.uploadMbps}
                  unit="Mbps"
                  higherIsBetter={true}
                />
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-xl sm:text-2xl font-bold font-mono text-zinc-900 dark:text-white">
                  {formatNumber(selectedReport.metrics.quality?.uploadMbps)}
                </span>
                <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                  Mbps
                </span>
              </div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                {selectedReport.metrics.quality?.status === "error"
                  ? "Uplink unavailable"
                  : "HTTPS uplink capacity"}
              </div>
            </div>

            {/* Loaded Latency & Responsiveness Card */}
            <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 shadow-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  Loaded Latency
                </span>
                <DeltaBadge
                  current={selectedReport.metrics.quality?.loadedMs}
                  previous={previousReport?.metrics.quality?.loadedMs}
                  unit="ms"
                  higherIsBetter={false}
                />
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-xl sm:text-2xl font-bold font-mono text-zinc-900 dark:text-white">
                  {formatNumber(selectedReport.metrics.quality?.loadedMs)}
                </span>
                <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                  ms
                </span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 truncate">
                Idle {formatNumber(selectedReport.metrics.quality?.idleMs)} ms
                {selectedReport.metrics.quality?.responsiveness
                  ? ` · ${selectedReport.metrics.quality.responsiveness}`
                  : ""}
                {selectedReport.metrics.quality?.rpm !== null &&
                selectedReport.metrics.quality?.rpm !== undefined
                  ? ` (${selectedReport.metrics.quality.rpm} RPM)`
                  : ""}
              </div>
            </div>

            {/* Gateway & External Ping Card */}
            <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 shadow-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                  External Ping
                </span>
                <DeltaBadge
                  current={selectedReport.metrics.externalPing?.avgMs}
                  previous={previousReport?.metrics.externalPing?.avgMs}
                  unit="ms"
                  higherIsBetter={false}
                />
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-xl sm:text-2xl font-bold font-mono text-zinc-900 dark:text-white">
                  {formatNumber(selectedReport.metrics.externalPing?.avgMs)}
                </span>
                <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                  ms avg
                </span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 truncate">
                GW {formatNumber(selectedReport.metrics.gatewayPing?.avgMs)} ms
                {" · "}p95{" "}
                {formatNumber(selectedReport.metrics.externalPing?.p95Ms)} ms
                {selectedReport.metrics.externalPing?.lossPct !== null &&
                selectedReport.metrics.externalPing?.lossPct !== undefined
                  ? ` · ${selectedReport.metrics.externalPing.lossPct}% loss`
                  : ""}
              </div>
            </div>
          </div>

          {/* CONNECTION & FINDINGS META BAR */}
          <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              {selectedReport.metrics.connection && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-mono text-[11px] font-semibold bg-slate-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border border-slate-200 dark:border-zinc-700">
                  {selectedReport.metrics.connection.raw}
                </span>
              )}
              {selectedReport.metrics.wifi && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-mono text-[11px] bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/25">
                  Wi-Fi:{" "}
                  {selectedReport.metrics.wifi.rssiDbm !== null
                    ? `${selectedReport.metrics.wifi.rssiDbm} dBm`
                    : "connected"}
                  {selectedReport.metrics.wifi.txRateMbps !== null
                    ? ` · Tx ${selectedReport.metrics.wifi.txRateMbps} Mbps`
                    : ""}
                </span>
              )}
              {selectedReport.netdiagSessionId !== undefined && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full font-mono text-[10px] text-zinc-500 dark:text-zinc-400 bg-slate-100 dark:bg-zinc-800/80 border border-slate-200 dark:border-zinc-700">
                  NetDiag #{selectedReport.netdiagSessionId}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                {selectedReport.metrics.findingCounts.pass} Pass
              </span>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/25">
                {selectedReport.metrics.findingCounts.warn} Warn
              </span>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25">
                {selectedReport.metrics.findingCounts.info} Info
              </span>
            </div>
          </div>

          {/* FULL MARKDOWN REPORT VIEWER */}
          <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 shadow-xs overflow-hidden">
            <div className="px-4 sm:px-6 py-4 border-b border-slate-200/90 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-slate-50/70 dark:bg-zinc-950/40">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white">
                    Speed Test Report
                  </h3>
                  {(() => {
                    const style = getOverallBadgeStyle(
                      selectedReport.metrics.overallStatus
                    );
                    return (
                      <span
                        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${style.badgeClass}`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${style.dotClass}`}
                        />
                        {style.label}
                      </span>
                    );
                  })()}
                </div>
                <div className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 flex items-center gap-2 flex-wrap">
                  <span>{formatDateTime(selectedReport.completedAt)}</span>
                  <span>·</span>
                  <span>Duration {formatDuration(selectedReport.durationMs)}</span>
                  {selectedReport.metrics.netdiagVersion && (
                    <>
                      <span>·</span>
                      <span>v{selectedReport.metrics.netdiagVersion}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <div
                  className="inline-flex p-0.5 rounded-xl bg-slate-200/80 dark:bg-zinc-800 border border-slate-300/80 dark:border-zinc-700"
                  role="group"
                  aria-label="Report view format"
                >
                  <button
                    type="button"
                    onClick={() => setViewMode("rendered")}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      viewMode === "rendered"
                        ? "bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs"
                        : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                    }`}
                  >
                    Rendered
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("raw")}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      viewMode === "raw"
                        ? "bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs"
                        : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                    }`}
                  >
                    Raw Markdown
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void handleCopyMarkdown()}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                >
                  {copied ? "Copied!" : "Copy .md"}
                </button>

                <button
                  type="button"
                  onClick={handleDownloadMarkdown}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                >
                  Download .md
                </button>

                <button
                  type="button"
                  disabled={deletingId === selectedReport.id}
                  onClick={() => void handleDeleteReport(selectedReport.id)}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {deletingId === selectedReport.id ? "Deleting..." : "Delete"}
                </button>
              </div>
            </div>

            <div className="p-4 sm:p-6">
              {viewMode === "rendered" ? (
                <MarkdownReport markdown={selectedReport.markdown} />
              ) : (
                <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-200 text-xs font-mono overflow-x-auto max-h-[70vh] border border-zinc-800 whitespace-pre-wrap break-words">
                  {selectedReport.markdown}
                </pre>
              )}
            </div>
          </div>

          {/* SAVED REPORT HISTORY */}
          <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                Recent Reports
              </h3>
              <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                {history.length} / 20 saved
              </span>
            </div>

            <div className="divide-y divide-slate-200/80 dark:divide-zinc-800 rounded-xl border border-slate-200/90 dark:border-zinc-800 overflow-hidden">
              {history.map((item) => {
                const isSelected = item.id === selectedReport.id;
                const badge = getOverallBadgeStyle(item.metrics.overallStatus);
                return (
                  <div
                    key={item.id}
                    className={`flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors ${
                      isSelected
                        ? "bg-sky-500/10 dark:bg-sky-500/15"
                        : "bg-white dark:bg-zinc-900/60 hover:bg-slate-50 dark:hover:bg-zinc-800/60"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedReportId(item.id)}
                      className="flex-1 min-w-0 text-left flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-3 cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${badge.dotClass}`}
                          aria-hidden="true"
                        />
                        <span className="text-xs font-mono font-semibold text-zinc-900 dark:text-white truncate">
                          {formatCompactDate(item.completedAt)}
                        </span>
                        {item.metrics.connection?.interfaceName && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0">
                            {item.metrics.connection.interfaceName}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-3 text-[11px] font-mono text-zinc-600 dark:text-zinc-300 shrink-0">
                        <span>
                          ↓ {formatNumber(item.metrics.quality?.downloadMbps)} /
                          ↑ {formatNumber(item.metrics.quality?.uploadMbps)}{" "}
                          Mbps
                        </span>
                        <span className="text-zinc-500 dark:text-zinc-400">
                          {formatNumber(item.metrics.externalPing?.avgMs)} ms
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={deletingId === item.id}
                      onClick={() => void handleDeleteReport(item.id)}
                      aria-label={`Delete report from ${formatDateTime(item.completedAt)}`}
                      title="Delete report"
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 transition-colors disabled:opacity-50 cursor-pointer shrink-0"
                    >
                      <svg
                        className="w-3.5 h-3.5"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                        <path d="M10 11v6" />
                        <path d="M14 11v6" />
                      </svg>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        !activeJob && (
          <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 p-8 sm:p-10 text-center space-y-2.5">
            <div className="mx-auto w-11 h-11 rounded-xl bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/30 flex items-center justify-center">
              <svg
                className="w-5 h-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M22 12a10 10 0 1 0-17.07 7.07" />
                <path d="M12 12l4.5-4.5" />
                <circle cx="12" cy="12" r="1.5" />
                <path d="M19.07 19.07A10 10 0 0 0 22 12" />
              </svg>
            </div>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
              No Speed Test Reports Yet
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
              Click <strong>Run Speed Test</strong> above to execute{" "}
              <code className="font-mono text-zinc-700 dark:text-zinc-300">
                netdiag scan --count 20 --output summary.md --md-style basic
              </code>{" "}
              and inspect download/upload speeds, loaded latency, ping stats,
              and diagnostic findings.
            </p>
          </div>
        )
      )}
    </div>
  );
}
