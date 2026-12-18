export type ConnectivityStatus =
  | "healthy"
  | "degraded"
  | "unreachable"
  | "unknown";

export type ConnectivityLayerId = "wifi_lan" | "wan_dns" | "tunnel" | "apps";

export type AppRootCause =
  | "healthy"
  | "degraded"
  | "app_down"
  | "tunnel_or_external_down"
  | "network_down"
  | "disabled";

export type EndpointProbeStatus =
  | "healthy"
  | "degraded"
  | "unhealthy"
  | "disabled";

export interface WifiLanLayerSnapshot {
  status: ConnectivityStatus;
  interfaceName: string | null;
  connectionType: "wifi" | "ethernet" | "other" | "none";
  signalDbm: number | null;
  linkQuality: number | null;
  linkQualityPercent: number | null;
  txRetries: number | null;
  gatewayIp: string | null;
  gatewayLatencyMs: number | null;
  gatewayPacketLossPct: number | null;
  summary: string;
}

export interface WanDnsLayerSnapshot {
  status: ConnectivityStatus;
  wanReachable: boolean;
  wanTarget: string;
  wanLatencyMs: number | null;
  wanPacketLossPct: number | null;
  dnsResolved: boolean;
  dnsLatencyMs: number | null;
  dnsServers: string[];
  summary: string;
}

export interface TunnelLayerSnapshot {
  status: ConnectivityStatus;
  configured: boolean;
  haConnections: number | null;
  edgeLocations: string[];
  requestErrors: number | null;
  totalRequests: number | null;
  registerFailures: number | null;
  serviceActive: boolean | null;
  summary: string;
}

export interface EndpointProbeSnapshot {
  url: string;
  status: EndpointProbeStatus;
  statusCode: number | null;
  statusText: string;
  latencyMs: number | null;
  error?: string;
  responsePreview: string | null;
}

export interface DualPathAppResult {
  id: string;
  name: string;
  description?: string;
  tags: string[];
  enabled: boolean;
  method: string;
  expectedStatus: number;
  local: EndpointProbeSnapshot | null;
  public: EndpointProbeSnapshot | null;
  overallStatus: ConnectivityStatus | "disabled";
  rootCause: AppRootCause;
  diagnosis: string;
  checkedAt: string;
}

export interface AccessibilitySample {
  ts: number;
  overall: ConnectivityStatus;
  wifiLan: ConnectivityStatus;
  wanDns: ConnectivityStatus;
  tunnel: ConnectivityStatus;
  apps: ConnectivityStatus;
  gatewayLatencyMs: number | null;
  gatewayLossPct: number | null;
  wanLatencyMs: number | null;
  dnsLatencyMs: number | null;
  haConnections: number | null;
  appsHealthy: number;
  appsTotal: number;
}

export interface AccessibilityHourlyRollup {
  hourTs: number;
  totalSamples: number;
  healthySamples: number;
  degradedSamples: number;
  unreachableSamples: number;
  avgGatewayLatencyMs: number | null;
  avgWanLatencyMs: number | null;
  minHaConnections: number | null;
}

export interface AccessibilityIncident {
  id: string;
  startedAt: string;
  resolvedAt: string | null;
  durationSec: number | null;
  severity: "degraded" | "unreachable";
  rootCauseLayer: ConnectivityLayerId;
  summary: string;
  affectedApps: string[];
}

export interface NotificationChannelsStatus {
  heartbeatConfigured: boolean;
  webhookConfigured: boolean;
  telegramConfigured: boolean;
  ntfyConfigured: boolean;
  pingTokenRequired: boolean;
}

export interface AccessibilityPayload {
  checkedAt: string;
  collectorStartedAt: string;
  sampleIntervalSec: number;
  overallStatus: ConnectivityStatus;
  rootCauseLayer: ConnectivityLayerId | null;
  rootCauseSummary: string;
  uptime24hPct: number | null;
  uptime7dPct: number | null;
  layers: {
    wifiLan: WifiLanLayerSnapshot;
    wanDns: WanDnsLayerSnapshot;
    tunnel: TunnelLayerSnapshot;
  };
  appsSummary: {
    total: number;
    healthy: number;
    degraded: number;
    unreachable: number;
    disabled: number;
  };
  apps: DualPathAppResult[];
  samples24h: AccessibilitySample[];
  hourly7d: AccessibilityHourlyRollup[];
  incidents: AccessibilityIncident[];
  channels: NotificationChannelsStatus;
  configPath: string;
  configError?: string;
}

export const ACCESSIBILITY_SAMPLE_INTERVAL_SEC = 60;
export const ACCESSIBILITY_24H_MAX_SAMPLES = 1440;
export const ACCESSIBILITY_7D_MAX_HOURS = 168;
export const ACCESSIBILITY_MAX_INCIDENTS = 200;

export function getLayerLabel(layer: ConnectivityLayerId): string {
  switch (layer) {
    case "wifi_lan":
      return "Wi-Fi / LAN";
    case "wan_dns":
      return "WAN / DNS";
    case "tunnel":
      return "Cloudflare Tunnel";
    case "apps":
      return "Applications";
  }
}

export function getAppRootCauseLabel(rootCause: AppRootCause): string {
  switch (rootCause) {
    case "healthy":
      return "Healthy";
    case "degraded":
      return "Degraded";
    case "app_down":
      return "Local App Down";
    case "tunnel_or_external_down":
      return "Tunnel / External Down";
    case "network_down":
      return "Host Network Down";
    case "disabled":
      return "Disabled";
  }
}

export function computeSampleUptimePct(
  samples: readonly AccessibilitySample[]
): number | null {
  if (samples.length === 0) return null;
  let available = 0;
  for (const s of samples) {
    if (s.overall === "healthy" || s.overall === "degraded") {
      available += 1;
    }
  }
  return Math.round((available / samples.length) * 1000) / 10;
}

export function computeHourlyUptimePct(
  rollups: readonly AccessibilityHourlyRollup[]
): number | null {
  let total = 0;
  let available = 0;
  for (const r of rollups) {
    total += r.totalSamples;
    available += r.healthySamples + r.degradedSamples;
  }
  if (total <= 0) return null;
  return Math.round((available / total) * 1000) / 10;
}

export function formatIncidentDuration(durationSec: number | null): string {
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec < 0) {
    return "Ongoing";
  }
  if (durationSec < 60) {
    return `${Math.round(durationSec)}s`;
  }
  const mins = Math.floor(durationSec / 60);
  const secs = Math.round(durationSec % 60);
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}
