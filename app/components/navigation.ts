export type NavGroupId = "status" | "apps" | "tools";

export type ActiveTab =
  | "telemetry"
  | "trends"
  | "health"
  | "actions"
  | "security"
  | "network-scans"
  | "speed-test"
  | "link-analyzer"
  | "power-schedule"
  | "changelog";

export interface NavSubItemConfig {
  id: ActiveTab;
  group: NavGroupId;
  label: string;
  shortLabel: string;
  description: string;
  requiresAdmin?: boolean;
}

export interface NavGroupConfig {
  id: NavGroupId;
  label: string;
  description: string;
  defaultTab: ActiveTab;
}

export const NAV_GROUPS: readonly NavGroupConfig[] = [
  {
    id: "status",
    label: "Status",
    description: "Raspberry Pi system telemetry and hardware metrics",
    defaultTab: "telemetry",
  },
  {
    id: "apps",
    label: "Apps",
    description: "Local application monitoring and host actions",
    defaultTab: "health",
  },
  {
    id: "tools",
    label: "Tools",
    description: "Security audits, network scans, and admin utilities",
    defaultTab: "security",
  },
] as const;

/**
 * Sub-menu items per top-level navigation group.
 * Add new Apps or Tools features here to automatically expose them
 * in the mobile horizontal pill bar and desktop secondary tab bar.
 */
export const NAV_SUB_ITEMS: readonly NavSubItemConfig[] = [
  {
    id: "telemetry",
    group: "status",
    label: "System Telemetry",
    shortLabel: "Telemetry",
    description: "Real-time CPU, thermal, memory, storage, and network metrics",
  },
  {
    id: "trends",
    group: "status",
    label: "24h Trends",
    shortLabel: "24h Trends",
    description:
      "Last 24 hours of SoC temperature, cooler fan, CPU load, and memory usage",
  },
  {
    id: "health",
    group: "apps",
    label: "Accessibility & Health",
    shortLabel: "Accessibility",
    description:
      "4-layer connectivity monitor, Cloudflare Tunnel status, dual-path app probes, and uptime history",
  },
  {
    id: "actions",
    group: "apps",
    label: "RPi Actions",
    shortLabel: "RPi Actions",
    description: "Execute whitelisted Raspberry Pi service and system actions",
    requiresAdmin: true,
  },
  {
    id: "security",
    group: "tools",
    label: "Security Check",
    shortLabel: "Security",
    description: "Run host security audits and review historical reports",
    requiresAdmin: true,
  },
  {
    id: "network-scans",
    group: "tools",
    label: "Network Scans",
    shortLabel: "Network Scans",
    description: "Scan active devices and open ports on the Raspberry Pi's local network",
    requiresAdmin: true,
  },
  {
    id: "speed-test",
    group: "tools",
    label: "Speed Test",
    shortLabel: "Speed Test",
    description:
      "Measure download/upload speed, loaded latency, and gateway/external ping via NetDiag",
    requiresAdmin: true,
  },
  {
    id: "link-analyzer",
    group: "tools",
    label: "Link Analyzer",
    shortLabel: "Link Analyzer",
    description:
      "Investigate a public web URL's architecture, backend APIs, media CDNs, and frontend stack",
    requiresAdmin: true,
  },
  {
    id: "power-schedule",
    group: "tools",
    label: "Power & Shutdown",
    shortLabel: "Power",
    description:
      "Safe host shutdown/reboot and automatic daily RTC sleep/wake schedule",
    requiresAdmin: true,
  },
  {
    id: "changelog",
    group: "tools",
    label: "Release History",
    shortLabel: "Releases",
    description:
      "Browse Functional or Technical version history, release notes, and raw Markdown",
  },
] as const;

export function getGroupForTab(tab: ActiveTab): NavGroupId {
  const found = NAV_SUB_ITEMS.find((item) => item.id === tab);
  return found ? found.group : "status";
}

export function getSubItemsForGroup(group: NavGroupId): NavSubItemConfig[] {
  return NAV_SUB_ITEMS.filter((item) => item.group === group);
}

export function isToolsAdminTab(tab: ActiveTab): boolean {
  const found = NAV_SUB_ITEMS.find((item) => item.id === tab);
  return Boolean(found && found.group === "tools" && found.requiresAdmin);
}
