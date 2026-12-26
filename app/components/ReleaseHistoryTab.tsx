"use client";

import {
  useEffect,
  useMemo,
  useState,
  useCallback,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ChangelogEdition,
  ChangelogEditionData,
  ChangelogPayload,
  ChangelogRelease,
} from "@/lib/changelog";
import { APP_VERSION } from "@/lib/version";
import {
  compareAppVersions,
  refreshAppWithCacheBust,
} from "@/lib/client-refresh";

const EDITION_STORAGE_KEY = "rpi-stat-changelog-edition";
const editionListeners = new Set<() => void>();

function subscribeEditionPreference(callback: () => void): () => void {
  editionListeners.add(callback);
  const onStorage = (event: StorageEvent) => {
    if (event.key === EDITION_STORAGE_KEY) {
      callback();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    editionListeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

function getEditionPreferenceSnapshot(): ChangelogEdition {
  try {
    const stored = window.localStorage.getItem(EDITION_STORAGE_KEY);
    if (stored === "technical" || stored === "functional") {
      return stored;
    }
  } catch {
    // Ignore storage access errors
  }
  return "functional";
}

function getEditionServerSnapshot(): ChangelogEdition {
  return "functional";
}

function saveEditionPreference(next: ChangelogEdition): void {
  try {
    window.localStorage.setItem(EDITION_STORAGE_KEY, next);
  } catch {
    // Ignore storage quota/privacy errors
  }
  for (const listener of editionListeners) {
    listener();
  }
}

interface ReleaseHistoryTabProps {
  onUnauthorized?: () => void;
  loadedVersion?: string;
}

function getCategoryBadgeClasses(category: string): string {
  const key = category.toLowerCase();
  if (key.includes("add") || key.includes("eklen")) {
    return "bg-emerald-500/15 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  }
  if (key.includes("fix") || key.includes("düzelt")) {
    return "bg-amber-500/15 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35";
  }
  if (key.includes("secur") || key.includes("güven")) {
    return "bg-rose-500/15 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30";
  }
  if (key.includes("chang") || key.includes("improv") || key.includes("değiş")) {
    return "bg-sky-500/15 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30";
  }
  if (key.includes("remov") || key.includes("deprec")) {
    return "bg-zinc-500/15 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border-zinc-400/30 dark:border-zinc-700";
  }
  return "bg-indigo-500/15 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30";
}

function renderCodeSpans(text: string, keyPrefix: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex = /`([^`]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    parts.push(
      <code
        key={`${keyPrefix}-c-${idx++}`}
        className="px-1.5 py-0.5 mx-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700/70 font-mono text-[11px] font-medium break-all"
      >
        {match[1]}
      </code>
    );
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

/**
 * Safely renders inline **bold** (including nested `code`) and `code` spans without dangerouslySetInnerHTML.
 */
function renderInlineFormatting(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const regex = /\*\*([^*]+)\*\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(...renderCodeSpans(text.slice(lastIndex, match.index), `t-${keyIdx++}`));
    }
    tokens.push(
      <strong
        key={`b-${keyIdx++}`}
        className="font-semibold text-zinc-900 dark:text-white"
      >
        {renderCodeSpans(match[1], `bc-${keyIdx}`)}
      </strong>
    );
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(...renderCodeSpans(text.slice(lastIndex), `e-${keyIdx++}`));
  }

  return tokens;
}

export function ReleaseHistoryTab({
  onUnauthorized,
  loadedVersion = APP_VERSION,
}: ReleaseHistoryTabProps) {
  const [payload, setPayload] = useState<ChangelogPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const selectedEdition = useSyncExternalStore(
    subscribeEditionPreference,
    getEditionPreferenceSnapshot,
    getEditionServerSnapshot
  );
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [showRawMarkdown, setShowRawMarkdown] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [initialCommitHash, setInitialCommitHash] = useState<string | null>(
    null
  );
  const [updateStatus, setUpdateStatus] = useState<
    "idle" | "checking" | "up-to-date" | "updating" | "error"
  >("idle");
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);

  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const handleRetry = useCallback(() => {
    setLoading(true);
    setError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(`/api/changelog?_t=${Date.now()}`, {
          cache: "no-store",
          credentials: "same-origin",
          headers: {
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
          },
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized?.();
          return;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data: ChangelogPayload = await res.json();
        if (!active) return;
        setPayload(data);
        setInitialCommitHash((prev) => prev ?? data.commitHash);
        setLastCheckedAt(
          new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })
        );
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Failed to load release history"
        );
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [onUnauthorized, reloadNonce]);

  const versionComparison = useMemo(() => {
    if (!payload) return null;
    return compareAppVersions({
      clientVersion: loadedVersion,
      serverVersion: payload.activeVersion,
      initialCommitHash,
      serverCommitHash: payload.commitHash,
    });
  }, [payload, loadedVersion, initialCommitHash]);

  const handleApplyUpdate = useCallback(
    async (targetVersion?: string | null) => {
      setUpdateStatus("updating");
      setUpdateError(null);
      await refreshAppWithCacheBust(targetVersion);
    },
    []
  );

  const handleCheckForUpdates = useCallback(async () => {
    if (updateStatus === "checking" || updateStatus === "updating") return;
    setUpdateStatus("checking");
    setUpdateError(null);

    try {
      const res = await fetch(`/api/changelog?_t=${Date.now()}`, {
        cache: "no-store",
        credentials: "same-origin",
        headers: {
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
        },
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data: ChangelogPayload = await res.json();
      setPayload(data);
      setLastCheckedAt(
        new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      );

      const comparison = compareAppVersions({
        clientVersion: loadedVersion,
        serverVersion: data.activeVersion,
        initialCommitHash,
        serverCommitHash: data.commitHash,
      });

      if (comparison.hasUpdate) {
        setUpdateStatus("updating");
        await refreshAppWithCacheBust(data.activeVersion);
        return;
      }

      setUpdateStatus("up-to-date");
      setTimeout(() => {
        setUpdateStatus((current) =>
          current === "up-to-date" ? "idle" : current
        );
      }, 3000);
    } catch (err) {
      setUpdateStatus("error");
      setUpdateError(
        err instanceof Error ? err.message : "Failed to check for updates"
      );
    }
  }, [initialCommitHash, loadedVersion, onUnauthorized, updateStatus]);

  const activeEditionData = useMemo<ChangelogEditionData | null>(() => {
    if (!payload) return null;
    const editions = payload.editions;
    if (editions) {
      const requested = editions[selectedEdition];
      if (requested?.available) {
        return requested;
      }
      const fallback = editions[payload.defaultEdition] ?? editions.technical;
      if (fallback) {
        return fallback;
      }
    }
    return {
      edition: "technical",
      filename: "CHANGELOG.md",
      available: true,
      rawMarkdown: payload.rawMarkdown,
      releases: payload.releases,
      categories: payload.categories,
      totalReleases: payload.totalReleases,
      totalChanges: payload.totalChanges,
    };
  }, [payload, selectedEdition]);

  const effectiveCategory = useMemo(() => {
    if (!activeEditionData || selectedCategory === "all") {
      return "all";
    }
    const exists = activeEditionData.categories.some(
      (cat) => cat.toLowerCase() === selectedCategory.toLowerCase()
    );
    return exists ? selectedCategory : "all";
  }, [activeEditionData, selectedCategory]);

  const filteredReleases = useMemo<ChangelogRelease[]>(() => {
    if (!activeEditionData) return [];
    const q = searchQuery.trim().toLowerCase();

    return activeEditionData.releases
      .map((release) => {
        const versionOrDateMatch =
          q.length > 0 &&
          (`v${release.version}`.toLowerCase().includes(q) ||
            release.version.toLowerCase().includes(q) ||
            (release.date ?? "").toLowerCase().includes(q));

        const categories = release.categories
          .filter(
            (cat) =>
              effectiveCategory === "all" ||
              cat.name.toLowerCase() === effectiveCategory.toLowerCase()
          )
          .map((cat) => {
            if (!q || versionOrDateMatch) return cat;
            const categoryMatches = cat.name.toLowerCase().includes(q);
            if (categoryMatches) return cat;
            const items = cat.items.filter(
              (item) =>
                item.text.toLowerCase().includes(q) ||
                item.subItems.some((sub) => sub.toLowerCase().includes(q))
            );
            return { ...cat, items };
          })
          .filter((cat) => cat.items.length > 0);

        const totalChanges = categories.reduce(
          (sum, cat) => sum + cat.items.length,
          0
        );

        return {
          ...release,
          categories,
          totalChanges,
        };
      })
      .filter((release) => release.categories.length > 0);
  }, [activeEditionData, searchQuery, effectiveCategory]);

  const filteredChangesCount = useMemo(
    () => filteredReleases.reduce((sum, rel) => sum + rel.totalChanges, 0),
    [filteredReleases]
  );

  const handleSelectEdition = useCallback((edition: ChangelogEdition) => {
    saveEditionPreference(edition);
    setCopied(false);
  }, []);

  const handleCopyMarkdown = async () => {
    if (!activeEditionData?.rawMarkdown) return;
    try {
      await navigator.clipboard.writeText(activeEditionData.rawMarkdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback for non-HTTPS contexts
      const textarea = document.createElement("textarea");
      textarea.value = activeEditionData.rawMarkdown;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleDownloadMarkdown = () => {
    if (!payload || !activeEditionData?.rawMarkdown) return;
    const blob = new Blob([activeEditionData.rawMarkdown], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `rpi_stat-v${payload.activeVersion}-${activeEditionData.filename}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const isFiltered =
    searchQuery.trim().length > 0 || effectiveCategory !== "all";

  if (loading && !payload) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className="h-44 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800" />
        <div className="h-56 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800" />
      </div>
    );
  }

  if (error && !payload) {
    return (
      <div className="rounded-2xl p-5 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-400 text-sm flex items-center justify-between gap-4">
        <span>Failed to load release history: {error}</span>
        <button
          type="button"
          onClick={handleRetry}
          className="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-xs font-semibold cursor-pointer shrink-0"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!payload || !activeEditionData) return null;

  const activeEdition = activeEditionData.edition;
  const functionalAvailable = payload.editions?.functional?.available ?? false;
  const technicalAvailable = payload.editions?.technical?.available ?? true;

  return (
    <div className="space-y-4">
      {/* New Version Available Banner (shown when live server differs from loaded client build) */}
      {versionComparison?.hasUpdate && (
        <div
          role="status"
          className="rounded-2xl bg-emerald-500/10 dark:bg-emerald-500/15 border border-emerald-500/35 p-4 sm:p-5 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
              <p className="text-sm font-bold text-emerald-900 dark:text-emerald-200">
                {versionComparison.reason === "version" ? (
                  <>
                    New version available:{" "}
                    <span className="font-mono">
                      v{versionComparison.serverVersion}
                    </span>
                  </>
                ) : (
                  <>
                    New build available{" "}
                    {versionComparison.serverCommitHash && (
                      <span className="font-mono">
                        ({versionComparison.serverCommitHash})
                      </span>
                    )}
                  </>
                )}
              </p>
            </div>
            <p className="text-xs text-emerald-800/90 dark:text-emerald-300/90">
              Currently loaded:{" "}
              <span className="font-mono font-semibold">
                v{versionComparison.clientVersion}
              </span>
              . Refresh to clear cached assets and load the latest release.
            </p>
          </div>

          <button
            type="button"
            disabled={updateStatus === "updating"}
            onClick={() => void handleApplyUpdate(payload.activeVersion)}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs transition-all cursor-pointer active:scale-95 disabled:opacity-60 shrink-0"
          >
            <svg
              className={`w-3.5 h-3.5 shrink-0 ${
                updateStatus === "updating" ? "animate-spin" : ""
              }`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
              <path d="M16 16h5v5" />
            </svg>
            <span>
              {updateStatus === "updating"
                ? "Refreshing cache..."
                : "Update & Refresh"}
            </span>
          </button>
        </div>
      )}

      {/* Top Search, Filter, Actions & Active Version Card */}
      <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-3.5">
        {/* Edition Switcher: Functional vs Technical Changelog */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-3 border-b border-slate-200/80 dark:border-zinc-800">
          <div
            role="group"
            aria-label="Changelog edition"
            className="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-zinc-950 border border-slate-200/90 dark:border-zinc-800 w-full sm:w-auto"
          >
            <button
              type="button"
              disabled={!functionalAvailable}
              aria-pressed={activeEdition === "functional"}
              onClick={() => handleSelectEdition("functional")}
              className={`flex-1 sm:flex-initial px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer active:scale-95 disabled:opacity-40 ${
                activeEdition === "functional"
                  ? "bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs border border-indigo-500/25 dark:border-indigo-400/25"
                  : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 border border-transparent"
              }`}
            >
              Functional
            </button>
            <button
              type="button"
              disabled={!technicalAvailable}
              aria-pressed={activeEdition === "technical"}
              onClick={() => handleSelectEdition("technical")}
              className={`flex-1 sm:flex-initial px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer active:scale-95 disabled:opacity-40 ${
                activeEdition === "technical"
                  ? "bg-white dark:bg-zinc-800 text-indigo-700 dark:text-indigo-300 shadow-xs border border-indigo-500/25 dark:border-indigo-400/25"
                  : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 border border-transparent"
              }`}
            >
              Technical
            </button>
          </div>

          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {activeEdition === "functional"
              ? "Plain-language user features, workflows, and fixes"
              : "Engineering notes, modules, API endpoints, and scripts"}
          </p>
        </div>

        <div className="flex flex-col sm:flex-row gap-2.5">
          {/* Search Input */}
          <div className="relative flex-1">
            <svg
              className="w-4 h-4 text-zinc-400 dark:text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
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
            </svg>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search version, date, or change..."
              aria-label="Search version, date, or change"
              className="w-full pl-9 pr-8 py-2 rounded-xl text-sm bg-slate-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 dark:placeholder:text-zinc-500 border border-slate-200/90 dark:border-zinc-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500/60 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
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
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>

          {/* Category Dropdown */}
          <select
            value={effectiveCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            aria-label="Filter by category"
            className="sm:w-48 px-3 py-2 rounded-xl text-sm font-medium bg-slate-50 dark:bg-zinc-950 text-zinc-800 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 cursor-pointer"
          >
            <option value="all">All categories</option>
            {activeEditionData.categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
        </div>

        {/* Action Buttons Row: Raw Markdown, Copy, Download (.md) */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowRawMarkdown((prev) => !prev)}
            aria-pressed={showRawMarkdown}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all cursor-pointer ${
              showRawMarkdown
                ? "bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border-indigo-500/40 shadow-2xs"
                : "bg-slate-50 dark:bg-zinc-950/70 text-zinc-700 dark:text-zinc-300 border-slate-200/90 dark:border-zinc-800 hover:bg-slate-100 dark:hover:bg-zinc-800"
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
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
            <span>Raw Markdown</span>
          </button>

          <button
            type="button"
            onClick={() => void handleCopyMarkdown()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-50 dark:bg-zinc-950/70 text-zinc-700 dark:text-zinc-300 border border-slate-200/90 dark:border-zinc-800 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-all cursor-pointer"
          >
            {copied ? (
              <>
                <svg
                  className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                <span className="text-emerald-700 dark:text-emerald-400">
                  Copied
                </span>
              </>
            ) : (
              <>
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
                  <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                  <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                </svg>
                <span>Copy</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleDownloadMarkdown}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-50 dark:bg-zinc-950/70 text-zinc-700 dark:text-zinc-300 border border-slate-200/90 dark:border-zinc-800 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-all cursor-pointer"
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
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" x2="12" y1="15" y2="3" />
            </svg>
            <span>Download (.md)</span>
          </button>

          <button
            type="button"
            disabled={updateStatus === "checking" || updateStatus === "updating"}
            onClick={() => void handleCheckForUpdates()}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all cursor-pointer active:scale-95 disabled:opacity-60 ${
              versionComparison?.hasUpdate
                ? "bg-emerald-500/15 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/25"
                : updateStatus === "up-to-date"
                  ? "bg-emerald-500/10 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                  : "bg-slate-50 dark:bg-zinc-950/70 text-zinc-700 dark:text-zinc-300 border-slate-200/90 dark:border-zinc-800 hover:bg-slate-100 dark:hover:bg-zinc-800"
            }`}
          >
            {updateStatus === "up-to-date" ? (
              <>
                <svg
                  className="w-3.5 h-3.5 text-emerald-500 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                <span>Up to date</span>
              </>
            ) : (
              <>
                <svg
                  className={`w-3.5 h-3.5 shrink-0 ${
                    updateStatus === "checking" || updateStatus === "updating"
                      ? "animate-spin"
                      : ""
                  }`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                  <path d="M16 16h5v5" />
                </svg>
                <span>
                  {updateStatus === "updating"
                    ? "Refreshing cache..."
                    : updateStatus === "checking"
                      ? "Checking..."
                      : versionComparison?.hasUpdate
                        ? `Update to v${payload.activeVersion}`
                        : "Check for Updates"}
                </span>
              </>
            )}
          </button>
        </div>

        {updateError && (
          <div className="rounded-xl px-3 py-2 bg-rose-500/10 border border-rose-500/30 text-rose-700 dark:text-rose-400 text-xs flex items-center justify-between gap-2">
            <span>Update check failed: {updateError}</span>
            <button
              type="button"
              onClick={() => {
                setUpdateError(null);
                setUpdateStatus("idle");
              }}
              aria-label="Dismiss update error"
              className="text-rose-600 dark:text-rose-300 hover:underline font-semibold cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Active Version & Release Count Metadata */}
        <div className="pt-2.5 border-t border-slate-200/80 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs text-zinc-600 dark:text-zinc-400">
          <div className="flex items-center gap-2 flex-wrap">
            <span>Active version:</span>
            <span className="px-2 py-0.5 font-mono font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30">
              v{payload.activeVersion}
            </span>
            {payload.commitHash && (
              <span className="font-mono text-zinc-500 dark:text-zinc-400">
                ({payload.commitHash})
              </span>
            )}
          </div>
          <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
            {isFiltered ? (
              <>
                {filteredReleases.length}/{activeEditionData.totalReleases}{" "}
                releases &bull; {filteredChangesCount} changes
              </>
            ) : (
              <>
                {activeEditionData.totalReleases} releases &bull;{" "}
                {activeEditionData.totalChanges} changes
              </>
            )}
            {lastCheckedAt && <> &bull; Checked {lastCheckedAt}</>}
          </div>
        </div>
      </div>

      {/* Content Area: Raw Markdown OR Structured Release Cards */}
      {showRawMarkdown ? (
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-mono font-semibold text-zinc-600 dark:text-zinc-400">
              {activeEditionData.filename}
            </span>
            <span className="text-[11px] font-mono text-zinc-400 dark:text-zinc-500">
              {activeEditionData.rawMarkdown.split("\n").length} lines
            </span>
          </div>
          <pre className="p-3.5 rounded-xl bg-slate-50 dark:bg-zinc-950 border border-slate-200/80 dark:border-zinc-800 text-xs font-mono text-zinc-800 dark:text-zinc-200 overflow-x-auto whitespace-pre-wrap break-words leading-relaxed max-h-[65vh] overflow-y-auto">
            {activeEditionData.rawMarkdown}
          </pre>
        </div>
      ) : filteredReleases.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-8 text-center space-y-3">
          <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">
            No matching releases found
          </p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Try adjusting your search term or category filter.
          </p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery("");
              setSelectedCategory("all");
            }}
            className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer"
          >
            Reset Filters
          </button>
        </div>
      ) : (
        <div className="space-y-3.5">
          {filteredReleases.map((release) => {
            const isActiveRelease = release.version === payload.activeVersion;
            return (
              <article
                key={release.version}
                className={`rounded-2xl bg-white dark:bg-zinc-900/90 p-4 sm:p-5 shadow-xs space-y-4 transition-colors ${
                  isActiveRelease
                    ? "border border-indigo-500/45 dark:border-indigo-400/40 ring-1 ring-indigo-500/15"
                    : "border border-slate-200/90 dark:border-zinc-800"
                }`}
              >
                {/* Release Card Header */}
                <div className="space-y-1 pb-3 border-b border-slate-200/80 dark:border-zinc-800">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h3 className="text-base sm:text-lg font-bold font-mono tracking-tight text-zinc-900 dark:text-white">
                      v{release.version}
                    </h3>
                    {isActiveRelease && (
                      <span className="px-2.5 py-0.5 text-[11px] font-semibold rounded-full bg-indigo-500/15 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 border border-indigo-500/35">
                        Active release
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-mono text-zinc-500 dark:text-zinc-400">
                    {release.date ? `${release.date} • ` : ""}
                    {release.totalChanges}{" "}
                    {release.totalChanges === 1 ? "change" : "changes"}
                  </p>
                </div>

                {/* Release Categories & Bullet Items */}
                <div className="space-y-4">
                  {release.categories.map((category) => (
                    <div key={`${release.version}-${category.name}`} className="space-y-2.5">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-lg text-[11px] font-semibold border ${getCategoryBadgeClasses(
                          category.name
                        )}`}
                      >
                        {category.name}
                      </span>

                      <ul className="space-y-2 text-xs sm:text-[13px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                        {category.items.map((item, idx) => (
                          <li
                            key={`${release.version}-${category.name}-${idx}`}
                            className="space-y-1.5"
                          >
                            <div className="flex items-start gap-2">
                              <span
                                className="w-1.5 h-1.5 rounded-full bg-zinc-400 dark:bg-zinc-500 mt-2 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="min-w-0 break-words">
                                {renderInlineFormatting(item.text)}
                              </span>
                            </div>

                            {item.subItems.length > 0 && (
                              <ul className="pl-5 space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
                                {item.subItems.map((sub, subIdx) => (
                                  <li
                                    key={`${release.version}-${category.name}-${idx}-${subIdx}`}
                                    className="flex items-start gap-2"
                                  >
                                    <span
                                      className="w-1 h-1 rounded-full bg-zinc-300 dark:bg-zinc-600 mt-2 shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span className="min-w-0 break-words">
                                      {renderInlineFormatting(sub)}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
