"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalHostInspectReport,
  LocalNetworkInfo,
  LocalNetworkScanReport,
  LocalNetworkScansResponse,
  LocalScanHost,
  LocalScanProfile,
} from "@/lib/network-scans";

type WatchEventKind = "NEW" | "ONLINE" | "OFFLINE" | "CHANGED";

type WatchEvent = {
  id: string;
  timestamp: string;
  kind: WatchEventKind;
  ip: string;
  hostname?: string;
  detail?: string;
};

const MAX_WATCH_EVENTS = 25;

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function hostSignature(host: LocalScanHost): {
  hostname: string;
  mac: string;
  services: string;
  ports: string;
} {
  return {
    hostname: host.hostname ?? "",
    mac: host.mac ?? "",
    services: (host.mdnsServices ?? []).join(","),
    ports: (host.openPorts ?? [])
      .map((p) => `${p.port}/${p.protocol}`)
      .join(","),
  };
}

function computeWatchDiff(
  prevHosts: LocalScanHost[],
  nextHosts: LocalScanHost[],
  seenIps: Set<string>,
  timestamp: string
): { events: WatchEvent[]; badges: Record<string, "NEW" | "CHANGED"> } {
  const prevByIp = new Map(prevHosts.map((h) => [h.ip, h]));
  const nextByIp = new Map(nextHosts.map((h) => [h.ip, h]));
  const events: WatchEvent[] = [];
  const badges: Record<string, "NEW" | "CHANGED"> = {};

  for (const host of nextHosts) {
    const prev = prevByIp.get(host.ip);
    if (!prev) {
      const kind: WatchEventKind = seenIps.has(host.ip) ? "ONLINE" : "NEW";
      badges[host.ip] = "NEW";
      events.push({
        id: `${timestamp}-${kind}-${host.ip}`,
        timestamp,
        kind,
        ip: host.ip,
        hostname: host.hostname,
        detail: host.vendor,
      });
    } else {
      const prevSig = hostSignature(prev);
      const nextSig = hostSignature(host);
      const changes: string[] = [];
      if (prevSig.hostname !== nextSig.hostname) changes.push("hostname");
      if (prevSig.mac !== nextSig.mac) changes.push("MAC");
      if (prevSig.services !== nextSig.services) changes.push("mDNS");
      if (prevSig.ports !== nextSig.ports) changes.push("ports");
      if (changes.length > 0) {
        badges[host.ip] = "CHANGED";
        events.push({
          id: `${timestamp}-CHANGED-${host.ip}`,
          timestamp,
          kind: "CHANGED",
          ip: host.ip,
          hostname: host.hostname,
          detail: `${changes.join(", ")} updated`,
        });
      }
    }
    seenIps.add(host.ip);
  }

  for (const prev of prevHosts) {
    if (!nextByIp.has(prev.ip)) {
      events.push({
        id: `${timestamp}-OFFLINE-${prev.ip}`,
        timestamp,
        kind: "OFFLINE",
        ip: prev.ip,
        hostname: prev.hostname,
      });
    }
  }

  return { events, badges };
}

interface NetworkScansTabProps {
  onUnauthorized: () => void;
}

export function NetworkScansTab({ onUnauthorized }: NetworkScansTabProps) {
  const [network, setNetwork] = useState<LocalNetworkInfo | null>(null);
  const [history, setHistory] = useState<LocalNetworkScanReport[]>([]);
  const [activeScanId, setActiveScanId] = useState<string | null>(null);

  const [selectedInterface, setSelectedInterface] = useState<string>("");
  const [profile, setProfile] = useState<LocalScanProfile>("quick");
  const [hostFilter, setHostFilter] = useState<string>("");

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Watch mode state
  const [isWatching, setIsWatching] = useState<boolean>(false);
  const [watchEvents, setWatchEvents] = useState<WatchEvent[]>([]);
  const [latestHostBadges, setLatestHostBadges] = useState<
    Record<string, "NEW" | "CHANGED">
  >({});
  const lastWatchHostsRef = useRef<LocalScanHost[] | null>(null);
  const watchSeenIpsRef = useRef<Set<string>>(new Set());
  const isScanningRef = useRef<boolean>(false);

  // Single-host Security Inspect modal state
  const [inspectTarget, setInspectTarget] = useState<LocalScanHost | null>(
    null
  );
  const [inspectReport, setInspectReport] =
    useState<LocalHostInspectReport | null>(null);
  const [isInspecting, setIsInspecting] = useState<boolean>(false);
  const [inspectError, setInspectError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function loadInitial() {
      try {
        const res = await fetch("/api/network-scans", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as LocalNetworkScansResponse & {
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          throw new Error(
            payload.error || `Failed to load network info (HTTP ${res.status})`
          );
        }

        setNetwork(payload.network);
        setHistory(payload.history ?? []);
        setIsScanning(Boolean(payload.running));
        isScanningRef.current = Boolean(payload.running);
        if (payload.network.defaultInterface) {
          setSelectedInterface(payload.network.defaultInterface);
        }
        if (payload.history?.length) {
          setActiveScanId(payload.history[0].id);
        }
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : "Failed to detect local Raspberry Pi network."
        );
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    }

    void loadInitial();

    return () => {
      active = false;
    };
  }, [onUnauthorized]);

  const activeInterface = useMemo(() => {
    if (!network?.interfaces.length) return null;
    return (
      network.interfaces.find((i) => i.interfaceName === selectedInterface) ??
      network.interfaces[0]
    );
  }, [network, selectedInterface]);

  const activeScan = useMemo(() => {
    if (!history.length) return null;
    return history.find((item) => item.id === activeScanId) ?? history[0];
  }, [history, activeScanId]);

  const filteredHosts = useMemo(() => {
    if (!activeScan?.hosts.length) return [];
    const query = hostFilter.trim().toLowerCase();
    if (!query) return activeScan.hosts;
    return activeScan.hosts.filter((host) => {
      const ports = (host.openPorts ?? [])
        .map(
          (p) =>
            `${p.port} ${p.protocol} ${p.service ?? ""} ${p.product ?? ""} ${p.version ?? ""}`
        )
        .join(" ");
      const role = [
        host.isLocalHost ? "this pi raspberry pi local" : "",
        host.isGateway ? "gateway router" : "",
        host.isRandomizedMac ? "private randomized mac" : "",
      ].join(" ");
      const haystack = [
        host.ip,
        host.hostname ?? "",
        host.mac ?? "",
        host.vendor ?? "",
        host.deviceModel ?? "",
        host.osGuess ?? "",
        (host.mdnsServices ?? []).join(" "),
        ports,
        role,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [activeScan, hostFilter]);

  const executeScan = useCallback(
    async (options: { fromWatch?: boolean } = {}) => {
      if (isScanningRef.current) return;

      setError(null);
      setIsScanning(true);
      isScanningRef.current = true;

      try {
        const res = await fetch("/api/network-scans", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            profile,
            interfaceName: activeInterface?.interfaceName,
          }),
        });

        if (res.status === 401) {
          setIsWatching(false);
          onUnauthorized();
          return;
        }

        const payload = (await res.json()) as {
          report?: LocalNetworkScanReport;
          network?: LocalNetworkInfo;
          history?: LocalNetworkScanReport[];
          error?: string;
        };

        if (!res.ok || !payload.report) {
          throw new Error(
            payload.error || `Local network scan failed (HTTP ${res.status})`
          );
        }

        const report = payload.report;

        if (payload.network) {
          setNetwork(payload.network);
        }
        if (Array.isArray(payload.history)) {
          setHistory(payload.history);
        } else {
          setHistory((prev) => [report, ...prev].slice(0, 10));
        }
        setActiveScanId(report.id);

        if (options.fromWatch) {
          if (lastWatchHostsRef.current) {
            const diff = computeWatchDiff(
              lastWatchHostsRef.current,
              report.hosts,
              watchSeenIpsRef.current,
              report.scannedAt
            );
            setLatestHostBadges(diff.badges);
            if (diff.events.length > 0) {
              setWatchEvents((prev) =>
                [...diff.events, ...prev].slice(0, MAX_WATCH_EVENTS)
              );
            }
          } else {
            for (const h of report.hosts) {
              watchSeenIpsRef.current.add(h.ip);
            }
            setLatestHostBadges({});
          }
          lastWatchHostsRef.current = report.hosts;
        } else {
          setHostFilter("");
          setLatestHostBadges({});
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to run local network scan."
        );
      } finally {
        setIsScanning(false);
        isScanningRef.current = false;
      }
    },
    [activeInterface, onUnauthorized, profile]
  );

  const handleRunScan = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      await executeScan({ fromWatch: false });
    },
    [executeScan]
  );

  const watchIntervalSec = profile === "ports" ? 30 : 15;

  const handleToggleWatch = useCallback(() => {
    setIsWatching((prev) => {
      const next = !prev;
      if (next) {
        const baseline = activeScan?.hosts ?? null;
        lastWatchHostsRef.current = baseline;
        watchSeenIpsRef.current = new Set((baseline ?? []).map((h) => h.ip));
        setLatestHostBadges({});
      } else {
        setLatestHostBadges({});
      }
      return next;
    });
  }, [activeScan]);

  // Continuous Watch loop — schedules next scan after each completes (no overlapping polls)
  useEffect(() => {
    if (!isWatching) return;

    let cancelled = false;
    let timerId: number | null = null;

    async function cycle(immediate: boolean) {
      if (cancelled) return;
      if (immediate) {
        await executeScan({ fromWatch: true });
      }
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        void cycle(true);
      }, watchIntervalSec * 1000);
    }

    // Run immediately if we have no baseline scan yet; otherwise wait one interval
    void cycle(!lastWatchHostsRef.current);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [executeScan, isWatching, watchIntervalSec]);

  const handleInspectHost = useCallback(
    async (host: LocalScanHost) => {
      setInspectTarget(host);
      setInspectReport(null);
      setInspectError(null);
      setIsInspecting(true);

      try {
        const res = await fetch("/api/network-scans/inspect", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ip: host.ip,
            interfaceName:
              activeScan?.interfaceName ?? activeInterface?.interfaceName,
          }),
        });

        if (res.status === 401) {
          setInspectTarget(null);
          onUnauthorized();
          return;
        }

        const payload = (await res.json()) as {
          inspection?: LocalHostInspectReport;
          error?: string;
        };

        if (!res.ok || !payload.inspection) {
          throw new Error(
            payload.error || `Device inspection failed (HTTP ${res.status})`
          );
        }

        setInspectReport(payload.inspection);
      } catch (err) {
        setInspectError(
          err instanceof Error
            ? err.message
            : "Failed to inspect local device."
        );
      } finally {
        setIsInspecting(false);
      }
    },
    [activeInterface, activeScan, onUnauthorized]
  );

  // Close Inspect modal on Escape
  useEffect(() => {
    if (!inspectTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setInspectTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspectTarget]);

  const handleExport = useCallback(
    (format: "json" | "csv") => {
      if (!activeScan) return;

      let content = "";
      let mime = "application/json;charset=utf-8";

      if (format === "json") {
        content = JSON.stringify(activeScan, null, 2);
      } else {
        mime = "text/csv;charset=utf-8";
        const header = [
          "IP",
          "Hostname",
          "Role",
          "OS / Model",
          "MAC",
          "Vendor",
          "mDNS Services",
          "Open Ports",
          "Latency (ms)",
        ];
        const rows = activeScan.hosts.map((host) => {
          const roles: string[] = [];
          if (host.isLocalHost) roles.push("This Pi");
          if (host.isGateway) roles.push("Gateway");
          const osOrModel = [host.osGuess, host.deviceModel]
            .filter(Boolean)
            .join(" / ");
          const ports = (host.openPorts ?? [])
            .map((p) => {
              const ver = [p.product, p.version].filter(Boolean).join(" ");
              const label = ver || p.service || "";
              return label
                ? `${p.port}/${p.protocol} (${label})`
                : `${p.port}/${p.protocol}`;
            })
            .join("; ");
          return [
            host.ip,
            host.hostname ?? "",
            roles.join(" / "),
            osOrModel,
            host.mac ?? "",
            host.vendor ?? "",
            (host.mdnsServices ?? []).join("; "),
            ports,
            host.latencyMs !== undefined ? host.latencyMs.toFixed(1) : "",
          ]
            .map(escapeCsvCell)
            .join(",");
        });
        content = [header.join(","), ...rows].join("\n");
      }

      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const stamp = activeScan.scannedAt.replace(/[:.]/g, "-").slice(0, 19);
      link.href = url;
      link.download = `lan-scan-${activeScan.interfaceName}-${stamp}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    },
    [activeScan]
  );

  const hasInterfaces = Boolean(network && network.interfaces.length > 0);
  const hasMultipleInterfaces = Boolean(
    network && network.interfaces.length > 1
  );

  return (
    <div className="space-y-5">
      {/* Control Card */}
      <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                Local Network Scan
              </h2>
              {activeInterface && (
                <span className="px-2 py-0.5 text-[11px] font-mono font-semibold rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                  {activeInterface.scanCidr}
                </span>
              )}
              {network && (
                <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-slate-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 border border-slate-300/80 dark:border-zinc-700">
                  {network.scannerEngine === "nmap" ? "nmap" : "built-in"}
                  {network.mdnsAvailable ? " + mDNS" : ""}
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Discover devices, mDNS services, open ports, and per-device
              security exposure on this Raspberry Pi&apos;s LAN.
            </p>
          </div>
        </div>

        {/* Detected Network Info Bar */}
        {isLoading ? (
          <div className="h-12 rounded-xl bg-slate-100 dark:bg-zinc-800/70 animate-pulse" />
        ) : activeInterface ? (
          <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 px-3.5 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
              <span className="text-zinc-500 dark:text-zinc-400">
                Interface:
              </span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {activeInterface.interfaceName}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-500 dark:text-zinc-400">Pi IP:</span>
              <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                {activeInterface.localIp}
              </span>
            </div>
            {activeInterface.gatewayIp && (
              <div className="flex items-center gap-1.5">
                <span className="text-zinc-500 dark:text-zinc-400">
                  Gateway:
                </span>
                <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                  {activeInterface.gatewayIp}
                </span>
              </div>
            )}
            {activeInterface.wifiSsid && (
              <div className="flex items-center gap-1.5">
                <span className="text-zinc-500 dark:text-zinc-400">Wi-Fi:</span>
                <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                  {activeInterface.wifiSsid}
                </span>
              </div>
            )}
            {activeInterface.clampedTo24 && (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                (Limited to local /24 for fast scanning)
              </span>
            )}
          </div>
        ) : (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300">
            No active local LAN interface detected on this Raspberry Pi.
          </div>
        )}

        {/* Scan Form */}
        <form
          onSubmit={handleRunScan}
          className="flex flex-col sm:flex-row sm:items-end gap-3"
        >
          {hasMultipleInterfaces && network && (
            <div className="space-y-1 sm:w-52">
              <label
                htmlFor="local-scan-interface"
                className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
              >
                Network Interface
              </label>
              <select
                id="local-scan-interface"
                value={activeInterface?.interfaceName ?? ""}
                onChange={(e) => setSelectedInterface(e.target.value)}
                disabled={isScanning || isWatching}
                className="w-full px-3 py-2 rounded-xl text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:opacity-50"
              >
                {network.interfaces.map((iface) => (
                  <option key={iface.interfaceName} value={iface.interfaceName}>
                    {iface.interfaceName} — {iface.scanCidr}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="space-y-1 flex-1 sm:max-w-xs">
            <label
              htmlFor="local-scan-profile"
              className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
            >
              Scan Mode
            </label>
            <select
              id="local-scan-profile"
              value={profile}
              onChange={(e) => setProfile(e.target.value as LocalScanProfile)}
              disabled={isScanning}
              className="w-full px-3 py-2 rounded-xl text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:opacity-50"
            >
              <option value="quick">Quick — Devices &amp; mDNS</option>
              <option value="ports">
                Deep — Devices, Ports &amp; Versions
              </option>
            </select>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="submit"
              disabled={isLoading || isScanning || !hasInterfaces}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white shadow-xs disabled:opacity-50 disabled:cursor-not-allowed transition-all cursor-pointer"
            >
              {isScanning ? (
                <>
                  <svg
                    className="w-3.5 h-3.5 animate-spin"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    aria-hidden="true"
                  >
                    <circle
                      cx="12"
                      cy="12"
                      r="10"
                      className="opacity-25"
                    />
                    <path d="M12 2a10 10 0 0 1 10 10" />
                  </svg>
                  <span>Scanning...</span>
                </>
              ) : (
                <>
                  <svg
                    className="w-3.5 h-3.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="2" />
                    <path d="M16.24 7.76a6 6 0 0 1 0 8.49" />
                    <path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                    <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
                  </svg>
                  <span>Scan Local Network</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleToggleWatch}
              disabled={isLoading || !hasInterfaces}
              title={`Continuously monitor LAN every ${watchIntervalSec}s and report NEW / ONLINE / OFFLINE / CHANGED events`}
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold border transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                isWatching
                  ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-slate-300 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800"
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  isWatching
                    ? "bg-emerald-500 animate-pulse"
                    : "bg-zinc-400 dark:bg-zinc-600"
                }`}
              />
              <span>
                {isWatching ? `Watching (${watchIntervalSec}s)` : "Watch"}
              </span>
            </button>
          </div>
        </form>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}

        {/* Watch Activity Strip (only visible when watching or when events exist) */}
        {(isWatching || watchEvents.length > 0) && (
          <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isWatching ? "bg-emerald-500 animate-pulse" : "bg-zinc-400"
                  }`}
                />
                <span>
                  Watch Activity
                  {watchEvents.length > 0 ? ` (${watchEvents.length})` : ""}
                </span>
              </div>
              {watchEvents.length > 0 && (
                <button
                  type="button"
                  onClick={() => setWatchEvents([])}
                  className="text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            {watchEvents.length > 0 ? (
              <div className="space-y-1 max-h-32 overflow-y-auto pr-1">
                {watchEvents.map((ev) => {
                  const badgeClass =
                    ev.kind === "NEW" || ev.kind === "ONLINE"
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                      : ev.kind === "OFFLINE"
                        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
                        : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
                  return (
                    <div
                      key={ev.id}
                      className="flex items-center gap-2 text-[11px] flex-wrap"
                    >
                      <span className="font-mono text-[10px] text-zinc-500 dark:text-zinc-400 shrink-0">
                        {formatShortTime(ev.timestamp)}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 text-[9px] font-mono font-bold rounded-full border shrink-0 ${badgeClass}`}
                      >
                        {ev.kind}
                      </span>
                      <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                        {ev.ip}
                      </span>
                      {ev.hostname && (
                        <span className="text-zinc-600 dark:text-zinc-400 truncate">
                          ({ev.hostname})
                        </span>
                      )}
                      {ev.detail && (
                        <span className="text-zinc-500 dark:text-zinc-400 truncate">
                          &bull; {ev.detail}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Monitoring every {watchIntervalSec}s — new, offline, or changed
                devices will appear here.
              </p>
            )}
          </div>
        )}

        {/* Recent Scans Switcher (only shown if more than 1 scan exists) */}
        {history.length > 1 && (
          <div className="pt-1 border-t border-slate-200/80 dark:border-zinc-800 space-y-2">
            <div className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
              Recent Scans ({history.length})
            </div>
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
              {history.map((item) => {
                const isSelected = activeScan?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveScanId(item.id)}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-mono border shrink-0 transition-colors cursor-pointer ${
                      isSelected
                        ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-semibold"
                        : "border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 text-zinc-600 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-zinc-700"
                    }`}
                  >
                    {formatShortTime(item.scannedAt)} &bull;{" "}
                    {item.summary.hostCount} hosts &bull;{" "}
                    {item.profile === "ports" ? "deep" : "quick"}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Results Card */}
      {activeScan ? (
        <div className="rounded-2xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 p-5 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white">
                  Discovered Devices
                </h3>
                <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-slate-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                  {activeScan.interfaceName} &bull;{" "}
                  {activeScan.profile === "ports" ? "deep" : "quick"}
                  {activeScan.mdnsUsed ? " • mDNS" : ""}
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                Scanned {formatDateTime(activeScan.scannedAt)}
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleExport("csv")}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                Export CSV
              </button>
              <button
                type="button"
                onClick={() => handleExport("json")}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                Export JSON
              </button>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Devices Found
              </div>
              <div className="text-lg font-bold font-mono text-zinc-900 dark:text-white">
                {activeScan.summary.hostCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Open Ports
              </div>
              <div className="text-lg font-bold font-mono text-zinc-900 dark:text-white">
                {activeScan.profile === "ports"
                  ? activeScan.summary.openPortCount
                  : "—"}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Subnet
              </div>
              <div className="text-xs font-bold font-mono text-zinc-900 dark:text-white truncate pt-1">
                {activeScan.subnetCidr}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60 p-3">
              <div className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Duration
              </div>
              <div className="text-sm font-bold font-mono text-zinc-900 dark:text-white pt-1">
                {formatDuration(activeScan.durationMs)}
              </div>
            </div>
          </div>

          {/* Search Filter */}
          {activeScan.hosts.length > 0 && (
            <div className="flex items-center justify-between gap-2">
              <input
                type="search"
                value={hostFilter}
                onChange={(e) => setHostFilter(e.target.value)}
                placeholder="Filter IP, hostname, MAC, vendor, mDNS, port..."
                className="w-full sm:w-80 px-3 py-1.5 rounded-xl text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                {filteredHosts.length}/{activeScan.hosts.length}
              </span>
            </div>
          )}

          {/* Mobile Card List (< sm) */}
          <div className="sm:hidden space-y-2.5">
            {filteredHosts.map((host) => {
              const watchBadge = latestHostBadges[host.ip];
              return (
                <div
                  key={`mobile-${host.ip}`}
                  className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/60 p-3 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                        {host.ip}
                      </span>
                      {host.isLocalHost && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                          This Pi
                        </span>
                      )}
                      {host.isGateway && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
                          Gateway
                        </span>
                      )}
                      {watchBadge && (
                        <span
                          className={`px-1.5 py-0.5 text-[9px] font-mono font-bold rounded-full border ${
                            watchBadge === "NEW"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                              : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                          }`}
                        >
                          {watchBadge}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleInspectHost(host)}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:border-sky-500/60 hover:text-sky-600 dark:hover:text-sky-400 active:scale-95 transition-all cursor-pointer shrink-0"
                    >
                      Inspect
                    </button>
                  </div>

                  {(host.hostname || host.osGuess || host.deviceModel) && (
                    <div className="text-xs text-zinc-700 dark:text-zinc-300 space-y-0.5">
                      {host.hostname && (
                        <div className="truncate font-medium">
                          {host.hostname}
                        </div>
                      )}
                      {(host.osGuess || host.deviceModel) && (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                          {[host.osGuess, host.deviceModel]
                            .filter(Boolean)
                            .join(" • ")}
                        </div>
                      )}
                    </div>
                  )}

                  {(host.mac || host.vendor || host.latencyMs !== undefined) && (
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      {host.mac && <span className="font-mono">{host.mac}</span>}
                      {host.vendor && (
                        <span
                          className={
                            host.isRandomizedMac
                              ? "text-amber-700 dark:text-amber-400"
                              : ""
                          }
                        >
                          {host.vendor}
                        </span>
                      )}
                      {host.latencyMs !== undefined && (
                        <span className="font-mono ml-auto">
                          {host.latencyMs.toFixed(1)} ms
                        </span>
                      )}
                    </div>
                  )}

                  {host.mdnsServices && host.mdnsServices.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {host.mdnsServices.slice(0, 4).map((svc) => (
                        <span
                          key={`${host.ip}-m-mdns-${svc}`}
                          className="px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25 text-[10px]"
                        >
                          {svc}
                        </span>
                      ))}
                      {host.mdnsServices.length > 4 && (
                        <span className="px-1.5 py-0.5 text-[10px] text-zinc-500 dark:text-zinc-400">
                          +{host.mdnsServices.length - 4}
                        </span>
                      )}
                    </div>
                  )}

                  {host.openPorts && host.openPorts.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {host.openPorts.map((p) => {
                        const versionInfo = [p.product, p.version]
                          .filter(Boolean)
                          .join(" ");
                        return (
                          <span
                            key={`${host.ip}-${p.port}-${p.protocol}`}
                            title={versionInfo || p.service}
                            className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 font-mono text-[10px]"
                          >
                            {p.port}/{p.protocol}
                            {p.service ? ` ${p.service}` : ""}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {filteredHosts.length === 0 && (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-zinc-800 p-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                No devices match &ldquo;{hostFilter}&rdquo;.
              </div>
            )}
          </div>

          {/* Desktop Table (>= sm) */}
          <div className="hidden sm:block overflow-x-auto rounded-xl border border-slate-200 dark:border-zinc-800">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-100/90 dark:bg-zinc-950 text-zinc-600 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                  <th className="px-3 py-2.5 font-semibold">IP Address</th>
                  <th className="px-3 py-2.5 font-semibold">
                    Device / Services
                  </th>
                  <th className="px-3 py-2.5 font-semibold">MAC / Vendor</th>
                  {activeScan.profile === "ports" && (
                    <th className="px-3 py-2.5 font-semibold">Open Ports</th>
                  )}
                  <th className="px-3 py-2.5 font-semibold text-right">
                    Latency
                  </th>
                  <th className="px-3 py-2.5 font-semibold text-right">
                    Security
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-zinc-800/80">
                {filteredHosts.map((host) => {
                  const watchBadge = latestHostBadges[host.ip];
                  return (
                    <tr
                      key={host.ip}
                      className="hover:bg-slate-50/80 dark:hover:bg-zinc-800/40"
                    >
                      <td className="px-3 py-2.5 whitespace-nowrap align-top">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                            {host.ip}
                          </span>
                          {host.isLocalHost && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                              This Pi
                            </span>
                          )}
                          {host.isGateway && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
                              Gateway
                            </span>
                          )}
                          {watchBadge && (
                            <span
                              className={`px-1.5 py-0.5 text-[9px] font-mono font-bold rounded-full border ${
                                watchBadge === "NEW"
                                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                                  : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                              }`}
                            >
                              {watchBadge}
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        <div className="text-zinc-800 dark:text-zinc-200 font-medium">
                          {host.hostname || "—"}
                        </div>
                        {(host.osGuess || host.deviceModel) && (
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                            {[host.osGuess, host.deviceModel]
                              .filter(Boolean)
                              .join(" • ")}
                          </div>
                        )}
                        {host.mdnsServices && host.mdnsServices.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {host.mdnsServices.slice(0, 3).map((svc) => (
                              <span
                                key={`${host.ip}-mdns-${svc}`}
                                className="px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25 text-[10px]"
                              >
                                {svc}
                              </span>
                            ))}
                            {host.mdnsServices.length > 3 && (
                              <span
                                title={host.mdnsServices.join(", ")}
                                className="px-1 py-0.5 text-[10px] text-zinc-500 dark:text-zinc-400"
                              >
                                +{host.mdnsServices.length - 3}
                              </span>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        {host.mac && (
                          <div className="font-mono text-[11px] text-zinc-800 dark:text-zinc-200">
                            {host.mac}
                          </div>
                        )}
                        <div
                          className={`text-[11px] ${
                            host.isRandomizedMac
                              ? "text-amber-700 dark:text-amber-400 font-medium"
                              : "text-zinc-500 dark:text-zinc-400"
                          }`}
                        >
                          {host.vendor || (host.mac ? "" : "—")}
                        </div>
                      </td>

                      {activeScan.profile === "ports" && (
                        <td className="px-3 py-2.5 align-top">
                          {host.openPorts && host.openPorts.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {host.openPorts.map((p) => {
                                const versionInfo = [p.product, p.version]
                                  .filter(Boolean)
                                  .join(" ");
                                return (
                                  <span
                                    key={`${host.ip}-${p.port}-${p.protocol}`}
                                    title={versionInfo || p.service}
                                    className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 font-mono text-[10px]"
                                  >
                                    {p.port}/{p.protocol}
                                    {p.product
                                      ? ` ${p.product}`
                                      : p.service
                                        ? ` ${p.service}`
                                        : ""}
                                  </span>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="text-zinc-400">—</span>
                          )}
                        </td>
                      )}

                      <td className="px-3 py-2.5 font-mono text-right text-zinc-600 dark:text-zinc-400 whitespace-nowrap align-top">
                        {host.latencyMs !== undefined
                          ? `${host.latencyMs.toFixed(1)} ms`
                          : "—"}
                      </td>

                      <td className="px-3 py-2.5 text-right whitespace-nowrap align-top">
                        <button
                          type="button"
                          onClick={() => void handleInspectHost(host)}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-semibold border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:border-sky-500/60 hover:text-sky-600 dark:hover:text-sky-400 active:scale-95 transition-all cursor-pointer"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {filteredHosts.length === 0 && (
                  <tr>
                    <td
                      colSpan={activeScan.profile === "ports" ? 6 : 5}
                      className="px-3 py-6 text-center text-zinc-500 dark:text-zinc-400"
                    >
                      No devices match &ldquo;{hostFilter}&rdquo;.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-slate-300 dark:border-zinc-800 bg-white/70 dark:bg-zinc-900/50 p-10 text-center space-y-2">
          <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">
            Ready to scan your local network
          </p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
            Click <strong>Scan Local Network</strong> to discover active
            devices, mDNS services, MAC vendors, and open ports, or enable{" "}
            <strong>Watch</strong> to monitor changes automatically.
          </p>
        </div>
      )}

      {/* Single-Device Security Inspect Modal */}
      {inspectTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-zinc-950/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label={`Security inspection for ${inspectTarget.ip}`}
          onClick={() => setInspectTarget(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-2xl p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200/80 dark:border-zinc-800 pb-3">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-base font-bold font-mono text-zinc-900 dark:text-white">
                    {inspectTarget.ip}
                  </h3>
                  {(inspectReport?.isLocalHost ?? inspectTarget.isLocalHost) && (
                    <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                      This Pi
                    </span>
                  )}
                  {(inspectReport?.isGateway ?? inspectTarget.isGateway) && (
                    <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
                      Gateway
                    </span>
                  )}
                  <span className="px-2 py-0.5 text-[10px] font-mono rounded-full bg-slate-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                    Security Profile (44 Ports)
                  </span>
                </div>
                <div className="text-xs text-zinc-600 dark:text-zinc-400 flex flex-wrap gap-x-3 gap-y-0.5">
                  {(inspectReport?.hostname ?? inspectTarget.hostname) && (
                    <span>
                      Host:{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">
                        {inspectReport?.hostname ?? inspectTarget.hostname}
                      </strong>
                    </span>
                  )}
                  {(inspectReport?.osGuess ?? inspectTarget.osGuess) && (
                    <span>
                      OS:{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">
                        {inspectReport?.osGuess ?? inspectTarget.osGuess}
                      </strong>
                    </span>
                  )}
                  {(inspectReport?.mac ?? inspectTarget.mac) && (
                    <span className="font-mono">
                      {inspectReport?.mac ?? inspectTarget.mac}
                    </span>
                  )}
                  {(inspectReport?.vendor ?? inspectTarget.vendor) && (
                    <span>
                      {inspectReport?.vendor ?? inspectTarget.vendor}
                    </span>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setInspectTarget(null)}
                aria-label="Close inspection dialog"
                className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer shrink-0"
              >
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
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {isInspecting ? (
              <div className="py-12 text-center space-y-3">
                <svg
                  className="w-6 h-6 animate-spin text-emerald-500 mx-auto"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="10" className="opacity-25" />
                  <path d="M12 2a10 10 0 0 1 10 10" />
                </svg>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Scanning 44 security ports, service versions, and OS hints on{" "}
                  <span className="font-mono font-semibold">
                    {inspectTarget.ip}
                  </span>
                  ...
                </p>
              </div>
            ) : inspectError ? (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-700 dark:text-rose-300">
                {inspectError}
              </div>
            ) : inspectReport ? (
              <div className="space-y-4">
                {/* Risk Summary KPI */}
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-center">
                    <div className="text-[10px] uppercase tracking-wider font-semibold text-rose-700 dark:text-rose-300">
                      High Risk
                    </div>
                    <div className="text-lg font-bold font-mono text-rose-700 dark:text-rose-300">
                      {inspectReport.riskSummary.high}
                    </div>
                  </div>
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-center">
                    <div className="text-[10px] uppercase tracking-wider font-semibold text-amber-700 dark:text-amber-300">
                      Medium
                    </div>
                    <div className="text-lg font-bold font-mono text-amber-700 dark:text-amber-300">
                      {inspectReport.riskSummary.medium}
                    </div>
                  </div>
                  <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-2.5 text-center">
                    <div className="text-[10px] uppercase tracking-wider font-semibold text-sky-700 dark:text-sky-300">
                      Info
                    </div>
                    <div className="text-lg font-bold font-mono text-sky-700 dark:text-sky-300">
                      {inspectReport.riskSummary.info}
                    </div>
                  </div>
                </div>

                {/* Security Findings */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    <span>Security Observations</span>
                    <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                      {inspectReport.portsScanned} ports &bull;{" "}
                      {formatDuration(inspectReport.durationMs)}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {inspectReport.findings.map((finding, idx) => {
                      const style =
                        finding.severity === "high"
                          ? "border-rose-500/40 bg-rose-500/10"
                          : finding.severity === "medium"
                            ? "border-amber-500/40 bg-amber-500/10"
                            : "border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950/60";
                      const badge =
                        finding.severity === "high"
                          ? "bg-rose-500 text-white"
                          : finding.severity === "medium"
                            ? "bg-amber-500 text-zinc-950"
                            : "bg-sky-500/20 text-sky-700 dark:text-sky-300";
                      return (
                        <div
                          key={`finding-${finding.port ?? "none"}-${idx}`}
                          className={`rounded-xl border p-3 space-y-1 ${style}`}
                        >
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className={`px-1.5 py-0.5 text-[9px] font-mono font-bold uppercase rounded ${badge}`}
                            >
                              {finding.severity}
                            </span>
                            {finding.port !== undefined && (
                              <span className="font-mono text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
                                :{finding.port}
                              </span>
                            )}
                            <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                              {finding.title}
                            </span>
                          </div>
                          <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                            {finding.detail}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Open Ports & Versions */}
                {inspectReport.openPorts.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                      Open Ports &amp; Detected Services (
                      {inspectReport.openPorts.length})
                    </div>
                    <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-zinc-800">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-slate-100/90 dark:bg-zinc-950 text-zinc-600 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800">
                            <th className="px-3 py-2 font-semibold">Port</th>
                            <th className="px-3 py-2 font-semibold">Service</th>
                            <th className="px-3 py-2 font-semibold">
                              Product / Version
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200/70 dark:divide-zinc-800/80">
                          {inspectReport.openPorts.map((p) => (
                            <tr key={`insp-port-${p.port}-${p.protocol}`}>
                              <td className="px-3 py-2 font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                                {p.port}/{p.protocol}
                              </td>
                              <td className="px-3 py-2 font-mono text-zinc-700 dark:text-zinc-300">
                                {p.service || "—"}
                              </td>
                              <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">
                                {[p.product, p.version]
                                  .filter(Boolean)
                                  .join(" ") || "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200/80 dark:border-zinc-800">
              <button
                type="button"
                disabled={isInspecting}
                onClick={() => void handleInspectHost(inspectTarget)}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-slate-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                Re-scan
              </button>
              <button
                type="button"
                onClick={() => setInspectTarget(null)}
                className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
