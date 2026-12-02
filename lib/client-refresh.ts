export const CACHE_BUST_REFRESH_PARAM = "_refresh";
export const CACHE_BUST_VERSION_PARAM = "_v";

export interface AppVersionComparison {
  hasUpdate: boolean;
  reason: "version" | "commit" | null;
  clientVersion: string;
  serverVersion: string;
  serverCommitHash: string | null;
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

/**
 * Compares the currently loaded client build against the live server metadata
 * returned by `/api/changelog` (fetched with `cache: "no-store"`).
 */
export function compareAppVersions(params: {
  clientVersion: string;
  serverVersion: string;
  initialCommitHash?: string | null;
  serverCommitHash?: string | null;
}): AppVersionComparison {
  const clientVersion = normalizeVersion(params.clientVersion);
  const serverVersion = normalizeVersion(params.serverVersion);
  const serverCommitHash = params.serverCommitHash ?? null;
  const initialCommitHash = params.initialCommitHash ?? null;

  if (serverVersion && clientVersion && serverVersion !== clientVersion) {
    return {
      hasUpdate: true,
      reason: "version",
      clientVersion,
      serverVersion,
      serverCommitHash,
    };
  }

  if (
    initialCommitHash &&
    serverCommitHash &&
    serverCommitHash !== initialCommitHash
  ) {
    return {
      hasUpdate: true,
      reason: "commit",
      clientVersion,
      serverVersion,
      serverCommitHash,
    };
  }

  return {
    hasUpdate: false,
    reason: null,
    clientVersion,
    serverVersion,
    serverCommitHash,
  };
}

/**
 * Clears browser Cache Storage entries, updates/unregisters any Service Workers,
 * force-revalidates the root document in HTTP cache, and performs a cache-busting
 * hard navigation so the browser loads the newly published build assets.
 */
export async function refreshAppWithCacheBust(
  targetVersion?: string | null
): Promise<void> {
  if (typeof window === "undefined") return;

  // 1. Clear Cache Storage API entries (if supported)
  if ("caches" in window) {
    try {
      const cacheNames = await window.caches.keys();
      await Promise.all(cacheNames.map((name) => window.caches.delete(name)));
    } catch {
      // Ignore restricted storage contexts
    }
  }

  // 2. Update & unregister any active Service Workers so stale assets aren't served
  if ("serviceWorker" in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map(async (registration) => {
          try {
            await registration.update();
          } catch {
            // Ignore SW update errors
          }
          try {
            await registration.unregister();
          } catch {
            // Ignore SW unregister errors
          }
        })
      );
    } catch {
      // Ignore Service Worker API errors
    }
  }

  // 3. Build cache-busting URL
  const targetUrl = new URL(window.location.href);
  const normalizedTarget = targetVersion
    ? normalizeVersion(targetVersion)
    : "";
  if (normalizedTarget) {
    targetUrl.searchParams.set(CACHE_BUST_VERSION_PARAM, normalizedTarget);
  }
  targetUrl.searchParams.set(CACHE_BUST_REFRESH_PARAM, String(Date.now()));

  // 4. Force HTTP cache revalidation of the current document path
  try {
    await fetch(targetUrl.pathname || "/", {
      cache: "reload",
      credentials: "same-origin",
      headers: {
        "Cache-Control": "no-cache, no-store, must-revalidate",
        Pragma: "no-cache",
      },
    });
  } catch {
    // Proceed with hard navigation even if pre-fetch fails
  }

  // 5. Hard navigation replacing current history entry
  window.location.replace(targetUrl.toString());
}

/**
 * Removes temporary cache-busting query parameters (`_refresh`, `_v`) from the
 * address bar after a cache-clearing reload without triggering a navigation.
 */
export function cleanupCacheBustParams(): void {
  if (typeof window === "undefined") return;
  try {
    const currentUrl = new URL(window.location.href);
    const hasRefresh = currentUrl.searchParams.has(CACHE_BUST_REFRESH_PARAM);
    const hasVersion = currentUrl.searchParams.has(CACHE_BUST_VERSION_PARAM);
    if (!hasRefresh && !hasVersion) return;

    currentUrl.searchParams.delete(CACHE_BUST_REFRESH_PARAM);
    currentUrl.searchParams.delete(CACHE_BUST_VERSION_PARAM);

    const nextPath = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
    window.history.replaceState(window.history.state, "", nextPath);
  } catch {
    // Ignore history API errors
  }
}
