"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  LocalNetworkInfo,
  LocalNetworkScanReport,
  LocalNetworkScansResponse,
  LocalScanProfile,
} from "@/lib/network-scans";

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
        .map((p) => `${p.port} ${p.protocol} ${p.service ?? ""}`)
        .join(" ");
      const role = [
        host.isLocalHost ? "this pi raspberry pi local" : "",
        host.isGateway ? "gateway router" : "",
      ].join(" ");
      const haystack = [
        host.ip,
        host.hostname ?? "",
        host.mac ?? "",
        host.vendor ?? "",
        ports,
        role,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [activeScan, hostFilter]);

  const handleRunScan = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (isScanning) return;

      setError(null);
      setIsScanning(true);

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

        if (payload.network) {
          setNetwork(payload.network);
        }
        if (Array.isArray(payload.history)) {
          setHistory(payload.history);
        } else {
          setHistory((prev) => [payload.report!, ...prev].slice(0, 10));
        }
        setActiveScanId(payload.report.id);
        setHostFilter("");
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed to run local network scan."
        );
      } finally {
        setIsScanning(false);
      }
    },
    [activeInterface, isScanning, onUnauthorized, profile]
  );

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
          "MAC",
          "Vendor",
          "Open Ports",
          "Latency (ms)",
        ];
        const rows = activeScan.hosts.map((host) => {
          const roles: string[] = [];
          if (host.isLocalHost) roles.push("This Pi");
          if (host.isGateway) roles.push("Gateway");
          const ports = (host.openPorts ?? [])
            .map((p) =>
              p.service
                ? `${p.port}/${p.protocol} (${p.service})`
                : `${p.port}/${p.protocol}`
            )
            .join("; ");
          return [
            host.ip,
            host.hostname ?? "",
            roles.join(" / "),
            host.mac ?? "",
            host.vendor ?? "",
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
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Discover devices connected to the same local network as this
              Raspberry Pi.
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
                disabled={isScanning}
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
              <option value="quick">Quick — Active Devices</option>
              <option value="ports">Full — Devices + Common Open Ports</option>
            </select>
          </div>

          <button
            type="submit"
            disabled={isLoading || isScanning || !hasInterfaces}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white shadow-xs disabled:opacity-50 disabled:cursor-not-allowed transition-all cursor-pointer shrink-0"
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
                <span>Scanning Local Network...</span>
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
        </form>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            {error}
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
                    {item.summary.hostCount} hosts &bull; {item.profile}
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
                  {activeScan.interfaceName} &bull; {activeScan.profile}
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
                placeholder="Filter IP, hostname, MAC, vendor, port..."
                className="w-full sm:w-72 px-3 py-1.5 rounded-xl text-xs border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
              />
              <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                {filteredHosts.length}/{activeScan.hosts.length}
              </span>
            </div>
          )}

          {/* Mobile Card List (< sm) */}
          <div className="sm:hidden space-y-2.5">
            {filteredHosts.map((host) => (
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
                  </div>
                  {host.latencyMs !== undefined && (
                    <span className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0">
                      {host.latencyMs.toFixed(1)} ms
                    </span>
                  )}
                </div>

                {host.hostname && (
                  <div className="text-xs text-zinc-700 dark:text-zinc-300 truncate">
                    {host.hostname}
                  </div>
                )}

                {(host.mac || host.vendor) && (
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap gap-x-2 gap-y-0.5">
                    {host.mac && <span className="font-mono">{host.mac}</span>}
                    {host.vendor && <span>{host.vendor}</span>}
                  </div>
                )}

                {host.openPorts && host.openPorts.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {host.openPorts.map((p) => (
                      <span
                        key={`${host.ip}-${p.port}-${p.protocol}`}
                        className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 font-mono text-[10px]"
                      >
                        {p.port}/{p.protocol}
                        {p.service ? ` ${p.service}` : ""}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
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
                  <th className="px-3 py-2.5 font-semibold">Hostname</th>
                  <th className="px-3 py-2.5 font-semibold">MAC / Vendor</th>
                  {activeScan.profile === "ports" && (
                    <th className="px-3 py-2.5 font-semibold">Open Ports</th>
                  )}
                  <th className="px-3 py-2.5 font-semibold text-right">
                    Latency
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-zinc-800/80">
                {filteredHosts.map((host) => (
                  <tr
                    key={host.ip}
                    className="hover:bg-slate-50/80 dark:hover:bg-zinc-800/40"
                  >
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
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
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-zinc-700 dark:text-zinc-300">
                      {host.hostname || "—"}
                    </td>
                    <td className="px-3 py-2.5">
                      {host.mac && (
                        <div className="font-mono text-[11px] text-zinc-800 dark:text-zinc-200">
                          {host.mac}
                        </div>
                      )}
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {host.vendor || (host.mac ? "" : "—")}
                      </div>
                    </td>
                    {activeScan.profile === "ports" && (
                      <td className="px-3 py-2.5">
                        {host.openPorts && host.openPorts.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {host.openPorts.map((p) => (
                              <span
                                key={`${host.ip}-${p.port}-${p.protocol}`}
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
                    )}
                    <td className="px-3 py-2.5 font-mono text-right text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                      {host.latencyMs !== undefined
                        ? `${host.latencyMs.toFixed(1)} ms`
                        : "—"}
                    </td>
                  </tr>
                ))}
                {filteredHosts.length === 0 && (
                  <tr>
                    <td
                      colSpan={activeScan.profile === "ports" ? 5 : 4}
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
            Click <strong>Scan Local Network</strong> above to discover active
            devices, MAC addresses, vendors, and optional open ports on this
            Raspberry Pi&apos;s LAN.
          </p>
        </div>
      )}
    </div>
  );
}
