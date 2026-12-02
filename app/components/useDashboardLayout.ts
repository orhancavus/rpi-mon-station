"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { UserProfileRole } from "@/lib/auth";
import {
  arePortletLayoutsEqual,
  createDefaultPortletLayout,
  isDefaultPortletLayout,
  isValidPortletId,
  movePortlet,
  movePortletWithinSubset,
  normalizePortletLayout,
  reorderPortlet,
  type PortletId,
  type PortletLayoutPreference,
} from "@/lib/portlet-layout-shared";

const LEGACY_PINNED_KEY = "rpi_stat_pinned_portlets";
const LEGACY_SHRUNK_KEY = "rpi_stat_shrunk_portlets";
const ROLE_CACHE_KEY_PREFIX = "rpi_stat_layout_v1_";
const SAVE_DEBOUNCE_MS = 300;

export type LayoutSyncStatus = "idle" | "saving" | "saved" | "error";

interface UseDashboardLayoutOptions {
  authenticated: boolean;
  role: UserProfileRole;
  initialLayout?: PortletLayoutPreference | null;
  onUnauthorized?: () => void;
}

function readLegacyIds(key: string): PortletId[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<PortletId>();
    const valid: PortletId[] = [];
    for (const item of parsed) {
      if (isValidPortletId(item) && !seen.has(item)) {
        seen.add(item);
        valid.push(item);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

function writeRoleCache(role: UserProfileRole, layout: PortletLayoutPreference) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(`${ROLE_CACHE_KEY_PREFIX}${role}`, JSON.stringify(layout));
  } catch {
    // Ignore storage errors
  }
}

function clearLegacyStorageKeys() {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(LEGACY_PINNED_KEY);
    localStorage.removeItem(LEGACY_SHRUNK_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function useDashboardLayout({
  authenticated,
  role,
  initialLayout,
  onUnauthorized,
}: UseDashboardLayoutOptions) {
  const [layout, setLayout] = useState<PortletLayoutPreference>(() =>
    initialLayout
      ? normalizePortletLayout(initialLayout)
      : createDefaultPortletLayout()
  );
  const [syncStatus, setSyncStatus] = useState<LayoutSyncStatus>("idle");
  const [syncError, setSyncError] = useState<string | null>(null);

  const layoutRef = useRef<PortletLayoutPreference>(layout);
  const revisionRef = useRef<number>(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedRoleRef = useRef<UserProfileRole | null>(
    authenticated && initialLayout ? role : null
  );
  const onUnauthorizedRef = useRef(onUnauthorized);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  const clearTimers = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (savedBadgeTimerRef.current !== null) {
      clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = null;
    }
  }, []);

  const persistLayoutNow = useCallback(
    async (
      targetLayout: PortletLayoutPreference,
      targetRevision: number,
      targetRole: UserProfileRole
    ) => {
      if (!authenticated) return;

      setSyncStatus("saving");
      setSyncError(null);

      try {
        const res = await fetch("/api/layout", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          cache: "no-store",
          body: JSON.stringify({
            order: targetLayout.order,
            pinned: targetLayout.pinned,
            shrunk: targetLayout.shrunk,
          }),
        });

        if (res.status === 401) {
          onUnauthorizedRef.current?.();
          return;
        }

        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(payload.error || `HTTP ${res.status}`);
        }

        const payload = (await res.json()) as {
          role?: UserProfileRole;
          layout?: PortletLayoutPreference;
        };

        // Ignore stale responses if newer edits happened while request was in flight
        if (revisionRef.current !== targetRevision) return;

        if (payload.layout) {
          const normalized = normalizePortletLayout(payload.layout);
          layoutRef.current = normalized;
          setLayout(normalized);
          writeRoleCache(payload.role ?? targetRole, normalized);
        }

        setSyncStatus("saved");
        setSyncError(null);
        if (savedBadgeTimerRef.current !== null) {
          clearTimeout(savedBadgeTimerRef.current);
        }
        savedBadgeTimerRef.current = setTimeout(() => {
          setSyncStatus((prev) => (prev === "saved" ? "idle" : prev));
        }, 2500);
      } catch (err) {
        if (revisionRef.current !== targetRevision) return;
        setSyncStatus("error");
        setSyncError(
          err instanceof Error ? err.message : "Failed to save layout"
        );
      }
    },
    [authenticated]
  );

  const schedulePersist = useCallback(
    (nextLayout: PortletLayoutPreference, immediate = false) => {
      const normalized = normalizePortletLayout(nextLayout, nextLayout.updatedAt);
      layoutRef.current = normalized;
      setLayout(normalized);

      if (!authenticated) return;

      writeRoleCache(role, normalized);
      revisionRef.current += 1;
      const rev = revisionRef.current;

      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      if (immediate) {
        void persistLayoutNow(normalized, rev, role);
        return;
      }

      setSyncStatus("saving");
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void persistLayoutNow(normalized, rev, role);
      }, SAVE_DEBOUNCE_MS);
    },
    [authenticated, persistLayoutNow, role]
  );

  // Sync from server on login or role switch, and perform one-time legacy localStorage migration
  useEffect(() => {
    if (!authenticated) {
      loadedRoleRef.current = null;
      clearTimers();
      return;
    }

    let active = true;

    const syncProfileLayout = async () => {
      const alreadyLoadedForRole = loadedRoleRef.current === role;

      let activeLayout = layoutRef.current;

      if (!alreadyLoadedForRole) {
        try {
          const res = await fetch("/api/layout", {
            cache: "no-store",
            credentials: "same-origin",
          });
          if (!active) return;

          if (res.status === 401) {
            onUnauthorizedRef.current?.();
            return;
          }

          if (res.ok) {
            const payload = (await res.json()) as {
              layout?: PortletLayoutPreference;
            };
            if (!active) return;
            if (payload.layout) {
              activeLayout = normalizePortletLayout(payload.layout);
              revisionRef.current += 1;
              layoutRef.current = activeLayout;
              setLayout(activeLayout);
              writeRoleCache(role, activeLayout);
              setSyncStatus("idle");
              setSyncError(null);
            }
          }
        } catch {
          // Keep current state if server fetch temporarily fails
        }
        if (!active) return;
        loadedRoleRef.current = role;
      }

      // One-time migration from legacy browser-only pin/shrink keys if server profile is untouched
      if (activeLayout.updatedAt === null && isDefaultPortletLayout(activeLayout)) {
        const legacyPinned = readLegacyIds(LEGACY_PINNED_KEY);
        const legacyShrunk = readLegacyIds(LEGACY_SHRUNK_KEY);
        if (legacyPinned.length > 0 || legacyShrunk.length > 0) {
          const migrated = normalizePortletLayout({
            version: 1,
            order: activeLayout.order,
            pinned: legacyPinned,
            shrunk: legacyShrunk,
            updatedAt: new Date().toISOString(),
          });
          if (!active) return;
          clearLegacyStorageKeys();
          revisionRef.current += 1;
          const rev = revisionRef.current;
          layoutRef.current = migrated;
          setLayout(migrated);
          writeRoleCache(role, migrated);
          await persistLayoutNow(migrated, rev, role);
        }
      }
    };

    void syncProfileLayout();

    return () => {
      active = false;
    };
  }, [authenticated, clearTimers, persistLayoutNow, role]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, [clearTimers]);

  const moveItem = useCallback(
    (id: PortletId, direction: "up" | "down" | "top" | "bottom") => {
      const current = layoutRef.current;
      const nextOrder = movePortlet(current.order, id, direction);
      const next = normalizePortletLayout(
        { ...current, order: nextOrder },
        current.updatedAt
      );
      if (arePortletLayoutsEqual(current, next)) return;
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const moveItemInSubset = useCallback(
    (
      subsetIds: readonly PortletId[],
      id: PortletId,
      direction: "up" | "down"
    ) => {
      const current = layoutRef.current;
      const nextOrder = movePortletWithinSubset(
        current.order,
        subsetIds,
        id,
        direction
      );
      const next = normalizePortletLayout(
        { ...current, order: nextOrder },
        current.updatedAt
      );
      if (arePortletLayoutsEqual(current, next)) return;
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const reorderItems = useCallback(
    (fromId: PortletId, toId: PortletId) => {
      const current = layoutRef.current;
      const nextOrder = reorderPortlet(current.order, fromId, toId);
      const next = normalizePortletLayout(
        { ...current, order: nextOrder },
        current.updatedAt
      );
      if (arePortletLayoutsEqual(current, next)) return;
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const togglePin = useCallback(
    (id: PortletId) => {
      const current = layoutRef.current;
      const exists = current.pinned.includes(id);
      const nextPinned = exists
        ? current.pinned.filter((item) => item !== id)
        : [...current.pinned, id];
      const next = normalizePortletLayout(
        { ...current, pinned: nextPinned },
        current.updatedAt
      );
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const toggleShrink = useCallback(
    (id: PortletId) => {
      const current = layoutRef.current;
      const exists = current.shrunk.includes(id);
      const nextShrunk = exists
        ? current.shrunk.filter((item) => item !== id)
        : [...current.shrunk, id];
      const next = normalizePortletLayout(
        { ...current, shrunk: nextShrunk },
        current.updatedAt
      );
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const setPinnedList = useCallback(
    (pinned: PortletId[]) => {
      const current = layoutRef.current;
      const next = normalizePortletLayout(
        { ...current, pinned },
        current.updatedAt
      );
      if (arePortletLayoutsEqual(current, next)) return;
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const setShrunkList = useCallback(
    (shrunk: PortletId[]) => {
      const current = layoutRef.current;
      const next = normalizePortletLayout(
        { ...current, shrunk },
        current.updatedAt
      );
      if (arePortletLayoutsEqual(current, next)) return;
      schedulePersist(next);
    },
    [schedulePersist]
  );

  const resetLayout = useCallback(async () => {
    clearTimers();
    const defaultLayout = createDefaultPortletLayout();
    layoutRef.current = defaultLayout;
    setLayout(defaultLayout);

    if (!authenticated) return;

    writeRoleCache(role, defaultLayout);
    revisionRef.current += 1;
    const rev = revisionRef.current;
    setSyncStatus("saving");
    setSyncError(null);

    try {
      const res = await fetch("/api/layout", {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(payload.error || `HTTP ${res.status}`);
      }
      if (revisionRef.current !== rev) return;
      setSyncStatus("saved");
      savedBadgeTimerRef.current = setTimeout(() => {
        setSyncStatus((prev) => (prev === "saved" ? "idle" : prev));
      }, 2500);
    } catch (err) {
      if (revisionRef.current !== rev) return;
      setSyncStatus("error");
      setSyncError(
        err instanceof Error ? err.message : "Failed to reset layout"
      );
    }
  }, [authenticated, clearTimers, role]);

  const flushSync = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
      void persistLayoutNow(layoutRef.current, revisionRef.current, role);
    }
  }, [persistLayoutNow, role]);

  const retrySync = useCallback(() => {
    if (!authenticated) return;
    revisionRef.current += 1;
    void persistLayoutNow(layoutRef.current, revisionRef.current, role);
  }, [authenticated, persistLayoutNow, role]);

  const cancelPendingSync = useCallback(() => {
    clearTimers();
    loadedRoleRef.current = null;
    setSyncStatus("idle");
    setSyncError(null);
  }, [clearTimers]);

  return {
    layout,
    isDefault: isDefaultPortletLayout(layout),
    syncStatus,
    syncError,
    moveItem,
    moveItemInSubset,
    reorderItems,
    togglePin,
    toggleShrink,
    setPinnedList,
    setShrunkList,
    resetLayout,
    flushSync,
    retrySync,
    cancelPendingSync,
  };
}
