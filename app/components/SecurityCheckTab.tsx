"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type {
  SecurityCheckHistoryResponse,
  SecurityCheckReport,
} from "@/lib/security-check";
import { MarkdownReport } from "./MarkdownReport";

const emptySubscribe = () => () => {};

function getHttpsOriginSnapshot(): string | null {
  if (typeof window !== "undefined" && window.location.protocol === "https:") {
    return window.location.origin;
  }
  return null;
}

function getHttpsOriginServerSnapshot(): string | null {
  return null;
}

interface SecurityCheckTabProps {
  onUnauthorized: () => void;
  onSwitchToNormal: () => void;
}

export function SecurityCheckTab({
  onUnauthorized,
  onSwitchToNormal,
}: SecurityCheckTabProps) {
  const currentOriginHttps = useSyncExternalStore(
    emptySubscribe,
    getHttpsOriginSnapshot,
    getHttpsOriginServerSnapshot
  );
  const [targetUrl, setTargetUrl] = useState<string>(
    () => currentOriginHttps ?? ""
  );
  const [skipCt, setSkipCt] = useState<boolean>(false);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<SecurityCheckReport[]>([]);
  const [activeReport, setActiveReport] = useState<SecurityCheckReport | null>(
    null
  );
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState<boolean>(false);

  // Load recent scan history on mount
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/security-check", {
      cache: "no-store",
      credentials: "same-origin",
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as SecurityCheckHistoryResponse;
        if (cancelled) return;
        setHistory(data.history ?? []);
        if (data.history?.length) {
          setActiveReport((prev) => prev ?? data.history[0]);
          setTargetUrl((prev) => prev || data.history[0].targetUrl);
        }
      })
      .catch(() => {
        // Ignore initial history load errors
      });

    return () => {
      cancelled = true;
    };
  }, [onUnauthorized]);

  const handleRunCheck = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = targetUrl.trim();
      if (!trimmed) {
        setError("Please enter a web address (e.g. https://rpi.example.com).");
        return;
      }

      setError(null);
      setIsRunning(true);

      try {
        const res = await fetch("/api/security-check", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: trimmed, skipCt }),
        });

        if (res.status === 401) {
          onUnauthorized();
          return;
        }

        const payload = (await res.json()) as {
          report?: SecurityCheckReport;
          history?: SecurityCheckReport[];
          error?: string;
        };

        if (!res.ok || !payload.report) {
          throw new Error(payload?.error || `Security check failed (HTTP ${res.status})`);
        }

        setActiveReport(payload.report);
        setTargetUrl(payload.report.targetUrl);
        if (Array.isArray(payload.history)) {
          setHistory(payload.history);
        }
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to run security check."
        );
      } finally {
        setIsRunning(false);
      }
    },
    [targetUrl, skipCt, onUnauthorized]
  );

  const handleCopyMarkdown = useCallback(async () => {
    if (!activeReport) return;
    try {
      await navigator.clipboard.writeText(activeReport.markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard errors in non-secure contexts
    }
  }, [activeReport]);

  const handleDownloadMarkdown = useCallback(() => {
    if (!activeReport) return;
    const blob = new Blob([activeReport.markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const stamp = activeReport.checkedAt.replace(/[:.]/g, "-").slice(0, 19);
    link.href = blobUrl;
    link.download = `security-report-${activeReport.hostname}-${stamp}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(blobUrl);
  }, [activeReport]);

  return (
    <div className="space-y-6">
      {/* Admin Mode Banner */}
      <div className="rounded-2xl border border-amber-500/40 dark:border-amber-500/35 bg-amber-500/10 dark:bg-amber-950/20 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
        <div className="flex items-start gap-3.5">
          <div className="p-2.5 rounded-xl bg-amber-500 text-zinc-950 shrink-0 shadow-xs">
            <svg
              className="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm font-bold text-zinc-900 dark:text-white">
                Security Posture Check Suite
              </h2>
              <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/35">
                Admin Only
              </span>
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
              Runs{" "}
              <code className="font-mono px-1 py-0.5 rounded bg-white/70 dark:bg-zinc-900/80 text-zinc-800 dark:text-zinc-200">
                scripts/security-check.mjs
              </code>{" "}
              against a public HTTPS web address to verify TLS, Cloudflare
              Access, API auth, security headers, CORS, and sensitive path
              protection.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onSwitchToNormal}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-200 border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors shrink-0 self-start sm:self-auto cursor-pointer"
        >
          <svg
            className="w-3.5 h-3.5 text-sky-500"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <span>Lock &amp; Switch to Normal</span>
        </button>
      </div>

      {/* Target URL Runner Portlet */}
      <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
              Run Security Check
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Enter a public HTTPS domain or URL. Private/loopback addresses are
              blocked for safety.
            </p>
          </div>

          {currentOriginHttps && (
            <button
              type="button"
              onClick={() => setTargetUrl(currentOriginHttps)}
              disabled={isRunning}
              className="text-xs font-medium px-3 py-1.5 rounded-xl border border-zinc-200/90 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700 transition-colors cursor-pointer disabled:opacity-50"
            >
              Use Current Site ({new URL(currentOriginHttps).hostname})
            </button>
          )}
        </div>

        <form onSubmit={handleRunCheck} className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <label htmlFor="security-check-url" className="sr-only">
                Target HTTPS web address
              </label>
              <input
                id="security-check-url"
                type="text"
                value={targetUrl}
                onChange={(e) => setTargetUrl(e.target.value)}
                disabled={isRunning}
                placeholder="https://rpi.example.com"
                autoComplete="url"
                spellCheck={false}
                className="w-full rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2.5 text-sm font-mono text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-60"
              />
            </div>

            <button
              type="submit"
              disabled={isRunning || !targetUrl.trim()}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-400 active:bg-amber-600 text-zinc-950 shadow-xs transition-colors disabled:opacity-50 cursor-pointer shrink-0"
            >
              {isRunning ? (
                <>
                  <svg
                    className="w-4 h-4 animate-spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                  <span>Scanning...</span>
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
                  >
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                  <span>Run Security Check</span>
                </>
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={skipCt}
                onChange={(e) => setSkipCt(e.target.checked)}
                disabled={isRunning}
                className="rounded border-zinc-300 dark:border-zinc-700 text-amber-500 focus:ring-amber-500"
              />
              <span>
                Skip Certificate Transparency (<code>crt.sh</code>) lookup for
                faster scans
              </span>
            </label>

            {isRunning && (
              <span className="text-xs text-amber-700 dark:text-amber-400 font-medium">
                Running TLS, API auth, header, CORS &amp; DNS checks (usually
                2–15s)...
              </span>
            )}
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

      {/* Recent Scan History Selector */}
      {history.length > 1 && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            Recent Scans:
          </span>
          {history.map((item) => {
            const isSelected = activeReport?.id === item.id;
            const dotClass =
              item.overallStatus === "fail"
                ? "bg-rose-500"
                : item.overallStatus === "warn"
                  ? "bg-amber-500"
                  : "bg-emerald-500";
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveReport(item)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-mono border transition-colors cursor-pointer ${
                  isSelected
                    ? "bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100"
                    : "bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-800"
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${dotClass}`} />
                <span>{item.hostname}</span>
                <span className="opacity-70">
                  ({new Date(item.checkedAt).toLocaleTimeString()})
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Active Report Summary + Markdown View */}
      {activeReport ? (
        <div className="space-y-6">
          {/* KPI Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 dark:bg-emerald-950/20 p-4 shadow-xs">
              <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                Passed
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-emerald-700 dark:text-emerald-300">
                {activeReport.counts.pass}
              </div>
            </div>

            <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 dark:bg-amber-950/20 p-4 shadow-xs">
              <span className="text-xs font-semibold text-amber-800 dark:text-amber-400">
                Warnings
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-amber-800 dark:text-amber-300">
                {activeReport.counts.warn}
              </div>
            </div>

            <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 dark:bg-rose-950/20 p-4 shadow-xs">
              <span className="text-xs font-semibold text-rose-700 dark:text-rose-400">
                Failures
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-rose-700 dark:text-rose-300">
                {activeReport.counts.fail}
              </div>
            </div>

            <div className="rounded-2xl border border-sky-500/30 bg-sky-500/10 dark:bg-sky-950/20 p-4 shadow-xs">
              <span className="text-xs font-semibold text-sky-700 dark:text-sky-400">
                Informational
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-sky-700 dark:text-sky-300">
                {activeReport.counts.info}
              </div>
            </div>
          </div>

          {/* Rendered / Raw Markdown Report Card */}
          <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xs overflow-hidden">
            <div className="px-6 py-4 border-b border-zinc-200/80 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/70 dark:bg-zinc-900/90">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className={`px-2.5 py-0.5 text-[11px] font-mono font-bold uppercase rounded-full border ${
                      activeReport.overallStatus === "fail"
                        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35"
                        : activeReport.overallStatus === "warn"
                          ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35"
                          : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35"
                    }`}
                  >
                    {activeReport.overallStatus === "fail"
                      ? "Action Required"
                      : activeReport.overallStatus === "warn"
                        ? "Good With Warnings"
                        : "All Passed"}
                  </span>
                  <span className="text-xs font-mono font-semibold text-zinc-900 dark:text-white">
                    {activeReport.targetUrl}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                  Checked {new Date(activeReport.checkedAt).toLocaleString()} •{" "}
                  {(activeReport.durationMs / 1000).toFixed(2)}s
                  {activeReport.skipCt ? " • CT lookup skipped" : ""}
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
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
              </div>
            </div>

            <div className="p-6">
              {viewMode === "rendered" ? (
                <MarkdownReport markdown={activeReport.markdown} />
              ) : (
                <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-200 text-xs font-mono overflow-x-auto max-h-[70vh] border border-zinc-800 whitespace-pre-wrap break-words">
                  {activeReport.markdown}
                </pre>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/40 p-10 text-center space-y-2">
          <div className="mx-auto w-11 h-11 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 flex items-center justify-center">
            <svg
              className="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              <path d="m9 12 2 2 4-4" />
            </svg>
          </div>
          <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
            No Security Report Yet
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
            Enter a public HTTPS address above (for example{" "}
            <code className="font-mono text-zinc-700 dark:text-zinc-300">
              https://rpi.example.com
            </code>
            ) and click <strong>Run Security Check</strong> to generate a
            rendered Markdown posture report.
          </p>
        </div>
      )}
    </div>
  );
}
