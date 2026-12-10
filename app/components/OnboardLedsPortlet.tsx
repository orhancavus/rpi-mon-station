"use client";

import { useState, type ReactNode } from "react";
import type { OnboardLedId, OnboardLedsState } from "@/lib/leds";

interface OnboardLedsPortletProps {
  ledsState: OnboardLedsState | undefined;
  isAdmin: boolean;
  cardFrameClass: string;
  headerIcon: ReactNode;
  headerControls: ReactNode;
  onLedsUpdated: (nextState: OnboardLedsState) => void;
  onRequestAdminUnlock: () => void;
  onUnauthorized: () => void;
}

const LED_ORDER: readonly OnboardLedId[] = ["ACT", "PWR"] as const;

export function OnboardLedsPortlet({
  ledsState,
  isAdmin,
  cardFrameClass,
  headerIcon,
  headerControls,
  onLedsUpdated,
  onRequestAdminUnlock,
  onUnauthorized,
}: OnboardLedsPortletProps) {
  const [pendingLed, setPendingLed] = useState<OnboardLedId | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleToggle = async (ledId: OnboardLedId, nextEnabled: boolean) => {
    if (!isAdmin || pendingLed !== null) return;
    if (!ledsState?.helperInstalled || !ledsState.leds[ledId]?.available) return;

    setPendingLed(ledId);
    setErrorMessage(null);

    try {
      const response = await fetch("/api/leds", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        body: JSON.stringify({ led: ledId, enabled: nextEnabled }),
      });

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        state?: OnboardLedsState;
        error?: string;
      } | null;

      if (!response.ok || !payload?.state) {
        setErrorMessage(
          payload?.error || `Failed to update ${ledId} LED setting.`
        );
        return;
      }

      onLedsUpdated(payload.state);
    } catch {
      setErrorMessage(`Network error while updating ${ledId} LED.`);
    } finally {
      setPendingLed(null);
    }
  };

  const hardwareAvailable = Boolean(ledsState?.available);
  const helperInstalled = Boolean(ledsState?.helperInstalled);
  const serviceInstalled = Boolean(ledsState?.serviceInstalled);
  const canMutate = isAdmin && hardwareAvailable && helperInstalled;

  return (
    <div className={`${cardFrameClass} p-6 flex flex-col justify-between gap-4`}>
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2 pb-4 border-b border-zinc-100 dark:border-zinc-800">
          <h2 className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2 min-w-0">
            {headerIcon}
            <span className="truncate">Onboard LEDs</span>
          </h2>
          {headerControls}
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="px-3 py-2 rounded-xl bg-rose-500/15 dark:bg-rose-500/10 border border-rose-500/35 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-2"
          >
            <span className="min-w-0 break-words">{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="shrink-0 font-semibold underline hover:text-rose-900 dark:hover:text-rose-200 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {!ledsState ? (
          <div className="space-y-2.5 animate-pulse">
            <div className="h-16 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
            <div className="h-16 rounded-xl bg-slate-100 dark:bg-zinc-800/60" />
          </div>
        ) : (
          <div className="space-y-2.5">
            {LED_ORDER.map((ledId) => {
              const led = ledsState.leds[ledId];
              const isAct = ledId === "ACT";
              const isBusy = pendingLed === ledId;
              const switchDisabled =
                !canMutate || !led.available || pendingLed !== null;

              const dotClass = !led.available
                ? "bg-zinc-300 dark:bg-zinc-700"
                : led.enabled
                  ? isAct
                    ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.65)]"
                    : "bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.65)]"
                  : "bg-zinc-300 dark:bg-zinc-700";

              const trackClass = led.enabled
                ? isAct
                  ? "bg-emerald-500 border-emerald-600/40"
                  : "bg-rose-500 border-rose-600/40"
                : "bg-slate-300/90 dark:bg-zinc-700 border-slate-400/40 dark:border-zinc-600";

              return (
                <div
                  key={ledId}
                  className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800/80"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <span
                      aria-hidden="true"
                      className={`w-2.5 h-2.5 rounded-full shrink-0 transition-all ${dotClass}`}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                          {led.label}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded-full border ${
                            !led.available
                              ? "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400 border-zinc-500/20"
                              : led.enabled
                                ? isAct
                                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                                  : "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30"
                                : "bg-slate-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-slate-300/70 dark:border-zinc-700"
                          }`}
                        >
                          {!led.available ? "N/A" : led.enabled ? "ON" : "OFF"}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 flex-wrap">
                        <span>{isAct ? "Green • Activity" : "Red • Power"}</span>
                        {led.available && (
                          <>
                            <span aria-hidden="true">&bull;</span>
                            <span className="font-mono text-[10px] text-zinc-500 dark:text-zinc-400">
                              trigger: {led.activeTrigger}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={led.enabled}
                    aria-label={`Toggle ${led.label}`}
                    disabled={switchDisabled}
                    onClick={() => void handleToggle(ledId, !led.enabled)}
                    title={
                      !led.available
                        ? `${led.label} is not available on this host`
                        : !isAdmin
                          ? "Unlock Admin profile to toggle onboard LEDs"
                          : !helperInstalled
                            ? "Host LED helper is not installed"
                            : led.enabled
                              ? `Turn ${ledId} LED off`
                              : `Turn ${ledId} LED on`
                    }
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${trackClass} ${
                      switchDisabled
                        ? "opacity-50 cursor-not-allowed"
                        : "cursor-pointer active:scale-95"
                    } ${isBusy ? "animate-pulse" : ""}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                        led.enabled ? "translate-x-5.5" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer status / Admin unlock cue */}
      <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800/80 space-y-2">
        {!isAdmin && (
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
              <svg
                className="w-3.5 h-3.5 shrink-0 text-amber-500"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <span>Read-only status</span>
            </span>
            <button
              type="button"
              onClick={onRequestAdminUnlock}
              className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 transition-colors active:scale-95 cursor-pointer shrink-0"
            >
              Unlock Admin
            </button>
          </div>
        )}

        {ledsState && !hardwareAvailable && (
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
            Onboard ACT/PWR LED sysfs interfaces were not detected on this host.
          </p>
        )}

        {ledsState && hardwareAvailable && !helperInstalled && (
          <p className="text-[11px] text-amber-700 dark:text-amber-400">
            LED helper not installed — run{" "}
            <code className="font-mono">
              sudo ./scripts/rpi-leds-ctl.sh install
            </code>{" "}
            to enable switches.
          </p>
        )}

        {ledsState && hardwareAvailable && helperInstalled && (
          <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`w-1.5 h-1.5 rounded-full ${
                  serviceInstalled ? "bg-emerald-500" : "bg-amber-500"
                }`}
              />
              <span>
                {serviceInstalled
                  ? "Persists across reboots"
                  : "Runtime control active"}
              </span>
            </span>
            <span className="font-mono text-[10px] text-zinc-400 dark:text-zinc-500">
              ACT: mmc0 &bull; PWR: red
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
