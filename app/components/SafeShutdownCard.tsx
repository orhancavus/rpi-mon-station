"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  SafeShutdownCancelResult,
  SafeShutdownMode,
  SafeShutdownPreflight,
  SafeShutdownScheduleResult,
} from "@/lib/safe-shutdown";

interface SafeShutdownCardProps {
  onUnauthorized: () => void;
}

type ActiveExecutionState =
  | {
      phase: "countdown";
      mode: SafeShutdownMode;
      secondsLeft: number;
    }
  | {
      phase: "executing";
      mode: SafeShutdownMode;
    }
  | {
      phase: "reconnected";
      mode: "reboot";
    };

export function SafeShutdownCard({ onUnauthorized }: SafeShutdownCardProps) {
  const [preflight, setPreflight] = useState<SafeShutdownPreflight | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [pendingConfirmMode, setPendingConfirmMode] =
    useState<SafeShutdownMode | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [showContainers, setShowContainers] = useState<boolean>(false);
  const [execution, setExecution] = useState<ActiveExecutionState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadPreflight = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const res = await fetch("/api/safe-shutdown", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(
            payload?.error || `Failed to load preflight (HTTP ${res.status})`
          );
        }
        const data = (await res.json()) as SafeShutdownPreflight;
        setPreflight(data);
        setError(null);

        if (data.pendingJob.active && data.pendingJob.mode) {
          setExecution((prev) =>
            prev
              ? prev
              : {
                  phase: "countdown",
                  mode: data.pendingJob.mode as SafeShutdownMode,
                  secondsLeft: data.pendingJob.delaySeconds,
                }
          );
        } else if (data.pendingJob.running && data.pendingJob.mode) {
          setExecution({
            phase: "executing",
            mode: data.pendingJob.mode,
          });
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load Safe Shutdown preflight."
        );
      } finally {
        setLoading(false);
        if (!silent) setRefreshing(false);
      }
    },
    [onUnauthorized]
  );

  // Initial preflight fetch (React 19 safe async IIFE)
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/safe-shutdown", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          throw new Error(
            payload?.error || `Failed to load preflight (HTTP ${res.status})`
          );
        }
        const data = (await res.json()) as SafeShutdownPreflight;
        if (!active) return;
        setPreflight(data);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load Safe Shutdown preflight."
        );
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [onUnauthorized]);

  // 1-second countdown timer while a Detached Shutdown Job is pending
  useEffect(() => {
    if (!execution || execution.phase !== "countdown") return;
    if (execution.secondsLeft <= 0) {
      const t = setTimeout(() => {
        setExecution({ phase: "executing", mode: execution.mode });
      }, 0);
      return () => clearTimeout(t);
    }
    const timer = setTimeout(() => {
      setExecution((prev) => {
        if (!prev || prev.phase !== "countdown") return prev;
        if (prev.secondsLeft <= 1) {
          return { phase: "executing", mode: prev.mode };
        }
        return { ...prev, secondsLeft: prev.secondsLeft - 1 };
      });
    }, 1000);
    return () => clearTimeout(timer);
  }, [execution]);

  // Auto-reconnect polling via /api/ping after a Safe Reboot begins
  useEffect(() => {
    if (!execution || execution.phase !== "executing" || execution.mode !== "reboot") {
      return;
    }
    let active = true;
    let sawOffline = false;
    const startMs = Date.now();

    const interval = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch("/api/ping", {
            cache: "no-store",
            signal: AbortSignal.timeout(2500),
          });
          if (!active) return;
          // Wait at least 15s (or until we observed the host drop) before declaring reconnected
          if (res.ok && (sawOffline || Date.now() - startMs >= 20_000)) {
            setExecution({ phase: "reconnected", mode: "reboot" });
            setFeedback("Raspberry Pi has rebooted and is back online.");
            void loadPreflight(true);
          }
        } catch {
          sawOffline = true;
        }
      })();
    }, 3000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [execution, loadPreflight]);

  const handleOpenConfirm = async (mode: SafeShutdownMode) => {
    setError(null);
    setFeedback(null);
    setPendingConfirmMode(mode);
    await loadPreflight(false);
  };

  const handleConfirmSchedule = async (mode: SafeShutdownMode) => {
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/safe-shutdown", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: mode }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const payload = (await res.json()) as SafeShutdownScheduleResult & {
        error?: string;
      };
      if (!res.ok || !payload.scheduled) {
        throw new Error(
          payload.error || `Failed to schedule ${mode} (HTTP ${res.status}).`
        );
      }
      setPendingConfirmMode(null);
      setExecution({
        phase: "countdown",
        mode: payload.mode,
        secondsLeft: payload.delaySeconds,
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Failed to schedule ${mode}.`
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelScheduled = async () => {
    setCancelling(true);
    setError(null);
    try {
      const res = await fetch("/api/safe-shutdown", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel" }),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const payload = (await res.json()) as SafeShutdownCancelResult & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(
          payload.error || `Failed to cancel shutdown (HTTP ${res.status}).`
        );
      }
      if (payload.cancelled) {
        setExecution(null);
        setFeedback(payload.message);
        void loadPreflight(true);
      } else if (payload.alreadyRunning) {
        setExecution((prev) =>
          prev
            ? { phase: "executing", mode: prev.mode === "reboot" ? "reboot" : "shutdown" }
            : { phase: "executing", mode: "shutdown" }
        );
        setError(payload.message);
      } else {
        setExecution(null);
        setFeedback(payload.message);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to cancel scheduled job."
      );
    } finally {
      setCancelling(false);
    }
  };

  const ready = Boolean(preflight?.helperInstalled && preflight?.sudoReady);
  const totalTunnels =
    (preflight?.activeSystemdTunnels.length ?? 0) +
    (preflight?.dockerTunnelContainers.length ?? 0);
  const totalContainers = preflight?.otherDockerContainers.length ?? 0;
  const totalAppServices = preflight?.activeAppServices.length ?? 0;

  return (
    <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white">
              Safe Shutdown &amp; Safe Reboot
            </h3>
            {preflight && (
              <span
                className={`px-2 py-0.5 text-[10px] font-semibold rounded-full border ${
                  ready
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/25"
                    : "bg-amber-500/15 text-amber-800 dark:text-amber-400 border-amber-500/30"
                }`}
              >
                {ready
                  ? `${totalTunnels} tunnel${totalTunnels === 1 ? "" : "s"} · ${totalContainers} container${totalContainers === 1 ? "" : "s"}`
                  : "Helper Setup Required"}
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Gracefully closes all host and Docker Cloudflare Tunnels, flushes{" "}
            <code className="font-mono">rpi_stat</code> state, stops running
            Docker containers, and syncs disks before powering off or rebooting.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadPreflight(false)}
          disabled={refreshing || loading}
          className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800/80 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors self-start shrink-0 cursor-pointer disabled:opacity-50 active:scale-95"
        >
          {refreshing ? "Checking..." : "Refresh Preflight"}
        </button>
      </div>

      {error && (
        <div className="rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {feedback && (
        <div className="rounded-xl bg-emerald-500/15 dark:bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-300">
          {feedback}
        </div>
      )}

      {preflight && !ready && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3.5 text-xs text-amber-900 dark:text-amber-300 space-y-1.5">
          <p className="font-semibold">
            Privileged helper not ready on this host.
          </p>
          <p>
            Install{" "}
            <code className="font-mono">/usr/local/sbin/rpi-safe-shutdown</code>{" "}
            from <code className="font-mono">scripts/safe-shutdown.sh</code> and
            configure{" "}
            <code className="font-mono">/etc/sudoers.d/rpi-safe-shutdown</code>{" "}
            for passwordless allowlisted subcommands.
          </p>
        </div>
      )}

      {/* ACTIVE DETACHED JOB COUNTDOWN / EXECUTION BANNER */}
      {execution?.phase === "countdown" && (
        <div className="rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/40 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-ping" />
                <span className="text-sm font-bold text-rose-800 dark:text-rose-300">
                  {execution.mode === "reboot"
                    ? "Safe Reboot"
                    : "Safe Shutdown"}{" "}
                  starting in{" "}
                  <span className="font-mono">{execution.secondsLeft}s</span>
                </span>
              </div>
              <p className="text-xs text-rose-700 dark:text-rose-300/90">
                Detached timer is armed. Click Cancel now to abort before
                tunnels, containers, or the RTC wakealarm are touched.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleCancelScheduled()}
              disabled={cancelling}
              className="px-4 py-2 rounded-xl text-xs font-bold bg-zinc-900 hover:bg-zinc-800 dark:bg-white dark:hover:bg-zinc-200 text-white dark:text-zinc-900 shadow-xs transition-colors shrink-0 cursor-pointer disabled:opacity-50 active:scale-95"
            >
              {cancelling
                ? "Cancelling..."
                : `Cancel ${execution.mode === "reboot" ? "Reboot" : "Shutdown"}`}
            </button>
          </div>
        </div>
      )}

      {execution?.phase === "executing" && (
        <div className="rounded-xl bg-amber-500/15 dark:bg-amber-500/10 border border-amber-500/35 p-4 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-amber-500 animate-pulse" />
            <span className="text-sm font-bold text-amber-900 dark:text-amber-300">
              {execution.mode === "reboot"
                ? "Safe Reboot in progress — waiting for Raspberry Pi to reconnect..."
                : "Safe Shutdown in progress — closing tunnels, containers, and powering off..."}
            </span>
          </div>
          <p className="text-xs text-amber-800 dark:text-amber-300/90">
            {execution.mode === "reboot"
              ? "Tunnels and services are shutting down cleanly. This page is polling /api/ping every 3 seconds and will confirm when the Pi is back online."
              : "Cloudflare Tunnels and services are closing cleanly. Remote access will remain offline until the Raspberry Pi is powered back on."}
          </p>
        </div>
      )}

      {/* ACTION BUTTONS */}
      {!pendingConfirmMode && execution?.phase !== "countdown" && execution?.phase !== "executing" && (
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleOpenConfirm("shutdown")}
            disabled={!ready || loading}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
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
              <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
              <line x1="12" y1="2" x2="12" y2="12" />
            </svg>
            <span>Safe Shutdown</span>
          </button>

          <button
            type="button"
            onClick={() => void handleOpenConfirm("reboot")}
            disabled={!ready || loading}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-300 border border-amber-500/35 transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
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
              <path d="M21 2v6h-6" />
              <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
              <path d="M3 22v-6h6" />
              <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            </svg>
            <span>Safe Reboot</span>
          </button>

          {preflight?.rtcWakealarmArmed && (
            <span className="text-[11px] font-mono text-amber-700 dark:text-amber-400">
              RTC wakealarm currently armed (cleared on Safe Shutdown)
            </span>
          )}
        </div>
      )}

      {/* TWO-STEP INLINE CONFIRMATION + LIVE SHUTDOWN PREFLIGHT */}
      {pendingConfirmMode && preflight && (
        <div className="rounded-xl bg-rose-500/10 dark:bg-rose-500/10 border border-rose-500/35 p-4 space-y-3">
          <div className="space-y-1">
            <h4 className="text-xs sm:text-sm font-bold text-rose-800 dark:text-rose-300">
              {pendingConfirmMode === "reboot"
                ? "Confirm Safe Reboot — Live Shutdown Preflight"
                : "Confirm Safe Shutdown — Live Shutdown Preflight"}
            </h4>
            <p className="text-xs text-rose-700 dark:text-rose-300/90">
              {pendingConfirmMode === "reboot"
                ? "The host will close tunnels and containers cleanly after a 5-second cancellable countdown, then reboot."
                : "Remote access will remain unavailable until the Raspberry Pi is powered back on. Any armed RTC wakealarm will be cleared so the Pi stays off."}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
            <div className="rounded-xl bg-white/90 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-zinc-800 p-3 space-y-1">
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                1. Cloudflare Tunnels ({totalTunnels})
              </div>
              {totalTunnels === 0 ? (
                <p className="font-mono text-[11px] text-zinc-500">None active</p>
              ) : (
                <ul className="font-mono text-[11px] text-zinc-800 dark:text-zinc-200 space-y-0.5">
                  {preflight.activeSystemdTunnels.map((u) => (
                    <li key={u} className="truncate">
                      {u}
                    </li>
                  ))}
                  {preflight.dockerTunnelContainers.map((c) => (
                    <li key={c} className="truncate">
                      {c}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-xl bg-white/90 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-zinc-800 p-3 space-y-1">
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                2. Host Services ({totalAppServices})
              </div>
              {totalAppServices === 0 ? (
                <p className="font-mono text-[11px] text-zinc-500">None active</p>
              ) : (
                <ul className="font-mono text-[11px] text-zinc-800 dark:text-zinc-200 space-y-0.5">
                  {preflight.activeAppServices.map((u) => (
                    <li key={u} className="truncate">
                      {u}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-xl bg-white/90 dark:bg-zinc-950/70 border border-slate-200/80 dark:border-zinc-800 p-3 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  3. Docker Containers ({totalContainers})
                </span>
                {totalContainers > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowContainers((v) => !v)}
                    className="text-[10px] font-semibold text-sky-700 dark:text-sky-400 hover:underline cursor-pointer"
                  >
                    {showContainers ? "Hide" : "List"}
                  </button>
                )}
              </div>
              <p className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300">
                {totalContainers === 0
                  ? "No running containers"
                  : `${totalContainers} running (30s graceful stop)`}
              </p>
              {showContainers && totalContainers > 0 && (
                <ul className="pt-1 max-h-28 overflow-y-auto font-mono text-[10px] text-zinc-600 dark:text-zinc-400 space-y-0.5 border-t border-slate-100 dark:border-zinc-800">
                  {preflight.otherDockerContainers.map((c) => (
                    <li key={c} className="truncate">
                      {c}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => void handleConfirmSchedule(pendingConfirmMode)}
              disabled={submitting}
              className="px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
            >
              {submitting
                ? "Scheduling..."
                : pendingConfirmMode === "reboot"
                  ? "Confirm Safe Reboot (5s delay)"
                  : "Confirm Safe Shutdown (5s delay)"}
            </button>
            <button
              type="button"
              onClick={() => setPendingConfirmMode(null)}
              disabled={submitting}
              className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-200/90 hover:bg-slate-300/90 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 transition-colors cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
