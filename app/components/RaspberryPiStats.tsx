"use client";

import {
  useEffect,
  useState,
  useTransition,
  useCallback,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import Image from "next/image";
import type { SerializableSystemDetails } from "@/lib/system";
import type { OnboardLedsState } from "@/lib/leds";
import type {
  HistoryMetricKey,
  MetricsHistoryPayload,
} from "@/lib/metrics-history-shared";
import type { HealthCheckSummary, HealthStatus } from "@/lib/health";
import { sanitizeHttpUrl } from "@/lib/url-validation";
import type {
  ActionsSummary,
  RpiActionExecutionResult,
  RpiActionItem,
} from "@/lib/actions";
import type { UserProfileInfo, UserProfileRole } from "@/lib/auth";
import {
  DEFAULT_PORTLET_ORDER,
  getPortletGridSpanClass,
  type PortletId,
  type PortletLayoutPreference,
} from "@/lib/portlet-layout-shared";
import { APP_VERSION } from "@/lib/version";
import type { AppEnvironment } from "@/lib/runtime-paths";
import { cleanupCacheBustParams } from "@/lib/client-refresh";
import { SecurityCheckTab } from "./SecurityCheckTab";
import { LinkAnalyzerTab } from "./LinkAnalyzerTab";
import { NetworkScansTab } from "./NetworkScansTab";
import { PowerScheduleTab } from "./PowerScheduleTab";
import { ReleaseHistoryTab } from "./ReleaseHistoryTab";
import { MetricSparkline } from "./MetricSparkline";
import { TelemetryTrendsTab } from "./TelemetryTrendsTab";
import { PortletOrderModal } from "./PortletOrderModal";
import { OnboardLedsPortlet } from "./OnboardLedsPortlet";
import { useDashboardLayout } from "./useDashboardLayout";
import {
  NAV_GROUPS,
  getGroupForTab,
  getSubItemsForGroup,
  isToolsAdminTab,
  type ActiveTab,
  type NavGroupId,
} from "./navigation";

const emptySubscribe = () => () => {};

function useIsMounted() {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
}

const themeListeners = new Set<() => void>();
let clientThemeCache: "light" | "dark" | null = null;

function applyDomTheme(mode: "light" | "dark") {
  if (typeof document === "undefined") return;
  const isDark = mode === "dark";
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = mode;
  document.documentElement.setAttribute("data-theme", mode);
  if (document.body) {
    document.body.classList.toggle("dark", isDark);
  }
}

function subscribeTheme(callback: () => void) {
  themeListeners.add(callback);
  return () => {
    themeListeners.delete(callback);
  };
}

function getThemeSnapshot(): "light" | "dark" {
  if (typeof window === "undefined") return "light";
  if (clientThemeCache !== null) return clientThemeCache;
  try {
    const saved = localStorage.getItem("rpi_stat_theme");
    if (saved === "dark" || saved === "light") {
      clientThemeCache = saved;
      return clientThemeCache;
    }
  } catch {
    // Ignore storage errors
  }
  if (document.documentElement.classList.contains("dark")) {
    clientThemeCache = "dark";
  } else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    clientThemeCache = "dark";
  } else {
    clientThemeCache = "light";
  }
  return clientThemeCache;
}

function getThemeServerSnapshot(): "light" | "dark" {
  return "light";
}

function useTheme() {
  const theme = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    getThemeServerSnapshot
  );

  useEffect(() => {
    applyDomTheme(theme);
  }, [theme]);

  const setThemeMode = useCallback((nextTheme: "light" | "dark") => {
    clientThemeCache = nextTheme;
    applyDomTheme(nextTheme);
    try {
      localStorage.setItem("rpi_stat_theme", nextTheme);
    } catch {
      // Ignore localStorage errors
    }
    themeListeners.forEach((listener) => listener());
  }, []);

  const toggleTheme = useCallback(() => {
    const current = getThemeSnapshot();
    setThemeMode(current === "dark" ? "light" : "dark");
  }, [setThemeMode]);

  return { theme, setThemeMode, toggleTheme };
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024))
  );
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : val >= 100 ? 0 : 1)} ${units[i]}`;
}

function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

export type { PortletId } from "@/lib/portlet-layout-shared";

function getUniformShrunkGridClass(count: number, maxCols: 3 | 4 = 4): string {
  if (count <= 1) return "grid-cols-1";
  if (count === 2) return "grid-cols-1 sm:grid-cols-2";
  if (count === 3 || maxCols === 3) {
    return "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3";
  }
  return "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";
}

function createIntervalStore(
  storageKey: string,
  defaultMs: number,
  validOptions: number[]
) {
  let cache: number | null = null;
  const listeners = new Set<() => void>();

  const getSnapshot = (): number => {
    if (typeof window === "undefined") return defaultMs;
    if (cache === null) {
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw !== null) {
          const parsed = Number(raw);
          if (!Number.isNaN(parsed) && validOptions.includes(parsed)) {
            cache = parsed;
            return cache;
          }
        }
      } catch {
        // Ignore storage errors
      }
      cache = defaultMs;
    }
    return cache;
  };

  const getServerSnapshot = (): number => defaultMs;

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const setIntervalMs = (next: number) => {
    const validNext = validOptions.includes(next) ? next : defaultMs;
    cache = validNext;
    try {
      localStorage.setItem(storageKey, String(validNext));
    } catch {
      // Ignore storage errors
    }
    listeners.forEach((listener) => listener());
  };

  return { subscribe, getSnapshot, getServerSnapshot, setIntervalMs };
}

const telemetryIntervalStore = createIntervalStore(
  "rpi_stat_refresh_interval",
  2000,
  [0, 1000, 2000, 5000]
);

const healthIntervalStore = createIntervalStore(
  "rpi_stat_health_refresh_interval",
  30000,
  [0, 10000, 30000, 60000]
);

interface PortletControlBarProps {
  id: PortletId;
  isPinned: boolean;
  isShrunk: boolean;
  onTogglePin: (id: PortletId) => void;
  onToggleShrink: (id: PortletId) => void;
}

function PortletControlButtons({
  id,
  isPinned,
  isShrunk,
  onTogglePin,
  onToggleShrink,
}: PortletControlBarProps) {
  return (
    <div className="inline-flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin(id);
        }}
        aria-pressed={isPinned}
        title={
          isPinned ? "Unpin from dashboard top" : "Pin portlet to dashboard top"
        }
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border transition-all active:scale-95 cursor-pointer select-none ${
          isPinned
            ? "bg-rose-600 text-white border-rose-600 shadow-xs"
            : "bg-slate-100 dark:bg-zinc-800/90 text-slate-700 dark:text-zinc-300 border-slate-300/90 dark:border-zinc-700 hover:text-slate-950 dark:hover:text-white hover:bg-slate-200/80 dark:hover:bg-zinc-700"
        }`}
      >
        <svg
          className={`w-3 h-3 transition-transform ${
            isPinned ? "rotate-0 fill-current" : "rotate-45"
          }`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
        <span>{isPinned ? "Pinned" : "Pin"}</span>
      </button>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleShrink(id);
        }}
        aria-pressed={isShrunk}
        title={
          isShrunk
            ? "Expand portlet details"
            : "Shrink portlet & show main metric on top telemetry tab"
        }
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border transition-all active:scale-95 cursor-pointer select-none ${
          isShrunk
            ? "bg-sky-600 text-white border-sky-600 shadow-xs"
            : "bg-slate-100 dark:bg-zinc-800/90 text-slate-700 dark:text-zinc-300 border-slate-300/90 dark:border-zinc-700 hover:text-slate-950 dark:hover:text-white hover:bg-slate-200/80 dark:hover:bg-zinc-700"
        }`}
      >
        {isShrunk ? (
          <svg
            className="w-3 h-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 3 21 3 21 9" />
            <polyline points="9 21 3 21 3 15" />
            <line x1="21" y1="3" x2="14" y2="10" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        ) : (
          <svg
            className="w-3 h-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="4 14 10 14 10 20" />
            <polyline points="20 10 14 10 14 4" />
            <line x1="14" y1="10" x2="21" y2="3" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        )}
        <span>{isShrunk ? "Expand" : "Shrink"}</span>
      </button>
    </div>
  );
}

interface PortletMeta {
  id: PortletId;
  title: string;
  shortTitle: string;
  mainMetric: string;
  subMetric: string;
  badgeText: string;
  badgeClass: string;
  accentColor: string;
  icon: ReactNode;
  wideOnLg?: boolean;
}

interface RaspberryPiStatsProps {
  initialData: SerializableSystemDetails | null;
  initialHistoryData?: MetricsHistoryPayload | null;
  initialHealthData: HealthCheckSummary | null;
  initialActionsData: ActionsSummary | null;
  initialProfile?: UserProfileInfo;
  initialLayout?: PortletLayoutPreference | null;
  appVersion?: string;
  appEnv?: AppEnvironment;
}

const DEFAULT_USER_PROFILE: UserProfileInfo = {
  authenticated: false,
  role: "normal",
  label: "Locked (Sign In Required)",
  description:
    "Sign in with a Normal (Read-Only) or Admin account to access Raspberry Pi telemetry.",
  canExecuteActions: false,
};

function renderGroupIcon(group: NavGroupId, className = "w-4 h-4 shrink-0") {
  switch (group) {
    case "status":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <rect x="9" y="9" width="6" height="6" />
          <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
        </svg>
      );
    case "apps":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case "tools":
      return (
        <svg
          className={className}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      );
  }
}

function renderSubTabIcon(tab: ActiveTab, className = "w-4 h-4 shrink-0") {
  switch (tab) {
    case "telemetry":
      return renderGroupIcon("status", `${className} text-rose-500`);
    case "trends":
      return (
        <svg
          className={`${className} text-rose-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
          <polyline points="16 7 22 7 22 13" />
        </svg>
      );
    case "health":
      return (
        <svg
          className={`${className} text-emerald-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
      );
    case "actions":
      return (
        <svg
          className={`${className} text-amber-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </svg>
      );
    case "security":
      return (
        <svg
          className={`${className} text-sky-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "network-scans":
      return (
        <svg
          className={`${className} text-emerald-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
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
      );
    case "link-analyzer":
      return (
        <svg
          className={`${className} text-sky-500`}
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
          <path d="M11 7a4 4 0 0 1 4 4" />
        </svg>
      );
    case "power-schedule":
      return (
        <svg
          className={`${className} text-amber-500`}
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
      );
    case "changelog":
      return (
        <svg
          className={`${className} text-indigo-500`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="16" y1="13" x2="8" y2="13" />
          <line x1="16" y1="17" x2="8" y2="17" />
          <polyline points="10 9 9 9 8 9" />
        </svg>
      );
  }
}

export function RaspberryPiStats({
  initialData,
  initialHistoryData = null,
  initialHealthData,
  initialActionsData,
  initialProfile = DEFAULT_USER_PROFILE,
  initialLayout = null,
  appVersion = APP_VERSION,
  appEnv = "production",
}: RaspberryPiStatsProps) {
  const isDevEnvironment = appEnv === "development";
  const [activeTab, setActiveTab] = useState<ActiveTab>("telemetry");
  const [lastTabByGroup, setLastTabByGroup] = useState<
    Record<NavGroupId, ActiveTab>
  >({
    status: "telemetry",
    apps: "health",
    tools: "security",
  });
  const [mobileHeaderExpanded, setMobileHeaderExpanded] =
    useState<boolean>(false);

  // User profile state ("normal" read-only vs "admin")
  const safeInitialProfile =
    initialProfile && typeof initialProfile.role === "string"
      ? initialProfile
      : DEFAULT_USER_PROFILE;
  const [rawProfile, setProfile] =
    useState<UserProfileInfo>(safeInitialProfile);
  const profile: UserProfileInfo =
    rawProfile && typeof rawProfile.role === "string"
      ? rawProfile
      : DEFAULT_USER_PROFILE;

  const selectTab = useCallback((tab: ActiveTab) => {
    setActiveTab(tab);
    setMobileHeaderExpanded(false);
    const group = getGroupForTab(tab);
    setLastTabByGroup((prev) =>
      prev[group] === tab ? prev : { ...prev, [group]: tab }
    );
  }, []);

  const selectGroup = useCallback(
    (group: NavGroupId) => {
      setMobileHeaderExpanded(false);
      const fallback =
        NAV_GROUPS.find((item) => item.id === group)?.defaultTab ?? "telemetry";
      let targetTab = lastTabByGroup[group] ?? fallback;
      const canUseAdmin =
        profile.role === "admin" && profile.canExecuteActions;
      if (group === "tools" && !canUseAdmin && isToolsAdminTab(targetTab)) {
        targetTab = "changelog";
      }
      setActiveTab(targetTab);
    },
    [lastTabByGroup, profile.role, profile.canExecuteActions]
  );
  const [loginTargetRole, setLoginTargetRole] =
    useState<UserProfileRole>("normal");
  const [loginPasswordInput, setLoginPasswordInput] = useState<string>("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [showAdminModal, setShowAdminModal] = useState<boolean>(false);
  const [adminPasswordInput, setAdminPasswordInput] = useState<string>("");
  const [adminAuthError, setAdminAuthError] = useState<string | null>(null);
  const [isAuthenticating, setIsAuthenticating] = useState<boolean>(false);

  const openAdminModal = useCallback(() => {
    setAdminAuthError(null);
    setAdminPasswordInput("");
    setShowAdminModal(true);
  }, []);

  // Raspberry Pi Actions state
  const [actionsData, setActionsData] = useState<ActionsSummary | null>(
    initialActionsData
  );
  const [isActionsPending, startActionsTransition] = useTransition();
  const [actionsError, setActionsError] = useState<string | null>(null);
  const [executingActionId, setExecutingActionId] = useState<string | null>(
    null
  );
  const [activeExecutionResult, setActiveExecutionResult] =
    useState<RpiActionExecutionResult | null>(
      initialActionsData?.history?.[0] ?? null
    );
  const [pendingConfirmAction, setPendingConfirmAction] =
    useState<RpiActionItem | null>(null);
  const [showActionsConfigGuide, setShowActionsConfigGuide] =
    useState<boolean>(false);

  // System telemetry state
  const [data, setData] = useState<SerializableSystemDetails | null>(
    initialData
  );
  const [historyData, setHistoryData] = useState<MetricsHistoryPayload | null>(
    initialHistoryData
  );
  const [isHistoryPending, startHistoryTransition] = useTransition();
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [focusedTrendMetric, setFocusedTrendMetric] =
    useState<HistoryMetricKey | null>(null);
  const [isPending, startTransition] = useTransition();
  const refreshInterval = useSyncExternalStore(
    telemetryIntervalStore.subscribe,
    telemetryIntervalStore.getSnapshot,
    telemetryIntervalStore.getServerSnapshot
  );
  const setRefreshInterval = useCallback((nextInterval: number) => {
    telemetryIntervalStore.setIntervalMs(nextInterval);
  }, []);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(
    initialData ? new Date(initialData.timestamp) : null
  );
  const [error, setError] = useState<string | null>(null);
  const [processSort, setProcessSort] = useState<"cpu" | "mem">("cpu");
  const [reorderMode, setReorderMode] = useState<boolean>(false);
  const [showOrderModal, setShowOrderModal] = useState<boolean>(false);
  const [draggedPortletId, setDraggedPortletId] = useState<PortletId | null>(
    null
  );
  const [dragOverPortletId, setDragOverPortletId] = useState<PortletId | null>(
    null
  );

  // Application health checks state
  const [healthData, setHealthData] = useState<HealthCheckSummary | null>(
    initialHealthData
  );
  const [isHealthPending, startHealthTransition] = useTransition();
  const healthRefreshInterval = useSyncExternalStore(
    healthIntervalStore.subscribe,
    healthIntervalStore.getSnapshot,
    healthIntervalStore.getServerSnapshot
  );
  const setHealthRefreshInterval = useCallback((nextInterval: number) => {
    healthIntervalStore.setIntervalMs(nextInterval);
  }, []);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [showConfigGuide, setShowConfigGuide] = useState<boolean>(false);

  const mounted = useIsMounted();
  const { theme, setThemeMode, toggleTheme } = useTheme();

  const handleUnauthorizedSession = useCallback(() => {
    setPendingConfirmAction(null);
    setShowAdminModal(false);
    setMobileHeaderExpanded(false);
    setReorderMode(false);
    setShowOrderModal(false);
    setDraggedPortletId(null);
    setDragOverPortletId(null);
    setActiveTab((prev) => (isToolsAdminTab(prev) ? "telemetry" : prev));
    setData(null);
    setHistoryData(null);
    setHistoryError(null);
    setFocusedTrendMetric(null);
    setHealthData(null);
    setActionsData(null);
    setActiveExecutionResult(null);
    setLastUpdated(null);
    setError(null);
    setHealthError(null);
    setActionsError(null);
    setProfile({ ...DEFAULT_USER_PROFILE });
  }, []);

  // Server-persisted role-based portlet layout (order, pin, shrink)
  const {
    layout: dashboardLayout,
    isDefault: isDefaultLayout,
    syncStatus: layoutSyncStatus,
    syncError: layoutSyncError,
    moveItem: movePortletItem,
    moveItemInSubset: movePortletInSubset,
    reorderItems: reorderPortletItems,
    togglePin: togglePinPortlet,
    toggleShrink: toggleShrinkPortlet,
    setPinnedList: updatePinnedList,
    setShrunkList: updateShrunkList,
    resetLayout: resetDashboardLayoutView,
    flushSync: flushLayoutSync,
    retrySync: retryLayoutSync,
  } = useDashboardLayout({
    authenticated: profile.authenticated,
    role: profile.role,
    initialLayout,
    onUnauthorized: handleUnauthorizedSession,
  });

  const activePortletOrder = dashboardLayout.order;
  const activePinnedPortlets = dashboardLayout.pinned;
  const activeShrunkPortlets = dashboardLayout.shrunk;

  const fetchStats = useCallback(async () => {
    try {
      const res = await fetch("/api/system", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        handleUnauthorizedSession();
        return;
      }
      if (!res.ok) throw new Error(`HTTP error ${res.status}`);
      const freshData: SerializableSystemDetails = await res.json();
      startTransition(() => {
        setData(freshData);
        setLastUpdated(new Date(freshData.timestamp));
        setError(null);
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load live data"
      );
    }
  }, [handleUnauthorizedSession]);

  const handleLedsUpdated = useCallback((nextLeds: OnboardLedsState) => {
    setData((prev) => (prev ? { ...prev, leds: nextLeds } : prev));
  }, []);

  const fetchMetricsHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/metrics-history", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        handleUnauthorizedSession();
        return;
      }
      if (!res.ok) throw new Error(`HTTP error ${res.status}`);
      const freshHistory: MetricsHistoryPayload = await res.json();
      startHistoryTransition(() => {
        setHistoryData(freshHistory);
        setHistoryError(null);
      });
    } catch (err) {
      setHistoryError(
        err instanceof Error
          ? err.message
          : "Failed to load 24h telemetry history"
      );
    }
  }, [handleUnauthorizedSession]);

  const openMetricTrend = useCallback(
    (metric: HistoryMetricKey) => {
      setFocusedTrendMetric(metric);
      selectTab("trends");
    },
    [selectTab]
  );

  const clearFocusedTrendMetric = useCallback(() => {
    setFocusedTrendMetric(null);
  }, []);

  const fetchHealthChecks = useCallback(async () => {
    try {
      const res = await fetch("/api/health-checks", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        handleUnauthorizedSession();
        return;
      }
      if (!res.ok) throw new Error(`HTTP error ${res.status}`);
      const freshHealth: HealthCheckSummary = await res.json();
      startHealthTransition(() => {
        setHealthData(freshHealth);
        setHealthError(null);
      });
    } catch (err) {
      setHealthError(
        err instanceof Error ? err.message : "Failed to run health checks"
      );
    }
  }, [handleUnauthorizedSession]);

  const fetchActions = useCallback(async () => {
    try {
      const res = await fetch("/api/actions", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        handleUnauthorizedSession();
        return;
      }
      if (res.status === 403) {
        setActionsData(null);
        setActiveExecutionResult(null);
        setActionsError(null);
        return;
      }
      if (!res.ok) throw new Error(`HTTP error ${res.status}`);
      const freshActions: ActionsSummary = await res.json();
      startActionsTransition(() => {
        setActionsData(freshActions);
        setActiveExecutionResult((prev) => prev ?? freshActions.history?.[0] ?? null);
        setActionsError(null);
      });
    } catch (err) {
      setActionsError(
        err instanceof Error ? err.message : "Failed to load actions"
      );
    }
  }, [handleUnauthorizedSession]);

  // Restore user session (Normal or Admin) from httpOnly cookie once on mount
  useEffect(() => {
    cleanupCacheBustParams();

    // Scrub any legacy session token previously persisted in localStorage
    try {
      localStorage.removeItem("rpi_stat_admin_token");
    } catch {
      // Ignore storage access errors
    }

    void fetch("/api/auth", {
      cache: "no-store",
      credentials: "same-origin",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((restored: UserProfileInfo | null) => {
        if (!restored || typeof restored.role !== "string") return;
        setProfile(restored);
        if (restored.authenticated) {
          if (!initialData) {
            void fetchStats();
          }
          if (!initialHistoryData) {
            void fetchMetricsHistory();
          }
          if (!initialHealthData) {
            void fetchHealthChecks();
          }
          if (restored.role === "admin" && restored.canExecuteActions) {
            if (!initialActionsData) {
              void fetchActions();
            }
          } else {
            setActionsData(null);
            setActiveExecutionResult(null);
          }
        } else {
          setData(null);
          setHistoryData(null);
          setHistoryError(null);
          setFocusedTrendMetric(null);
          setHealthData(null);
          setActionsData(null);
          setActiveExecutionResult(null);
          setLastUpdated(null);
        }
      })
      .catch(() => {
        // Ignore restore network errors
      });
  }, [
    initialData,
    initialHistoryData,
    initialHealthData,
    initialActionsData,
    fetchStats,
    fetchMetricsHistory,
    fetchHealthChecks,
    fetchActions,
  ]);

  const handleLoginSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setLoginError(null);
      setIsAuthenticating(true);
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            password: loginPasswordInput,
            role: loginTargetRole,
          }),
        });
        const payload = await res.json();
        if (!res.ok) {
          throw new Error(payload?.error || "Invalid password/PIN");
        }
        const unlockedProfile = payload as UserProfileInfo;
        setProfile(unlockedProfile);
        setLoginPasswordInput("");
        void fetchStats();
        void fetchMetricsHistory();
        void fetchHealthChecks();
        if (
          unlockedProfile.role === "admin" &&
          unlockedProfile.canExecuteActions
        ) {
          void fetchActions();
        } else {
          setActionsData(null);
          setActiveExecutionResult(null);
        }
      } catch (err) {
        setLoginError(
          err instanceof Error ? err.message : "Authentication failed"
        );
      } finally {
        setIsAuthenticating(false);
      }
    },
    [
      loginPasswordInput,
      loginTargetRole,
      fetchStats,
      fetchMetricsHistory,
      fetchHealthChecks,
      fetchActions,
    ]
  );

  const handleUnlockAdmin = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setAdminAuthError(null);
      setIsAuthenticating(true);
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            password: adminPasswordInput,
            role: "admin",
          }),
        });
        const payload = await res.json();
        if (!res.ok) {
          throw new Error(payload?.error || "Invalid Admin password/PIN");
        }
        const unlockedProfile = payload as UserProfileInfo;
        setProfile(unlockedProfile);
        setAdminPasswordInput("");
        setShowAdminModal(false);
        setMobileHeaderExpanded(false);
        void fetchActions();
      } catch (err) {
        setAdminAuthError(
          err instanceof Error ? err.message : "Authentication failed"
        );
      } finally {
        setIsAuthenticating(false);
      }
    },
    [adminPasswordInput, fetchActions]
  );

  const handleSwitchToNormal = useCallback(async () => {
    setMobileHeaderExpanded(false);
    setActiveTab((prev) => (isToolsAdminTab(prev) ? "telemetry" : prev));
    setActionsData(null);
    setActiveExecutionResult(null);
    setActionsError(null);
    setPendingConfirmAction(null);
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ downgradeToNormal: true }),
      });
      if (res.ok) {
        const nextProfile: UserProfileInfo = await res.json();
        setProfile(nextProfile);
        return;
      }
    } catch {
      // Fallback below
    }
    setProfile((prev) => ({
      ...(prev ?? DEFAULT_USER_PROFILE),
      authenticated: true,
      role: "normal",
      label: "Normal (Read-Only)",
      canExecuteActions: false,
    }));
  }, []);

  const handleSignOut = useCallback(async () => {
    setPendingConfirmAction(null);
    setShowAdminModal(false);
    setMobileHeaderExpanded(false);
    setActiveTab((prev) => (isToolsAdminTab(prev) ? "telemetry" : prev));
    setData(null);
    setHistoryData(null);
    setHistoryError(null);
    setFocusedTrendMetric(null);
    setHealthData(null);
    setActionsData(null);
    setActiveExecutionResult(null);
    setLastUpdated(null);
    setError(null);
    setHealthError(null);
    setActionsError(null);
    try {
      const res = await fetch("/api/auth", {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (res.ok) {
        const nextProfile: UserProfileInfo = await res.json();
        setProfile(nextProfile);
        return;
      }
    } catch {
      // Fallback client state
    }
    setProfile((prev) => ({
      ...(prev ?? DEFAULT_USER_PROFILE),
      authenticated: false,
      role: "normal",
      label: "Locked (Sign In Required)",
      canExecuteActions: false,
    }));
  }, []);

  const executeAction = useCallback(
    async (action: RpiActionItem) => {
      if (profile.role !== "admin" || !profile.canExecuteActions) {
        openAdminModal();
        return;
      }

      setPendingConfirmAction(null);
      setExecutingActionId(action.id);
      setActionsError(null);

      try {
        const res = await fetch("/api/actions", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ actionId: action.id }),
        });
        if (res.status === 401) {
          handleUnauthorizedSession();
          return;
        }
        const payload = await res.json();
        if (res.status === 403) {
          // Session expired or not admin
          setActionsData(null);
          setActiveExecutionResult(null);
          setProfile((prev) => ({
            ...(prev ?? DEFAULT_USER_PROFILE),
            role: "normal",
            label: "Normal (Read-Only)",
            canExecuteActions: false,
          }));
          setActionsError(
            payload?.error ||
              "Admin session required to execute actions. Please unlock Admin profile."
          );
          return;
        }
        if (payload?.execution) {
          setActiveExecutionResult(payload.execution);
        }
        if (payload?.summary) {
          setActionsData(payload.summary);
        } else if (!res.ok) {
          throw new Error(payload?.error || `Action failed (${res.status})`);
        }
      } catch (err) {
        setActionsError(
          err instanceof Error ? err.message : "Failed to execute action"
        );
      } finally {
        setExecutingActionId(null);
      }
    },
    [
      profile.role,
      profile.canExecuteActions,
      openAdminModal,
      handleUnauthorizedSession,
    ]
  );

  const handleActionTrigger = useCallback(
    (action: RpiActionItem) => {
      if (profile.role !== "admin" || !profile.canExecuteActions) {
        openAdminModal();
        return;
      }
      if (action.confirmPrompt) {
        setPendingConfirmAction(action);
        return;
      }
      void executeAction(action);
    },
    [profile.role, profile.canExecuteActions, executeAction, openAdminModal]
  );

  // Poll system telemetry at the user-selected refreshInterval without overlapping requests
  useEffect(() => {
    if (!profile.authenticated || refreshInterval <= 0) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      await fetchStats();
      if (!cancelled && refreshInterval > 0) {
        timerId = setTimeout(tick, refreshInterval);
      }
    };

    timerId = setTimeout(tick, refreshInterval);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [profile.authenticated, refreshInterval, fetchStats]);

  // Poll 24-hour telemetry history every 60 seconds while authenticated
  useEffect(() => {
    if (!profile.authenticated) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      await fetchMetricsHistory();
      if (!cancelled) {
        timerId = setTimeout(tick, 60_000);
      }
    };

    timerId = setTimeout(tick, 60_000);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [profile.authenticated, fetchMetricsHistory]);

  // Poll application health checks at the selected healthRefreshInterval without overlapping requests
  useEffect(() => {
    if (!profile.authenticated || healthRefreshInterval <= 0) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      await fetchHealthChecks();
      if (!cancelled && healthRefreshInterval > 0) {
        timerId = setTimeout(tick, healthRefreshInterval);
      }
    };

    timerId = setTimeout(tick, healthRefreshInterval);

    return () => {
      cancelled = true;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [profile.authenticated, healthRefreshInterval, fetchHealthChecks]);

  // Calculations (null-safe when unauthenticated or loading telemetry)
  const cpuUsage = data?.cpuUsage ?? [];
  const memoryUsage = data?.memoryUsage ?? { total: 0, used: 0, free: 0 };
  const coreUsages = cpuUsage.map((u) => parseFloat(u) || 0);
  const avgCpu = (
    coreUsages.reduce((acc, v) => acc + v, 0) / (coreUsages.length || 1)
  ).toFixed(1);
  const maxCoreCpu = (
    coreUsages.length > 0 ? Math.max(...coreUsages) : 0
  ).toFixed(1);

  const memPercent = Math.min(
    100,
    Math.max(0, (memoryUsage.used / (memoryUsage.total || 1)) * 100)
  ).toFixed(1);

  const tempC = data?.cpuTemp ?? 0;
  const tempF = ((tempC * 9) / 5 + 32).toFixed(1);
  const historyPoints = historyData?.points ?? [];
  const fanHistoryHasRpm = historyPoints.some(
    (pt) => pt.fanRpm !== null && pt.fanRpm > 0
  );

  // Temperature status helper (compatible across light & dark modes)
  const getTempStatus = (temp: number) => {
    if (temp < 50)
      return {
        label: "Cool & Optimal",
        color: "text-emerald-700 dark:text-emerald-400",
        bg: "bg-emerald-500/15 dark:bg-emerald-500/10",
        border: "border-emerald-500/30 dark:border-emerald-500/20",
        bar: "bg-emerald-500",
      };
    if (temp < 65)
      return {
        label: "Normal Range",
        color: "text-sky-700 dark:text-sky-400",
        bg: "bg-sky-500/15 dark:bg-sky-500/10",
        border: "border-sky-500/30 dark:border-sky-500/20",
        bar: "bg-sky-500",
      };
    if (temp < 75)
      return {
        label: "Warm (Under Load)",
        color: "text-amber-700 dark:text-amber-400",
        bg: "bg-amber-500/15 dark:bg-amber-500/10",
        border: "border-amber-500/30 dark:border-amber-500/20",
        bar: "bg-amber-500",
      };
    if (temp < 82)
      return {
        label: "Hot (Near Throttle)",
        color: "text-orange-700 dark:text-orange-400",
        bg: "bg-orange-500/15 dark:bg-orange-500/10",
        border: "border-orange-500/30 dark:border-orange-500/20",
        bar: "bg-orange-500",
      };
    return {
      label: "Thermal Throttling Alert!",
      color: "text-rose-700 dark:text-rose-400",
      bg: "bg-rose-500/15 dark:bg-rose-500/10",
      border: "border-rose-500/35 dark:border-rose-500/30",
      bar: "bg-rose-500",
    };
  };

  const tempStatus = getTempStatus(tempC);

  // Fan status helper
  const fan = data?.fan ?? {
    available: false,
    rpm: 0,
    pwm: 0,
    pwmPercent: 0,
    state: null,
    maxState: null,
    source: "Not detected",
  };

  const getFanStatus = () => {
    if (!fan.available) {
      return {
        label: "Not Detected",
        color: "text-zinc-600 dark:text-zinc-400",
        bg: "bg-zinc-500/15 dark:bg-zinc-500/10",
        border: "border-zinc-500/25 dark:border-zinc-500/20",
        bar: "bg-zinc-500",
      };
    }
    if (fan.rpm === 0 && fan.pwmPercent === 0) {
      return {
        label: "Idle (Off)",
        color: "text-zinc-600 dark:text-zinc-400",
        bg: "bg-zinc-500/15 dark:bg-zinc-500/10",
        border: "border-zinc-500/25 dark:border-zinc-500/20",
        bar: "bg-zinc-400",
      };
    }
    if (fan.pwmPercent < 40 && fan.rpm < 3800) {
      return {
        label: "Quiet / Low",
        color: "text-emerald-700 dark:text-emerald-400",
        bg: "bg-emerald-500/15 dark:bg-emerald-500/10",
        border: "border-emerald-500/30 dark:border-emerald-500/20",
        bar: "bg-emerald-500",
      };
    }
    if (fan.pwmPercent < 75 && fan.rpm < 6200) {
      return {
        label: "Active Cooling",
        color: "text-cyan-700 dark:text-cyan-400",
        bg: "bg-cyan-500/15 dark:bg-cyan-500/10",
        border: "border-cyan-500/30 dark:border-cyan-500/20",
        bar: "bg-cyan-500",
      };
    }
    if (fan.pwmPercent < 92) {
      return {
        label: "High Speed",
        color: "text-amber-700 dark:text-amber-400",
        bg: "bg-amber-500/15 dark:bg-amber-500/10",
        border: "border-amber-500/30 dark:border-amber-500/20",
        bar: "bg-amber-500",
      };
    }
    return {
      label: "Max Cooling",
      color: "text-rose-700 dark:text-rose-400",
      bg: "bg-rose-500/15 dark:bg-rose-500/10",
      border: "border-rose-500/35 dark:border-rose-500/30",
      bar: "bg-rose-500",
    };
  };

  const fanStatus = getFanStatus();

  // Format uptime
  const formatUptime = (seconds: number) => {
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0 || days > 0) parts.push(`${hours}h`);
    parts.push(`${minutes}m`);
    parts.push(`${secs}s`);
    return parts.join(" ");
  };

  // Health badge style helper
  const getHealthBadgeStyle = (status: HealthStatus) => {
    switch (status) {
      case "healthy":
        return {
          label: "Healthy",
          dot: "bg-emerald-500 dark:bg-emerald-400 animate-pulse",
          badge:
            "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20",
          cardBorder:
            "border-zinc-200/90 dark:border-zinc-800 hover:border-emerald-500/40",
        };
      case "degraded":
        return {
          label: "Degraded",
          dot: "bg-amber-500 dark:bg-amber-400 animate-pulse",
          badge:
            "bg-amber-500/15 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30 dark:border-amber-500/20",
          cardBorder: "border-amber-500/35 dark:border-amber-500/30",
        };
      case "unhealthy":
        return {
          label: "Unhealthy",
          dot: "bg-rose-500 animate-ping",
          badge:
            "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30",
          cardBorder: "border-rose-500/40 dark:border-rose-500/40",
        };
      default:
        return {
          label: "Disabled",
          dot: "bg-zinc-500",
          badge:
            "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20",
          cardBorder: "border-zinc-200/90 dark:border-zinc-800 opacity-70",
        };
    }
  };

  const allHealthy =
    healthData &&
    healthData.summary.total > 0 &&
    healthData.summary.unhealthy === 0;

  const storage = data?.storage ?? {
    disks: [],
    io: [],
    swap: {
      totalMB: 0,
      usedMB: 0,
      freeMB: 0,
      usedPercent: 0,
      cachedMB: 0,
      buffersMB: 0,
    },
  };

  const network = data?.network ?? {
    interfaces: [],
    wifi: {
      available: false,
      interface: "wlan0",
      connected: false,
      ssid: null,
      rssiDbm: null,
      qualityPercent: null,
      frequencyMhz: null,
      bitrateMbps: null,
    },
    ipAddresses: [],
  };

  const osTelemetry = data?.osTelemetry ?? {
    processes: { totalCount: 0, topCpu: [], topMem: [] },
    docker: {
      available: false,
      runningCount: 0,
      stoppedCount: 0,
      totalCount: 0,
      containers: [],
    },
    systemd: {
      available: false,
      runningCount: 0,
      failedCount: 0,
      services: [],
    },
  };

  const activeProcessList =
    processSort === "cpu"
      ? osTelemetry.processes.topCpu
      : osTelemetry.processes.topMem;

  // Aggregate main metrics for each portlet
  const primaryDisk = storage.disks[0];
  const totalRxRate = network.interfaces.reduce(
    (sum, iface) => sum + (iface.rxRateBps || 0),
    0
  );
  const totalTxRate = network.interfaces.reduce(
    (sum, iface) => sum + (iface.txRateBps || 0),
    0
  );
  const primaryIp = network.ipAddresses[0];
  const topProc = activeProcessList[0];

  const portletMetaMap: Record<PortletId, PortletMeta> = {
    "soc-temp": {
      id: "soc-temp",
      title: "SoC Temp",
      shortTitle: "SoC Temp",
      mainMetric: `${tempC.toFixed(1)} °C`,
      subMetric: `${tempF} °F`,
      badgeText: tempStatus.label,
      badgeClass: `${tempStatus.bg} ${tempStatus.color} ${tempStatus.border}`,
      accentColor: "text-rose-500",
      icon: (
        <svg
          className="w-4 h-4 text-rose-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z" />
        </svg>
      ),
    },
    "cooler-fan": {
      id: "cooler-fan",
      title: "Cooler Fan",
      shortTitle: "Fan Speed",
      mainMetric: fan.available
        ? `${fan.rpm.toLocaleString("en-US")} RPM`
        : "N/A",
      subMetric: fan.available ? `${fan.pwmPercent}% PWM` : "Offline",
      badgeText: fanStatus.label,
      badgeClass: `${fanStatus.bg} ${fanStatus.color} ${fanStatus.border}`,
      accentColor: "text-cyan-500",
      icon: (
        <svg
          className={`w-4 h-4 text-cyan-500 shrink-0 ${
            fan.rpm > 0 ? "animate-spin" : ""
          }`}
          style={
            fan.rpm > 0
              ? {
                  animationDuration: `${Math.max(
                    0.35,
                    2.2 - (fan.pwmPercent / 100) * 1.6
                  )}s`,
                }
              : undefined
          }
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10.827 16.379a6.082 6.082 0 0 1-8.618-7.002l5.412 1.45a6.082 6.082 0 0 1 7.002-8.618l-1.45 5.412a6.082 6.082 0 0 1 8.618 7.002l-5.412-1.45a6.082 6.082 0 0 1-7.002 8.618l1.45-5.412Z" />
          <circle cx="12" cy="12" r="2" />
        </svg>
      ),
    },
    "cpu-usage": {
      id: "cpu-usage",
      title: "CPU Usage",
      shortTitle: "CPU Avg",
      mainMetric: `${avgCpu}%`,
      subMetric: `${cpuUsage.length} Cores`,
      badgeText: `${cpuUsage.length} Cores`,
      badgeClass:
        "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20",
      accentColor: "text-sky-500",
      icon: (
        <svg
          className="w-4 h-4 text-sky-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <rect x="9" y="9" width="6" height="6" />
          <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
        </svg>
      ),
    },
    "memory-usage": {
      id: "memory-usage",
      title: "Memory",
      shortTitle: "RAM Used",
      mainMetric: `${memoryUsage.used.toFixed(2)} GB`,
      subMetric: `${memPercent}% of ${memoryUsage.total.toFixed(1)} GB`,
      badgeText: `${memPercent}% Used`,
      badgeClass:
        "bg-violet-500/15 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-500/30 dark:border-violet-500/20",
      accentColor: "text-violet-500",
      icon: (
        <svg
          className="w-4 h-4 text-violet-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 19v-3M10 19v-3M14 19v-3M18 19v-3M6 8V5M10 8V5M14 8V5M18 8V5" />
          <rect x="2" y="8" width="20" height="8" rx="2" />
        </svg>
      ),
    },
    "cpu-cores": {
      id: "cpu-cores",
      title: "CPU Core Utilization",
      shortTitle: "CPU Cores",
      mainMetric: `Peak ${maxCoreCpu}%`,
      subMetric: `Load ${data?.systemInfo?.loadavg?.[0] ?? "0.00"}`,
      badgeText: `Load: ${data?.systemInfo?.loadavg?.join(" · ") || "N/A"}`,
      badgeClass:
        "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30 dark:border-rose-500/20",
      accentColor: "text-rose-500",
      wideOnLg: true,
      icon: (
        <svg
          className="w-4 h-4 text-rose-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M9 9h6v6H9z" />
        </svg>
      ),
    },
    "system-info": {
      id: "system-info",
      title: "System Information",
      shortTitle: "System Uptime",
      mainMetric: data?.systemInfo?.uptime
        ? formatUptime(data.systemInfo.uptime)
        : "N/A",
      subMetric: data?.systemInfo?.hostname || "raspberrypi",
      badgeText: data?.systemInfo?.hostname || "Host",
      badgeClass:
        "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-700 dark:text-zinc-300 border-zinc-500/30 dark:border-zinc-500/20",
      accentColor: "text-zinc-500",
      icon: (
        <svg
          className="w-4 h-4 text-zinc-600 dark:text-zinc-400 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2" y="2" width="20" height="8" rx="2" ry="2" />
          <rect x="2" y="14" width="20" height="8" rx="2" ry="2" />
          <line x1="6" y1="6" x2="6.01" y2="6" />
          <line x1="6" y1="18" x2="6.01" y2="18" />
        </svg>
      ),
    },
    "onboard-leds": {
      id: "onboard-leds",
      title: "Onboard LEDs (ACT & PWR)",
      shortTitle: "Onboard LEDs",
      mainMetric: data?.leds?.available
        ? `ACT ${data.leds.leds.ACT.enabled ? "On" : "Off"} • PWR ${data.leds.leds.PWR.enabled ? "On" : "Off"}`
        : "N/A",
      subMetric: data?.leds?.available
        ? `ACT:${data.leds.leds.ACT.activeTrigger} • PWR:${data.leds.leds.PWR.activeTrigger}`
        : "Not detected",
      badgeText: !data?.leds?.available
        ? "N/A"
        : data.leds.leds.ACT.enabled && data.leds.leds.PWR.enabled
          ? "Both On"
          : !data.leds.leds.ACT.enabled && !data.leds.leds.PWR.enabled
            ? "Both Off"
            : "1 On",
      badgeClass:
        data?.leds?.available &&
        (data.leds.leds.ACT.enabled || data.leds.leds.PWR.enabled)
          ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
          : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-700 dark:text-zinc-300 border-zinc-500/30 dark:border-zinc-500/20",
      accentColor: "text-emerald-500",
      icon: (
        <svg
          className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 18h6" />
          <path d="M10 22h4" />
          <path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z" />
        </svg>
      ),
    },
    "storage-disks": {
      id: "storage-disks",
      title: "Storage: Disk / SD Card / NVMe Usage",
      shortTitle: "Disk Usage",
      mainMetric: primaryDisk ? `${primaryDisk.usedPercent}% Used` : "0 Mounts",
      subMetric: primaryDisk
        ? `${primaryDisk.usedGB}/${primaryDisk.totalGB} GB (${primaryDisk.mountPoint})`
        : "No volumes",
      badgeText: `${storage.disks.length} Volume${
        storage.disks.length === 1 ? "" : "s"
      }`,
      badgeClass:
        "bg-amber-500/15 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30 dark:border-amber-500/20",
      accentColor: "text-amber-500",
      wideOnLg: true,
      icon: (
        <svg
          className="w-4 h-4 text-amber-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5V19A9 3 0 0 0 21 19V5" />
          <path d="M3 12A9 3 0 0 0 21 12" />
        </svg>
      ),
    },
    "swap-cache": {
      id: "swap-cache",
      title: "Swap & Kernel Cache",
      shortTitle: "Swap Memory",
      mainMetric: `${storage.swap.usedMB} MB`,
      subMetric: `${storage.swap.usedPercent}% of ${storage.swap.totalMB} MB`,
      badgeText: `${storage.swap.usedPercent}% Swap`,
      badgeClass:
        "bg-violet-500/15 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-500/30 dark:border-violet-500/20",
      accentColor: "text-violet-500",
      icon: (
        <svg
          className="w-4 h-4 text-violet-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />
        </svg>
      ),
    },
    "network-traffic": {
      id: "network-traffic",
      title: "Interface Traffic",
      shortTitle: "Net Traffic",
      mainMetric: `↓ ${formatRate(totalRxRate)}`,
      subMetric: `↑ ${formatRate(totalTxRate)}`,
      badgeText: `${network.interfaces.length} iface`,
      badgeClass:
        "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20",
      accentColor: "text-sky-500",
      icon: (
        <svg
          className="w-4 h-4 text-sky-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
        </svg>
      ),
    },
    "wifi-radio": {
      id: "wifi-radio",
      title: `Wi-Fi Radio (${network.wifi.interface})`,
      shortTitle: "Wi-Fi Signal",
      mainMetric:
        network.wifi.rssiDbm !== null
          ? `${network.wifi.rssiDbm} dBm`
          : network.wifi.connected
          ? "Link Up"
          : "Offline",
      subMetric: network.wifi.ssid
        ? network.wifi.qualityPercent !== null
          ? `${network.wifi.ssid} · ${network.wifi.qualityPercent}%`
          : network.wifi.ssid
        : network.wifi.qualityPercent !== null
        ? `${network.wifi.qualityPercent}% Quality`
        : network.wifi.connected
        ? "Connected"
        : "Disconnected",
      badgeText: network.wifi.connected ? "Connected" : "Disconnected",
      badgeClass: network.wifi.connected
        ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
        : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20",
      accentColor: "text-emerald-500",
      icon: (
        <svg
          className="w-4 h-4 text-emerald-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5 12.55a11 11 0 0 1 14.08 0" />
          <path d="M1.42 9a16 16 0 0 1 21.16 0" />
          <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
          <line x1="12" y1="20" x2="12.01" y2="20" />
        </svg>
      ),
    },
    "ip-addresses": {
      id: "ip-addresses",
      title: "IP Addresses",
      shortTitle: "Primary IP",
      mainMetric: primaryIp ? primaryIp.address : "No IP",
      subMetric: primaryIp
        ? `${primaryIp.interface} (${primaryIp.category})`
        : "0 addresses",
      badgeText: `${network.ipAddresses.length} IP${
        network.ipAddresses.length === 1 ? "" : "s"
      }`,
      badgeClass:
        "bg-indigo-500/15 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-500/30 dark:border-indigo-500/20",
      accentColor: "text-indigo-500",
      icon: (
        <svg
          className="w-4 h-4 text-indigo-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="2" y1="12" x2="22" y2="12" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </svg>
      ),
    },
    "top-processes": {
      id: "top-processes",
      title: "Top Processes",
      shortTitle: "Processes",
      mainMetric: topProc
        ? `${topProc.command} (${topProc.cpuPercent}%)`
        : `${osTelemetry.processes.totalCount} Tasks`,
      subMetric: `${osTelemetry.processes.totalCount} active tasks`,
      badgeText: `${osTelemetry.processes.totalCount} Tasks`,
      badgeClass:
        "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30 dark:border-rose-500/20",
      accentColor: "text-rose-500",
      icon: (
        <svg
          className="w-4 h-4 text-rose-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="8" y1="6" x2="21" y2="6" />
          <line x1="8" y1="12" x2="21" y2="12" />
          <line x1="8" y1="18" x2="21" y2="18" />
          <line x1="3" y1="6" x2="3.01" y2="6" />
          <line x1="3" y1="12" x2="3.01" y2="12" />
          <line x1="3" y1="18" x2="3.01" y2="18" />
        </svg>
      ),
    },
    "docker-containers": {
      id: "docker-containers",
      title: "Docker Containers",
      shortTitle: "Docker",
      mainMetric: `${osTelemetry.docker.runningCount} Running`,
      subMetric: `${osTelemetry.docker.totalCount} total containers`,
      badgeText: `${osTelemetry.docker.runningCount} Running`,
      badgeClass: osTelemetry.docker.available
        ? "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20"
        : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20",
      accentColor: "text-sky-500",
      icon: (
        <svg
          className="w-4 h-4 text-sky-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M22 12.5c0-1.5-1.5-2.5-3-2.5-.5 0-1 .1-1.5.4C17 8.5 15 7 12.5 7H4c-.6 0-1 .4-1 1v4.5C3 16.6 6.4 20 10.5 20h3c4.1 0 7.5-3.4 7.5-7.5Z" />
        </svg>
      ),
    },
    "systemd-services": {
      id: "systemd-services",
      title: "Systemd Services",
      shortTitle: "Systemd",
      mainMetric: `${osTelemetry.systemd.runningCount} Running`,
      subMetric:
        osTelemetry.systemd.failedCount > 0
          ? `${osTelemetry.systemd.failedCount} Failed`
          : "All units healthy",
      badgeText:
        osTelemetry.systemd.failedCount > 0
          ? `${osTelemetry.systemd.failedCount} Failed`
          : `${osTelemetry.systemd.runningCount} Active`,
      badgeClass:
        osTelemetry.systemd.failedCount > 0
          ? "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30"
          : "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20",
      accentColor: "text-emerald-500",
      icon: (
        <svg
          className="w-4 h-4 text-emerald-500 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      ),
    },
  };

  // Renders the inner card UI for any portlet by ID (full or shrunk compact view)
  const renderPortletCard = (
    id: PortletId,
    inPinnedSection = false
  ): ReactNode => {
    const isPinned = activePinnedPortlets.includes(id);
    const isShrunk = activeShrunkPortlets.includes(id);
    const meta = portletMetaMap[id];

    const cardFrameClass = `rounded-2xl border transition-all duration-200 bg-white dark:bg-zinc-900 shadow-xs shadow-slate-900/5 dark:shadow-none ${
      isPinned
        ? "border-rose-500/50 dark:border-rose-500/40 ring-1 ring-rose-500/20"
        : "border-slate-200/90 dark:border-zinc-800"
    }`;

    // Shrunk / Compact Portlet Strip View (main metric is surfaced on TAB 1: SYSTEM TELEMETRY top bar)
    if (isShrunk) {
      return (
        <div
          className={`w-full ${cardFrameClass} px-4 py-3 flex flex-col gap-2.5 bg-slate-50/90 dark:bg-zinc-900/70 border-sky-500/35 dark:border-sky-500/30`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div className="p-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-slate-200/80 dark:border-zinc-700/70 shrink-0">
                {meta.icon}
              </div>
              <span className="text-xs font-bold text-zinc-900 dark:text-zinc-100 truncate">
                {meta.title}
              </span>
            </div>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 whitespace-nowrap shrink-0">
              Shrunk
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-1.5 min-w-0">
              <span className="text-xs font-extrabold font-mono text-zinc-900 dark:text-white whitespace-nowrap">
                {meta.mainMetric}
              </span>
              <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 truncate">
                ({meta.subMetric})
              </span>
            </div>

            <PortletControlButtons
              id={id}
              isPinned={isPinned}
              isShrunk={isShrunk}
              onTogglePin={togglePinPortlet}
              onToggleShrink={toggleShrinkPortlet}
            />
          </div>
        </div>
      );
    }

    // Expanded Portlet Views
    switch (id) {
      case "soc-temp":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400 flex items-center gap-1.5">
                    {meta.icon}
                    SoC Temp
                  </span>
                  <span
                    className={`inline-block text-[11px] px-2 py-0.5 font-medium rounded-full border ${tempStatus.bg} ${tempStatus.color} ${tempStatus.border}`}
                  >
                    {tempStatus.label}
                  </span>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-4xl font-extrabold tracking-tight font-mono text-zinc-900 dark:text-white">
                  {tempC.toFixed(1)}
                </span>
                <span className="text-xl font-medium text-zinc-500 dark:text-zinc-400">
                  °C
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400 font-mono ml-auto">
                  {tempF} °F
                </span>
              </div>

              <div className="mt-4 space-y-1.5">
                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-500 rounded-full ${tempStatus.bar}`}
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(0, ((tempC - 30) / (85 - 30)) * 100)
                      )}%`,
                    }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>30°C</span>
                  <span>65°C</span>
                  <span>85°C</span>
                </div>
              </div>

              <MetricSparkline
                metricKey="soc-temp"
                label="SoC Temp"
                points={historyPoints}
                valueSelector={(p) => p.tempC}
                formatValue={(v) => `${v.toFixed(1)}°C`}
                tone="rose"
                onOpenTrends={openMetricTrend}
              />
            </div>

            <div className="mt-4 pt-3.5 border-t border-zinc-100 dark:border-zinc-800/80 text-xs text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
              <span>Source</span>
              <span className="font-mono text-zinc-700 dark:text-zinc-300">
                vcgencmd
              </span>
            </div>
          </div>
        );

      case "cooler-fan":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400 flex items-center gap-1.5">
                    {meta.icon}
                    Cooler Fan
                  </span>
                  <span
                    className={`inline-block text-[11px] px-2 py-0.5 font-medium rounded-full border ${fanStatus.bg} ${fanStatus.color} ${fanStatus.border}`}
                  >
                    {fanStatus.label}
                  </span>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-4xl font-extrabold tracking-tight font-mono text-zinc-900 dark:text-white">
                  {fan.available ? fan.rpm.toLocaleString("en-US") : "N/A"}
                </span>
                {fan.available && (
                  <span className="text-base font-medium text-zinc-500 dark:text-zinc-400">
                    RPM
                  </span>
                )}
                <span className="text-xs text-zinc-500 dark:text-zinc-400 font-mono ml-auto">
                  {fan.available ? `${fan.pwmPercent}% PWM` : "Offline"}
                </span>
              </div>

              <div className="mt-4 space-y-1.5">
                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-500 rounded-full ${fanStatus.bar}`}
                    style={{
                      width: `${Math.min(100, Math.max(0, fan.pwmPercent))}%`,
                    }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>0% (Off)</span>
                  <span>
                    {fan.state !== null && fan.maxState !== null
                      ? `State ${fan.state}/${fan.maxState}`
                      : "50%"}
                  </span>
                  <span>100% (Max)</span>
                </div>
              </div>

              <MetricSparkline
                metricKey="cooler-fan"
                label="Cooler Fan"
                points={historyPoints}
                valueSelector={(p) => (fanHistoryHasRpm ? p.fanRpm : p.fanPwm)}
                formatValue={(v) =>
                  fanHistoryHasRpm
                    ? v >= 1000
                      ? `${(v / 1000).toFixed(1)}k`
                      : `${Math.round(v)}`
                    : `${Math.round(v)}%`
                }
                tone="cyan"
                yMin={0}
                yMax={fanHistoryHasRpm ? undefined : 100}
                onOpenTrends={openMetricTrend}
              />
            </div>

            <div className="mt-4 pt-3.5 border-t border-zinc-100 dark:border-zinc-800/80 text-xs text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
              <span>Sensor</span>
              <span className="font-mono text-zinc-700 dark:text-zinc-300">
                {fan.source}
              </span>
            </div>
          </div>
        );

      case "cpu-usage":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400 flex items-center gap-1.5">
                    {meta.icon}
                    CPU Usage
                  </span>
                  <span className="inline-block text-[11px] px-2 py-0.5 font-medium rounded-full bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/30 dark:border-sky-500/20">
                    {cpuUsage.length} Cores
                  </span>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-4xl font-extrabold tracking-tight font-mono text-zinc-900 dark:text-white">
                  {avgCpu}
                </span>
                <span className="text-xl font-medium text-zinc-500 dark:text-zinc-400">
                  %
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400 ml-auto font-mono">
                  Average
                </span>
              </div>

              <div className="mt-4 space-y-1.5">
                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-sky-500 transition-all duration-500 rounded-full"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(0, parseFloat(avgCpu))
                      )}%`,
                    }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>0%</span>
                  <span>50%</span>
                  <span>100%</span>
                </div>
              </div>

              <MetricSparkline
                metricKey="cpu-usage"
                label="CPU Usage"
                points={historyPoints}
                valueSelector={(p) => p.cpuPercent}
                formatValue={(v) => `${v.toFixed(0)}%`}
                tone="sky"
                yMin={0}
                yMax={100}
                onOpenTrends={openMetricTrend}
              />
            </div>

            <div className="mt-4 pt-3.5 border-t border-zinc-100 dark:border-zinc-800/80 text-xs text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
              <span>Arch</span>
              <span className="font-mono text-zinc-700 dark:text-zinc-300">
                {data?.systemInfo?.cpuModel} ({data?.systemInfo?.arch})
              </span>
            </div>
          </div>
        );

      case "memory-usage":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-600 dark:text-zinc-400 flex items-center gap-1.5">
                    {meta.icon}
                    Memory
                  </span>
                  <span className="inline-block text-[11px] px-2 py-0.5 font-medium rounded-full bg-violet-500/15 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border border-violet-500/30 dark:border-violet-500/20">
                    {memPercent}% Used
                  </span>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-4xl font-extrabold tracking-tight font-mono text-zinc-900 dark:text-white">
                  {memoryUsage.used.toFixed(2)}
                </span>
                <span className="text-xl font-medium text-zinc-500 dark:text-zinc-400">
                  GB
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400 ml-auto font-mono">
                  / {memoryUsage.total.toFixed(2)} GB
                </span>
              </div>

              <div className="mt-4 space-y-1.5">
                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden flex">
                  <div
                    className="h-full bg-violet-500 transition-all duration-500"
                    style={{ width: `${memPercent}%` }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-zinc-500 dark:text-zinc-400 font-mono">
                  <span>Used: {memoryUsage.used} GB</span>
                  <span>Free: {memoryUsage.free} GB</span>
                </div>
              </div>

              <MetricSparkline
                metricKey="memory-usage"
                label="Memory"
                points={historyPoints}
                valueSelector={(p) => p.memPercent}
                formatValue={(v) => `${v.toFixed(0)}%`}
                tone="violet"
                yMin={0}
                yMax={100}
                onOpenTrends={openMetricTrend}
              />
            </div>

            <div className="mt-4 pt-3.5 border-t border-zinc-100 dark:border-zinc-800/80 text-xs text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
              <span>Available</span>
              <span className="font-mono text-emerald-700 dark:text-emerald-400 font-medium">
                {memoryUsage.free.toFixed(2)} GB free
              </span>
            </div>
          </div>
        );

      case "cpu-cores":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
              <div>
                <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                  {meta.icon}
                  CPU Core Utilization
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Individual workload across all {cpuUsage.length} cores
                </p>
              </div>
              <div className="flex items-center gap-2.5">
                <span className="text-xs font-mono text-zinc-600 dark:text-zinc-400">
                  Load Avg: {data?.systemInfo?.loadavg?.join(" · ")}
                </span>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>
            </div>

            <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              {cpuUsage.map((coreUsage, index) => {
                const usageNum = parseFloat(coreUsage) || 0;
                const barColor =
                  usageNum < 50
                    ? "bg-emerald-500"
                    : usageNum < 80
                    ? "bg-amber-500"
                    : "bg-rose-500";
                return (
                  <div
                    key={index}
                    className="p-4 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40"
                  >
                    <div className="flex items-center justify-between text-xs mb-2">
                      <span className="font-semibold text-zinc-700 dark:text-zinc-200 flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-rose-500/80" />
                        Core {index}
                      </span>
                      <span className="font-mono font-bold text-zinc-900 dark:text-white">
                        {usageNum.toFixed(1)}%
                      </span>
                    </div>
                    <div className="w-full h-2 bg-zinc-200 dark:bg-zinc-700 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 rounded-full ${barColor}`}
                        style={{
                          width: `${Math.min(100, Math.max(0, usageNum))}%`,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );

      case "system-info":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-center justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                  {meta.icon}
                  System Information
                </h2>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <dl className="mt-4 divide-y divide-zinc-100 dark:divide-zinc-800/60 text-xs">
                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">Hostname</dt>
                  <dd className="font-mono font-medium text-zinc-800 dark:text-zinc-200">
                    {data?.systemInfo?.hostname}
                  </dd>
                </div>

                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">Uptime</dt>
                  <dd className="font-mono font-medium text-zinc-800 dark:text-zinc-200">
                    {data?.systemInfo?.uptime
                      ? formatUptime(data.systemInfo.uptime)
                      : "N/A"}
                  </dd>
                </div>

                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Cooler Fan
                  </dt>
                  <dd className="font-mono font-medium text-cyan-700 dark:text-cyan-400">
                    {fan.available
                      ? `${fan.rpm} RPM (${fan.pwmPercent}% PWM)`
                      : "Not detected"}
                  </dd>
                </div>

                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Platform / OS
                  </dt>
                  <dd className="font-mono text-zinc-800 dark:text-zinc-200 capitalize">
                    {data?.systemInfo?.platform}
                  </dd>
                </div>

                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">Kernel</dt>
                  <dd
                    className="font-mono text-zinc-800 dark:text-zinc-200 truncate max-w-[180px]"
                    title={data?.systemInfo?.release}
                  >
                    {data?.systemInfo?.release}
                  </dd>
                </div>

                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Load (1 / 5 / 15m)
                  </dt>
                  <dd className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                    {data?.systemInfo?.loadavg?.join(" · ")}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Last polled</span>
              <time className="font-mono" suppressHydrationWarning>
                {mounted && lastUpdated
                  ? lastUpdated.toLocaleTimeString()
                  : "--:--:--"}
              </time>
            </div>
          </div>
        );

      case "onboard-leds":
        return (
          <OnboardLedsPortlet
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            ledsState={data?.leds}
            isAdmin={profile.role === "admin" && profile.canExecuteActions}
            cardFrameClass={cardFrameClass}
            headerIcon={meta.icon}
            headerControls={
              <PortletControlButtons
                id={id}
                isPinned={isPinned}
                isShrunk={isShrunk}
                onTogglePin={togglePinPortlet}
                onToggleShrink={toggleShrinkPortlet}
              />
            }
            onLedsUpdated={handleLedsUpdated}
            onRequestAdminUnlock={() => openAdminModal()}
            onUnauthorized={handleUnauthorizedSession}
          />
        );

      case "storage-disks":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Storage: Disk / SD Card / NVMe Usage
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Mounted filesystems capacity &amp; block device I/O
                    throughput
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono px-2.5 py-1 rounded-full bg-amber-500/15 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/30 dark:border-amber-500/20">
                    {storage.disks.length} Volume
                    {storage.disks.length === 1 ? "" : "s"}
                  </span>
                  <PortletControlButtons
                    id={id}
                    isPinned={isPinned}
                    isShrunk={isShrunk}
                    onTogglePin={togglePinPortlet}
                    onToggleShrink={toggleShrinkPortlet}
                  />
                </div>
              </div>

              <div className="mt-5 space-y-4">
                {storage.disks.length > 0 ? (
                  storage.disks.map((disk) => {
                    const barColor =
                      disk.usedPercent < 75
                        ? "bg-emerald-500"
                        : disk.usedPercent < 90
                        ? "bg-amber-500"
                        : "bg-rose-500";
                    const badgeColor =
                      disk.usedPercent < 75
                        ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                        : disk.usedPercent < 90
                        ? "bg-amber-500/15 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30 dark:border-amber-500/20"
                        : "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30";

                    return (
                      <div
                        key={`${disk.device}-${disk.mountPoint}`}
                        className="p-4 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-zinc-900 dark:text-white">
                              {disk.label}
                            </span>
                            <span className="px-2 py-0.5 text-[10px] font-mono rounded bg-zinc-200/80 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
                              {disk.fsType}
                            </span>
                            <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                              ({disk.mountPoint})
                            </span>
                          </div>
                          <span
                            className={`text-xs font-mono font-bold px-2 py-0.5 rounded-full border ${badgeColor}`}
                          >
                            {disk.usedPercent}% Used
                          </span>
                        </div>

                        <div className="w-full h-2.5 bg-zinc-200 dark:bg-zinc-700 rounded-full overflow-hidden my-2.5">
                          <div
                            className={`h-full transition-all duration-500 rounded-full ${barColor}`}
                            style={{
                              width: `${Math.min(
                                100,
                                Math.max(0, disk.usedPercent)
                              )}%`,
                            }}
                          />
                        </div>

                        <div className="flex flex-wrap justify-between text-xs font-mono text-zinc-500 dark:text-zinc-400">
                          <span>
                            Used:{" "}
                            <strong className="text-zinc-800 dark:text-zinc-200">
                              {disk.usedGB} GB
                            </strong>
                          </span>
                          <span>
                            Free:{" "}
                            <strong className="text-emerald-700 dark:text-emerald-400">
                              {disk.freeGB} GB
                            </strong>
                          </span>
                          <span>
                            Total:{" "}
                            <strong className="text-zinc-800 dark:text-zinc-200">
                              {disk.totalGB} GB
                            </strong>
                          </span>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-xs text-zinc-500">
                    No block storage mounts detected.
                  </p>
                )}
              </div>
            </div>

            {storage.io.length > 0 && (
              <div className="mt-5 pt-4 border-t border-zinc-100 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {storage.io.map((dev) => (
                  <div
                    key={dev.device}
                    className="flex items-center justify-between text-xs px-3 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/70 dark:border-zinc-800 font-mono"
                  >
                    <span className="font-semibold text-zinc-700 dark:text-zinc-300">
                      I/O ({dev.device})
                    </span>
                    <div className="flex items-center gap-3">
                      <span
                        className="text-emerald-700 dark:text-emerald-400"
                        title={`Total Read: ${formatBytes(dev.readBytes)}`}
                      >
                        R: {formatRate(dev.readRateBps)}
                      </span>
                      <span
                        className="text-amber-700 dark:text-amber-400"
                        title={`Total Written: ${formatBytes(dev.writeBytes)}`}
                      >
                        W: {formatRate(dev.writeRateBps)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );

      case "swap-cache":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-center justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Swap &amp; Kernel Cache
                  </h2>
                  <span className="inline-block mt-1 text-[11px] font-mono px-2 py-0.5 rounded-full bg-violet-500/15 dark:bg-violet-500/10 text-violet-700 dark:text-violet-400 border border-violet-500/30 dark:border-violet-500/20">
                    {storage.swap.usedPercent}% Swap
                  </span>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4">
                <div className="flex items-baseline gap-2">
                  <span className="text-3xl font-extrabold font-mono text-zinc-900 dark:text-white">
                    {storage.swap.usedMB}
                  </span>
                  <span className="text-sm font-medium text-zinc-500">MB</span>
                  <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400 ml-auto">
                    of {storage.swap.totalMB} MB Swap
                  </span>
                </div>

                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden my-3">
                  <div
                    className="h-full bg-violet-500 transition-all duration-500 rounded-full"
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(0, storage.swap.usedPercent)
                      )}%`,
                    }}
                  />
                </div>
              </div>

              <dl className="mt-4 divide-y divide-zinc-100 dark:divide-zinc-800/60 text-xs">
                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Swap Free
                  </dt>
                  <dd className="font-mono font-medium text-emerald-700 dark:text-emerald-400">
                    {storage.swap.freeMB} MB
                  </dd>
                </div>
                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Page Cache
                  </dt>
                  <dd className="font-mono font-medium text-zinc-800 dark:text-zinc-200">
                    {storage.swap.cachedMB} MB
                  </dd>
                </div>
                <div className="py-2.5 flex justify-between items-center">
                  <dt className="text-zinc-500 dark:text-zinc-400">
                    Kernel Buffers
                  </dt>
                  <dd className="font-mono font-medium text-zinc-800 dark:text-zinc-200">
                    {storage.swap.buffersMB} MB
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">/proc/meminfo &amp; diskstats</span>
            </div>
          </div>
        );

      case "network-traffic":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Interface Traffic
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Live throughput &amp; total RX/TX bytes (
                    {network.interfaces.length} iface)
                  </p>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 space-y-3">
                {network.interfaces.length > 0 ? (
                  network.interfaces.map((iface) => {
                    const isUp = iface.operstate === "up";
                    return (
                      <div
                        key={iface.name}
                        className="p-3.5 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40"
                      >
                        <div className="flex items-center justify-between mb-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-xs text-zinc-900 dark:text-white">
                              {iface.name}
                            </span>
                            <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-zinc-200/80 dark:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
                              {iface.type}
                            </span>
                            {iface.speedMbps && (
                              <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                                {iface.speedMbps} Mbps
                              </span>
                            )}
                          </div>
                          <span
                            className={`text-[10px] font-mono font-semibold uppercase px-2 py-0.5 rounded-full border ${
                              isUp
                                ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                                : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20"
                            }`}
                          >
                            {iface.operstate}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 gap-2 text-xs font-mono mt-2">
                          <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200/70 dark:border-zinc-800">
                            <span className="text-[10px] text-zinc-500 dark:text-zinc-400 block">
                              ↓ Download (RX)
                            </span>
                            <span className="text-emerald-700 dark:text-emerald-400 font-bold block">
                              {formatRate(iface.rxRateBps)}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              Total: {formatBytes(iface.rxBytes)}
                            </span>
                          </div>
                          <div className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200/70 dark:border-zinc-800">
                            <span className="text-[10px] text-zinc-500 dark:text-zinc-400 block">
                              ↑ Upload (TX)
                            </span>
                            <span className="text-sky-700 dark:text-sky-400 font-bold block">
                              {formatRate(iface.txRateBps)}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              Total: {formatBytes(iface.txBytes)}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-xs text-zinc-500">
                    No network interfaces detected.
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">/sys/class/net/*/statistics</span>
            </div>
          </div>
        );

      case "wifi-radio":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Wi-Fi Radio ({network.wifi.interface})
                  </h2>
                  <div className="flex items-center flex-wrap gap-2 mt-1">
                    <span
                      className={`text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                        network.wifi.connected
                          ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                          : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20"
                      }`}
                    >
                      {network.wifi.connected ? "Connected" : "Disconnected"}
                    </span>
                    {network.wifi.connected && network.wifi.ssid && (
                      <span
                        className="text-xs font-mono font-semibold text-zinc-700 dark:text-zinc-300 truncate max-w-[180px]"
                        title={network.wifi.ssid}
                      >
                        {network.wifi.ssid}
                      </span>
                    )}
                  </div>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4">
                <div className="flex items-baseline gap-2">
                  <span className="text-3xl font-extrabold font-mono text-zinc-900 dark:text-white">
                    {network.wifi.rssiDbm !== null
                      ? `${network.wifi.rssiDbm} dBm`
                      : network.wifi.connected
                      ? "Link Up"
                      : "N/A"}
                  </span>
                  {network.wifi.qualityPercent !== null && (
                    <span className="text-xs font-mono text-emerald-700 dark:text-emerald-400 ml-auto font-bold">
                      {network.wifi.qualityPercent}% Quality
                    </span>
                  )}
                </div>

                <div className="w-full h-2.5 bg-zinc-200/80 dark:bg-zinc-800 rounded-full overflow-hidden my-3">
                  <div
                    className="h-full bg-emerald-500 transition-all duration-500 rounded-full"
                    style={{
                      width: `${
                        network.wifi.qualityPercent !== null
                          ? network.wifi.qualityPercent
                          : network.wifi.connected
                          ? 100
                          : 0
                      }%`,
                    }}
                  />
                </div>

                <dl className="mt-4 divide-y divide-zinc-100 dark:divide-zinc-800/60 text-xs">
                  <div className="py-2.5 flex justify-between items-center">
                    <dt className="text-zinc-500 dark:text-zinc-400">
                      SSID / Network
                    </dt>
                    <dd className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                      {network.wifi.ssid ||
                        (network.wifi.connected ? "Active WLAN" : "—")}
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between items-center">
                    <dt className="text-zinc-500 dark:text-zinc-400">
                      Signal RSSI
                    </dt>
                    <dd className="font-mono text-zinc-800 dark:text-zinc-200">
                      {network.wifi.rssiDbm !== null
                        ? `${network.wifi.rssiDbm} dBm`
                        : "—"}
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between items-center">
                    <dt className="text-zinc-500 dark:text-zinc-400">
                      Frequency Band
                    </dt>
                    <dd className="font-mono text-zinc-800 dark:text-zinc-200">
                      {network.wifi.frequencyMhz
                        ? `${(network.wifi.frequencyMhz / 1000).toFixed(
                            2
                          )} GHz (${network.wifi.frequencyMhz} MHz)`
                        : "—"}
                    </dd>
                  </div>
                  <div className="py-2.5 flex justify-between items-center">
                    <dt className="text-zinc-500 dark:text-zinc-400">
                      TX Bitrate
                    </dt>
                    <dd className="font-mono text-zinc-800 dark:text-zinc-200">
                      {network.wifi.bitrateMbps
                        ? `${network.wifi.bitrateMbps} Mbps`
                        : "—"}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">iw / /proc/net/wireless</span>
            </div>
          </div>
        );

      case "ip-addresses":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    IP Addresses
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Local LAN, Tailscale/VPN &amp; Bridge ({network.ipAddresses.length}{" "}
                    IP{network.ipAddresses.length === 1 ? "" : "s"})
                  </p>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 space-y-2.5 max-h-72 overflow-y-auto pr-1">
                {network.ipAddresses.length > 0 ? (
                  network.ipAddresses.map((entry, idx) => {
                    const catStyle =
                      entry.category === "Tailscale / VPN"
                        ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                        : entry.category === "LAN"
                        ? "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20"
                        : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20";
                    return (
                      <div
                        key={`${entry.interface}-${entry.address}-${idx}`}
                        className="p-3 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-bold text-xs text-zinc-900 dark:text-white truncate">
                              {entry.address}
                            </span>
                            <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                              ({entry.family})
                            </span>
                          </div>
                          <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 block mt-0.5">
                            Interface: {entry.interface}
                          </span>
                        </div>
                        <span
                          className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded-full border shrink-0 ${catStyle}`}
                        >
                          {entry.category}
                        </span>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-xs text-zinc-500">
                    No external IPv4/IPv6 addresses found in current namespace.
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">os.networkInterfaces()</span>
            </div>
          </div>
        );

      case "top-processes":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex flex-wrap items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Top Processes
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    {osTelemetry.processes.totalCount} active tasks
                  </p>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  <div className="inline-flex rounded-lg p-0.5 bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-[11px] font-semibold">
                    <button
                      type="button"
                      onClick={() => setProcessSort("cpu")}
                      className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                        processSort === "cpu"
                          ? "bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-2xs"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      CPU
                    </button>
                    <button
                      type="button"
                      onClick={() => setProcessSort("mem")}
                      className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                        processSort === "mem"
                          ? "bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-2xs"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      RAM
                    </button>
                  </div>
                  <PortletControlButtons
                    id={id}
                    isPinned={isPinned}
                    isShrunk={isShrunk}
                    onTogglePin={togglePinPortlet}
                    onToggleShrink={toggleShrinkPortlet}
                  />
                </div>
              </div>

              <div className="mt-4 space-y-2">
                {activeProcessList.length > 0 ? (
                  activeProcessList.map((proc) => (
                    <div
                      key={`${proc.pid}-${proc.command}`}
                      className="p-2.5 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40 flex items-center justify-between gap-2 text-xs font-mono"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-zinc-900 dark:text-white truncate">
                            {proc.command}
                          </span>
                          <span className="text-[10px] text-zinc-500 dark:text-zinc-400">
                            #{proc.pid}
                          </span>
                        </div>
                        <span className="text-[10px] text-zinc-500 block">
                          {proc.user} &bull; {proc.rssMB} MB RSS
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="font-bold text-rose-600 dark:text-rose-400 block">
                          {proc.cpuPercent}% CPU
                        </span>
                        <span className="text-[10px] text-violet-600 dark:text-violet-400 block">
                          {proc.memPercent}% MEM
                        </span>
                      </div>
                    </div>
                  ))
                ) : (
                  <p className="text-xs text-zinc-500">
                    No process data available.
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">ps -eo pid,comm,%cpu,%mem</span>
            </div>
          </div>
        );

      case "docker-containers":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Docker Containers
                  </h2>
                  <div className="flex items-center gap-2 mt-1">
                    <span
                      className={`text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                        osTelemetry.docker.available
                          ? "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30 dark:border-sky-500/20"
                          : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20"
                      }`}
                    >
                      {osTelemetry.docker.runningCount} Running
                    </span>
                  </div>
                </div>
                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 space-y-2.5 max-h-72 overflow-y-auto pr-1">
                {osTelemetry.docker.containers.length > 0 ? (
                  osTelemetry.docker.containers.map((c) => {
                    const isRunning = c.state === "running";
                    return (
                      <div
                        key={c.id}
                        className="p-3 rounded-xl border border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${
                                isRunning ? "bg-emerald-500" : "bg-rose-500"
                              }`}
                            />
                            <span className="font-mono font-bold text-xs text-zinc-900 dark:text-white truncate">
                              {c.name}
                            </span>
                          </div>
                          <span className="text-[10px] font-mono text-zinc-500 truncate block mt-0.5">
                            {c.image}
                          </span>
                          {c.status && (
                            <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400 block">
                              {c.status}
                            </span>
                          )}
                        </div>
                        <span
                          className={`text-[10px] font-mono font-semibold uppercase px-2 py-0.5 rounded-full border shrink-0 ${
                            isRunning
                              ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                              : "bg-zinc-500/15 dark:bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/25 dark:border-zinc-500/20"
                          }`}
                        >
                          {c.state}
                        </span>
                      </div>
                    );
                  })
                ) : osTelemetry.docker.note ? (
                  <div className="p-3.5 rounded-xl bg-sky-500/15 dark:bg-sky-500/10 border border-sky-500/30 dark:border-sky-500/20 text-xs text-sky-800 dark:text-sky-300 font-mono">
                    {osTelemetry.docker.note}
                  </div>
                ) : (
                  <p className="text-xs text-zinc-500">
                    No Docker containers detected.
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">Docker Read-Only Proxy / API</span>
            </div>
          </div>
        );

      case "systemd-services":
        return (
          <div
            key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
            className={`${cardFrameClass} p-6 flex flex-col justify-between`}
          >
            <div>
              <div className="flex items-start justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
                <div>
                  <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
                    {meta.icon}
                    Systemd Services
                  </h2>
                  <div className="flex items-center gap-1.5 mt-1">
                    {osTelemetry.systemd.failedCount > 0 && (
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/35 dark:border-rose-500/30 font-bold">
                        {osTelemetry.systemd.failedCount} Failed
                      </span>
                    )}
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30 dark:border-emerald-500/20">
                      {osTelemetry.systemd.runningCount} Running
                    </span>
                  </div>
                </div>

                <PortletControlButtons
                  id={id}
                  isPinned={isPinned}
                  isShrunk={isShrunk}
                  onTogglePin={togglePinPortlet}
                  onToggleShrink={toggleShrinkPortlet}
                />
              </div>

              <div className="mt-4 space-y-2 max-h-72 overflow-y-auto pr-1">
                {osTelemetry.systemd.services.length > 0 ? (
                  osTelemetry.systemd.services.map((svc) => {
                    const isFailed =
                      svc.active === "failed" || svc.sub === "failed";
                    return (
                      <div
                        key={svc.unit}
                        className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 text-xs ${
                          isFailed
                            ? "border-rose-500/40 bg-rose-500/10"
                            : "border-zinc-200/70 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-800/40"
                        }`}
                      >
                        <div className="min-w-0">
                          <span className="font-mono font-bold text-zinc-900 dark:text-white truncate block">
                            {svc.unit}
                          </span>
                          <span className="text-[10px] text-zinc-500 dark:text-zinc-400 truncate block">
                            {svc.description}
                          </span>
                        </div>
                        <span
                          className={`text-[10px] font-mono font-semibold uppercase px-2 py-0.5 rounded-full border shrink-0 ${
                            isFailed
                              ? "bg-rose-500/20 text-rose-700 dark:text-rose-400 border-rose-500/35"
                              : "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                          }`}
                        >
                          {svc.sub}
                        </span>
                      </div>
                    );
                  })
                ) : (
                  <p className="text-xs text-zinc-500 font-mono">
                    {osTelemetry.systemd.note ||
                      "No systemd services listed."}
                  </p>
                )}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>Source</span>
              <span className="font-mono">systemctl list-units</span>
            </div>
          </div>
        );
    }
  };

  // Renders any portlet inside the unified 12-column grid with optional inline Reorder Mode controls
  const renderPortlet = (
    id: PortletId,
    sectionIds: readonly PortletId[],
    inPinnedSection = false,
    uniformShrunk = false
  ) => {
    const isShrunk = activeShrunkPortlets.includes(id);
    const meta = portletMetaMap[id];
    const spanClass = getPortletGridSpanClass(id, {
      isShrunk,
      uniformShrunk,
      inPinnedSection,
    });
    const sectionIndex = sectionIds.indexOf(id);
    const isFirstInSection = sectionIndex <= 0;
    const isLastInSection = sectionIndex === sectionIds.length - 1;
    const isBeingDragged = reorderMode && draggedPortletId === id;
    const isDropTarget =
      reorderMode &&
      draggedPortletId !== null &&
      draggedPortletId !== id &&
      dragOverPortletId === id;

    const cardNode = renderPortletCard(id, inPinnedSection);

    if (!reorderMode) {
      return (
        <div
          key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
          className={`${spanClass} min-w-0`}
        >
          {cardNode}
        </div>
      );
    }

    return (
      <div
        key={`${inPinnedSection ? "pinned" : "std"}-${id}`}
        draggable
        onDragStart={(e) => {
          setDraggedPortletId(id);
          setDragOverPortletId(null);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", id);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (draggedPortletId && draggedPortletId !== id) {
            setDragOverPortletId(id);
          }
        }}
        onDragLeave={() => {
          if (dragOverPortletId === id) {
            setDragOverPortletId(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          const sourceId =
            draggedPortletId ??
            (e.dataTransfer.getData("text/plain") as PortletId);
          setDraggedPortletId(null);
          setDragOverPortletId(null);
          if (sourceId && sourceId !== id) {
            reorderPortletItems(sourceId, id);
          }
        }}
        onDragEnd={() => {
          setDraggedPortletId(null);
          setDragOverPortletId(null);
        }}
        className={`${spanClass} min-w-0 rounded-2xl p-1.5 -m-1.5 transition-all ${
          isBeingDragged
            ? "opacity-55 ring-2 ring-dashed ring-rose-500/70 bg-rose-500/5"
            : isDropTarget
              ? "ring-2 ring-rose-500 bg-rose-500/10 dark:bg-rose-500/15"
              : "ring-1 ring-indigo-500/30 dark:ring-indigo-400/25 bg-indigo-500/[0.03] dark:bg-indigo-500/[0.05]"
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 mb-1.5 rounded-xl bg-indigo-500/10 dark:bg-indigo-500/15 border border-indigo-500/25 text-xs select-none">
          <div className="flex items-center gap-1.5 min-w-0 cursor-grab active:cursor-grabbing">
            <svg
              className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="9" cy="6" r="1" />
              <circle cx="9" cy="12" r="1" />
              <circle cx="9" cy="18" r="1" />
              <circle cx="15" cy="6" r="1" />
              <circle cx="15" cy="12" r="1" />
              <circle cx="15" cy="18" r="1" />
            </svg>
            <span className="font-mono font-bold text-[11px] text-indigo-700 dark:text-indigo-300 shrink-0">
              #{sectionIndex + 1}
            </span>
            <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-200 truncate">
              {meta.shortTitle}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={isFirstInSection}
              onClick={() => {
                if (sectionIds[0] && sectionIds[0] !== id) {
                  reorderPortletItems(id, sectionIds[0]);
                }
              }}
              aria-label={`Move ${meta.title} to top`}
              title="Move to top"
              className="p-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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
                <line x1="5" y1="5" x2="19" y2="5" />
                <polyline points="17 15 12 10 7 15" />
                <line x1="12" y1="10" x2="12" y2="21" />
              </svg>
            </button>
            <button
              type="button"
              disabled={isFirstInSection}
              onClick={() => movePortletInSubset(sectionIds, id, "up")}
              aria-label={`Move ${meta.title} up`}
              title="Move up"
              className="p-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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
                <polyline points="18 15 12 9 6 15" />
              </svg>
            </button>
            <button
              type="button"
              disabled={isLastInSection}
              onClick={() => movePortletInSubset(sectionIds, id, "down")}
              aria-label={`Move ${meta.title} down`}
              title="Move down"
              className="p-1 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          </div>
        </div>
        {cardNode}
      </div>
    );
  };

  // Canonical top-to-bottom portlet order split between Pinned section and main unified grid
  const standardPortletIds: PortletId[] = activePortletOrder.filter(
    (id) => !activePinnedPortlets.includes(id)
  );
  const allShrunk =
    activeShrunkPortlets.length === DEFAULT_PORTLET_ORDER.length;
  const allStandardShrunk =
    standardPortletIds.length > 0 &&
    standardPortletIds.every((id) => activeShrunkPortlets.includes(id));
  const allPinnedShrunk =
    activePinnedPortlets.length > 0 &&
    activePinnedPortlets.every((id) => activeShrunkPortlets.includes(id));
  const shrunkTopGridClass = getUniformShrunkGridClass(
    activeShrunkPortlets.length,
    4
  );
  const isAdmin = profile.role === "admin" && profile.canExecuteActions;
  const activeGroup = getGroupForTab(activeTab);
  const activeGroupSubItems = getSubItemsForGroup(activeGroup);
  const showSubMenuBar = activeGroupSubItems.length > 1;

  const mobileCanQuickRefresh =
    profile.authenticated &&
    (activeTab === "telemetry" ||
      activeTab === "trends" ||
      activeTab === "health" ||
      (activeTab === "actions" && isAdmin));

  const mobileQuickRefreshPending =
    activeTab === "telemetry"
      ? isPending
      : activeTab === "trends"
        ? isHistoryPending
        : activeTab === "health"
          ? isHealthPending
          : activeTab === "actions"
            ? isActionsPending
            : false;

  const handleMobileQuickRefresh = () => {
    if (activeTab === "telemetry") {
      void fetchStats();
    } else if (activeTab === "trends") {
      void fetchMetricsHistory();
    } else if (activeTab === "health") {
      void fetchHealthChecks();
    } else if (activeTab === "actions" && isAdmin) {
      void fetchActions();
    }
  };

  return (
    <div
      className={`${
        mounted && theme === "dark" ? "dark" : ""
      } w-full max-w-6xl mx-auto px-3 pt-0 pb-6 md:px-4 md:py-8 space-y-4 md:space-y-6 text-zinc-900 dark:text-zinc-100`}
    >
      {/* MOBILE COMPACT STICKY HEADER (< md) */}
      <div className="md:hidden sticky top-0 z-30 -mx-3 px-3 py-2 bg-slate-100/92 dark:bg-zinc-950/92 backdrop-blur-md border-b border-slate-200/80 dark:border-zinc-800/80 transition-colors">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-white dark:bg-zinc-950 overflow-hidden border border-slate-300/80 dark:border-zinc-700/80 shadow-xs shrink-0">
              <Image
                src="/brand-icon-light.png"
                alt="Raspberry Pi System Monitor"
                width={36}
                height={36}
                priority
                className="w-full h-full object-cover block dark:hidden"
              />
              <Image
                src="/brand-icon.png"
                alt="Raspberry Pi System Monitor"
                width={36}
                height={36}
                priority
                className="w-full h-full object-cover hidden dark:block"
              />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-bold tracking-tight text-zinc-900 dark:text-white truncate">
                  RPi Monitor
                </span>
                {isDevEnvironment && (
                  <span
                    className="px-1.5 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/40 shrink-0"
                    title="Development environment"
                  >
                    DEV
                  </span>
                )}
                {profile.authenticated &&
                  ((activeTab === "telemetry" && refreshInterval > 0) ||
                    (activeTab === "health" && healthRefreshInterval > 0)) && (
                    <span
                      className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0"
                      title="Live polling active"
                    />
                  )}
              </div>
              <p className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 truncate leading-tight">
                {profile.authenticated && data ? (
                  <>
                    {data.systemInfo?.hostname || "raspberrypi"} &bull;{" "}
                    <span className="text-zinc-700 dark:text-zinc-300 font-semibold">
                      {tempC.toFixed(1)}°C
                    </span>
                  </>
                ) : (
                  <>v{appVersion}</>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {mobileCanQuickRefresh && (
              <button
                type="button"
                onClick={handleMobileQuickRefresh}
                disabled={mobileQuickRefreshPending}
                aria-label="Refresh current view"
                title="Refresh now"
                className="w-8 h-8 rounded-xl flex items-center justify-center bg-white dark:bg-zinc-900 border border-slate-300/80 dark:border-zinc-700 text-rose-600 dark:text-rose-400 active:scale-95 transition-all disabled:opacity-50 cursor-pointer"
              >
                <svg
                  className={`w-4 h-4 ${
                    mobileQuickRefreshPending ? "animate-spin" : ""
                  }`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                </svg>
              </button>
            )}

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={
                mounted && theme === "dark"
                  ? "Switch to Light Mode"
                  : "Switch to Dark Mode"
              }
              title={
                mounted && theme === "dark"
                  ? "Switch to Light Mode"
                  : "Switch to Dark Mode"
              }
              className="w-8 h-8 rounded-xl flex items-center justify-center bg-white dark:bg-zinc-900 border border-slate-300/80 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 active:scale-95 transition-all cursor-pointer"
            >
              {mounted && theme === "dark" ? (
                <svg
                  className="w-4 h-4 text-amber-400"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                </svg>
              ) : (
                <svg
                  className="w-4 h-4 text-indigo-500"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                </svg>
              )}
            </button>

            <button
              type="button"
              onClick={() => setMobileHeaderExpanded((prev) => !prev)}
              aria-expanded={mobileHeaderExpanded}
              aria-label="Toggle host info and controls"
              className={`h-8 px-2.5 rounded-xl inline-flex items-center gap-1.5 text-xs font-semibold border transition-all cursor-pointer ${
                profile.authenticated
                  ? isAdmin
                    ? "bg-amber-500/15 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-500/40"
                    : "bg-sky-500/15 dark:bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-500/35"
                  : "bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 border-slate-300/80 dark:border-zinc-700"
              }`}
            >
              {profile.authenticated ? (
                isAdmin ? (
                  <>
                    <svg
                      className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0"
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
                    <span>Admin</span>
                  </>
                ) : (
                  <>
                    <svg
                      className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                    <span>RO</span>
                  </>
                )
              ) : (
                <svg
                  className="w-3.5 h-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 16v-4" />
                  <path d="M12 8h.01" />
                </svg>
              )}
              <svg
                className={`w-3.5 h-3.5 opacity-75 transition-transform duration-200 ${
                  mobileHeaderExpanded ? "rotate-180" : ""
                }`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          </div>
        </div>

        {/* Collapsible Mobile Device Info & Session Controls Drawer */}
        {mobileHeaderExpanded && (
          <div className="mt-2.5 p-3.5 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 shadow-lg space-y-3">
            {/* Hardware & Host Info */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-bold text-zinc-900 dark:text-white mr-1">
                  Raspberry Pi System Monitor
                </span>
                {profile.authenticated ? (
                  <button
                    type="button"
                    onClick={() => selectTab("changelog")}
                    title="Open Release History & Changelog"
                    className="px-2 py-0.5 text-[11px] font-mono font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 hover:bg-indigo-500/25 transition-colors cursor-pointer"
                  >
                    v{appVersion}
                  </button>
                ) : (
                  <span className="px-2 py-0.5 text-[11px] font-mono font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30">
                    v{appVersion}
                  </span>
                )}
                {isDevEnvironment && (
                  <span
                    className="px-2 py-0.5 text-[11px] font-mono font-bold uppercase tracking-wider rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/40"
                    title="Development environment"
                  >
                    DEV
                  </span>
                )}
                {profile.authenticated && data && (
                  <>
                    <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-rose-500/15 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                      {data.systemInfo?.cpuModel || "ARM"}
                    </span>
                    <span className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-slate-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-400 border border-slate-200/80 dark:border-zinc-700/60">
                      {data.systemInfo?.arch || "arm64"}
                    </span>
                  </>
                )}
              </div>
              {profile.authenticated && data && (
                <div className="text-xs text-zinc-600 dark:text-zinc-400 space-y-0.5 break-words">
                  <p>
                    Host:{" "}
                    <span className="text-zinc-900 dark:text-zinc-200 font-mono font-medium">
                      {data.systemInfo?.hostname}
                    </span>{" "}
                    &bull; Kernel:{" "}
                    <span className="text-zinc-700 dark:text-zinc-300 font-mono text-[11px]">
                      {data.systemInfo?.release}
                    </span>
                  </p>
                  <p className="font-mono text-[11px]">
                    Fan:{" "}
                    <strong className="text-zinc-900 dark:text-zinc-200">
                      {fan.available ? `${fan.rpm} RPM` : "N/A"}
                    </strong>{" "}
                    &bull; Temp:{" "}
                    <strong className="text-zinc-900 dark:text-zinc-200">
                      {tempC.toFixed(1)}°C
                    </strong>
                  </p>
                </div>
              )}
            </div>

            {profile.authenticated && (
              <div className="pt-2.5 border-t border-slate-200/80 dark:border-zinc-800 space-y-2.5">
                {/* Profile Role Switcher + Lock */}
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div
                    className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-zinc-800 border border-slate-300/80 dark:border-zinc-700"
                    role="group"
                    aria-label="Mobile user profile selector"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (profile.role === "admin") {
                          void handleSwitchToNormal();
                        }
                      }}
                      aria-pressed={profile.role === "normal"}
                      className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
                        profile.role === "normal"
                          ? "bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs border border-slate-200/90 dark:border-zinc-700"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      <span>Normal (RO)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (profile.role !== "admin") {
                          setMobileHeaderExpanded(false);
                          openAdminModal();
                        }
                      }}
                      aria-pressed={profile.role === "admin"}
                      className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer ${
                        profile.role === "admin"
                          ? "bg-amber-500 text-zinc-950 shadow-xs border border-amber-400"
                          : "text-zinc-600 dark:text-zinc-400"
                      }`}
                    >
                      <span>Admin</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleSignOut()}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 border border-slate-300/80 dark:border-zinc-700 cursor-pointer"
                  >
                    <svg
                      className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                      <polyline points="16 17 21 12 16 7" />
                      <line x1="21" y1="12" x2="9" y2="12" />
                    </svg>
                    <span>Lock</span>
                  </button>
                </div>

                {/* Context-aware polling controls */}
                {activeTab === "telemetry" && (
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          refreshInterval > 0
                            ? "bg-emerald-500 animate-pulse"
                            : "bg-zinc-400"
                        }`}
                      />
                      <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                        {refreshInterval > 0
                          ? `Live (${refreshInterval / 1000}s)`
                          : "Paused"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={refreshInterval}
                        onChange={(e) =>
                          setRefreshInterval(Number(e.target.value))
                        }
                        aria-label="Telemetry refresh interval"
                        className="text-xs bg-slate-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700 rounded-xl px-2.5 py-1.5"
                      >
                        <option value={1000}>1s</option>
                        <option value={2000}>2s</option>
                        <option value={5000}>5s</option>
                        <option value={0}>Pause</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void fetchStats()}
                        disabled={isPending}
                        className="text-xs font-medium bg-rose-600 text-white px-3 py-1.5 rounded-xl disabled:opacity-50 cursor-pointer"
                      >
                        Refresh
                      </button>
                    </div>
                  </div>
                )}

                {activeTab === "health" && (
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2 h-2 rounded-full ${
                          healthRefreshInterval > 0
                            ? "bg-emerald-500 animate-pulse"
                            : "bg-zinc-400"
                        }`}
                      />
                      <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                        {healthRefreshInterval > 0
                          ? `Auto (${healthRefreshInterval / 1000}s)`
                          : "Paused"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={healthRefreshInterval}
                        onChange={(e) =>
                          setHealthRefreshInterval(Number(e.target.value))
                        }
                        aria-label="Health check refresh interval"
                        className="text-xs bg-slate-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700 rounded-xl px-2.5 py-1.5"
                      >
                        <option value={10000}>10s</option>
                        <option value={30000}>30s</option>
                        <option value={60000}>60s</option>
                        <option value={0}>Pause</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void fetchHealthChecks()}
                        disabled={isHealthPending}
                        className="text-xs font-medium bg-rose-600 text-white px-3 py-1.5 rounded-xl disabled:opacity-50 cursor-pointer"
                      >
                        Check Now
                      </button>
                    </div>
                  </div>
                )}

                {activeTab === "actions" && isAdmin && (
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      onClick={() => void fetchActions()}
                      disabled={isActionsPending}
                      className="text-xs font-medium bg-rose-600 text-white px-3 py-1.5 rounded-xl disabled:opacity-50 cursor-pointer"
                    >
                      Reload Actions
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* DESKTOP TOP BANNER & RASPBERRY PI STATUS HEADER (>= md) */}
      <div className="hidden md:flex flex-row items-center justify-between gap-4 p-6 rounded-2xl bg-white dark:bg-zinc-900/90 text-zinc-900 dark:text-white border border-slate-200/90 dark:border-zinc-800 shadow-xs shadow-slate-900/5 dark:shadow-xl backdrop-blur transition-colors">
        <div className="flex items-center gap-3 sm:gap-4 min-w-0 max-w-full">
          <div className="w-12 h-12 rounded-xl bg-white dark:bg-zinc-950 overflow-hidden border border-slate-300/80 dark:border-zinc-700/80 shadow-sm shrink-0">
            <Image
              src="/brand-icon-light.png"
              alt="Raspberry Pi System Monitor"
              width={48}
              height={48}
              priority
              className="w-full h-full object-cover block dark:hidden"
            />
            <Image
              src="/brand-icon.png"
              alt="Raspberry Pi System Monitor"
              width={48}
              height={48}
              priority
              className="w-full h-full object-cover hidden dark:block"
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg sm:text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
                Raspberry Pi System Monitor
              </h1>
              {profile.authenticated ? (
                <button
                  type="button"
                  onClick={() => selectTab("changelog")}
                  className="px-2 py-0.5 text-xs font-mono font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 hover:bg-indigo-500/25 transition-colors cursor-pointer"
                  title={`Application version v${appVersion} — click to view Release History`}
                >
                  v{appVersion}
                </button>
              ) : (
                <span
                  className="px-2 py-0.5 text-xs font-mono font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30"
                  title={`Application version v${appVersion}`}
                >
                  v{appVersion}
                </span>
              )}
              {isDevEnvironment && (
                <span
                  className="px-2 py-0.5 text-xs font-mono font-bold uppercase tracking-wider rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/40"
                  title="Running in development environment"
                >
                  DEV
                </span>
              )}
              {profile.authenticated && data && (
                <>
                  <span className="px-2.5 py-0.5 text-xs font-semibold rounded-full bg-rose-500/15 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                    {data.systemInfo?.cpuModel || "ARM"}
                  </span>
                  <span className="px-2 py-0.5 text-xs font-mono rounded bg-slate-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-400 border border-slate-200/80 dark:border-zinc-700/60">
                    {data.systemInfo?.arch || "arm64"}
                  </span>
                </>
              )}
            </div>
            {profile.authenticated && data ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-0.5 break-words">
                Host:{" "}
                <span className="text-zinc-900 dark:text-zinc-200 font-mono font-medium">
                  {data.systemInfo?.hostname}
                </span>{" "}
                &bull; Kernel:{" "}
                <span className="text-zinc-700 dark:text-zinc-300">
                  {data.systemInfo?.release}
                </span>
              </p>
            ) : (
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-0.5">
                {profile.authenticated
                  ? "Loading host telemetry..."
                  : "Sign in to access system telemetry, health checks, and actions."}
              </p>
            )}
          </div>
        </div>

        {/* Context-Aware Polling, User Profile Switcher, Light/Dark Theme Switcher & Refresh Controls */}
        <div className="flex items-center gap-2.5 w-full md:w-auto flex-wrap">
          {profile.authenticated && (
            <>
              {/* User Profile Switcher: Normal (Read-Only) vs Admin */}
              <div
                className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-zinc-800 border border-slate-300/80 dark:border-zinc-700"
                role="group"
                aria-label="User profile selector"
              >
                <button
                  type="button"
                  onClick={() => {
                    if (profile.role === "admin") {
                      void handleSwitchToNormal();
                    }
                  }}
                  aria-pressed={profile.role === "normal"}
                  title="Normal (Read-Only) profile: view all system telemetrics and health checks"
                  className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer select-none ${
                    profile.role === "normal"
                      ? "bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs border border-slate-200/90 dark:border-zinc-700"
                      : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                  }`}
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
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                  <span>Normal (Read-Only)</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (profile.role !== "admin") {
                      openAdminModal();
                    }
                  }}
                  aria-pressed={profile.role === "admin"}
                  title={
                    profile.role === "admin"
                      ? "Admin profile active: full access to RPi Actions and Tools"
                      : "Unlock Admin profile to access RPi Actions and Tools"
                  }
                  className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer select-none ${
                    profile.role === "admin"
                      ? "bg-amber-500 text-zinc-950 shadow-xs border border-amber-400"
                      : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                  }`}
                >
                  {profile.role === "admin" ? (
                    <svg
                      className="w-3.5 h-3.5 text-zinc-950"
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
                  ) : (
                    <svg
                      className="w-3.5 h-3.5 text-amber-500"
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
                  )}
                  <span>Admin</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleSignOut()}
                title="Lock session and sign out"
                className="flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-zinc-800 hover:bg-slate-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 border border-slate-300/80 dark:border-zinc-700 transition-colors cursor-pointer"
              >
                <svg
                  className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
                <span>Lock</span>
              </button>
            </>
          )}

          {/* Interactive Light / Dark Mode Switcher (clicking either button switches or toggles theme) */}
          <div
            className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 dark:bg-zinc-800 border border-slate-300/80 dark:border-zinc-700"
            role="group"
            aria-label="Color theme mode"
          >
            <button
              type="button"
              onClick={() =>
                theme === "light" ? toggleTheme() : setThemeMode("light")
              }
              aria-pressed={mounted ? theme === "light" : true}
              title={
                mounted && theme === "light"
                  ? "Light mode active (click to toggle Dark mode)"
                  : "Switch to Light Mode"
              }
              className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer select-none ${
                mounted && theme === "light"
                  ? "bg-white text-zinc-900 shadow-xs border border-slate-200/90"
                  : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
              }`}
            >
              <svg
                className="w-3.5 h-3.5 text-amber-500"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
              </svg>
              <span>Light</span>
            </button>
            <button
              type="button"
              onClick={() =>
                theme === "dark" ? toggleTheme() : setThemeMode("dark")
              }
              aria-pressed={mounted ? theme === "dark" : false}
              title={
                mounted && theme === "dark"
                  ? "Dark mode active (click to toggle Light mode)"
                  : "Switch to Dark Mode"
              }
              className={`flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-all cursor-pointer select-none ${
                mounted && theme === "dark"
                  ? "bg-zinc-900 text-white shadow-xs border border-zinc-700"
                  : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
              }`}
            >
              <svg
                className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
              </svg>
              <span>Dark</span>
            </button>
          </div>

          {profile.authenticated &&
            (activeTab === "telemetry" ? (
              <>
                <div className="flex items-center gap-2 bg-slate-100 dark:bg-zinc-800/80 px-3 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-700/50">
                  <span
                    className={`w-2.5 h-2.5 rounded-full ${
                      refreshInterval > 0
                        ? "bg-emerald-500 dark:bg-emerald-400 animate-pulse"
                        : "bg-zinc-400 dark:bg-zinc-500"
                    }`}
                  />
                  <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    {refreshInterval > 0
                      ? `Live (${refreshInterval / 1000}s)`
                      : "Paused"}
                  </span>
                </div>

                <select
                  value={refreshInterval}
                  onChange={(e) => setRefreshInterval(Number(e.target.value))}
                  className="text-xs bg-slate-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700 rounded-xl px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-rose-500 cursor-pointer"
                >
                  <option value={1000}>1s interval</option>
                  <option value={2000}>2s interval</option>
                  <option value={5000}>5s interval</option>
                  <option value={0}>Pause</option>
                </select>

                <button
                  onClick={() => fetchStats()}
                  disabled={isPending}
                  className="flex items-center gap-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 active:bg-rose-700 text-white px-3.5 py-1.5 rounded-xl shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                  title="Refresh telemetry now"
                >
                  <svg
                    className={`w-3.5 h-3.5 ${isPending ? "animate-spin" : ""}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                  </svg>
                  <span>Refresh</span>
                </button>
              </>
            ) : activeTab === "health" ? (
              <>
                <div className="flex items-center gap-2 bg-slate-100 dark:bg-zinc-800/80 px-3 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-700/50">
                  <span
                    className={`w-2.5 h-2.5 rounded-full ${
                      healthRefreshInterval > 0
                        ? "bg-emerald-500 dark:bg-emerald-400 animate-pulse"
                        : "bg-zinc-400 dark:bg-zinc-500"
                    }`}
                  />
                  <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    {healthRefreshInterval > 0
                      ? `Auto-check (${healthRefreshInterval / 1000}s)`
                      : "Paused"}
                  </span>
                </div>

                <select
                  value={healthRefreshInterval}
                  onChange={(e) =>
                    setHealthRefreshInterval(Number(e.target.value))
                  }
                  className="text-xs bg-slate-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700 rounded-xl px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-rose-500 cursor-pointer"
                >
                  <option value={10000}>10s interval</option>
                  <option value={30000}>30s interval</option>
                  <option value={60000}>60s interval</option>
                  <option value={0}>Pause</option>
                </select>

                <button
                  onClick={() => fetchHealthChecks()}
                  disabled={isHealthPending}
                  className="flex items-center gap-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 active:bg-rose-700 text-white px-3.5 py-1.5 rounded-xl shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                  title="Run all health checks & reload config file"
                >
                  <svg
                    className={`w-3.5 h-3.5 ${
                      isHealthPending ? "animate-spin" : ""
                    }`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                  </svg>
                  <span>Check Now</span>
                </button>
              </>
            ) : activeTab === "actions" &&
              profile.role === "admin" &&
              profile.canExecuteActions ? (
              <>
                <button
                  onClick={() => fetchActions()}
                  disabled={isActionsPending}
                  className="flex items-center gap-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 active:bg-rose-700 text-white px-3.5 py-1.5 rounded-xl shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                  title="Reload actions configuration from disk"
                >
                  <svg
                    className={`w-3.5 h-3.5 ${
                      isActionsPending ? "animate-spin" : ""
                    }`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                  </svg>
                  <span>Reload Actions</span>
                </button>
              </>
            ) : null)}
        </div>
      </div>

      {!profile.authenticated ? (
        /* PASSWORD PROTECTION LOGIN GATE (Normal Read-Only & Admin) */
        <div className="py-12 flex items-center justify-center">
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xl space-y-5">
            <div className="flex items-center gap-3">
              <div
                className={`p-3 rounded-xl border ${
                  loginTargetRole === "admin"
                    ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30"
                    : "bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30"
                }`}
              >
                {loginTargetRole === "admin" ? (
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
                  </svg>
                ) : (
                  <svg
                    className="w-5 h-5"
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
                )}
              </div>
              <div>
                <h2 className="text-base font-bold text-zinc-900 dark:text-white">
                  Sign In to Raspberry Pi Monitor
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Choose a user profile and enter your password to continue
                </p>
              </div>
            </div>

            {/* Profile Role Selector */}
            <div
              className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-slate-100 dark:bg-zinc-800 border border-slate-300/80 dark:border-zinc-700"
              role="group"
              aria-label="Select profile role to sign in"
            >
              <button
                type="button"
                onClick={() => {
                  setLoginTargetRole("normal");
                  setLoginError(null);
                }}
                aria-pressed={loginTargetRole === "normal"}
                className={`flex items-center justify-center gap-1.5 text-xs font-semibold py-2 px-3 rounded-lg transition-all cursor-pointer ${
                  loginTargetRole === "normal"
                    ? "bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white shadow-xs border border-slate-200/90 dark:border-zinc-700"
                    : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                }`}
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
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
                <span>Normal (Read-Only)</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setLoginTargetRole("admin");
                  setLoginError(null);
                }}
                aria-pressed={loginTargetRole === "admin"}
                className={`flex items-center justify-center gap-1.5 text-xs font-semibold py-2 px-3 rounded-lg transition-all cursor-pointer ${
                  loginTargetRole === "admin"
                    ? "bg-amber-500 text-zinc-950 shadow-xs border border-amber-400"
                    : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                }`}
              >
                <svg
                  className={`w-3.5 h-3.5 ${
                    loginTargetRole === "admin"
                      ? "text-zinc-950"
                      : "text-amber-500"
                  }`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                </svg>
                <span>Admin</span>
              </button>
            </div>

            <form onSubmit={handleLoginSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="login-password-input"
                  className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5"
                >
                  {loginTargetRole === "admin"
                    ? "Admin Password"
                    : "Normal User Password"}
                </label>
                <input
                  id="login-password-input"
                  type="password"
                  autoFocus
                  value={loginPasswordInput}
                  onChange={(e) => setLoginPasswordInput(e.target.value)}
                  placeholder={
                    loginTargetRole === "admin"
                      ? "Enter Admin password..."
                      : "Enter Normal user password..."
                  }
                  className="w-full rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>

              {loginError && (
                <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-400 font-medium">
                  {loginError}
                </div>
              )}

              <button
                type="submit"
                disabled={isAuthenticating || !loginPasswordInput}
                className={`w-full py-2.5 px-4 rounded-xl text-xs font-semibold shadow-xs transition-colors disabled:opacity-50 cursor-pointer ${
                  loginTargetRole === "admin"
                    ? "bg-amber-500 hover:bg-amber-400 text-zinc-950"
                    : "bg-sky-600 hover:bg-sky-500 text-white"
                }`}
              >
                {isAuthenticating
                  ? "Verifying..."
                  : loginTargetRole === "admin"
                    ? "Sign In as Admin"
                    : "Sign In as Normal (Read-Only)"}
              </button>
            </form>
          </div>
        </div>
      ) : (
        <>
          {/* Navigation Architecture: 3 Primary Groups (Status / Apps / Tools) + Horizontal Sub-Menu Pills */}
          <div
            className={`${
              showSubMenuBar ||
              activeTab === "telemetry" ||
              (activeGroup === "status" && data && activeShrunkPortlets.length > 0)
                ? "block"
                : "hidden md:block"
            } space-y-2.5 md:space-y-3 border-b border-slate-200/90 dark:border-zinc-800 pb-3`}
          >
              {/* DESKTOP TIER 1: 3 Primary Groups + Context Controls (>= md) */}
              <div className="hidden md:flex flex-wrap items-center justify-between gap-3">
                <div
                  role="tablist"
                  aria-label="Primary dashboard groups"
                  className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-200/80 dark:bg-zinc-900 border border-slate-300/80 dark:border-zinc-800"
                >
                  {NAV_GROUPS.map((group) => {
                    const isSelected = activeGroup === group.id;
                    const groupSubCount = getSubItemsForGroup(group.id).length;
                    const iconColor =
                      group.id === "status"
                        ? "text-rose-500"
                        : group.id === "apps"
                          ? "text-emerald-500"
                          : "text-sky-500";
                    return (
                      <button
                        key={group.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => selectGroup(group.id)}
                        title={group.description}
                        className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                          isSelected
                            ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white shadow-xs"
                            : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                        }`}
                      >
                        {renderGroupIcon(group.id, `w-4 h-4 shrink-0 ${iconColor}`)}
                        <span>{group.label}</span>

                        {group.id === "status" &&
                          activeShrunkPortlets.length > 0 && (
                            <span
                              className="px-1.5 py-0.5 text-[10px] font-mono rounded-full whitespace-nowrap bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/30"
                              title={`${activeShrunkPortlets.length} shrunk portlet metric(s)`}
                            >
                              {activeShrunkPortlets.length}
                            </span>
                          )}

                        {group.id === "apps" && healthData && (
                          <span
                            className={`px-2 py-0.5 text-[11px] font-mono rounded-full border whitespace-nowrap ${
                              allHealthy
                                ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30 dark:border-emerald-500/20"
                                : "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35 dark:border-rose-500/30"
                            }`}
                          >
                            {healthData.summary.healthy}/{healthData.summary.total}{" "}
                            Up
                          </span>
                        )}

                        {group.id === "tools" && (
                          <span className="px-1.5 py-0.5 text-[10px] font-mono rounded-full whitespace-nowrap bg-sky-500/15 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/30">
                            {groupSubCount}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2.5 flex-wrap">
                  {activeTab === "telemetry" && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        onClick={() => {
                          if (reorderMode) {
                            flushLayoutSync();
                          }
                          setReorderMode((prev) => !prev);
                        }}
                        aria-pressed={reorderMode}
                        className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-xl border transition-all active:scale-95 cursor-pointer ${
                          reorderMode
                            ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                            : "border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
                        }`}
                        title={
                          reorderMode
                            ? "Finish inline portlet reordering"
                            : "Reorder portlets directly on the dashboard"
                        }
                      >
                        <svg
                          className="w-3.5 h-3.5 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="7 15 12 20 17 15" />
                          <polyline points="7 9 12 4 17 9" />
                        </svg>
                        <span>{reorderMode ? "Done" : "Reorder"}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowOrderModal(true)}
                        className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                        title="Open compact top-to-bottom portlet organizer"
                      >
                        <svg
                          className="w-3.5 h-3.5 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <line x1="8" y1="6" x2="21" y2="6" />
                          <line x1="8" y1="12" x2="21" y2="12" />
                          <line x1="8" y1="18" x2="21" y2="18" />
                          <line x1="3" y1="6" x2="3.01" y2="6" />
                          <line x1="3" y1="12" x2="3.01" y2="12" />
                          <line x1="3" y1="18" x2="3.01" y2="18" />
                        </svg>
                        <span>Layout</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          updateShrunkList(
                            allShrunk ? [] : [...DEFAULT_PORTLET_ORDER]
                          )
                        }
                        className="text-xs font-medium px-2.5 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                        title={
                          allShrunk
                            ? "Expand all telemetry portlets"
                            : "Shrink all portlets & show main metrics at top"
                        }
                      >
                        {allShrunk ? "Expand All" : "Shrink All"}
                      </button>
                      {!isDefaultLayout && (
                        <button
                          type="button"
                          onClick={() => void resetDashboardLayoutView()}
                          className="text-xs font-medium px-2.5 py-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 transition-colors cursor-pointer"
                          title="Reset portlet order, pins, and shrunk views to default"
                        >
                          Reset View
                        </button>
                      )}
                    </div>
                  )}

                  {data && (
                    <div className="flex items-center gap-3 text-xs text-zinc-600 dark:text-zinc-400 font-mono">
                      <span>
                        Fan:{" "}
                        <strong className="text-zinc-900 dark:text-zinc-200">
                          {fan.available ? `${fan.rpm} RPM` : "N/A"}
                        </strong>
                      </span>
                      <span>&bull;</span>
                      <span>
                        Temp:{" "}
                        <strong className="text-zinc-900 dark:text-zinc-200">
                          {tempC.toFixed(1)}°C
                        </strong>
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* HORIZONTAL SUB-MENU PILL STRIP (Mobile & Desktop — shown for Apps & Tools) */}
              {showSubMenuBar && (
                <div
                  role="tablist"
                  aria-label={`${activeGroup} sub-menus`}
                  className="flex items-center gap-2 overflow-x-auto no-scrollbar py-0.5 -mx-1 px-1"
                >
                  {activeGroupSubItems.map((item) => {
                    const isSelected = activeTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => selectTab(item.id)}
                        title={item.description}
                        className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-2 md:py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-all cursor-pointer border ${
                          isSelected
                            ? "bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white border-slate-300/90 dark:border-zinc-700 shadow-xs"
                            : "bg-slate-200/70 dark:bg-zinc-900/90 text-zinc-600 dark:text-zinc-400 border-transparent hover:bg-slate-200 dark:hover:bg-zinc-800/70 hover:text-zinc-900 dark:hover:text-zinc-200"
                        }`}
                      >
                        {renderSubTabIcon(item.id, "w-3.5 h-3.5 shrink-0")}
                        <span className="md:hidden">{item.shortLabel}</span>
                        <span className="hidden md:inline">{item.label}</span>

                        {item.id === "health" && healthData && (
                          <span
                            className={`px-1.5 py-0.5 text-[10px] font-mono rounded-full border whitespace-nowrap ${
                              allHealthy
                                ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                                : "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/35"
                            }`}
                          >
                            {healthData.summary.healthy}/
                            {healthData.summary.total}
                          </span>
                        )}

                        {item.id === "actions" && isAdmin && actionsData && (
                          <span className="px-1.5 py-0.5 text-[10px] font-mono rounded-full whitespace-nowrap bg-amber-500/15 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                            {actionsData.actions.length}
                          </span>
                        )}

                        {item.requiresAdmin && !isAdmin && (
                          <svg
                            className="w-3 h-3 text-amber-500 shrink-0"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-label="Admin required"
                          >
                            <rect
                              x="3"
                              y="11"
                              width="18"
                              height="11"
                              rx="2"
                              ry="2"
                            />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* MOBILE TELEMETRY VIEW CONTROLS (< md, only on Status/Telemetry) */}
              {activeTab === "telemetry" && (
                <div className="flex md:hidden items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => {
                        if (reorderMode) {
                          flushLayoutSync();
                        }
                        setReorderMode((prev) => !prev);
                      }}
                      aria-pressed={reorderMode}
                      className={`inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-xl border active:scale-95 transition-all cursor-pointer ${
                        reorderMode
                          ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                          : "border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300"
                      }`}
                    >
                      <svg
                        className="w-3.5 h-3.5 shrink-0"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <polyline points="7 15 12 20 17 15" />
                        <polyline points="7 9 12 4 17 9" />
                      </svg>
                      <span>{reorderMode ? "Done" : "Reorder"}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowOrderModal(true)}
                      aria-label="Open portlet layout list"
                      title="Quick layout list"
                      className="p-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 active:scale-95 transition-all cursor-pointer"
                    >
                      <svg
                        className="w-4 h-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <line x1="8" y1="6" x2="21" y2="6" />
                        <line x1="8" y1="12" x2="21" y2="12" />
                        <line x1="8" y1="18" x2="21" y2="18" />
                        <line x1="3" y1="6" x2="3.01" y2="6" />
                        <line x1="3" y1="12" x2="3.01" y2="12" />
                        <line x1="3" y1="18" x2="3.01" y2="18" />
                      </svg>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        updateShrunkList(
                          allShrunk ? [] : [...DEFAULT_PORTLET_ORDER]
                        )
                      }
                      className="text-xs font-medium px-2.5 py-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 active:scale-95 transition-all cursor-pointer"
                    >
                      {allShrunk ? "Expand All" : "Shrink All"}
                    </button>
                    {!isDefaultLayout && (
                      <button
                        type="button"
                        onClick={() => void resetDashboardLayoutView()}
                        className="text-xs font-medium px-2.5 py-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 active:scale-95 transition-all cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                  {data && (
                    <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                      Fan:{" "}
                      <strong className="text-zinc-800 dark:text-zinc-200">
                        {fan.available ? `${fan.rpm} RPM` : "N/A"}
                      </strong>
                    </span>
                  )}
                </div>
              )}

              {/* Inline Shrunk Portlet Main Metrics directly inside the Top Telemetry Tab Bar (Status group only) */}
              {activeGroup === "status" && data && activeShrunkPortlets.length > 0 && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-sky-500 animate-pulse shrink-0" />
                      Top Telemetry Metrics ({activeShrunkPortlets.length})
                    </span>
                  </div>
                  <div className={`grid ${shrunkTopGridClass} gap-2 items-stretch`}>
                    {activeShrunkPortlets.map((id) => {
                      const meta = portletMetaMap[id];
                      return (
                        <button
                          key={`tab-bar-metric-${id}`}
                          type="button"
                          onClick={() => {
                            if (activeTab !== "telemetry") selectTab("telemetry");
                            toggleShrinkPortlet(id);
                          }}
                          title={`Click to expand ${meta.title} (${meta.subMetric})`}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-sky-500/40 dark:border-sky-500/30 shadow-2xs hover:border-sky-500 hover:bg-sky-500/5 active:scale-[0.99] transition-all cursor-pointer text-left"
                        >
                          <span className="flex items-center gap-2 min-w-0 shrink-0 max-w-[55%]">
                            {meta.icon}
                            <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-400 truncate">
                              {meta.shortTitle}
                            </span>
                          </span>
                          <span className="flex items-center justify-end gap-1.5 min-w-0 flex-1">
                            <span className="text-xs font-extrabold font-mono text-zinc-900 dark:text-white truncate">
                              {meta.mainMetric}
                            </span>
                            <svg
                              className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <polyline points="15 3 21 3 21 9" />
                              <polyline points="9 21 3 21 3 15" />
                              <line x1="21" y1="3" x2="14" y2="10" />
                              <line x1="3" y1="21" x2="10" y2="14" />
                            </svg>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
          </div>

      {/* TAB 1: SYSTEM TELEMETRY */}
      {activeTab === "telemetry" && (
        <>
          {error && (
            <div className="p-4 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 dark:border-rose-500/30 text-rose-700 dark:text-rose-400 text-sm flex items-center justify-between">
              <span>Failed to update stats: {error}</span>
              <button
                onClick={() => fetchStats()}
                className="underline hover:text-rose-800 dark:hover:text-rose-300 ml-4 font-medium cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {!data ? (
            <div className="space-y-6 animate-pulse">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
                <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
                <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
                <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
                <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="lg:col-span-2 h-64 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
                <div className="h-64 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
              </div>
            </div>
          ) : (
            <>
              {/* SHRUNK PORTLETS TOP TELEMETRY MAIN METRICS BAR */}
              {activeShrunkPortlets.length > 0 && (
            <div className="rounded-2xl border border-sky-500/35 dark:border-sky-500/30 bg-sky-500/10 dark:bg-sky-950/25 p-4 space-y-3 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-sky-500 animate-pulse" />
                  <h2 className="text-xs font-bold uppercase tracking-wider text-sky-900 dark:text-sky-300">
                    System Telemetry Main Metrics ({activeShrunkPortlets.length}{" "}
                    Shrunk Portlet{activeShrunkPortlets.length === 1 ? "" : "s"}
                    )
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => updateShrunkList([])}
                  className="text-[11px] font-semibold text-sky-700 dark:text-sky-400 hover:underline cursor-pointer"
                >
                  Expand All Portlets
                </button>
              </div>

              <div className={`grid ${shrunkTopGridClass} gap-2.5 items-stretch`}>
                {activeShrunkPortlets.map((id) => {
                  const meta = portletMetaMap[id];
                  const isPinned = activePinnedPortlets.includes(id);
                  return (
                    <div
                      key={`top-metric-${id}`}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 shadow-2xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="p-1.5 rounded-lg bg-slate-100 dark:bg-zinc-800 shrink-0">
                          {meta.icon}
                        </div>
                        <div className="min-w-0">
                          <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 block truncate">
                            {meta.shortTitle}
                          </span>
                          <span className="text-sm font-extrabold font-mono text-zinc-900 dark:text-white block truncate leading-tight">
                            {meta.mainMetric}
                          </span>
                          <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400 block truncate">
                            {meta.subMetric}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => togglePinPortlet(id)}
                          title={
                            isPinned
                              ? "Unpin from dashboard top"
                              : "Pin to dashboard top"
                          }
                          className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
                            isPinned
                              ? "bg-rose-600 text-white border-rose-600"
                              : "bg-slate-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-slate-200 dark:border-zinc-700 hover:text-zinc-900 dark:hover:text-white"
                          }`}
                        >
                          <svg
                            className={`w-3 h-3 ${
                              isPinned ? "fill-current" : "rotate-45"
                            }`}
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M12 17v5" />
                            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleShrinkPortlet(id)}
                          title="Expand portlet"
                          className="p-1.5 rounded-lg bg-sky-600 text-white border border-sky-600 hover:bg-sky-500 transition-colors cursor-pointer"
                        >
                          <svg
                            className="w-3 h-3"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <polyline points="15 3 21 3 21 9" />
                            <polyline points="9 21 3 21 3 15" />
                            <line x1="21" y1="3" x2="14" y2="10" />
                            <line x1="3" y1="21" x2="10" y2="14" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* INLINE REORDER MODE BANNER */}
          {reorderMode && (
            <div className="rounded-2xl border border-indigo-500/35 dark:border-indigo-400/30 bg-indigo-500/10 dark:bg-indigo-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 shadow-xs">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-1.5 rounded-xl bg-indigo-600 text-white shrink-0">
                  <svg
                    className="w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="7 15 12 20 17 15" />
                    <polyline points="7 9 12 4 17 9" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-indigo-950 dark:text-indigo-200">
                    Reorder Mode Active
                  </p>
                  <p className="text-[11px] text-indigo-800/90 dark:text-indigo-300/90">
                    Drag cards or use arrows to arrange top-to-bottom.{" "}
                    {layoutSyncStatus === "saving"
                      ? "Saving..."
                      : layoutSyncStatus === "saved"
                        ? "Saved across sessions."
                        : layoutSyncStatus === "error"
                          ? "Sync failed."
                          : `Auto-saved to ${isAdmin ? "Admin" : "Normal (RO)"} profile.`}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {layoutSyncStatus === "error" && (
                  <button
                    type="button"
                    onClick={retryLayoutSync}
                    className="px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300 hover:bg-rose-500/25 cursor-pointer"
                  >
                    Retry Sync
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowOrderModal(true)}
                  className="px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-indigo-500/35 bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/10 active:scale-95 transition-all cursor-pointer"
                >
                  Quick List
                </button>
                {!isDefaultLayout && (
                  <button
                    type="button"
                    onClick={() => void resetDashboardLayoutView()}
                    className="px-2.5 py-1.5 rounded-xl text-xs font-semibold border border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 active:scale-95 transition-all cursor-pointer"
                  >
                    Reset Default
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    flushLayoutSync();
                    setReorderMode(false);
                  }}
                  className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white shadow-xs active:scale-95 transition-all cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          )}

          {/* PINNED TO DASHBOARD TOP SECTION */}
          {activePinnedPortlets.length > 0 && (
            <div className="rounded-2xl border border-rose-500/35 dark:border-rose-500/30 bg-rose-500/10 dark:bg-rose-950/15 p-5 space-y-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-rose-600 dark:text-rose-400 fill-current"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 17v5" />
                    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                  </svg>
                  <h2 className="text-xs font-bold uppercase tracking-wider text-rose-900 dark:text-rose-300">
                    Pinned to Dashboard Top ({activePinnedPortlets.length})
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => updatePinnedList([])}
                  className="text-[11px] font-semibold text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
                >
                  Unpin All
                </button>
              </div>

              <div
                className={
                  allPinnedShrunk
                    ? "grid grid-cols-1 sm:grid-cols-6 lg:grid-cols-12 gap-4 items-stretch"
                    : "grid grid-cols-1 sm:grid-cols-6 lg:grid-cols-12 gap-4 md:gap-6 items-start"
                }
              >
                {activePinnedPortlets.map((id) =>
                  renderPortlet(id, activePinnedPortlets, true, allPinnedShrunk)
                )}
              </div>
            </div>
          )}

          {/* UNIFIED DYNAMIC 12-COLUMN PORTLET GRID */}
          {standardPortletIds.length > 0 && (
            <div
              className={
                allStandardShrunk
                  ? "grid grid-cols-1 sm:grid-cols-6 lg:grid-cols-12 gap-4 items-stretch"
                  : "grid grid-cols-1 sm:grid-cols-6 lg:grid-cols-12 gap-4 md:gap-6 items-start"
              }
            >
              {standardPortletIds.map((id) =>
                renderPortlet(id, standardPortletIds, false, allStandardShrunk)
              )}
            </div>
          )}
            </>
          )}
        </>
      )}

      {/* TAB 1B: 24-HOUR TELEMETRY TRENDS */}
      {activeTab === "trends" && (
        <TelemetryTrendsTab
          historyData={historyData}
          isPending={isHistoryPending}
          error={historyError}
          onRefresh={() => void fetchMetricsHistory()}
          focusedMetric={focusedTrendMetric}
          onClearFocusedMetric={clearFocusedTrendMetric}
          onBackToTelemetry={() => selectTab("telemetry")}
        />
      )}

      {/* TAB 2: APPLICATION HEALTH CHECKS */}
      {activeTab === "health" && (
        <div className="space-y-6">
          {healthError && (
            <div className="p-4 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 dark:border-rose-500/30 text-rose-700 dark:text-rose-400 text-sm flex items-center justify-between">
              <span>Failed to fetch health checks: {healthError}</span>
              <button
                onClick={() => fetchHealthChecks()}
                className="underline hover:text-rose-800 dark:hover:text-rose-300 ml-4 font-medium cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {healthData?.configError && (
            <div className="p-4 rounded-xl bg-amber-500/15 dark:bg-amber-500/10 border border-amber-500/35 dark:border-amber-500/30 text-amber-800 dark:text-amber-400 text-xs font-mono">
              {healthData.configError}
            </div>
          )}

          {/* Health Overview Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                Monitored Apps
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-zinc-900 dark:text-white">
                {healthData ? healthData.summary.total : "--"}
              </div>
            </div>

            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
              <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                Healthy (Up)
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-emerald-700 dark:text-emerald-400">
                {healthData ? healthData.summary.healthy : "--"}
              </div>
            </div>

            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
              <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
                Degraded / Slow
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-amber-700 dark:text-amber-400">
                {healthData ? healthData.summary.degraded : "--"}
              </div>
            </div>

            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
              <span className="text-xs font-medium text-rose-700 dark:text-rose-400">
                Unhealthy (Down)
              </span>
              <div className="mt-1 text-2xl font-extrabold font-mono text-rose-700 dark:text-rose-400">
                {healthData ? healthData.summary.unhealthy : "--"}
              </div>
            </div>
          </div>

          {/* Configured Services Grid */}
          {!healthData ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 animate-pulse">
              <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
              <div className="h-44 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
            </div>
          ) : healthData.results.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {healthData.results.map((service) => {
                const style = getHealthBadgeStyle(service.status);
                return (
                  <div
                    key={service.id}
                    className={`rounded-2xl border bg-white dark:bg-zinc-900 p-6 shadow-xs flex flex-col justify-between transition-colors ${style.cardBorder}`}
                  >
                    <div>
                      {/* Card Header */}
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                              {service.name}
                            </h3>
                            {service.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-2 py-0.5 text-[10px] font-mono rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border border-zinc-200/70 dark:border-zinc-700/60"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                          {service.description && (
                            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                              {service.description}
                            </p>
                          )}
                        </div>

                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-full border shrink-0 ${style.badge}`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full ${style.dot}`}
                          />
                          {style.label}
                        </span>
                      </div>

                      {/* Endpoint URL Box */}
                      {(() => {
                        const safeServiceUrl = sanitizeHttpUrl(service.url);
                        return (
                          <div className="mt-4 p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/80 dark:border-zinc-800 flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="px-1.5 py-0.5 text-[10px] font-mono font-bold rounded bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 shrink-0">
                                {service.method}
                              </span>
                              {safeServiceUrl ? (
                                <a
                                  href={safeServiceUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-xs font-mono text-sky-700 dark:text-sky-400 hover:underline truncate"
                                  title={safeServiceUrl}
                                >
                                  {safeServiceUrl}
                                </a>
                              ) : (
                                <span
                                  className="text-xs font-mono text-rose-600 dark:text-rose-400 truncate"
                                  title="Blocked URL scheme: only http:// and https:// URLs are allowed"
                                >
                                  {service.url || "(empty URL)"}
                                </span>
                              )}
                            </div>
                            {safeServiceUrl ? (
                              <a
                                href={safeServiceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 shrink-0"
                                title="Open endpoint in new tab"
                              >
                                <svg
                                  className="w-3.5 h-3.5"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                >
                                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                                  <polyline points="15 3 21 3 21 9" />
                                  <line x1="10" y1="14" x2="21" y2="3" />
                                </svg>
                              </a>
                            ) : (
                              <span className="text-[10px] font-semibold uppercase tracking-wide text-rose-600 dark:text-rose-400 shrink-0">
                                Invalid URL
                              </span>
                            )}
                          </div>
                        );
                      })()}

                      {/* Telemetry Metrics Row */}
                      <div className="mt-4 grid grid-cols-3 gap-3 text-xs">
                        <div className="p-2.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-800/40 border border-zinc-200/70 dark:border-zinc-800">
                          <span className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block">
                            HTTP Status
                          </span>
                          <span className="font-mono font-bold text-sm text-zinc-900 dark:text-white mt-0.5 block">
                            {service.statusCode !== null
                              ? `${service.statusCode} ${service.statusText}`
                              : service.statusText}
                          </span>
                        </div>

                        <div className="p-2.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-800/40 border border-zinc-200/70 dark:border-zinc-800">
                          <span className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block">
                            Latency
                          </span>
                          <span
                            className={`font-mono font-bold text-sm mt-0.5 block ${
                              service.latencyMs === null
                                ? "text-zinc-500 dark:text-zinc-400"
                                : service.latencyMs < 300
                                ? "text-emerald-700 dark:text-emerald-400"
                                : service.latencyMs < 1000
                                ? "text-amber-700 dark:text-amber-400"
                                : "text-rose-700 dark:text-rose-400"
                            }`}
                          >
                            {service.latencyMs !== null
                              ? `${service.latencyMs} ms`
                              : "N/A"}
                          </span>
                        </div>

                        <div className="p-2.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-800/40 border border-zinc-200/70 dark:border-zinc-800">
                          <span className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block">
                            Expected
                          </span>
                          <span className="font-mono font-bold text-sm text-zinc-900 dark:text-white mt-0.5 block">
                            HTTP {service.expectedStatus}
                          </span>
                        </div>
                      </div>

                      {/* Error or Response Preview */}
                      {service.error && (
                        <div className="mt-3 p-2.5 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/30 dark:border-rose-500/20 text-xs font-mono text-rose-700 dark:text-rose-400">
                          {service.error}
                        </div>
                      )}

                      {service.responsePreview && (
                        <div className="mt-3">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block mb-1">
                            Response Payload
                          </span>
                          <pre className="p-2.5 rounded-xl bg-zinc-100 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 text-[11px] font-mono overflow-x-auto max-h-28 border border-zinc-200 dark:border-zinc-800">
                            {service.responsePreview}
                          </pre>
                        </div>
                      )}
                    </div>

                    <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400 font-mono">
                      <span>ID: {service.id}</span>
                      <span suppressHydrationWarning>
                        Checked:{" "}
                        {mounted
                          ? new Date(service.checkedAt).toLocaleTimeString()
                          : "--:--:--"}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center">
              <p className="text-sm text-zinc-500">
                No health check services configured yet. Add services to{" "}
                <code className="font-mono text-rose-600 dark:text-rose-400">
                  config/health-checks.json
                </code>
                .
              </p>
            </div>
          )}

          {/* Dynamic Configuration File Info & Extensibility Card */}
          <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider rounded bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30 dark:border-emerald-500/20">
                    Hot-Reload Config
                  </span>
                  <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                    Extend Health Checks Without Redeploying
                  </h3>
                </div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  This tab reads{" "}
                  <code className="font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                    {healthData?.configPath || "config/health-checks.json"}
                  </code>{" "}
                  directly from disk on every check. Edit the file and click{" "}
                  <strong>Check Now</strong>—no rebuild or restart required.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setShowConfigGuide((prev) => !prev)}
                className="text-xs font-medium px-3 py-1.5 rounded-xl border border-zinc-200/90 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors self-start sm:self-auto shrink-0 cursor-pointer"
              >
                {showConfigGuide ? "Hide Config Example" : "View Config Schema"}
              </button>
            </div>

            {showConfigGuide && (
              <div className="mt-4 pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Add new entries to the{" "}
                  <code className="font-mono">services</code> array in{" "}
                  <code className="font-mono">config/health-checks.json</code>{" "}
                  (or set{" "}
                  <code className="font-mono">HEALTH_CHECKS_CONFIG</code> in{" "}
                  <code className="font-mono">.env.local</code>):
                </p>
                <pre className="p-4 rounded-xl bg-zinc-100 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 text-xs font-mono overflow-x-auto border border-zinc-200 dark:border-zinc-800">
                  {`{
  "refreshIntervalMs": 30000,
  "defaultTimeoutMs": 5000,
  "services": [
    {
      "id": "sample-api",
      "name": "Sample API",
      "description": "Example Application API Health Endpoint",
      "url": "https://app.example.com/api/health",
      "method": "GET",
      "expectedStatus": 200,
      "timeoutMs": 5000,
      "enabled": true,
      "tags": ["raspberry-pi", "api", "example"]
    },
    {
      "name": "Another Local Pi Service",
      "url": "http://localhost:8080/health",
      "tags": ["local", "docker"]
    }
  ]
}`}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: RASPBERRY PI ACTIONS (ADMIN / READ-ONLY PROFILE AWARE) */}
      {activeTab === "actions" && (
        <div className="space-y-6">
          {/* Active Profile Role Banner */}
          {profile.role === "admin" ? (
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
                      Admin Profile Active (Full Action Privileges)
                    </h2>
                    <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase rounded-full bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-500/35">
                      Admin Mode
                    </span>
                  </div>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
                    You can start and stop applications on the Raspberry Pi.
                    Switch back to <strong>Normal (Read-Only)</strong> when
                    finished to lock execution controls.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void handleSwitchToNormal()}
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
                <span>Lock &amp; Switch to Normal (Read-Only)</span>
              </button>
            </div>
          ) : (
            <div className="rounded-2xl border border-sky-500/35 dark:border-sky-500/30 bg-sky-500/10 dark:bg-sky-950/20 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/30 shrink-0">
                  <svg
                    className="w-5 h-5"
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
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-sm font-bold text-zinc-900 dark:text-white">
                      Normal Profile Active (Read-Only Mode)
                    </h2>
                    <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase rounded-full bg-sky-500/20 text-sky-800 dark:text-sky-300 border border-sky-500/35">
                      Read-Only
                    </span>
                  </div>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1">
                    Normal users can view system telemetry and application health
                    checks. Raspberry Pi actions, configured commands, and
                    execution history require the <strong>Admin</strong>{" "}
                    profile.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => openAdminModal()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-xs transition-colors shrink-0 self-start sm:self-auto cursor-pointer"
              >
                <svg
                  className="w-3.5 h-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                </svg>
                <span>Unlock Admin Profile</span>
              </button>
            </div>
          )}

          {actionsError && (
            <div className="p-4 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 dark:border-rose-500/30 text-rose-700 dark:text-rose-400 text-sm flex items-center justify-between">
              <span>{actionsError}</span>
              <button
                onClick={() => setActionsError(null)}
                className="underline hover:text-rose-800 dark:hover:text-rose-300 ml-4 font-medium cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {profile.role !== "admin" || !profile.canExecuteActions ? (
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center space-y-3 shadow-xs">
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
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
              </div>
              <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                Admin Access Required
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
                Configured Raspberry Pi actions, script paths, and recent
                command outputs are restricted to the Admin profile.
              </p>
              <button
                type="button"
                onClick={() => openAdminModal()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-xs transition-colors cursor-pointer"
              >
                Unlock Admin Profile
              </button>
            </div>
          ) : !actionsData ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 animate-pulse">
              <div className="h-48 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
              <div className="h-48 rounded-2xl bg-zinc-200 dark:bg-zinc-900" />
            </div>
          ) : (
            <>
              {actionsData.configError && (
                <div className="p-4 rounded-xl bg-amber-500/15 dark:bg-amber-500/10 border border-amber-500/35 dark:border-amber-500/30 text-amber-800 dark:text-amber-400 text-xs font-mono">
                  {actionsData.configError}
                </div>
              )}

              {/* Actions Summary Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
                  <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    Current Profile
                  </span>
                  <div
                    className={`mt-1 text-lg font-extrabold font-mono ${
                      profile.role === "admin"
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-sky-600 dark:text-sky-400"
                    }`}
                  >
                    {profile.label}
                  </div>
                </div>

                <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
                  <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    Configured Actions
                  </span>
                  <div className="mt-1 text-2xl font-extrabold font-mono text-zinc-900 dark:text-white">
                    {actionsData.actions.length}
                  </div>
                </div>

                <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
                  <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    Enabled Scripts
                  </span>
                  <div className="mt-1 text-2xl font-extrabold font-mono text-emerald-700 dark:text-emerald-400">
                    {actionsData.actions.filter((a) => a.enabled).length}
                  </div>
                </div>

                <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 shadow-xs">
                  <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    Recent Runs
                  </span>
                  <div className="mt-1 text-2xl font-extrabold font-mono text-zinc-900 dark:text-white">
                    {actionsData.history.length}
                  </div>
                </div>
              </div>

              {/* Configured Raspberry Pi Actions Cards Grid */}
              {actionsData.actions.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {actionsData.actions.map((action) => {
                const isRunning = executingActionId === action.id;
                const isStart = action.variant === "start";
                const isStop = action.variant === "stop";
                const lastExec = action.lastExecution;

                const buttonStyle =
                  profile.role !== "admin"
                    ? "bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-300/70 dark:hover:bg-zinc-700"
                    : isStart
                    ? "bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white shadow-xs"
                    : isStop
                    ? "bg-rose-600 hover:bg-rose-500 active:bg-rose-700 text-white shadow-xs"
                    : "bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-xs";

                const variantBadge = isStart
                  ? "bg-emerald-500/15 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                  : isStop
                  ? "bg-rose-500/15 dark:bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/30"
                  : "bg-sky-500/15 dark:bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30";

                return (
                  <div
                    key={action.id}
                    className={`rounded-2xl border bg-white dark:bg-zinc-900 p-6 shadow-xs flex flex-col justify-between transition-colors ${
                      isStart
                        ? "border-zinc-200/90 dark:border-zinc-800 hover:border-emerald-500/40"
                        : isStop
                        ? "border-zinc-200/90 dark:border-zinc-800 hover:border-rose-500/40"
                        : "border-zinc-200/90 dark:border-zinc-800"
                    }`}
                  >
                    <div>
                      {/* Card Header */}
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-md bg-rose-500/15 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                              {action.app}
                            </span>
                            <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                              {action.name}
                            </h3>
                          </div>
                          {action.description && (
                            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                              {action.description}
                            </p>
                          )}
                        </div>

                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold uppercase rounded-full border shrink-0 ${variantBadge}`}
                        >
                          {isStart ? (
                            <svg
                              className="w-3 h-3"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <polygon points="5 3 19 12 5 21 5 3" />
                            </svg>
                          ) : isStop ? (
                            <svg
                              className="w-3 h-3"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <rect x="5" y="5" width="14" height="14" rx="2" />
                            </svg>
                          ) : null}
                          {action.variant}
                        </span>
                      </div>

                      {/* Script Command Box */}
                      <div className="mt-4 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/80 dark:border-zinc-800 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                            Script / Command
                          </span>
                          <span
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                              action.scriptExists
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                                : "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
                            }`}
                          >
                            {action.scriptExists
                              ? "Script Ready"
                              : "Path Not Found on Host"}
                          </span>
                        </div>
                        <code className="text-xs font-mono text-zinc-900 dark:text-zinc-100 break-all block">
                          {action.command}
                        </code>
                        {action.workingDir && (
                          <div className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                            cwd: {action.workingDir}
                          </div>
                        )}
                      </div>

                      {/* Tags */}
                      {action.tags.length > 0 && (
                        <div className="mt-3 flex items-center gap-1.5 flex-wrap">
                          {action.tags.map((tag) => (
                            <span
                              key={tag}
                              className="px-2 py-0.5 text-[10px] font-mono rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border border-zinc-200/70 dark:border-zinc-700/60"
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Last Execution Summary */}
                      {lastExec && (
                        <div
                          className={`mt-4 p-3 rounded-xl border text-xs ${
                            lastExec.status === "success"
                              ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-800 dark:text-emerald-300"
                              : "bg-rose-500/10 border-rose-500/30 text-rose-800 dark:text-rose-300"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 font-mono">
                            <span className="font-bold">
                              Last Run:{" "}
                              {lastExec.status === "success"
                                ? "SUCCESS (exit 0)"
                                : `FAILED${
                                    lastExec.exitCode !== null
                                      ? ` (exit ${lastExec.exitCode})`
                                      : ""
                                  }`}
                            </span>
                            <span>{lastExec.durationMs} ms</span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] opacity-85 font-mono">
                            <span suppressHydrationWarning>
                              {mounted
                                ? new Date(
                                    lastExec.executedAt
                                  ).toLocaleTimeString()
                                : "--:--:--"}
                            </span>
                            <button
                              type="button"
                              onClick={() => setActiveExecutionResult(lastExec)}
                              className="underline font-semibold cursor-pointer"
                            >
                              View Output
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Action Trigger Footer */}
                    <div className="mt-5 pt-4 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-3">
                      <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400">
                        Timeout: {(action.timeoutMs / 1000).toFixed(0)}s
                      </span>

                      <button
                        type="button"
                        disabled={!action.enabled || isRunning}
                        onClick={() => handleActionTrigger(action)}
                        title={
                          profile.role !== "admin"
                            ? "Read-Only profile: Click to unlock Admin and run this action"
                            : `Execute ${action.name}`
                        }
                        className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold transition-all disabled:opacity-50 cursor-pointer ${buttonStyle}`}
                      >
                        {isRunning ? (
                          <>
                            <svg
                              className="w-3.5 h-3.5 animate-spin"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.5"
                            >
                              <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                            </svg>
                            <span>Running...</span>
                          </>
                        ) : profile.role !== "admin" ? (
                          <>
                            <svg
                              className="w-3.5 h-3.5 text-amber-500"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <rect
                                x="3"
                                y="11"
                                width="18"
                                height="11"
                                rx="2"
                                ry="2"
                              />
                              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                            </svg>
                            <span>Unlock Admin to Run</span>
                          </>
                        ) : (
                          <>
                            {isStart ? (
                              <svg
                                className="w-3.5 h-3.5"
                                viewBox="0 0 24 24"
                                fill="currentColor"
                              >
                                <polygon points="5 3 19 12 5 21 5 3" />
                              </svg>
                            ) : isStop ? (
                              <svg
                                className="w-3.5 h-3.5"
                                viewBox="0 0 24 24"
                                fill="currentColor"
                              >
                                <rect
                                  x="5"
                                  y="5"
                                  width="14"
                                  height="14"
                                  rx="2"
                                />
                              </svg>
                            ) : (
                              <svg
                                className="w-3.5 h-3.5"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.2"
                              >
                                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                              </svg>
                            )}
                            <span>{action.name}</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 text-center">
              <p className="text-sm text-zinc-500">
                No Raspberry Pi actions configured yet. Add actions to{" "}
                <code className="font-mono text-rose-600 dark:text-rose-400">
                  config/actions.json
                </code>
                .
              </p>
            </div>
          )}

          {/* Execution Console Output Viewer */}
          {activeExecutionResult && (
            <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-100 dark:border-zinc-800">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span
                    className={`px-2.5 py-0.5 text-xs font-mono font-bold uppercase rounded-full border ${
                      activeExecutionResult.status === "success"
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                        : "bg-rose-500/15 text-rose-700 dark:text-rose-400 border-rose-500/30"
                    }`}
                  >
                    {activeExecutionResult.status === "success"
                      ? "Success"
                      : "Failed"}
                  </span>
                  <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                    Execution Output: {activeExecutionResult.actionName}
                  </h3>
                  <span className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                    ({activeExecutionResult.durationMs} ms)
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveExecutionResult(null)}
                  className="text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
                >
                  Clear Output
                </button>
              </div>

              <div className="text-xs font-mono text-zinc-600 dark:text-zinc-400">
                Command:{" "}
                <code className="text-zinc-900 dark:text-zinc-200">
                  {activeExecutionResult.command}
                </code>
              </div>

              {activeExecutionResult.error && (
                <div className="p-3 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/30 text-xs font-mono text-rose-700 dark:text-rose-400">
                  {activeExecutionResult.error}
                </div>
              )}

              {activeExecutionResult.stdout ? (
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 block mb-1">
                    Standard Output (stdout)
                  </span>
                  <pre className="p-3.5 rounded-xl bg-zinc-950 text-emerald-300 text-xs font-mono overflow-x-auto max-h-64 border border-zinc-800">
                    {activeExecutionResult.stdout}
                  </pre>
                </div>
              ) : null}

              {activeExecutionResult.stderr ? (
                <div>
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-rose-500 dark:text-rose-400 block mb-1">
                    Standard Error (stderr)
                  </span>
                  <pre className="p-3.5 rounded-xl bg-zinc-950 text-rose-300 text-xs font-mono overflow-x-auto max-h-64 border border-zinc-800">
                    {activeExecutionResult.stderr}
                  </pre>
                </div>
              ) : null}

              {!activeExecutionResult.stdout &&
                !activeExecutionResult.stderr &&
                !activeExecutionResult.error && (
                  <p className="text-xs font-mono text-zinc-500">
                    Script completed with exit code 0 and produced no console
                    output.
                  </p>
                )}
            </div>
          )}

          {/* Hot-Reload Actions Config Info Card */}
          <div className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider rounded bg-amber-500/15 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/30 dark:border-amber-500/20">
                    Hot-Reload Config
                  </span>
                  <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
                    Extend Raspberry Pi Actions Without Redeploying
                  </h3>
                </div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                  Actions are loaded dynamically from{" "}
                  <code className="font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200">
                    {actionsData.configPath || "config/actions.json"}
                  </code>
                  . Edit the JSON file and click <strong>Reload Actions</strong>{" "}
                  to add new scripts.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setShowActionsConfigGuide((prev) => !prev)}
                className="text-xs font-medium px-3 py-1.5 rounded-xl border border-zinc-200/90 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors self-start sm:self-auto shrink-0 cursor-pointer"
              >
                {showActionsConfigGuide
                  ? "Hide Config Example"
                  : "View Config Schema"}
              </button>
            </div>

            {showActionsConfigGuide && (
              <div className="mt-4 pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Add scripts to the <code className="font-mono">actions</code>{" "}
                  array in <code className="font-mono">config/actions.json</code>
                  :
                </p>
                <pre className="p-4 rounded-xl bg-zinc-100 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 text-xs font-mono overflow-x-auto border border-zinc-200 dark:border-zinc-800">
                  {`{
  "defaultTimeoutMs": 30000,
  "actions": [
    {
      "id": "start-sample-app",
      "name": "Start Sample App",
      "app": "Sample App",
      "description": "Starts the sample application service on Raspberry Pi",
      "command": "/home/pi/apps/start_app.sh",
      "workingDir": "/home/pi/apps",
      "variant": "start",
      "timeoutMs": 30000,
      "enabled": true,
      "tags": ["sample-app", "app-control", "start"]
    },
    {
      "id": "stop-sample-app",
      "name": "Stop Sample App",
      "app": "Sample App",
      "description": "Stops the running sample application service on Raspberry Pi",
      "command": "/home/pi/apps/stop_app.sh",
      "workingDir": "/home/pi/apps",
      "variant": "stop",
      "confirmPrompt": "Are you sure you want to stop the sample application?",
      "timeoutMs": 30000,
      "enabled": true,
      "tags": ["sample-app", "app-control", "stop"]
    }
  ]
}`}
                </pre>
              </div>
            )}
          </div>
            </>
          )}
        </div>
          )}

      {/* TOOLS GROUP LOCKED GATE (READ-ONLY MODE FOR ADMIN TOOLS) */}
      {isToolsAdminTab(activeTab) && !isAdmin && (
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-5 sm:p-6 shadow-xs space-y-4">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
              <svg
                className="w-5 h-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-bold text-zinc-900 dark:text-white">
                Admin Utilities Locked
              </h2>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Unlock the Admin profile to access Raspberry Pi security checks,
                network scans, and administrative utilities.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {getSubItemsForGroup("tools")
              .filter((tool) => tool.requiresAdmin)
              .map((tool) => (
                <div
                  key={`locked-tool-${tool.id}`}
                  className="flex items-start gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80"
                >
                  <div className="mt-0.5 shrink-0">
                    {renderSubTabIcon(tool.id, "w-4 h-4")}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                      {tool.label}
                    </p>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                      {tool.description}
                    </p>
                  </div>
                </div>
              ))}
          </div>

          <div>
            <button
              type="button"
              onClick={openAdminModal}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-xs transition-colors cursor-pointer"
            >
              <svg
                className="w-3.5 h-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <span>Unlock Admin Profile</span>
            </button>
          </div>
        </div>
      )}

      {/* TAB 4: SECURITY POSTURE CHECK (ADMIN ONLY) */}
      {activeTab === "security" && isAdmin && (
        <SecurityCheckTab
          onUnauthorized={handleUnauthorizedSession}
          onSwitchToNormal={() => void handleSwitchToNormal()}
        />
      )}

      {/* TAB 5: LOCAL NETWORK SCANS (ADMIN ONLY) */}
      {activeTab === "network-scans" && isAdmin && (
        <NetworkScansTab onUnauthorized={handleUnauthorizedSession} />
      )}

      {/* TAB 5B: LINK ANALYZER (ADMIN ONLY) */}
      {activeTab === "link-analyzer" && isAdmin && (
        <LinkAnalyzerTab onUnauthorized={handleUnauthorizedSession} />
      )}

      {/* TAB 6: POWER SCHEDULE (ADMIN ONLY) */}
      {activeTab === "power-schedule" && isAdmin && (
        <PowerScheduleTab onUnauthorized={handleUnauthorizedSession} />
      )}

      {/* TAB 7: RELEASE HISTORY / CHANGELOG (ALL AUTHENTICATED USERS) */}
      {activeTab === "changelog" && (
        <ReleaseHistoryTab
          onUnauthorized={handleUnauthorizedSession}
          loadedVersion={appVersion}
        />
      )}

      {/* MOBILE FIXED BOTTOM TAB BAR (< md) — 3 Primary Pillars: Status / Apps / Tools */}
      <nav
        aria-label="Mobile primary navigation"
        className="md:hidden fixed inset-x-0 bottom-0 m-0 z-40 bg-white/92 dark:bg-zinc-900/95 backdrop-blur-md border-t border-slate-200/90 dark:border-zinc-800 shadow-[0_-4px_20px_rgba(15,23,42,0.08)] dark:shadow-[0_-4px_20px_rgba(0,0,0,0.45)] pb-[env(safe-area-inset-bottom)]"
      >
        <div role="tablist" className="grid grid-cols-3 max-w-lg mx-auto">
          {NAV_GROUPS.map((group) => {
            const isSelected = activeGroup === group.id;
            const accentBar =
              group.id === "status"
                ? "bg-rose-500"
                : group.id === "apps"
                  ? "bg-emerald-500"
                  : "bg-sky-500";
            const activeIconColor =
              group.id === "status"
                ? "text-rose-500"
                : group.id === "apps"
                  ? "text-emerald-500"
                  : "text-sky-500";
            return (
              <button
                key={`bottom-nav-${group.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => selectGroup(group.id)}
                className={`relative flex flex-col items-center justify-center gap-1 pt-3 pb-2 px-2 transition-colors cursor-pointer select-none active:bg-slate-100/70 dark:active:bg-zinc-800/60 ${
                  isSelected
                    ? "text-zinc-900 dark:text-white"
                    : "text-zinc-500 dark:text-zinc-400"
                }`}
              >
                <span
                  className={`absolute top-0 left-1/2 -translate-x-1/2 h-0.5 rounded-full transition-all ${
                    isSelected ? `w-10 ${accentBar}` : "w-0 bg-transparent"
                  }`}
                />

                <span className="relative inline-flex items-center justify-center">
                  {renderGroupIcon(
                    group.id,
                    `w-5 h-5 shrink-0 transition-colors ${
                      isSelected
                        ? activeIconColor
                        : "text-zinc-500 dark:text-zinc-400"
                    }`
                  )}

                  {group.id === "status" &&
                    activeShrunkPortlets.length > 0 && (
                      <span className="absolute -top-1 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9px] font-mono font-bold flex items-center justify-center bg-sky-500 text-white shadow-xs">
                        {activeShrunkPortlets.length}
                      </span>
                    )}

                  {group.id === "apps" && healthData && (
                    <span
                      className={`absolute -top-1 -right-3.5 px-1 h-4 rounded-full text-[9px] font-mono font-bold flex items-center justify-center border shadow-xs ${
                        allHealthy
                          ? "bg-emerald-500 text-white border-emerald-400"
                          : "bg-rose-500 text-white border-rose-400 animate-pulse"
                      }`}
                    >
                      {healthData.summary.healthy}/{healthData.summary.total}
                    </span>
                  )}
                </span>

                <span
                  className={`text-[11px] leading-none tracking-tight ${
                    isSelected ? "font-bold" : "font-medium"
                  }`}
                >
                  {group.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
        </>
      )}

      {/* ADMIN PASSWORD / PIN MODAL DIALOG */}
      {showAdminModal && (
        <div
          className="fixed inset-0 m-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlock-admin-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30">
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
                  </svg>
                </div>
                <div>
                  <h2
                    id="unlock-admin-title"
                    className="text-base font-bold text-zinc-900 dark:text-white"
                  >
                    Switch to Admin Profile
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Enter the Admin password to unlock Raspberry Pi actions
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setShowAdminModal(false);
                  setAdminAuthError(null);
                  setAdminPasswordInput("");
                }}
                className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 p-1 cursor-pointer"
                aria-label="Close modal"
              >
                <svg
                  className="w-4 h-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            <form onSubmit={handleUnlockAdmin} className="space-y-4">
              <div>
                <label
                  htmlFor="admin-password-input"
                  className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5"
                >
                  Admin Password / PIN
                </label>
                <input
                  id="admin-password-input"
                  type="password"
                  autoFocus
                  value={adminPasswordInput}
                  onChange={(e) => setAdminPasswordInput(e.target.value)}
                  placeholder="Enter Admin password..."
                  className="w-full rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-3.5 py-2 text-sm text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              {adminAuthError && (
                <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-400 font-medium">
                  {adminAuthError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setShowAdminModal(false);
                    setAdminAuthError(null);
                    setAdminPasswordInput("");
                  }}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  Stay in Normal (Read-Only)
                </button>
                <button
                  type="submit"
                  disabled={isAuthenticating || !adminPasswordInput}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-zinc-950 shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {isAuthenticating ? "Verifying..." : "Unlock Admin"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ACTION CONFIRMATION MODAL DIALOG */}
      {pendingConfirmAction && (
        <div
          className="fixed inset-0 m-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-zinc-900 dark:text-white">
              Confirm Action: {pendingConfirmAction.name}
            </h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              {pendingConfirmAction.confirmPrompt}
            </p>
            <div className="p-3 rounded-xl bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs font-mono text-zinc-800 dark:text-zinc-200 break-all">
              {pendingConfirmAction.command}
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setPendingConfirmAction(null)}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void executeAction(pendingConfirmAction)}
                className="px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs transition-colors cursor-pointer"
              >
                Confirm &amp; Execute
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PORTLET LAYOUT ORGANIZER MODAL / MOBILE SHEET */}
      <PortletOrderModal
        open={showOrderModal}
        onClose={() => {
          flushLayoutSync();
          setShowOrderModal(false);
        }}
        layout={dashboardLayout}
        isDefault={isDefaultLayout}
        role={profile.role}
        syncStatus={layoutSyncStatus}
        syncError={layoutSyncError}
        itemsMeta={portletMetaMap}
        onMove={movePortletItem}
        onReorder={reorderPortletItems}
        onTogglePin={togglePinPortlet}
        onToggleShrink={toggleShrinkPortlet}
        onReset={() => void resetDashboardLayoutView()}
        onRetrySync={retryLayoutSync}
      />
    </div>
  );
}
