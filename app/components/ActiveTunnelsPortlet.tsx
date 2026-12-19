"use client";

import { useState, type ReactNode } from "react";
import type {
  TunnelEntry,
  TunnelSource,
  TunnelState,
  TunnelsTelemetry,
} from "@/lib/tunnels";

type SourceFilter = "all" | "host" | "docker";

interface ActiveTunnelsPortletProps {
  tunnels: TunnelsTelemetry | undefined;
  cardFrameClass: string;
  headerIcon: ReactNode;
  headerControls: ReactNode;
}

const SOURCE_META: Record<
  TunnelSource,
  { label: string; badgeClass: string }
> = {
  systemd: {
    label: "System",
    badgeClass:
      "bg-indigo-500/15 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/30 dark:border-indigo-500/20",
  },
  docker: {
    label: "Docker",
    badgeClass:
      "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/30 dark:border-sky-500/20",
  },
  process: {
    label: "Process",
    badgeClass:
      "bg-amber-500/15 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 dark:border-amber-500/20",
  },
  interface: {
    label: "Interface",
    badgeClass:
      "bg-teal-500/15 dark:bg-teal-500/10 text-teal-700 dark:text-teal-300 border-teal-500/30 dark:border-teal-500/20",
  },
};

const STATE_META: Record<
  TunnelState,
  { label: string; dotClass: string; badgeClass: string }
> = {
  active: {
    label: "Active",
    dotClass: "bg-emerald-500",
    badgeClass:
      "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20",
  },
  degraded: {
    label: "Degraded",
    dotClass: "bg-amber-500",
    badgeClass:
      "bg-amber-500/15 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 dark:border-amber-500/20",
  },
  failed: {
    label: "Failed",
    dotClass: "bg-rose-500",
    badgeClass:
      "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30",
  },
  stopped: {
    label: "Stopped",
    dotClass: "bg-zinc-400 dark:bg-zinc-500",
    badgeClass:
      "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20",
  },
};

function matchesFilter(entry: TunnelEntry, filter: SourceFilter): boolean {
  if (filter === "all") return true;
  if (filter === "docker") return entry.source === "docker";
  return entry.source !== "docker";
}

export function ActiveTunnelsPortlet({
  tunnels,
  cardFrameClass,
  headerIcon,
  headerControls,
}: ActiveTunnelsPortletProps) {
  const [filter, setFilter] = useState<SourceFilter>("all");

  const activeCount = tunnels?.activeCount ?? 0;
  const degradedCount = tunnels?.degradedCount ?? 0;
  const failedCount = tunnels?.failedCount ?? 0;
  const stoppedCount = tunnels?.stoppedCount ?? 0;
  const totalCount = tunnels?.totalCount ?? 0;
  const hostCount = tunnels?.hostCount ?? 0;
  const dockerCount = tunnels?.dockerCount ?? 0;
  const allEntries = tunnels?.tunnels ?? [];
  const visibleEntries = allEntries.filter((e) => matchesFilter(e, filter));

  const runningCount = activeCount + degradedCount;
  const hasOutage = failedCount > 0 || (totalCount > 0 && runningCount === 0);
  const hasWarning = !hasOutage && (degradedCount > 0 || stoppedCount > 0);

  const summaryBadgeClass =
    totalCount === 0
      ? "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20"
      : hasOutage
        ? "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30 font-bold"
        : hasWarning
          ? "bg-amber-500/15 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30 dark:border-amber-500/20"
          : "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20";

  return (
    <div className={`${cardFrameClass} p-6 flex flex-col justify-between`}>
      <div>
        <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
          <div>
            <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
              {headerIcon}
              Active Tunnels
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 mt-1">
              <span
                className={`text-[11px] font-mono px-2 py-0.5 rounded-full border ${summaryBadgeClass}`}
              >
                {totalCount > 0
                  ? `${activeCount}/${totalCount} Active`
                  : "0 Detected"}
              </span>
              {failedCount > 0 && (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/35 dark:border-rose-500/30 font-bold">
                  {failedCount} Failed
                </span>
              )}
              {stoppedCount > 0 && (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-amber-500/15 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30 dark:border-amber-500/20">
                  {stoppedCount} Stopped
                </span>
              )}
            </div>
          </div>
          {headerControls}
        </div>

        {hostCount > 0 && dockerCount > 0 && (
          <div className="mt-3 flex items-center gap-1.5">
            {(
              [
                { id: "all", label: `All (${totalCount})` },
                { id: "host", label: `System (${hostCount})` },
                { id: "docker", label: `Docker (${dockerCount})` },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors cursor-pointer ${
                  filter === opt.id
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800/80 dark:text-zinc-400 dark:hover:bg-zinc-800"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}

        <div className="mt-3.5 space-y-2.5 max-h-72 overflow-y-auto pr-1">
          {visibleEntries.length > 0 ? (
            visibleEntries.map((entry) => {
              const srcMeta = SOURCE_META[entry.source];
              const stMeta = STATE_META[entry.state];
              const isAlertRow =
                entry.state === "failed" || entry.state === "stopped";
              return (
                <div
                  key={entry.id}
                  className={`p-3 rounded-xl border ${
                    entry.state === "failed"
                      ? "border-rose-500/35 dark:border-rose-500/25 bg-rose-500/5"
                      : entry.state === "stopped"
                        ? "border-amber-500/30 dark:border-amber-500/20 bg-amber-500/5"
                        : "border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${stMeta.dotClass}`}
                      />
                      <span className="font-mono font-bold text-xs text-zinc-900 dark:text-white truncate">
                        {entry.name}
                      </span>
                    </div>
                    <span
                      className={`text-[10px] font-mono font-semibold uppercase px-2 py-0.5 rounded-full border shrink-0 ${stMeta.badgeClass}`}
                    >
                      {stMeta.label}
                    </span>
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                      className={`text-[10px] font-mono font-medium px-1.5 py-0.5 rounded-md border ${srcMeta.badgeClass}`}
                    >
                      {srcMeta.label}
                    </span>
                    <span className="text-[10px] font-medium text-zinc-600 dark:text-zinc-300">
                      {entry.providerLabel}
                    </span>
                    {entry.protocol && (
                      <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded-md bg-zinc-200/70 dark:bg-zinc-700/60 text-zinc-700 dark:text-zinc-300">
                        {entry.protocol}
                      </span>
                    )}
                    {entry.interfaceName && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-teal-500/10 text-teal-700 dark:text-teal-300 border border-teal-500/20">
                        {entry.interfaceName}
                      </span>
                    )}
                    {typeof entry.haConnections === "number" && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                        {entry.haConnections} HA
                      </span>
                    )}
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                    <span className="truncate">
                      {entry.uptime || entry.statusText}
                    </span>
                    {entry.edgeLocations && entry.edgeLocations.length > 0 ? (
                      <span className="text-zinc-600 dark:text-zinc-300 truncate">
                        PoP: {entry.edgeLocations.join(", ")}
                      </span>
                    ) : entry.image ? (
                      <span className="truncate max-w-[180px]">
                        {entry.image}
                      </span>
                    ) : entry.detail && isAlertRow ? (
                      <span className="truncate">{entry.detail}</span>
                    ) : null}
                  </div>
                </div>
              );
            })
          ) : tunnels?.note ? (
            <div className="p-3.5 rounded-xl bg-sky-500/15 dark:bg-sky-500/10 border border-sky-500/30 dark:border-sky-500/20 text-xs text-sky-800 dark:text-sky-300 font-mono">
              {tunnels.note}
            </div>
          ) : (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              No active or configured tunnels/VPNs detected on this Raspberry Pi.
            </p>
          )}

          {visibleEntries.length > 0 && tunnels?.note && (
            <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-800 dark:text-amber-300">
              {tunnels.note}
            </div>
          )}
        </div>
      </div>

      <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
        <span>Sources</span>
        <span className="font-mono">
          {hostCount} System · {dockerCount} Docker
        </span>
      </div>
    </div>
  );
}
