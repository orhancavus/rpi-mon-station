"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { UserProfileRole } from "@/lib/auth";
import type {
  PortletId,
  PortletLayoutPreference,
} from "@/lib/portlet-layout-shared";
import type { LayoutSyncStatus } from "./useDashboardLayout";

export interface PortletOrganizerItemMeta {
  id: PortletId;
  title: string;
  shortTitle: string;
  mainMetric: string;
  subMetric: string;
  icon: ReactNode;
}

interface PortletOrderModalProps {
  open: boolean;
  onClose: () => void;
  layout: PortletLayoutPreference;
  isDefault: boolean;
  role: UserProfileRole;
  syncStatus: LayoutSyncStatus;
  syncError: string | null;
  itemsMeta: Record<PortletId, PortletOrganizerItemMeta>;
  onMove: (id: PortletId, direction: "up" | "down" | "top" | "bottom") => void;
  onReorder: (fromId: PortletId, toId: PortletId) => void;
  onTogglePin: (id: PortletId) => void;
  onToggleShrink: (id: PortletId) => void;
  onReset: () => void;
  onRetrySync: () => void;
}

export function PortletOrderModal({
  open,
  onClose,
  layout,
  isDefault,
  role,
  syncStatus,
  syncError,
  itemsMeta,
  onMove,
  onReorder,
  onTogglePin,
  onToggleShrink,
  onReset,
  onRetrySync,
}: PortletOrderModalProps) {
  const [draggingId, setDraggingId] = useState<PortletId | null>(null);
  const [dropTargetId, setDropTargetId] = useState<PortletId | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const draggingIdRef = useRef<PortletId | null>(null);
  const dropTargetIdRef = useRef<PortletId | null>(null);

  useEffect(() => {
    draggingIdRef.current = draggingId;
  }, [draggingId]);

  useEffect(() => {
    dropTargetIdRef.current = dropTargetId;
  }, [dropTargetId]);

  // Close on Escape (or cancel drag first if dragging)
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (draggingIdRef.current) {
          setDraggingId(null);
          setDropTargetId(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open]);

  // Pointer-based drag-and-drop (works seamlessly on both desktop mouse and mobile touch)
  useEffect(() => {
    if (!draggingId) return;

    const handlePointerMove = (event: PointerEvent) => {
      const container = listRef.current;
      if (!container) return;

      const rows = Array.from(
        container.querySelectorAll<HTMLElement>("[data-portlet-row-id]")
      );
      if (rows.length === 0) return;

      let closestId: PortletId | null = null;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        if (event.clientY < midY) {
          closestId = row.dataset.portletRowId as PortletId;
          break;
        }
      }
      if (!closestId) {
        const lastRow = rows[rows.length - 1];
        closestId = (lastRow?.dataset.portletRowId as PortletId) ?? null;
      }

      if (closestId && closestId !== dropTargetIdRef.current) {
        dropTargetIdRef.current = closestId;
        setDropTargetId(closestId);
      }

      // Gentle edge auto-scroll inside the modal list while dragging near top/bottom
      const containerRect = container.getBoundingClientRect();
      const edgeThreshold = 42;
      if (event.clientY < containerRect.top + edgeThreshold) {
        container.scrollTop -= 12;
      } else if (event.clientY > containerRect.bottom - edgeThreshold) {
        container.scrollTop += 12;
      }
    };

    const finishDrag = () => {
      const fromId = draggingIdRef.current;
      const toId = dropTargetIdRef.current;
      setDraggingId(null);
      setDropTargetId(null);
      draggingIdRef.current = null;
      dropTargetIdRef.current = null;
      if (fromId && toId && fromId !== toId) {
        onReorder(fromId, toId);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
    };
  }, [draggingId, onReorder]);

  if (!open) return null;

  const pinnedSet = new Set(layout.pinned);
  const shrunkSet = new Set(layout.shrunk);
  const roleLabel = role === "admin" ? "Admin Profile" : "Normal (RO) Profile";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-zinc-950/60 backdrop-blur-xs sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="portlet-organizer-title"
    >
      <div className="w-full sm:max-w-xl max-h-[88dvh] sm:max-h-[85vh] flex flex-col rounded-t-2xl sm:rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200/90 dark:border-zinc-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200/90 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0 bg-slate-50/80 dark:bg-zinc-950/50">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <svg
                className="w-4 h-4 text-rose-500 shrink-0"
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
              <h2
                id="portlet-organizer-title"
                className="text-base font-bold text-zinc-900 dark:text-zinc-100 truncate"
              >
                Arrange Telemetry Portlets
              </h2>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Drag handle or use arrows to reorder top-to-bottom. Saved across
              sessions for{" "}
              <span className="font-semibold text-zinc-700 dark:text-zinc-200">
                {roleLabel}
              </span>
              .
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close layout organizer"
            title="Close"
            className="p-1.5 rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer shrink-0"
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
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Scrollable Vertical Portlet List */}
        <div
          ref={listRef}
          className="flex-1 overflow-y-auto px-3 sm:px-4 py-3 space-y-1.5 select-none"
        >
          {layout.order.map((id, index) => {
            const meta = itemsMeta[id];
            const isPinned = pinnedSet.has(id);
            const isShrunk = shrunkSet.has(id);
            const isDragging = draggingId === id;
            const isDropTarget =
              draggingId !== null && dropTargetId === id && draggingId !== id;
            const isFirst = index === 0;
            const isLast = index === layout.order.length - 1;

            return (
              <div
                key={id}
                data-portlet-row-id={id}
                className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl border transition-all ${
                  isDragging
                    ? "bg-rose-500/10 dark:bg-rose-500/15 border-rose-500/60 shadow-sm opacity-85 scale-[0.99]"
                    : isDropTarget
                      ? "bg-indigo-500/10 dark:bg-indigo-500/15 border-indigo-500 ring-2 ring-indigo-500/35"
                      : "bg-slate-50/90 dark:bg-zinc-950/60 border-slate-200/90 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700"
                }`}
              >
                {/* Left: Drag Handle + Index + Icon + Title/Metric */}
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <button
                    type="button"
                    onPointerDown={(e) => {
                      e.preventDefault();
                      setDraggingId(id);
                      setDropTargetId(id);
                    }}
                    aria-label={`Drag to reorder ${meta.title}`}
                    title="Drag to reorder"
                    className="p-1.5 -ml-0.5 rounded-lg text-zinc-400 dark:text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-slate-200/70 dark:hover:bg-zinc-800 cursor-grab active:cursor-grabbing touch-none shrink-0"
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
                      <circle cx="9" cy="6" r="1" />
                      <circle cx="9" cy="12" r="1" />
                      <circle cx="9" cy="18" r="1" />
                      <circle cx="15" cy="6" r="1" />
                      <circle cx="15" cy="12" r="1" />
                      <circle cx="15" cy="18" r="1" />
                    </svg>
                  </button>

                  <span className="w-6 text-center text-[11px] font-mono font-bold text-zinc-400 dark:text-zinc-500 shrink-0">
                    #{index + 1}
                  </span>

                  <div className="p-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 shrink-0">
                    {meta.icon}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs sm:text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                        {meta.title}
                      </span>
                      {isPinned && (
                        <span className="px-1.5 py-0.25 text-[10px] font-semibold rounded-full bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/30 shrink-0">
                          Pinned
                        </span>
                      )}
                      {isShrunk && (
                        <span className="px-1.5 py-0.25 text-[10px] font-semibold rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30 shrink-0">
                          Shrunk
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] font-mono text-zinc-500 dark:text-zinc-400 block truncate">
                      {meta.mainMetric}
                    </span>
                  </div>
                </div>

                {/* Right: Move Top / Up / Down + Pin / Shrink */}
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={isFirst}
                    onClick={() => onMove(id, "top")}
                    aria-label={`Move ${meta.title} to top`}
                    title="Move to top"
                    className="p-1.5 rounded-lg border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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
                    disabled={isFirst}
                    onClick={() => onMove(id, "up")}
                    aria-label={`Move ${meta.title} up`}
                    title="Move up"
                    className="p-1.5 rounded-lg border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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
                    disabled={isLast}
                    onClick={() => onMove(id, "down")}
                    aria-label={`Move ${meta.title} down`}
                    title="Move down"
                    className="p-1.5 rounded-lg border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed active:scale-95 transition-all cursor-pointer"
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

                  <span className="w-px h-4 bg-slate-200 dark:bg-zinc-800 mx-0.5 hidden sm:inline-block" />

                  <button
                    type="button"
                    onClick={() => onTogglePin(id)}
                    aria-pressed={isPinned}
                    aria-label={
                      isPinned
                        ? `Unpin ${meta.title}`
                        : `Pin ${meta.title} to dashboard top`
                    }
                    title={isPinned ? "Unpin" : "Pin to top section"}
                    className={`hidden sm:inline-flex p-1.5 rounded-lg border active:scale-95 transition-all cursor-pointer ${
                      isPinned
                        ? "bg-rose-600 text-white border-rose-600"
                        : "bg-white dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 border-slate-200/90 dark:border-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100"
                    }`}
                  >
                    <svg
                      className={`w-3.5 h-3.5 ${
                        isPinned ? "fill-current" : "rotate-45"
                      }`}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M12 17v5" />
                      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    </svg>
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleShrink(id)}
                    aria-pressed={isShrunk}
                    aria-label={
                      isShrunk
                        ? `Expand ${meta.title}`
                        : `Shrink ${meta.title}`
                    }
                    title={isShrunk ? "Expand" : "Shrink"}
                    className={`hidden sm:inline-flex p-1.5 rounded-lg border active:scale-95 transition-all cursor-pointer ${
                      isShrunk
                        ? "bg-sky-600 text-white border-sky-600"
                        : "bg-white dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 border-slate-200/90 dark:border-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100"
                    }`}
                  >
                    {isShrunk ? (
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
                        <polyline points="15 3 21 3 21 9" />
                        <polyline points="9 21 3 21 3 15" />
                        <line x1="21" y1="3" x2="14" y2="10" />
                        <line x1="3" y1="21" x2="10" y2="14" />
                      </svg>
                    ) : (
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
                        <polyline points="4 14 10 14 10 20" />
                        <polyline points="20 10 14 10 14 4" />
                        <line x1="14" y1="10" x2="21" y2="3" />
                        <line x1="3" y1="21" x2="10" y2="14" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-200/90 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-950/50 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 text-xs min-w-0">
            {syncStatus === "saving" && (
              <span className="inline-flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400 font-medium">
                <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse" />
                Saving...
              </span>
            )}
            {syncStatus === "saved" && (
              <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                Saved across sessions
              </span>
            )}
            {syncStatus === "idle" && (
              <span className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                <span className="w-2 h-2 rounded-full bg-emerald-500/70" />
                Synced ({roleLabel})
              </span>
            )}
            {syncStatus === "error" && (
              <span className="inline-flex items-center gap-2 text-rose-600 dark:text-rose-400 font-medium">
                <span className="truncate max-w-[180px]" title={syncError ?? ""}>
                  Sync failed
                </span>
                <button
                  type="button"
                  onClick={onRetrySync}
                  className="underline font-semibold hover:text-rose-700 dark:hover:text-rose-300 cursor-pointer"
                >
                  Retry
                </button>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!isDefault && (
              <button
                type="button"
                onClick={onReset}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 active:scale-95 transition-all cursor-pointer"
              >
                Reset Default
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs active:scale-95 transition-all cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
