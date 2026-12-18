"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  PowerScheduleDay,
  PowerScheduleState,
} from "@/lib/power-schedule";
import { SafeShutdownCard } from "./SafeShutdownCard";

const ALL_DAYS: readonly PowerScheduleDay[] = [
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
  "Sun",
];

const COMMON_TIMEZONES = [
  "Europe/Istanbul",
  "UTC",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Amsterdam",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Asia/Dubai",
  "Asia/Tokyo",
] as const;

interface PowerScheduleTabProps {
  onUnauthorized: () => void;
}

function formatDateInTimezone(iso: string | null, timeZone: string): string {
  if (!iso) return "Not scheduled";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Invalid date";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZoneName: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function computeOffDurationLabel(shutdownTime: string, wakeTime: string): string | null {
  const sMatch = /^(\d{2}):(\d{2})$/.exec(shutdownTime);
  const wMatch = /^(\d{2}):(\d{2})$/.exec(wakeTime);
  if (!sMatch || !wMatch) return null;

  const sMins = Number(sMatch[1]) * 60 + Number(sMatch[2]);
  const wMins = Number(wMatch[1]) * 60 + Number(wMatch[2]);
  if (sMins === wMins) return null;

  const diff = wMins > sMins ? wMins - sMins : 24 * 60 - sMins + wMins;
  const hours = Math.floor(diff / 60);
  const mins = diff % 60;
  if (hours === 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}

export function PowerScheduleTab({ onUnauthorized }: PowerScheduleTabProps) {
  const [state, setState] = useState<PowerScheduleState | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [clearingAlarm, setClearingAlarm] = useState<boolean>(false);
  const [sleepingNow, setSleepingNow] = useState<boolean>(false);
  const [confirmSleepNow, setConfirmSleepNow] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Editable form fields
  const [enabled, setEnabled] = useState<boolean>(true);
  const [shutdownTime, setShutdownTime] = useState<string>("23:30");
  const [wakeTime, setWakeTime] = useState<string>("07:00");
  const [timezone, setTimezone] = useState<string>("Europe/Istanbul");
  const [selectedDays, setSelectedDays] = useState<PowerScheduleDay[]>([
    ...ALL_DAYS,
  ]);

  const applyStateToForm = useCallback((next: PowerScheduleState) => {
    setState(next);
    setEnabled(next.config.enabled);
    setShutdownTime(next.config.shutdownTime);
    setWakeTime(next.config.wakeTime);
    setTimezone(next.config.timezone);
    setSelectedDays(
      next.config.days === "daily" ? [...ALL_DAYS] : [...next.config.days]
    );
  }, []);

  useEffect(() => {
    let active = true;
    const loadInitial = async () => {
      try {
        const res = await fetch("/api/power-schedule", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!active) return;
        if (res.status === 401) {
          onUnauthorized();
          return;
        }
        const payload = (await res.json()) as PowerScheduleState & {
          error?: string;
        };
        if (!active) return;
        if (!res.ok) {
          setError(payload.error || `Failed to load power schedule (HTTP ${res.status}).`);
          return;
        }
        applyStateToForm(payload);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : "Failed to load power schedule."
        );
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadInitial();
    return () => {
      active = false;
    };
  }, [applyStateToForm, onUnauthorized]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch("/api/power-schedule", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const payload = (await res.json()) as PowerScheduleState & {
        error?: string;
      };
      if (!res.ok) {
        setError(payload.error || `Failed to refresh (HTTP ${res.status}).`);
        return;
      }
      applyStateToForm(payload);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to refresh power schedule."
      );
    } finally {
      setRefreshing(false);
    }
  }, [applyStateToForm, onUnauthorized]);

  const isDaily = selectedDays.length === ALL_DAYS.length;

  const systemTimezone = state?.hardware.systemTimezone;
  const timezoneOptions = useMemo(() => {
    const list = new Set<string>(COMMON_TIMEZONES);
    if (timezone) list.add(timezone);
    if (systemTimezone) {
      list.add(systemTimezone);
    }
    return Array.from(list);
  }, [systemTimezone, timezone]);

  const isDirty = useMemo(() => {
    if (!state) return false;
    const currentDaysKey =
      state.config.days === "daily"
        ? ALL_DAYS.join(",")
        : state.config.days.join(",");
    const editedDaysKey = isDaily
      ? ALL_DAYS.join(",")
      : ALL_DAYS.filter((d) => selectedDays.includes(d)).join(",");

    return (
      enabled !== state.config.enabled ||
      shutdownTime !== state.config.shutdownTime ||
      wakeTime !== state.config.wakeTime ||
      timezone !== state.config.timezone ||
      currentDaysKey !== editedDaysKey
    );
  }, [enabled, isDaily, selectedDays, shutdownTime, state, timezone, wakeTime]);

  const offDuration = useMemo(
    () => computeOffDurationLabel(shutdownTime, wakeTime),
    [shutdownTime, wakeTime]
  );

  const toggleDay = (day: PowerScheduleDay) => {
    setSelectedDays((prev) => {
      if (prev.includes(day)) {
        if (prev.length === 1) return prev; // Keep at least one day selected
        return prev.filter((d) => d !== day);
      }
      const next = [...prev, day];
      return ALL_DAYS.filter((d) => next.includes(d));
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (shutdownTime === wakeTime) {
      setError("Shutdown time and wake time must be different.");
      return;
    }

    setSaving(true);
    setError(null);
    setFeedback(null);

    try {
      const res = await fetch("/api/power-schedule", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save",
          enabled,
          shutdownTime,
          wakeTime,
          timezone,
          days: isDaily ? "daily" : selectedDays,
        }),
      });

      if (res.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await res.json()) as {
        ok?: boolean;
        state?: PowerScheduleState;
        error?: string;
      };

      if (!res.ok || !payload.state) {
        throw new Error(
          payload.error || `Failed to save power schedule (HTTP ${res.status}).`
        );
      }

      applyStateToForm(payload.state);
      setFeedback(
        payload.state.config.enabled
          ? `Schedule saved: shutdown at ${payload.state.config.shutdownTime}, wake at ${payload.state.config.wakeTime} (${payload.state.config.timezone}).`
          : "Power schedule saved and paused."
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save power schedule."
      );
    } finally {
      setSaving(false);
    }
  };

  const handleClearAlarm = async () => {
    setClearingAlarm(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/power-schedule", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear-alarm" }),
      });

      if (res.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await res.json()) as {
        ok?: boolean;
        state?: PowerScheduleState;
        error?: string;
      };

      if (!res.ok || !payload.state) {
        throw new Error(
          payload.error || `Failed to clear RTC wake alarm (HTTP ${res.status}).`
        );
      }

      applyStateToForm(payload.state);
      setFeedback("Pending hardware RTC wake alarm cleared.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to clear RTC wake alarm."
      );
    } finally {
      setClearingAlarm(false);
    }
  };

  const handleSleepNow = async () => {
    setSleepingNow(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/power-schedule", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sleep-now" }),
      });

      if (res.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await res.json()) as {
        ok?: boolean;
        wakeIso?: string;
        message?: string;
        error?: string;
      };

      if (!res.ok) {
        throw new Error(
          payload.error || `Failed to initiate sleep (HTTP ${res.status}).`
        );
      }

      setConfirmSleepNow(false);
      const formattedWake = payload.wakeIso
        ? formatDateInTimezone(payload.wakeIso, timezone)
        : wakeTime;
      setFeedback(
        `RTC wake alarm programmed for ${formattedWake}. Raspberry Pi is powering off now.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to initiate scheduled sleep."
      );
    } finally {
      setSleepingNow(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-5 shadow-xs animate-pulse space-y-4">
          <div className="h-5 w-48 rounded-lg bg-slate-200 dark:bg-zinc-800" />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-950/60" />
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-950/60" />
            <div className="h-20 rounded-xl bg-slate-100 dark:bg-zinc-950/60" />
          </div>
        </div>
      </div>
    );
  }

  const timerActive = Boolean(state?.timer.active && state?.config.enabled);

  return (
    <div className="space-y-4">
      {/* OVERVIEW & LIVE STATUS CARD */}
      <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div
              className={`p-2.5 rounded-xl border shrink-0 ${
                timerActive
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                  : "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30"
              }`}
            >
              <svg
                className="w-5 h-5"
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
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-zinc-900 dark:text-white">
                  Power Schedule
                </h2>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    timerActive
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                      : "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      timerActive ? "bg-emerald-500" : "bg-amber-500"
                    }`}
                  />
                  {timerActive ? "Schedule Active" : "Schedule Paused"}
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-0.5">
                Automated daily shutdown via <span className="font-mono">systemd</span> timer and hardware power-on via Raspberry Pi 5 <span className="font-mono">rtc0</span> wakealarm.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200/80 dark:bg-zinc-800 dark:hover:bg-zinc-700/80 text-zinc-700 dark:text-zinc-200 border border-slate-200/90 dark:border-zinc-700 transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
          >
            <svg
              className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
            <span>{refreshing ? "Refreshing..." : "Refresh"}</span>
          </button>
        </div>

        {/* STATUS METRIC TILES */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Next Shutdown
            </p>
            <p className="text-sm font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-1">
              {timerActive
                ? formatDateInTimezone(
                    state?.timer.nextShutdownIso ?? null,
                    state?.config.timezone ?? timezone
                  )
                : "Paused"}
            </p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 font-mono">
              Target: {state?.config.shutdownTime ?? shutdownTime} ({state?.config.timezone ?? timezone})
            </p>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Estimated Next Wake
            </p>
            <p className="text-sm font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-1">
              {timerActive
                ? formatDateInTimezone(
                    state?.nextEstimatedWakeIso ?? null,
                    state?.config.timezone ?? timezone
                  )
                : "Paused"}
            </p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 font-mono">
              Wake: {state?.config.wakeTime ?? wakeTime}
              {offDuration ? ` • Off ${offDuration}` : ""}
            </p>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Hardware RTC
              </p>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                  state?.hardware.wakealarmSupported
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                }`}
              >
                {state?.hardware.wakealarmSupported ? "rtc0 Ready" : "Unavailable"}
              </span>
            </div>
            <p className="text-sm font-mono font-bold text-zinc-900 dark:text-zinc-100 mt-1">
              {state?.hardware.activeWakealarmIso
                ? formatDateInTimezone(
                    state.hardware.activeWakealarmIso,
                    state.config.timezone
                  )
                : "Armed at shutdown"}
            </p>
            <div className="flex items-center justify-between gap-2 mt-1">
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono truncate">
                Host TZ: {state?.hardware.systemTimezone ?? "Unknown"}
              </p>
              {state?.hardware.activeWakealarmIso && (
                <button
                  type="button"
                  onClick={() => void handleClearAlarm()}
                  disabled={clearingAlarm}
                  className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer disabled:opacity-50 shrink-0"
                >
                  {clearingAlarm ? "Clearing..." : "Clear Alarm"}
                </button>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}

        {feedback && (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
            {feedback}
          </div>
        )}
      </div>

      {/* SCHEDULE CONFIGURATION FORM */}
      <form
        onSubmit={(e) => void handleSave(e)}
        className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-5"
      >
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-200/80 dark:border-zinc-800">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-zinc-900 dark:text-white">
              Schedule Settings
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Choose when the Raspberry Pi powers off and when the RTC wakes it back up.
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={() => setEnabled((prev) => !prev)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
              enabled
                ? "bg-emerald-500"
                : "bg-slate-300 dark:bg-zinc-700"
            }`}
          >
            <span className="sr-only">Enable power schedule</span>
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                enabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="power-shutdown-time"
              className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
            >
              Shutdown Time (24h)
            </label>
            <input
              id="power-shutdown-time"
              type="time"
              required
              value={shutdownTime}
              onChange={(e) => setShutdownTime(e.target.value)}
              className="w-full rounded-xl bg-slate-50 dark:bg-zinc-950/80 border border-slate-200 dark:border-zinc-800 px-3 py-2 text-sm font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="power-wake-time"
              className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
            >
              Wake Time (24h)
            </label>
            <input
              id="power-wake-time"
              type="time"
              required
              value={wakeTime}
              onChange={(e) => setWakeTime(e.target.value)}
              className="w-full rounded-xl bg-slate-50 dark:bg-zinc-950/80 border border-slate-200 dark:border-zinc-800 px-3 py-2 text-sm font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="power-timezone"
              className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300"
            >
              Timezone
            </label>
            <select
              id="power-timezone"
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="w-full rounded-xl bg-slate-50 dark:bg-zinc-950/80 border border-slate-200 dark:border-zinc-800 px-3 py-2 text-sm font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500"
            >
              {timezoneOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* DAYS SELECTOR */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
              Active Days
            </span>
            <button
              type="button"
              onClick={() => setSelectedDays([...ALL_DAYS])}
              disabled={isDaily}
              className="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline cursor-pointer disabled:opacity-40 disabled:no-underline"
            >
              Select Every Day
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {ALL_DAYS.map((day) => {
              const active = selectedDays.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  onClick={() => toggleDay(day)}
                  aria-pressed={active}
                  className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer active:scale-95 ${
                    active
                      ? "bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/40"
                      : "bg-slate-50 dark:bg-zinc-950/60 text-zinc-500 dark:text-zinc-400 border-slate-200/80 dark:border-zinc-800 hover:text-zinc-800 dark:hover:text-zinc-200"
                  }`}
                >
                  {day}
                </button>
              );
            })}
          </div>
        </div>

        {/* SUBMIT BAR */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200/80 dark:border-zinc-800">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {offDuration ? (
              <>
                Planned sleep window:{" "}
                <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                  {shutdownTime} → {wakeTime}
                </span>{" "}
                ({offDuration}, {isDaily ? "every day" : selectedDays.join(", ")})
              </>
            ) : (
              "Shutdown and wake times must be different."
            )}
          </p>

          <button
            type="submit"
            disabled={saving || !isDirty || !state?.hardware.helperInstalled}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-xs transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save Schedule"}
          </button>
        </div>
      </form>

      {/* SAFE SHUTDOWN & REBOOT */}
      <SafeShutdownCard onUnauthorized={onUnauthorized} />

      {/* MANUAL OVERRIDE & RECENT LOGS */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-3">
          <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
            Immediate Sleep Override
          </h3>
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            Immediately program the hardware RTC wakealarm for{" "}
            <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-200">
              {state?.config.wakeTime ?? wakeTime} ({state?.config.timezone ?? timezone})
            </span>{" "}
            and safely power off the Raspberry Pi.
          </p>

          {!confirmSleepNow ? (
            <button
              type="button"
              onClick={() => setConfirmSleepNow(true)}
              disabled={
                sleepingNow ||
                !state?.hardware.wakealarmSupported ||
                !state?.hardware.helperInstalled
              }
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/30 transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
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
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
              <span>Sleep Now &amp; Wake at {state?.config.wakeTime ?? wakeTime}</span>
            </button>
          ) : (
            <div className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-3.5 space-y-2.5">
              <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                Confirm power off? The Pi will shut down in 3 seconds and automatically boot at{" "}
                <span className="font-mono">{state?.config.wakeTime ?? wakeTime}</span>.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSleepNow()}
                  disabled={sleepingNow}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white transition-colors cursor-pointer active:scale-95 disabled:opacity-50"
                >
                  {sleepingNow ? "Powering Off..." : "Confirm Sleep Now"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmSleepNow(false)}
                  disabled={sleepingNow}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-slate-200/80 hover:bg-slate-300/80 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-white dark:bg-zinc-900/90 border border-slate-200/90 dark:border-zinc-800 p-4 sm:p-5 shadow-xs space-y-3">
          <h3 className="text-sm font-bold text-zinc-900 dark:text-white">
            Recent Schedule Activity
          </h3>
          {state?.recentLogs && state.recentLogs.length > 0 ? (
            <ul className="space-y-2 max-h-48 overflow-y-auto pr-1">
              {state.recentLogs.map((entry, idx) => (
                <li
                  key={`${entry.timestamp}-${idx}`}
                  className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 px-3 py-2 text-xs"
                >
                  <p className="font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                    {entry.timestamp}
                  </p>
                  <p className="text-zinc-800 dark:text-zinc-200 mt-0.5 break-words">
                    {entry.message}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <div className="rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80 p-4 text-xs text-zinc-500 dark:text-zinc-400">
              No power schedule events recorded yet.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
