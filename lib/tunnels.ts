import { execFile } from "child_process";
import fs from "fs/promises";
import os from "os";
import { promisify } from "util";
import { readBoundedResponseText } from "./bounded-response";
import { SingleFlightCache } from "./single-flight-cache";
import { sanitizeHttpUrl } from "./url-validation";

const execFileAsync = promisify(execFile);

const DEFAULT_CLOUDFLARED_METRICS_URL = "http://127.0.0.1:20241/metrics";
const MAX_METRICS_RESPONSE_BYTES = 256 * 1024;
const HOST_TUNNELS_CACHE_TTL_MS = 5_000;

export type TunnelProvider =
  | "cloudflare"
  | "wireguard"
  | "tailscale"
  | "openvpn"
  | "zerotier";

export type TunnelSource = "systemd" | "docker" | "process" | "interface";

export type TunnelState = "active" | "degraded" | "stopped" | "failed";

export type TunnelEntry = {
  id: string;
  name: string;
  provider: TunnelProvider;
  providerLabel: string;
  source: TunnelSource;
  state: TunnelState;
  statusText: string;
  uptime?: string;
  protocol?: string;
  interfaceName?: string;
  image?: string;
  haConnections?: number | null;
  edgeLocations?: string[];
  detail?: string;
};

export type TunnelsTelemetry = {
  available: boolean;
  activeCount: number;
  degradedCount: number;
  stoppedCount: number;
  failedCount: number;
  totalCount: number;
  hostCount: number;
  dockerCount: number;
  tunnels: TunnelEntry[];
  checkedAt: string;
  note?: string;
};

export type DockerContainerForTunnels = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  rawCommand?: string;
};

export type NetworkInterfaceForTunnels = {
  name: string;
  operstate: string;
};

const PROVIDER_LABELS: Record<TunnelProvider, string> = {
  cloudflare: "Cloudflare Tunnel",
  wireguard: "WireGuard",
  tailscale: "Tailscale",
  openvpn: "OpenVPN",
  zerotier: "ZeroTier",
};

const EXEC_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  LC_ALL: "C",
  LANG: "C",
  TZ: "UTC",
};

function extractCloudflaredProtocol(
  rawCommand: string | undefined
): string | undefined {
  if (!rawCommand) return undefined;
  const match = rawCommand.match(/--protocol(?:=|\s+)(http2|quic|auto)\b/i);
  return match?.[1]?.toLowerCase();
}

function classifySystemdUnit(unitName: string): TunnelProvider | null {
  const lower = unitName.toLowerCase();
  if (!lower.endsWith(".service")) return null;
  // Ignore template unit files (e.g. wg-quick@.service, openvpn@.service)
  if (lower.endsWith("@.service")) return null;
  // Ignore updater helper units (e.g. cloudflared-update.service)
  if (/(^|-)update\.service$/.test(lower)) return null;

  if (/^cloudflared([@-].+)?\.service$/.test(lower)) return "cloudflare";
  if (/^.*-tunnel([@-].+)?\.service$/.test(lower)) return "cloudflare";
  if (/^(wg-quick@.+|wireguard([@-].+)?)\.service$/.test(lower)) {
    return "wireguard";
  }
  if (lower === "tailscaled.service") return "tailscale";
  if (/^openvpn(-(client|server))?(@.+)?\.service$/.test(lower)) {
    return "openvpn";
  }
  if (lower === "zerotier-one.service") return "zerotier";

  return null;
}

function classifyDockerContainer(
  name: string,
  image: string
): TunnelProvider | null {
  const combined = `${name} ${image}`.toLowerCase();
  if (combined.includes("cloudflared")) return "cloudflare";
  if (/(wireguard|wg-easy|wg-access)/.test(combined)) return "wireguard";
  if (combined.includes("tailscale")) return "tailscale";
  if (/(openvpn|\bovpn\b)/.test(combined)) return "openvpn";
  if (combined.includes("zerotier")) return "zerotier";
  return null;
}

function classifyProcessComm(comm: string): TunnelProvider | null {
  const lower = comm.trim().toLowerCase();
  if (lower === "cloudflared") return "cloudflare";
  if (lower === "tailscaled") return "tailscale";
  if (lower === "openvpn") return "openvpn";
  if (lower === "zerotier-one") return "zerotier";
  return null;
}

function classifyVpnInterface(ifaceName: string): TunnelProvider | null {
  const lower = ifaceName.toLowerCase();
  if (/^wg[0-9a-z_-]*$/.test(lower)) return "wireguard";
  if (/^tailscale[0-9]*$/.test(lower)) return "tailscale";
  if (/^tun[0-9]+$/.test(lower)) return "openvpn";
  if (/^zt[a-z0-9]+$/.test(lower)) return "zerotier";
  return null;
}

function formatDurationFromSeconds(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "";
  const secs = Math.floor(totalSeconds);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatSystemdUptime(
  activeEnterMonotonicUs: string | undefined,
  activeEnterTimestamp: string | undefined
): string | undefined {
  if (activeEnterMonotonicUs) {
    const monoUs = Number.parseInt(activeEnterMonotonicUs.trim(), 10);
    if (Number.isFinite(monoUs) && monoUs > 0) {
      const diffSec = Math.max(0, Math.floor(os.uptime() - monoUs / 1_000_000));
      const formatted = formatDurationFromSeconds(diffSec);
      if (formatted) return `Up ${formatted}`;
    }
  }
  if (!activeEnterTimestamp) return undefined;
  const trimmed = activeEnterTimestamp.trim();
  if (!trimmed || trimmed === "n/a") return undefined;
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  const diffSec = Math.max(0, Math.floor((Date.now() - parsedMs) / 1000));
  const formatted = formatDurationFromSeconds(diffSec);
  return formatted ? `Up ${formatted}` : undefined;
}

function formatPsEtime(etime: string | undefined): string | undefined {
  if (!etime) return undefined;
  const trimmed = etime.trim();
  if (!trimmed) return undefined;
  // Formats: [[DD-]hh:]mm:ss
  const match = trimmed.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return undefined;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const mins = Number(match[3] || 0);
  const secs = Number(match[4] || 0);
  const totalSec = days * 86400 + hours * 3600 + mins * 60 + secs;
  const formatted = formatDurationFromSeconds(totalSec);
  return formatted ? `Up ${formatted}` : undefined;
}

async function readSafeProtocolFromProc(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const raw = await fs.readFile(/*turbopackIgnore: true*/ `/proc/${pid}/cmdline`);
    const cmdline = raw.toString("utf8").replace(/\0+/g, " ");
    return extractCloudflaredProtocol(cmdline);
  } catch {
    return undefined;
  }
}

type CloudflaredMetricsSummary = {
  reachable: boolean;
  haConnections: number | null;
  edgeLocations: string[];
};

async function probeLocalCloudflaredMetrics(): Promise<CloudflaredMetricsSummary> {
  const envUrl = process.env.CLOUDFLARED_METRICS_URL?.trim();
  if (envUrl?.toLowerCase() === "none" || envUrl?.toLowerCase() === "disabled") {
    return { reachable: false, haConnections: null, edgeLocations: [] };
  }

  const metricsUrl = sanitizeHttpUrl(envUrl || DEFAULT_CLOUDFLARED_METRICS_URL);
  if (!metricsUrl) {
    return { reachable: false, haConnections: null, edgeLocations: [] };
  }

  try {
    const response = await fetch(metricsUrl, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return { reachable: false, haConnections: null, edgeLocations: [] };
    }
    const { text } = await readBoundedResponseText(
      response,
      MAX_METRICS_RESPONSE_BYTES
    );

    let haConnections: number | null = null;
    const activeEdges = new Set<string>();

    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;

      if (trimmed.startsWith("cloudflared_tunnel_ha_connections ")) {
        const val = Number.parseFloat(trimmed.split(/\s+/)[1]);
        if (Number.isFinite(val)) haConnections = Math.round(val);
      } else if (trimmed.startsWith("cloudflared_tunnel_server_locations{")) {
        const parts = trimmed.split(/\s+/);
        const val = Number.parseFloat(parts[parts.length - 1]);
        if (val >= 1) {
          const edgeMatch = trimmed.match(/edge_location="([^"]+)"/);
          if (edgeMatch?.[1]) {
            activeEdges.add(edgeMatch[1]);
          }
        }
      }
    }

    return {
      reachable: true,
      haConnections,
      edgeLocations: Array.from(activeEdges).sort(),
    };
  } catch {
    return { reachable: false, haConnections: null, edgeLocations: [] };
  }
}

type HostTunnelsDiscovery = {
  systemdAvailable: boolean;
  entries: TunnelEntry[];
  managedUnitNames: Set<string>;
};

async function discoverHostTunnels(): Promise<HostTunnelsDiscovery> {
  let systemdAvailable = false;
  const entries: TunnelEntry[] = [];
  const managedUnitNames = new Set<string>();
  const managedPids = new Set<number>();

  // 1. Discover systemd tunnel/VPN units (active, failed, or enabled only)
  const unitFileStateByUnit = new Map<string, string>();
  const runtimeStateByUnit = new Map<string, { active: string; sub: string }>();

  const [unitFilesRes, unitsRes, metricsRes] = await Promise.allSettled([
    execFileAsync(
      "systemctl",
      ["list-unit-files", "--type=service", "--no-pager", "--no-legend", "--plain"],
      { env: EXEC_ENV, timeout: 2500, maxBuffer: 512 * 1024 }
    ),
    execFileAsync(
      "systemctl",
      ["list-units", "--type=service", "--all", "--no-pager", "--no-legend", "--plain"],
      { env: EXEC_ENV, timeout: 2500, maxBuffer: 512 * 1024 }
    ),
    probeLocalCloudflaredMetrics(),
  ]);

  if (unitFilesRes.status === "fulfilled") {
    systemdAvailable = true;
    for (const line of unitFilesRes.value.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const unit = parts[0];
      const fileState = parts[1].toLowerCase();
      if (classifySystemdUnit(unit)) {
        unitFileStateByUnit.set(unit, fileState);
      }
    }
  }

  if (unitsRes.status === "fulfilled") {
    systemdAvailable = true;
    for (const line of unitsRes.value.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const unit = parts[0];
      const active = parts[2].toLowerCase();
      const sub = parts[3].toLowerCase();
      if (classifySystemdUnit(unit)) {
        runtimeStateByUnit.set(unit, { active, sub });
      }
    }
  }

  const candidateUnits = new Set<string>([
    ...unitFileStateByUnit.keys(),
    ...runtimeStateByUnit.keys(),
  ]);

  const keptUnits: string[] = [];
  for (const unit of candidateUnits) {
    const fileState = unitFileStateByUnit.get(unit) ?? "";
    const rt = runtimeStateByUnit.get(unit);
    const active = rt?.active ?? "inactive";

    const isRunningOrFailing =
      active === "active" ||
      active === "activating" ||
      active === "reloading" ||
      active === "failed";
    const isEnabled =
      fileState === "enabled" || fileState === "enabled-runtime";

    // Filter out intentionally disabled/static/masked inactive legacy units
    if (isRunningOrFailing || isEnabled) {
      keptUnits.push(unit);
    }
  }

  const cfMetrics: CloudflaredMetricsSummary =
    metricsRes.status === "fulfilled"
      ? metricsRes.value
      : { reachable: false, haConnections: null, edgeLocations: [] };

  let cloudflaredMetricsAttached = false;

  if (keptUnits.length > 0) {
    try {
      const { stdout } = await execFileAsync(
        "systemctl",
        [
          "show",
          ...keptUnits,
          "--property=Id,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,ActiveEnterTimestampMonotonic,MainPID,Description",
        ],
        { env: EXEC_ENV, timeout: 2500, maxBuffer: 256 * 1024 }
      );

      const blocks = stdout
        .trim()
        .split(/\n\n+/)
        .filter((b) => b.trim().length > 0);

      for (const block of blocks) {
        const props: Record<string, string> = {};
        for (const line of block.split("\n")) {
          const idx = line.indexOf("=");
          if (idx <= 0) continue;
          props[line.slice(0, idx)] = line.slice(idx + 1);
        }

        const unitId = props.Id?.trim();
        if (!unitId) continue;
        const provider = classifySystemdUnit(unitId);
        if (!provider) continue;

        const activeState = (props.ActiveState || "inactive").toLowerCase();
        const subState = (props.SubState || "dead").toLowerCase();
        const unitFileState = (
          props.UnitFileState ||
          unitFileStateByUnit.get(unitId) ||
          ""
        ).toLowerCase();

        // Double-check against actual UnitFileState (e.g. openvpn.service umbrella)
        const isActive = activeState === "active";
        const isActivating =
          activeState === "activating" || activeState === "reloading";
        const isFailed = activeState === "failed" || subState === "failed";
        const isEnabled =
          unitFileState === "enabled" || unitFileState === "enabled-runtime";

        if (!isActive && !isActivating && !isFailed && !isEnabled) {
          continue;
        }
        // Skip empty umbrella openvpn.service when inactive/exited with no PID
        if (
          unitId.toLowerCase() === "openvpn.service" &&
          subState === "exited"
        ) {
          continue;
        }

        managedUnitNames.add(unitId);
        const mainPid = Number.parseInt(props.MainPID || "0", 10);
        if (Number.isInteger(mainPid) && mainPid > 0) {
          managedPids.add(mainPid);
        }

        let state: TunnelState = "stopped";
        if (isFailed) {
          state = "failed";
        } else if (isActivating) {
          state = "degraded";
        } else if (isActive) {
          state = "active";
        }

        let protocol: string | undefined;
        if (provider === "cloudflare" && isActive && mainPid > 0) {
          protocol = await readSafeProtocolFromProc(mainPid);
        } else if (provider === "wireguard" || provider === "tailscale") {
          protocol = "wireguard";
        }

        const wgMatch = unitId.match(/^wg-quick@(.+)\.service$/i);
        const interfaceName = wgMatch?.[1] || undefined;

        const uptime = isActive
          ? formatSystemdUptime(
              props.ActiveEnterTimestampMonotonic,
              props.ActiveEnterTimestamp
            )
          : undefined;

        let haConnections: number | null | undefined;
        let edgeLocations: string[] | undefined;
        let detail = props.Description?.trim() || undefined;

        if (
          provider === "cloudflare" &&
          isActive &&
          !cloudflaredMetricsAttached &&
          cfMetrics.reachable
        ) {
          cloudflaredMetricsAttached = true;
          haConnections = cfMetrics.haConnections;
          edgeLocations = cfMetrics.edgeLocations;
          if (cfMetrics.haConnections === 0) {
            state = "failed";
            detail = "0 active HA connections";
          } else if (
            cfMetrics.haConnections !== null &&
            cfMetrics.haConnections < 4
          ) {
            state = "degraded";
            detail = `Reduced redundancy (${cfMetrics.haConnections}/4 HA)`;
          }
        }

        entries.push({
          id: `systemd:${unitId}`,
          name: unitId,
          provider,
          providerLabel: PROVIDER_LABELS[provider],
          source: "systemd",
          state,
          statusText: `${activeState} (${subState})`,
          ...(uptime ? { uptime } : {}),
          ...(protocol ? { protocol } : {}),
          ...(interfaceName ? { interfaceName } : {}),
          ...(haConnections !== undefined ? { haConnections } : {}),
          ...(edgeLocations && edgeLocations.length > 0
            ? { edgeLocations }
            : {}),
          ...(detail ? { detail } : {}),
        });
      }
    } catch {
      // Ignore systemctl show errors; continue with process discovery
    }
  }

  // 2. Discover stray foreground host processes not owned by systemd or Docker
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-eo", "pid=,comm=,etime="],
      { env: EXEC_ENV, timeout: 2500, maxBuffer: 512 * 1024 }
    );

    for (const line of stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number.parseInt(parts[0], 10);
      const comm = parts[1];
      const etime = parts[2];

      const provider = classifyProcessComm(comm);
      if (!provider || !Number.isInteger(pid) || pid <= 0) continue;
      if (managedPids.has(pid)) continue;

      // Inspect /proc/<pid>/cgroup to exclude containerized & systemd-managed processes
      let cgroup = "";
      try {
        cgroup = await fs.readFile(
          /*turbopackIgnore: true*/ `/proc/${pid}/cgroup`,
          "utf8"
        );
      } catch {
        continue;
      }

      if (/(docker|containerd|libpod)/i.test(cgroup)) {
        continue;
      }

      let ownedByManagedUnit = false;
      for (const unit of managedUnitNames) {
        if (cgroup.includes(unit)) {
          ownedByManagedUnit = true;
          break;
        }
      }
      if (ownedByManagedUnit) continue;

      const protocol =
        provider === "cloudflare"
          ? await readSafeProtocolFromProc(pid)
          : provider === "tailscale"
            ? "wireguard"
            : undefined;
      const uptime = formatPsEtime(etime);

      let state: TunnelState = "active";
      let haConnections: number | null | undefined;
      let edgeLocations: string[] | undefined;
      let detail = `Host process (PID ${pid})`;

      if (
        provider === "cloudflare" &&
        !cloudflaredMetricsAttached &&
        cfMetrics.reachable
      ) {
        cloudflaredMetricsAttached = true;
        haConnections = cfMetrics.haConnections;
        edgeLocations = cfMetrics.edgeLocations;
        if (cfMetrics.haConnections === 0) {
          state = "failed";
          detail = `PID ${pid} · 0 active HA connections`;
        } else if (
          cfMetrics.haConnections !== null &&
          cfMetrics.haConnections < 4
        ) {
          state = "degraded";
          detail = `PID ${pid} · ${cfMetrics.haConnections}/4 HA`;
        }
      }

      entries.push({
        id: `process:${comm}:${pid}`,
        name: `${comm} (PID ${pid})`,
        provider,
        providerLabel: PROVIDER_LABELS[provider],
        source: "process",
        state,
        statusText: "running",
        ...(uptime ? { uptime } : {}),
        ...(protocol ? { protocol } : {}),
        ...(haConnections !== undefined ? { haConnections } : {}),
        ...(edgeLocations && edgeLocations.length > 0 ? { edgeLocations } : {}),
        detail,
      });
    }
  } catch {
    // Ignore ps errors
  }

  return {
    systemdAvailable,
    entries,
    managedUnitNames,
  };
}

const globalForTunnelsCache = globalThis as typeof globalThis & {
  __rpiStatHostTunnelsCache?: SingleFlightCache<HostTunnelsDiscovery>;
};

const hostTunnelsCache =
  globalForTunnelsCache.__rpiStatHostTunnelsCache ??
  (globalForTunnelsCache.__rpiStatHostTunnelsCache =
    new SingleFlightCache<HostTunnelsDiscovery>({
      ttlMs: HOST_TUNNELS_CACHE_TTL_MS,
    }));

function discoverDockerTunnels(
  containers: readonly DockerContainerForTunnels[] | null
): TunnelEntry[] {
  if (!containers || containers.length === 0) return [];

  const entries: TunnelEntry[] = [];
  for (const c of containers) {
    const provider = classifyDockerContainer(c.name, c.image);
    if (!provider) continue;

    const rawState = c.state.toLowerCase();
    const statusLower = c.status.toLowerCase();

    let state: TunnelState = "stopped";
    if (rawState === "running") {
      state = statusLower.includes("unhealthy") ? "degraded" : "active";
    } else if (rawState === "restarting") {
      state = "degraded";
    } else if (rawState === "dead") {
      state = "failed";
    } else if (rawState === "exited") {
      const exitMatch = c.status.match(/Exited\s*\((\d+)\)/i);
      const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : 0;
      state = exitCode !== 0 ? "failed" : "stopped";
    }

    const protocol =
      provider === "cloudflare"
        ? extractCloudflaredProtocol(c.rawCommand)
        : provider === "wireguard" || provider === "tailscale"
          ? "wireguard"
          : undefined;

    entries.push({
      id: `docker:${c.id || c.name}`,
      name: c.name,
      provider,
      providerLabel: PROVIDER_LABELS[provider],
      source: "docker",
      state,
      statusText: c.status || rawState,
      ...(rawState === "running" && c.status ? { uptime: c.status } : {}),
      ...(protocol ? { protocol } : {}),
      image: c.image,
    });
  }

  return entries;
}

const STATE_PRIORITY: Record<TunnelState, number> = {
  active: 0,
  degraded: 1,
  failed: 2,
  stopped: 3,
};

const SOURCE_PRIORITY: Record<TunnelSource, number> = {
  systemd: 0,
  docker: 1,
  process: 2,
  interface: 3,
};

export async function getTunnelsTelemetry(options: {
  dockerContainers: readonly DockerContainerForTunnels[] | null;
  networkInterfaces?: readonly NetworkInterfaceForTunnels[];
}): Promise<TunnelsTelemetry> {
  const hostDiscovery = await hostTunnelsCache.getOrCompute(discoverHostTunnels);

  // Clone host entries so interface enrichment doesn't mutate the cached objects
  const entries: TunnelEntry[] = hostDiscovery.entries.map((entry) => ({
    ...entry,
    ...(entry.edgeLocations ? { edgeLocations: [...entry.edgeLocations] } : {}),
  }));

  const dockerEntries = discoverDockerTunnels(options.dockerContainers);
  entries.push(...dockerEntries);

  // Enrich host entries with matching VPN network interfaces or add standalone interfaces
  const interfaces = options.networkInterfaces ?? [];
  for (const iface of interfaces) {
    const provider = classifyVpnInterface(iface.name);
    if (!provider) continue;

    const oper = iface.operstate.toLowerCase();
    const isUp = oper === "up" || oper === "unknown";

    // Check if an existing host/docker entry already owns this interface
    const exactMatch = entries.find((e) => e.interfaceName === iface.name);
    if (exactMatch) continue;

    const providerMatch = entries.find(
      (e) =>
        e.provider === provider &&
        (e.source === "systemd" || e.source === "process") &&
        !e.interfaceName
    );
    if (providerMatch) {
      providerMatch.interfaceName = iface.name;
      continue;
    }

    if (isUp) {
      entries.push({
        id: `interface:${iface.name}`,
        name: iface.name,
        provider,
        providerLabel: PROVIDER_LABELS[provider],
        source: "interface",
        state: "active",
        statusText: oper === "unknown" ? "up (virtual)" : oper,
        interfaceName: iface.name,
        ...(provider === "wireguard" || provider === "tailscale"
          ? { protocol: "wireguard" }
          : {}),
        detail: `Kernel VPN interface (${iface.name})`,
      });
    }
  }

  entries.sort(
    (a, b) =>
      STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] ||
      SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source] ||
      a.name.localeCompare(b.name)
  );

  const activeCount = entries.filter((e) => e.state === "active").length;
  const degradedCount = entries.filter((e) => e.state === "degraded").length;
  const failedCount = entries.filter((e) => e.state === "failed").length;
  const stoppedCount = entries.filter((e) => e.state === "stopped").length;
  const dockerCount = entries.filter((e) => e.source === "docker").length;
  const hostCount = entries.length - dockerCount;

  const dockerAvailable = options.dockerContainers !== null;
  const available = hostDiscovery.systemdAvailable || dockerAvailable || entries.length > 0;

  let note: string | undefined;
  if (!dockerAvailable && hostDiscovery.systemdAvailable) {
    note = "Docker container discovery unavailable; showing host tunnels only.";
  } else if (!hostDiscovery.systemdAvailable && !dockerAvailable && entries.length === 0) {
    note = "Systemd and Docker inspection unavailable in the current environment.";
  }

  return {
    available,
    activeCount,
    degradedCount,
    stoppedCount,
    failedCount,
    totalCount: entries.length,
    hostCount,
    dockerCount,
    tunnels: entries,
    checkedAt: new Date().toISOString(),
    ...(note ? { note } : {}),
  };
}

export function invalidateTunnelsTelemetryCache(): void {
  hostTunnelsCache.invalidate();
}
