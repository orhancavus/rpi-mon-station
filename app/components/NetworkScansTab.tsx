"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  RemoteAgentRecord,
  RemoteNetworkScanRecord,
  RemoteNetworkScanSummary,
  RemoteScanJob,
  RemoteScanProfile,
  RemoteScansOverviewResponse,
} from "@/lib/remote-scans";
import { MarkdownReport } from "./MarkdownReport";

const emptySubscribe = () => () => {};

function getOriginSnapshot(): string {
  if (typeof window !== "undefined") {
    return window.location.origin;
  }
  return "https://<your-rpi-mon-station-url>";
}

function getOriginServerSnapshot(): string {
  return "https://<your-rpi-mon-station-url>";
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

interface NetworkScansTabProps {
  onUnauthorized: () => void;
}

export function NetworkScansTab({ onUnauthorized }: NetworkScansTabProps) {
  const currentOrigin = useSyncExternalStore(
    emptySubscribe,
    getOriginSnapshot,
    getOriginServerSnapshot
  );

  const [overview, setOverview] = useState<RemoteScansOverviewResponse | null>(
    null
  );
  const [isLoadingOverview, setIsLoadingOverview] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [networkLabelInput, setNetworkLabelInput] = useState<string>("");
  const [profile, setProfile] = useState<RemoteScanProfile>("standard");
  const [isTriggering, setIsTriggering] = useState<boolean>(false);
  const [triggerError, setTriggerError] = useState<string | null>(null);

  const [selectedScanId, setSelectedScanId] = useState<string | null>(null);
  const [activeScan, setActiveScan] = useState<RemoteNetworkScanRecord | null>(
    null
  );
  const [isLoadingScan, setIsLoadingScan] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isDeletingId, setIsDeletingId] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<"hosts" | "markdown" | "raw">(
    "hosts"
  );
  const [hostFilter, setHostFilter] = useState<string>("");
  const [showSetupGuide, setShowSetupGuide] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const lastCompletedJobScanRef = useRef<string | null>(null);
  const selectedScanIdRef = useRef<string | null>(null);

  const loadScanDetail = useCallback(
    async (scanId: string) => {
      selectedScanIdRef.current = scanId;
      setSelectedScanId(scanId);
      setIsLoadingScan(true);
      try {
        const res = await fetch(
          `/api/network-scans/${encodeURIComponent(scanId)}`,
          {
            cache: "no-store",
            credentials: "same-origin",
          }
        );
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(
            payload.error || `Failed to load scan (HTTP ${res.status})`
          );
        }
        const payload = (await res.json()) as {
          scan: RemoteNetworkScanRecord;
        };
        setActiveScan(payload.scan);
        if (payload.scan.hosts.length > 0) {
          setViewMode("hosts");
        } else if (payload.scan.markdown) {
          setViewMode("markdown");
        } else {
          setViewMode("raw");
        }
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to load scan details."
        );
      } finally {
        setIsLoadingScan(false);
      }
    },
    [onUnauthorized]
  );

  const applyOverviewPayload = useCallback(
    (payload: RemoteScansOverviewResponse) => {
      setOverview(payload);
      setError(null);

      // Auto-select first online agent if none selected
      setSelectedAgentId((prev) => {
        if (prev && payload.agents.some((a) => a.agentId === prev)) {
          return prev;
        }
        const online = payload.agents.find((a) => a.status === "online");
        return online?.agentId ?? payload.agents[0]?.agentId ?? "";
      });

      // If a job just completed and produced a new scanId, auto-open it
      const latestCompletedJob = payload.jobs.find(
        (j) => j.status === "completed" && j.scanId
      );
      if (
        latestCompletedJob?.scanId &&
        latestCompletedJob.scanId !== lastCompletedJobScanRef.current
      ) {
        lastCompletedJobScanRef.current = latestCompletedJob.scanId;
        void loadScanDetail(latestCompletedJob.scanId);
        return;
      }

      // Auto-load newest scan on initial mount
      if (!selectedScanIdRef.current && payload.scans.length > 0) {
        void loadScanDetail(payload.scans[0].id);
      }
    },
    [loadScanDetail]
  );

  const fetchOverview = useCallback(
    async (silent = false) => {
      try {
        const res = await fetch("/api/network-scans", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as RemoteScansOverviewResponse & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to load network scans (HTTP ${res.status})`
          );
        }
        applyOverviewPayload(payload);
      } catch (err) {
        if (!silent) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to load remote network scans."
          );
        }
      } finally {
        if (!silent) {
          setIsLoadingOverview(false);
        }
      }
    },
    [applyOverviewPayload, onUnauthorized]
  );

  const handleManualRefresh = useCallback(() => {
    setIsLoadingOverview(true);
    void fetchOverview(false);
  }, [fetchOverview]);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/network-scans", {
      cache: "no-store",
      credentials: "same-origin",
    })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as RemoteScansOverviewResponse & {
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to load network scans (HTTP ${res.status})`
          );
        }
        applyOverviewPayload(payload);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : "Failed to load remote network scans."
        );
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingOverview(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [applyOverviewPayload, onUnauthorized]);

  const hasInFlightJob = useMemo(
    () =>
      Boolean(
        overview?.jobs.some(
          (j) => j.status === "queued" || j.status === "running"
        )
      ),
    [overview]
  );

  // Fast-poll while a remote job is running, otherwise gentle background refresh
  useEffect(() => {
    const intervalMs = hasInFlightJob ? 2500 : 12000;
    const timer = window.setInterval(() => {
      void fetchOverview(true);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [fetchOverview, hasInFlightJob]);

  const selectedAgent: RemoteAgentRecord | undefined = useMemo(
    () => overview?.agents.find((a) => a.agentId === selectedAgentId),
    [overview, selectedAgentId]
  );

  const handleTriggerScan = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!selectedAgentId) {
        setTriggerError("Select an online remote agent first.");
        return;
      }

      setTriggerError(null);
      setIsTriggering(true);
      try {
        const res = await fetch("/api/network-scans/jobs", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agentId: selectedAgentId,
            networkLabel:
              networkLabelInput.trim() ||
              selectedAgent?.wifiSsid ||
              selectedAgent?.networkLabel ||
              undefined,
            profile,
          }),
        });
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as {
          job?: RemoteScanJob;
          overview?: RemoteScansOverviewResponse;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to queue scan job (HTTP ${res.status})`
          );
        }
        if (payload.overview) {
          setOverview(payload.overview);
        } else {
          void fetchOverview(true);
        }
      } catch (err) {
        setTriggerError(
          err instanceof Error ? err.message : "Failed to trigger remote scan."
        );
      } finally {
        setIsTriggering(false);
      }
    },
    [
      fetchOverview,
      networkLabelInput,
      onUnauthorized,
      profile,
      selectedAgent,
      selectedAgentId,
    ]
  );

  const handleDeleteScan = useCallback(
    async (scanId: string) => {
      setIsDeletingId(scanId);
      try {
        const res = await fetch(
          `/api/network-scans/${encodeURIComponent(scanId)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
          }
        );
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(
            payload.error || `Failed to delete scan (HTTP ${res.status})`
          );
        }
        setConfirmDeleteId(null);
        if (selectedScanId === scanId) {
          selectedScanIdRef.current = null;
          setSelectedScanId(null);
          setActiveScan(null);
        }
        await fetchOverview(true);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to delete scan."
        );
      } finally {
        setIsDeletingId(null);
      }
    },
    [fetchOverview, onUnauthorized, selectedScanId]
  );

  const handleCopyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      // Ignore clipboard failures in non-secure contexts
    }
  }, []);

  const handleDownloadScan = useCallback(
    (format: "json" | "md") => {
      if (!activeScan) return;
      const content =
        format === "json"
          ? JSON.stringify(activeScan, null, 2)
          : activeScan.markdown || activeScan.rawOutput || "";
      if (!content) return;
      const mime =
        format === "json"
          ? "application/json;charset=utf-8"
          : "text/markdown;charset=utf-8";
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const safeLabel = activeScan.networkLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "")
        .slice(0, 40);
      link.href = url;
      link.download = `network-scan-${safeLabel || activeScan.id}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    },
    [activeScan]
  );

  const filteredHosts = useMemo(() => {
    if (!activeScan?.hosts.length) return [];
    const q = hostFilter.trim().toLowerCase();
    if (!q) return activeScan.hosts;
    return activeScan.hosts.filter((h) => {
      const portsStr = (h.openPorts ?? [])
        .map((p) => `${p.port} ${p.protocol} ${p.service ?? ""}`)
        .join(" ");
      const haystack = [
        h.ip,
        h.hostname ?? "",
        h.mac ?? "",
        h.vendor ?? "",
        h.osGuess ?? "",
        h.status ?? "",
        portsStr,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [activeScan, hostFilter]);

  const onlineAgents = useMemo(
    () => (overview?.agents ?? []).filter((a) => a.status !== "offline"),
    [overview]
  );

  const agentCommandSnippet = `export RPI_STAT_AGENT_TOKEN="<paste-your-token>"\npython3 scripts/remote-scan-agent.py agent --url "${currentOrigin}" --name "My Laptop" --nw-util-cmd "nw-util"`;
  const pushPipeSnippet = `export RPI_STAT_AGENT_TOKEN="<paste-your-token>"\nnw-util | python3 scripts/remote-scan-agent.py push --url "${currentOrigin}" --label "Friend's Wi-Fi" --stdin`;
  const pushDirectSnippet = `export RPI_STAT_AGENT_TOKEN="<paste-your-token>"\npython3 scripts/remote-scan-agent.py push --url "${currentOrigin}" --label "Friend's Wi-Fi" --nw-util-cmd "nw-util"`;

  return (
    <div className="space-y-6">
      {/* Header & Controls Card */}
      <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-bold text-zinc-900 dark:text-white">
                Remote Network Scans (nw-util)
              </h2>
              <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                {onlineAgents.length} online agent
                {onlineAgents.length === 1 ? "" : "s"}
              </span>
              {overview && (
                <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-slate-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 border border-slate-300/80 dark:border-zinc-700">
                  {overview.scans.length}/{overview.maxStoredScans} saved on disk
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Scan remote LANs (e.g., a friend&apos;s home Wi-Fi) from your
              laptop via a polling agent or one-shot CLI push, and inspect
              persisted reports here.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowSetupGuide((prev) => !prev)}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-300 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-800/80 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              {showSetupGuide ? "Hide Laptop Setup" : "Laptop Setup / CLI"}
            </button>
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={isLoadingOverview}
              className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors cursor-pointer"
            >
              {isLoadingOverview ? "Refreshing..." : "Refresh"}
            </button>
          </div>
        </div>

        {/* Unconfigured Token Banner */}
        {overview && !overview.configured && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 space-y-2">
            <div className="text-xs font-bold text-amber-800 dark:text-amber-300">
              Remote Agent Token Not Configured
            </div>
            <p className="text-xs text-amber-900/90 dark:text-amber-200/90">
              Generate a 256-bit Bearer token on your Raspberry Pi, add{" "}
              <code className="font-mono bg-amber-500/15 px-1 py-0.5 rounded">
                REMOTE_SCAN_AGENT_TOKEN_HASH
              </code>{" "}
              to <code className="font-mono">.env</code>, and restart{" "}
              <code className="font-mono">rpi-mon-station</code>:
            </p>
            <pre className="p-2.5 rounded-lg bg-zinc-950 text-zinc-100 text-[11px] font-mono overflow-x-auto">
              npm run generate-agent-token
            </pre>
          </div>
        )}

        {/* Collapsible Laptop Setup / CLI Push Guide */}
        {(showSetupGuide || (overview?.configured && overview.scans.length === 0 && overview.agents.length === 0)) && (
          <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                Laptop Agent &amp; One-Shot CLI Commands
              </h3>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Python 3.9+ stdlib only &bull; macOS / Linux / Windows
              </span>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                    Mode A: Remote-Trigger Polling Agent
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText("agent-cmd", agentCommandSnippet)
                    }
                    className="text-[11px] font-mono text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                  >
                    {copiedKey === "agent-cmd" ? "Copied!" : "Copy"}
                  </button>
                </div>
                <pre className="p-2.5 rounded-lg bg-zinc-950 text-emerald-300 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap break-all">
                  {agentCommandSnippet}
                </pre>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                    Mode B: One-Shot CLI Push (Piped or Direct)
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText("push-pipe", pushPipeSnippet)
                      }
                      className="text-[11px] font-mono text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                    >
                      {copiedKey === "push-pipe" ? "Copied!" : "Copy Pipe"}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText("push-direct", pushDirectSnippet)
                      }
                      className="text-[11px] font-mono text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                    >
                      {copiedKey === "push-direct" ? "Copied!" : "Copy Direct"}
                    </button>
                  </div>
                </div>
                <pre className="p-2.5 rounded-lg bg-zinc-950 text-sky-300 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap break-all">
                  {pushPipeSnippet}
                </pre>
              </div>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}

        {/* Connected Agents + Remote Trigger Form */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-1">
          {/* Agents List */}
          <div className="lg:col-span-6 space-y-2">
            <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              Connected Remote Agents
            </div>
            {overview && overview.agents.length > 0 ? (
              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {overview.agents.map((agent) => {
                  const isSelected = agent.agentId === selectedAgentId;
                  const statusBadge =
                    agent.status === "online"
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                      : agent.status === "busy"
                        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                        : "bg-zinc-500/15 text-zinc-600 dark:text-zinc-400 border-zinc-500/30";
                  return (
                    <button
                      key={agent.agentId}
                      type="button"
                      onClick={() => {
                        setSelectedAgentId(agent.agentId);
                        if (!networkLabelInput.trim()) {
                          setNetworkLabelInput(
                            agent.wifiSsid || agent.networkLabel || ""
                          );
                        }
                      }}
                      className={`w-full text-left rounded-xl border p-3 transition-all cursor-pointer ${
                        isSelected
                          ? "border-emerald-500/60 bg-emerald-500/5 dark:bg-emerald-500/10"
                          : "border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 hover:border-slate-300 dark:hover:border-zinc-700"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              agent.status === "online"
                                ? "bg-emerald-500"
                                : agent.status === "busy"
                                  ? "bg-amber-500 animate-pulse"
                                  : "bg-zinc-400"
                            }`}
                          />
                          <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                            {agent.name}
                          </span>
                        </div>
                        <span
                          className={`px-2 py-0.5 text-[10px] font-mono rounded-full border shrink-0 ${statusBadge}`}
                        >
                          {agent.status === "busy" ? "Scanning..." : agent.status}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-600 dark:text-zinc-400 font-mono">
                        {agent.wifiSsid && <span>SSID: {agent.wifiSsid}</span>}
                        {agent.subnetCidr && <span>{agent.subnetCidr}</span>}
                        {agent.localIp && <span>IP: {agent.localIp}</span>}
                        {agent.platform && <span>{agent.platform}</span>}
                        <span>Seen {formatRelativeTime(agent.lastSeenAt)}</span>
                      </div>
                      {!agent.scannerAvailable && (
                        <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">
                          Warning: local scanner binary not found on this agent.
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 p-4 text-xs text-zinc-500 dark:text-zinc-400">
                No polling agents connected yet. Start{" "}
                <code className="font-mono">remote-scan-agent.py agent</code> on
                your laptop to trigger scans from this dashboard, or use{" "}
                <code className="font-mono">push</code> mode for one-shot
                uploads.
              </div>
            )}
          </div>

          {/* Remote Trigger Form & Recent Jobs */}
          <div className="lg:col-span-6 space-y-3">
            <form
              onSubmit={handleTriggerScan}
              className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 p-3.5 space-y-3"
            >
              <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                Trigger Remote Scan
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label
                    htmlFor="remote-network-label"
                    className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
                  >
                    Network Label
                  </label>
                  <input
                    id="remote-network-label"
                    type="text"
                    value={networkLabelInput}
                    onChange={(e) => setNetworkLabelInput(e.target.value)}
                    placeholder={
                      selectedAgent?.wifiSsid ||
                      selectedAgent?.networkLabel ||
                      "e.g. Friend's Home Wi-Fi"
                    }
                    maxLength={120}
                    className="w-full px-3 py-1.5 rounded-lg text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="remote-scan-profile"
                    className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
                  >
                    Scan Profile
                  </label>
                  <select
                    id="remote-scan-profile"
                    value={profile}
                    onChange={(e) =>
                      setProfile(e.target.value as RemoteScanProfile)
                    }
                    className="w-full px-3 py-1.5 rounded-lg text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
                  >
                    <option value="quick">Quick (Host Discovery)</option>
                    <option value="standard">Standard (Default)</option>
                    <option value="ports">Ports (Extended)</option>
                  </select>
                </div>
              </div>

              {triggerError && (
                <p className="text-xs text-rose-600 dark:text-rose-400">
                  {triggerError}
                </p>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                  {selectedAgent
                    ? `Target agent: ${selectedAgent.name} (${selectedAgent.status})`
                    : "No agent selected"}
                </span>
                <button
                  type="submit"
                  disabled={
                    isTriggering ||
                    !overview?.configured ||
                    !selectedAgent ||
                    selectedAgent.status !== "online"
                  }
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
                >
                  {isTriggering ? "Queueing..." : "Run Remote Scan"}
                </button>
              </div>
            </form>

            {/* Recent Jobs */}
            {overview && overview.jobs.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                  Recent Remote Jobs
                </div>
                <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
                  {overview.jobs.slice(0, 5).map((job) => {
                    const pillClass =
                      job.status === "completed"
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                        : job.status === "queued" || job.status === "running"
                          ? "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30"
                          : "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30";
                    return (
                      <div
                        key={job.jobId}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900/70 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                            {job.networkLabel || "Remote Network"}
                          </span>
                          <span className="text-zinc-500 dark:text-zinc-400">
                            {" "}
                            &bull; {job.agentName || job.agentId} ({job.profile}
                            )
                          </span>
                          {job.error && (
                            <span className="block text-[10px] text-rose-600 dark:text-rose-400 truncate">
                              {job.error}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {job.scanId && (
                            <button
                              type="button"
                              onClick={() => void loadScanDetail(job.scanId!)}
                              className="text-[10px] font-mono text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                            >
                              Open
                            </button>
                          )}
                          <span
                            className={`px-1.5 py-0.5 text-[10px] font-mono rounded-full border ${pillClass}`}
                          >
                            {job.status}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Persisted Scans History + Detail Viewer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Saved Scans Sidebar */}
        <div className="lg:col-span-4 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
              Saved Scans ({overview?.scans.length ?? 0})
            </h3>
            {overview && (
              <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                {overview.storageDir}/
              </span>
            )}
          </div>

          {overview && overview.scans.length > 0 ? (
            <div className="space-y-2 max-h-[560px] overflow-y-auto pr-1">
              {overview.scans.map((item: RemoteNetworkScanSummary) => {
                const isSelected = item.id === selectedScanId;
                return (
                  <div
                    key={item.id}
                    className={`rounded-xl border p-3 transition-all ${
                      isSelected
                        ? "border-sky-500/60 bg-sky-500/5 dark:bg-sky-500/10"
                        : "border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 hover:border-slate-300 dark:hover:border-zinc-700"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void loadScanDetail(item.id)}
                      className="w-full text-left space-y-1 cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                          {item.networkLabel}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 text-[10px] font-mono rounded-full border shrink-0 ${
                            item.status === "failed"
                              ? "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
                              : item.source === "agent"
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                                : "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30"
                          }`}
                        >
                          {item.status === "failed"
                            ? "failed"
                            : item.source === "agent"
                              ? "agent"
                              : "push"}
                        </span>
                      </div>
                      <div className="text-[11px] text-zinc-600 dark:text-zinc-400 truncate">
                        {item.agentName}
                        {item.subnetCidr ? ` • ${item.subnetCidr}` : ""}
                      </div>
                      <div className="flex items-center justify-between text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                        <span>
                          {item.summary.hostCount > 0
                            ? `${item.summary.hostCount} hosts • ${item.summary.openPortCount} ports`
                            : item.hasRawOutput || item.hasMarkdown
                              ? "Report attached"
                              : "No output"}
                        </span>
                        <span>{formatRelativeTime(item.receivedAt)}</span>
                      </div>
                    </button>

                    <div className="mt-2 pt-2 border-t border-slate-200/70 dark:border-zinc-800/80 flex items-center justify-end gap-2">
                      {confirmDeleteId === item.id ? (
                        <>
                          <span className="text-[10px] text-rose-600 dark:text-rose-400 mr-auto">
                            Delete from disk?
                          </span>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="text-[10px] font-semibold text-zinc-600 dark:text-zinc-400 hover:underline cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={isDeletingId === item.id}
                            onClick={() => void handleDeleteScan(item.id)}
                            className="text-[10px] font-semibold text-rose-600 dark:text-rose-400 hover:underline cursor-pointer disabled:opacity-50"
                          >
                            {isDeletingId === item.id
                              ? "Deleting..."
                              : "Confirm"}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(item.id)}
                          className="text-[10px] font-medium text-zinc-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 p-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
              No remote network scans uploaded yet.
            </div>
          )}
        </div>

        {/* Scan Report Detail Viewer */}
        <div className="lg:col-span-8 rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
          {isLoadingScan ? (
            <div className="py-16 text-center text-xs text-zinc-500 dark:text-zinc-400 animate-pulse">
              Loading remote scan report...
            </div>
          ) : activeScan ? (
            <>
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-200/80 dark:border-zinc-800 pb-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-base font-bold text-zinc-900 dark:text-white truncate">
                      {activeScan.networkLabel}
                    </h3>
                    <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-slate-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                      {activeScan.scannerName}
                      {activeScan.profile ? ` • ${activeScan.profile}` : ""}
                    </span>
                  </div>
                  <div className="text-xs text-zinc-600 dark:text-zinc-400 flex flex-wrap gap-x-3 gap-y-1">
                    <span>Agent: {activeScan.agentName}</span>
                    {activeScan.wifiSsid && (
                      <span>SSID: {activeScan.wifiSsid}</span>
                    )}
                    <span>Scanned: {formatDateTime(activeScan.scannedAt)}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  {(activeScan.markdown || activeScan.rawOutput) && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText(
                          "scan-report",
                          activeScan.markdown || activeScan.rawOutput || ""
                        )
                      }
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      {copiedKey === "scan-report" ? "Copied!" : "Copy"}
                    </button>
                  )}
                  {(activeScan.markdown || activeScan.rawOutput) && (
                    <button
                      type="button"
                      onClick={() => handleDownloadScan("md")}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      .md
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDownloadScan("json")}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    .json
                  </button>
                </div>
              </div>

              {activeScan.errorMessage && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
                  <strong>Scanner Error:</strong> {activeScan.errorMessage}
                </div>
              )}

              {/* KPI Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Hosts
                  </div>
                  <div className="text-lg font-bold font-mono text-zinc-900 dark:text-white">
                    {activeScan.summary.hostCount}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Open Ports
                  </div>
                  <div className="text-lg font-bold font-mono text-zinc-900 dark:text-white">
                    {activeScan.summary.openPortCount}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Subnet / IP
                  </div>
                  <div className="text-xs font-bold font-mono text-zinc-900 dark:text-white truncate pt-1">
                    {activeScan.subnetCidr || activeScan.localIp || "—"}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-3">
                  <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Duration
                  </div>
                  <div className="text-sm font-bold font-mono text-zinc-900 dark:text-white pt-1">
                    {activeScan.durationMs !== undefined
                      ? `${(activeScan.durationMs / 1000).toFixed(2)}s`
                      : "—"}
                  </div>
                </div>
              </div>

              {/* View Mode Switcher */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="inline-flex rounded-xl p-1 bg-slate-200/70 dark:bg-zinc-950 border border-slate-300/70 dark:border-zinc-800 self-start">
                  {activeScan.hosts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setViewMode("hosts")}
                      className={`px-3 py-1 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                        viewMode === "hosts"
                          ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      Hosts ({activeScan.hosts.length})
                    </button>
                  )}
                  {activeScan.markdown && (
                    <button
                      type="button"
                      onClick={() => setViewMode("markdown")}
                      className={`px-3 py-1 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                        viewMode === "markdown"
                          ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      Rendered Report
                    </button>
                  )}
                  {activeScan.rawOutput && (
                    <button
                      type="button"
                      onClick={() => setViewMode("raw")}
                      className={`px-3 py-1 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                        viewMode === "raw"
                          ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      Raw Output
                    </button>
                  )}
                </div>

                {viewMode === "hosts" && activeScan.hosts.length > 0 && (
                  <input
                    type="search"
                    value={hostFilter}
                    onChange={(e) => setHostFilter(e.target.value)}
                    placeholder="Filter IP, host, MAC, vendor, port..."
                    className="px-3 py-1.5 rounded-lg text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 w-full sm:w-64 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
                  />
                )}
              </div>

              {/* View Body */}
              {viewMode === "hosts" && activeScan.hosts.length > 0 ? (
                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-zinc-800">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-100/90 dark:bg-zinc-950 text-zinc-600 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                        <th className="px-3 py-2 font-semibold">IP Address</th>
                        <th className="px-3 py-2 font-semibold">Hostname</th>
                        <th className="px-3 py-2 font-semibold">MAC / Vendor</th>
                        <th className="px-3 py-2 font-semibold">Open Ports</th>
                        <th className="px-3 py-2 font-semibold text-right">
                          Latency
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/70 dark:divide-zinc-800/80">
                      {filteredHosts.map((host, idx) => (
                        <tr
                          key={`${host.ip}-${host.mac ?? idx}`}
                          className="hover:bg-slate-50/80 dark:hover:bg-zinc-800/40"
                        >
                          <td className="px-3 py-2 font-mono font-semibold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">
                            {host.ip}
                          </td>
                          <td className="px-3 py-2 text-zinc-700 dark:text-zinc-300">
                            {host.hostname || "—"}
                            {host.osGuess && (
                              <span className="block text-[10px] text-zinc-500 dark:text-zinc-400">
                                {host.osGuess}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            {host.mac && (
                              <div className="font-mono text-[11px] text-zinc-800 dark:text-zinc-200">
                                {host.mac}
                              </div>
                            )}
                            <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                              {host.vendor || (host.mac ? "" : "—")}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            {host.openPorts && host.openPorts.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {host.openPorts.map((p, pIdx) => (
                                  <span
                                    key={`${p.port}-${p.protocol}-${pIdx}`}
                                    title={p.banner}
                                    className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 font-mono text-[10px]"
                                  >
                                    {p.port}/{p.protocol}
                                    {p.service ? ` ${p.service}` : ""}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-zinc-400">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono text-right text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                            {host.latencyMs !== undefined
                              ? `${host.latencyMs.toFixed(1)} ms`
                              : "—"}
                          </td>
                        </tr>
                      ))}
                      {filteredHosts.length === 0 && (
                        <tr>
                          <td
                            colSpan={5}
                            className="px-3 py-6 text-center text-zinc-500 dark:text-zinc-400"
                          >
                            No hosts match &ldquo;{hostFilter}&rdquo;.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ) : viewMode === "markdown" && activeScan.markdown ? (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-950/40 p-4">
                  <MarkdownReport markdown={activeScan.markdown} />
                </div>
              ) : activeScan.rawOutput ? (
                <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-100 text-xs font-mono overflow-x-auto max-h-[520px] overflow-y-auto whitespace-pre-wrap break-words border border-zinc-800">
                  {activeScan.rawOutput}
                </pre>
              ) : (
                <div className="py-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  No structured hosts or text output recorded for this scan.
                </div>
              )}
            </>
          ) : (
            <div className="py-16 text-center space-y-2">
              <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">
                Select a saved scan or run a remote scan
              </p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
                Start the lightweight Python agent on your laptop when connected
                to a remote Wi-Fi network, or push a scan directly from your
                terminal.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
