"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  LinkAnalysisReport,
  LinkAnalyzerAvailability,
  LinkAnalyzerOverviewResponse,
} from "@/lib/link-analyzer";
import { MarkdownReport } from "./MarkdownReport";

interface LinkAnalyzerTabProps {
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

function getStatusPillStyle(status: LinkAnalysisReport["status"]): {
  badgeClass: string;
  dotClass: string;
  label: string;
} {
  switch (status) {
    case "completed":
      return {
        badgeClass:
          "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        dotClass: "bg-emerald-500",
        label: "Completed",
      };
    case "running":
      return {
        badgeClass:
          "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30",
        dotClass: "bg-sky-500 animate-pulse",
        label: "Running",
      };
    case "cancelled":
      return {
        badgeClass:
          "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35",
        dotClass: "bg-amber-500",
        label: "Cancelled",
      };
    case "failed":
    default:
      return {
        badgeClass:
          "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35",
        dotClass: "bg-rose-500",
        label: "Failed",
      };
  }
}

export function LinkAnalyzerTab({ onUnauthorized }: LinkAnalyzerTabProps) {
  const [targetUrl, setTargetUrl] = useState<string>("");
  const [focusNote, setFocusNote] = useState<string>("");

  const [availability, setAvailability] =
    useState<LinkAnalyzerAvailability | null>(null);
  const [activeJob, setActiveJob] = useState<LinkAnalysisReport | null>(null);
  const [history, setHistory] = useState<LinkAnalysisReport[]>([]);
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

  const applyOverview = useCallback((data: LinkAnalyzerOverviewResponse) => {
    setAvailability(data.availability);
    setActiveJob(data.activeJob);
    const nextHistory = data.history ?? [];
    setHistory(nextHistory);

    const prevJobId = prevActiveJobIdRef.current;
    const nextJobId = data.activeJob?.id ?? null;

    if (prevJobId && !nextJobId) {
      // A running job just finished: automatically focus its report
      const finished = nextHistory.find((item) => item.id === prevJobId);
      if (finished) {
        setSelectedReportId(finished.id);
      }
    } else if (nextHistory.length > 0) {
      setSelectedReportId((current) => {
        if (current && nextHistory.some((item) => item.id === current)) {
          return current;
        }
        const firstFinished =
          nextHistory.find((item) => item.status === "completed") ??
          nextHistory[0];
        return firstFinished.id;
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
        const res = await fetch("/api/link-analyzer", {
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
          setError(payload.error || `Failed to load Link Analyzer (HTTP ${res.status})`);
          return;
        }
        const data = (await res.json()) as LinkAnalyzerOverviewResponse;
        if (!active) return;
        applyOverview(data);
      } catch {
        if (active) {
          setError("Unable to reach Link Analyzer API.");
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

  // Poll while a Link Analysis Job is running
  const activeJobId = activeJob?.id ?? null;
  const activeJobStartedAt = activeJob?.startedAt ?? null;

  useEffect(() => {
    if (!activeJobId) return;
    let active = true;

    const poll = async () => {
      try {
        const res = await fetch("/api/link-analyzer", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as LinkAnalyzerOverviewResponse;
        if (!active) return;
        applyOverview(data);
      } catch {
        // Retry on next poll interval
      }
    };

    const intervalId = setInterval(() => {
      void poll();
    }, 2500);

    return () => {
      active = false;
      clearInterval(intervalId);
    };
  }, [activeJobId, applyOverview, onUnauthorized]);

  // Live 1-second elapsed timer for running job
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

  const startAnalysis = useCallback(
    async (urlValue: string, focusValue: string) => {
      const trimmedUrl = urlValue.trim();
      if (!trimmedUrl) {
        setError("Please enter a public HTTP or HTTPS URL to analyze.");
        return;
      }

      setError(null);
      setIsSubmitting(true);

      try {
        const res = await fetch("/api/link-analyzer", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: trimmedUrl,
            focusNote: focusValue.trim() || undefined,
          }),
        });

        if (res.status === 401) {
          onUnauthorized();
          return;
        }

        const payload = (await res.json()) as LinkAnalyzerOverviewResponse & {
          job?: LinkAnalysisReport;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to start Link Analysis Job (HTTP ${res.status})`
          );
        }

        applyOverview(payload);
        if (payload.job) {
          setTargetUrl(payload.job.targetUrl);
          setSelectedReportId(payload.job.id);
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to start Link Analysis Job."
        );
      } finally {
        setIsSubmitting(false);
      }
    },
    [applyOverview, onUnauthorized]
  );

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      void startAnalysis(targetUrl, focusNote);
    },
    [focusNote, startAnalysis, targetUrl]
  );

  const handleCancelActiveJob = useCallback(async () => {
    if (!activeJob) return;
    setIsCancelling(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/link-analyzer/${encodeURIComponent(activeJob.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
        }
      );
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const payload = (await res.json()) as LinkAnalyzerOverviewResponse & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(
          payload.error || `Failed to cancel job (HTTP ${res.status})`
        );
      }
      applyOverview(payload);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to cancel Link Analysis Job."
      );
    } finally {
      setIsCancelling(false);
    }
  }, [activeJob, applyOverview, onUnauthorized]);

  const handleDeleteReport = useCallback(
    async (reportId: string) => {
      setDeletingId(reportId);
      setError(null);
      try {
        const res = await fetch(
          `/api/link-analyzer/${encodeURIComponent(reportId)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
          }
        );
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as LinkAnalyzerOverviewResponse & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to delete report (HTTP ${res.status})`
          );
        }
        applyOverview(payload);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to delete report."
        );
      } finally {
        setDeletingId(null);
      }
    },
    [applyOverview, onUnauthorized]
  );

  const selectedReport =
    history.find((item) => item.id === selectedReportId) ??
    history.find((item) => item.status === "completed") ??
    history[0] ??
    null;

  const handleCopyMarkdown = useCallback(async () => {
    if (!selectedReport?.markdown) return;
    try {
      await navigator.clipboard.writeText(selectedReport.markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard errors in non-secure contexts
    }
  }, [selectedReport]);

  const handleDownloadMarkdown = useCallback(() => {
    if (!selectedReport?.markdown) return;
    const blob = new Blob([selectedReport.markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const stamp = (selectedReport.completedAt || selectedReport.startedAt)
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const safeHost = selectedReport.hostname.replace(/[^a-zA-Z0-9._-]/g, "_");
    link.href = blobUrl;
    link.download = `${safeHost}-architecture-${stamp}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(blobUrl);
  }, [selectedReport]);

  const isBusy = Boolean(activeJob) || isSubmitting;
  const runtimeReady = availability?.available ?? true;

  return (
    <div className="space-y-6">
      {/* Intro Banner */}
      <div className="rounded-2xl border border-sky-500/35 dark:border-sky-500/30 bg-sky-500/10 dark:bg-sky-950/20 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
        <div className="flex items-start gap-3.5">
          <div className="p-2.5 rounded-xl bg-sky-500 text-white shrink-0 shadow-xs">
            <svg
              className="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
              <path d="M11 7a4 4 0 0 1 4 4" />
            </svg>
          </div>
          <div>
            <h2 className="text-sm font-bold text-zinc-900 dark:text-white">
              Link Analyzer
            </h2>
            <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
              Runs the{" "}
              <code className="font-mono px-1 py-0.5 rounded bg-white/70 dark:bg-zinc-900/80 text-zinc-800 dark:text-zinc-200">
                link-architecture-investigator
              </code>{" "}
              workflow asynchronously via bubblewrap-sandboxed{" "}
              <code className="font-mono px-1 py-0.5 rounded bg-white/70 dark:bg-zinc-900/80 text-zinc-800 dark:text-zinc-200">
                agy
              </code>{" "}
              to reverse-engineer hosting, backend APIs, media CDNs, frontend
              routes, and public repositories into a rendered Architecture
              Report.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono font-semibold border ${
              isLoading
                ? "bg-slate-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-zinc-300 dark:border-zinc-700"
                : runtimeReady
                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                  : "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isLoading
                  ? "bg-zinc-400"
                  : runtimeReady
                    ? "bg-emerald-500"
                    : "bg-rose-500"
              }`}
            />
            {isLoading
              ? "Checking runtime..."
              : runtimeReady
                ? "agy + bwrap Ready"
                : "Runtime Unavailable"}
          </span>
        </div>
      </div>

      {/* Availability Diagnostic Warning */}
      {!isLoading && availability && !availability.available && (
        <div className="p-4 rounded-2xl bg-amber-500/15 dark:bg-amber-950/25 border border-amber-500/35 text-amber-900 dark:text-amber-300 text-xs space-y-1">
          <p className="font-bold">Host runtime setup required</p>
          <p>{availability.reason}</p>
        </div>
      )}

      {/* Target URL Form Card */}
      <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs space-y-4">
        <div>
          <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
            Start Link Analysis Job
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Enter a public HTTP or HTTPS web URL. Private, loopback, and LAN
            addresses are blocked for SSRF protection. Investigations typically
            take 1–4 minutes (5-minute hard limit).
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <label htmlFor="link-analyzer-url" className="sr-only">
                Target public URL
              </label>
              <input
                id="link-analyzer-url"
                type="text"
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
                disabled={isBusy || !runtimeReady}
                placeholder="https://example.com/app"
                autoComplete="url"
                spellCheck={false}
                className="w-full rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2.5 text-sm font-mono text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-60"
              />
            </div>

            <button
              type="submit"
              disabled={isBusy || !runtimeReady || !targetUrl.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-sky-600 hover:bg-sky-500 active:bg-sky-700 text-white shadow-xs transition-colors disabled:opacity-50 cursor-pointer shrink-0"
            >
              {isBusy ? (
                <>
                  <svg
                    className="w-4 h-4 animate-spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    aria-hidden="true"
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                  <span>Analyzing...</span>
                </>
              ) : (
                <>
                  <svg
                    className="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.3-4.3" />
                  </svg>
                  <span>Analyze Link</span>
                </>
              )}
            </button>
          </div>

          <div>
            <label
              htmlFor="link-analyzer-focus"
              className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400 mb-1"
            >
              Optional focus note{" "}
              <span className="font-normal opacity-75">
                (isolated topic hint, max 300 chars)
              </span>
            </label>
            <input
              id="link-analyzer-focus"
              type="text"
              maxLength={300}
              value={focusNote}
              onChange={(e) => setFocusNote(e.target.value)}
              disabled={isBusy || !runtimeReady}
              placeholder="e.g. Focus on audio/video CDN, realtime channels, and auth provider"
              className="w-full rounded-xl border border-zinc-300/90 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2 text-xs text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-60"
            />
          </div>
        </form>

        {error && (
          <div className="p-3.5 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 text-rose-700 dark:text-rose-400 text-xs flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="underline font-medium shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Live Running Job Progress Panel */}
      {activeJob && (
        <div className="rounded-2xl border border-sky-500/40 dark:border-sky-500/35 bg-white dark:bg-zinc-900 p-5 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0">
              <div className="mt-0.5 p-2 rounded-xl bg-sky-500/15 text-sky-600 dark:text-sky-400 shrink-0">
                <svg
                  className="w-4 h-4 animate-spin"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-zinc-900 dark:text-white">
                    Link Analysis Job in Progress
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-bold bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
                    {formatDuration(elapsedMs || activeJob.durationMs)}
                  </span>
                </div>
                <p className="text-xs font-mono text-zinc-600 dark:text-zinc-400 truncate mt-0.5">
                  {activeJob.targetUrl}
                </p>
                {activeJob.currentStep && (
                  <p className="text-xs text-sky-700 dark:text-sky-300 font-medium mt-1">
                    {activeJob.currentStep}
                  </p>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleCancelActiveJob()}
              disabled={isCancelling}
              className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 transition-colors disabled:opacity-50 cursor-pointer shrink-0 self-start sm:self-auto"
            >
              {isCancelling ? "Cancelling..." : "Cancel Analysis"}
            </button>
          </div>

          {activeJob.steps.length > 0 && (
            <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3.5 space-y-1.5 max-h-48 overflow-y-auto">
              <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Live Investigation Steps
              </div>
              <ol className="space-y-1 text-xs font-mono">
                {activeJob.steps.map((step, idx) => {
                  const isLatest = idx === activeJob.steps.length - 1;
                  return (
                    <li
                      key={`${step.at}-${idx}`}
                      className={`flex items-start gap-2 ${
                        isLatest
                          ? "text-zinc-900 dark:text-zinc-100 font-semibold"
                          : "text-zinc-500 dark:text-zinc-400"
                      }`}
                    >
                      <span className="opacity-70 shrink-0">
                        [{formatShortTime(step.at)}]
                      </span>
                      <span className="break-words">{step.label}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
        </div>
      )}

      {/* Saved Architecture Reports History Selector */}
      {history.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              Saved Architecture Reports ({history.length}/20)
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {history.map((item) => {
              const isSelected = selectedReport?.id === item.id;
              const pill = getStatusPillStyle(item.status);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedReportId(item.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-mono border transition-colors cursor-pointer ${
                    isSelected
                      ? "bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100"
                      : "bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-800"
                  }`}
                >
                  <span className={`w-2 h-2 rounded-full ${pill.dotClass}`} />
                  <span className="max-w-[180px] truncate">{item.hostname}</span>
                  <span className="opacity-70">
                    ({formatShortTime(item.completedAt || item.startedAt)})
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Selected Report Card */}
      {selectedReport ? (
        <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xs overflow-hidden">
          <div className="px-6 py-4 border-b border-zinc-200/80 dark:border-zinc-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-slate-50/70 dark:bg-zinc-900/90">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                {(() => {
                  const pill = getStatusPillStyle(selectedReport.status);
                  return (
                    <span
                      className={`px-2.5 py-0.5 text-[11px] font-mono font-bold uppercase rounded-full border ${pill.badgeClass}`}
                    >
                      {pill.label}
                    </span>
                  );
                })()}
                <span className="text-xs font-mono font-semibold text-zinc-900 dark:text-white break-all">
                  {selectedReport.targetUrl}
                </span>
              </div>
              <p className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                {selectedReport.completedAt
                  ? `Finished ${formatDateTime(selectedReport.completedAt)}`
                  : `Started ${formatDateTime(selectedReport.startedAt)}`}{" "}
                • {formatDuration(selectedReport.durationMs)}
                {selectedReport.focusNote
                  ? ` • Focus: "${selectedReport.focusNote}"`
                  : ""}
              </p>
            </div>

            <div className="flex items-center gap-2 flex-wrap shrink-0">
              {selectedReport.markdown && (
                <>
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
                </>
              )}

              {selectedReport.status !== "running" && (
                <>
                  <button
                    type="button"
                    disabled={isBusy || !runtimeReady}
                    onClick={() => {
                      setTargetUrl(selectedReport.targetUrl);
                      setFocusNote(selectedReport.focusNote ?? "");
                      void startAnalysis(
                        selectedReport.targetUrl,
                        selectedReport.focusNote ?? ""
                      );
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    Re-analyze
                  </button>

                  <button
                    type="button"
                    disabled={deletingId === selectedReport.id}
                    onClick={() => void handleDeleteReport(selectedReport.id)}
                    className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {deletingId === selectedReport.id ? "Deleting..." : "Delete"}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="p-6">
            {selectedReport.markdown ? (
              viewMode === "rendered" ? (
                <MarkdownReport markdown={selectedReport.markdown} />
              ) : (
                <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-200 text-xs font-mono overflow-x-auto max-h-[70vh] border border-zinc-800 whitespace-pre-wrap break-words">
                  {selectedReport.markdown}
                </pre>
              )
            ) : selectedReport.status === "running" ? (
              <div className="py-10 text-center space-y-2">
                <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">
                  Generating Architecture Report...
                </p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  The rendered Markdown report and Mermaid architecture diagram
                  will appear here automatically once the job finishes.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs">
                  {selectedReport.error ||
                    "No Markdown report was produced for this job."}
                </div>
                {selectedReport.steps.length > 0 && (
                  <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-4 space-y-1.5">
                    <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      Recorded Steps
                    </div>
                    <ol className="space-y-1 text-xs font-mono text-zinc-600 dark:text-zinc-400">
                      {selectedReport.steps.map((step, idx) => (
                        <li key={`${step.at}-${idx}`}>
                          [{formatShortTime(step.at)}] {step.label}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        !activeJob && (
          <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 p-10 text-center space-y-2">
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
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.3-4.3" />
              </svg>
            </div>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
              No Architecture Report Yet
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
              Enter a public web application URL above and click{" "}
              <strong>Analyze Link</strong> to run{" "}
              <code className="font-mono text-zinc-700 dark:text-zinc-300">
                link-architecture-investigator
              </code>{" "}
              and render its full Architecture Report.
            </p>
          </div>
        )
      )}
    </div>
  );
}
