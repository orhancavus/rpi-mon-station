import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  clearRtcWakealarm,
  getPowerScheduleState,
  PowerScheduleUnavailableError,
  PowerScheduleValidationError,
  triggerSleepNow,
  updatePowerSchedule,
} from "@/lib/power-schedule";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    if (profile.role !== "admin" || !profile.canExecuteActions) {
      return NextResponse.json(
        {
          error:
            "Permission denied: Admin profile is required to view or manage the power schedule.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const state = await getPowerScheduleState();
    return NextResponse.json(state, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[power-schedule] GET /api/power-schedule failed:", error);
    return NextResponse.json(
      { error: "Failed to load power schedule status." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const csrf = validateCsrfRequest(request, {
      requireJsonContentType: true,
    });
    if (!csrf.ok) {
      return NextResponse.json(
        { error: csrf.error },
        { status: csrf.status, headers: NO_STORE_HEADERS }
      );
    }

    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    if (profile.role !== "admin" || !profile.canExecuteActions) {
      return NextResponse.json(
        {
          error:
            "Permission denied: Admin profile is required to modify the power schedule.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: {
      action?: unknown;
      enabled?: unknown;
      shutdownTime?: unknown;
      wakeTime?: unknown;
      timezone?: unknown;
      days?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const action = typeof body?.action === "string" ? body.action.trim() : "save";

    if (action === "save") {
      const state = await updatePowerSchedule({
        enabled: body.enabled,
        shutdownTime: body.shutdownTime,
        wakeTime: body.wakeTime,
        timezone: body.timezone,
        days: body.days,
      });
      return NextResponse.json(
        { ok: true, state },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "clear-alarm") {
      const state = await clearRtcWakealarm();
      return NextResponse.json(
        { ok: true, state },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "sleep-now") {
      const result = await triggerSleepNow();
      return NextResponse.json(
        {
          ok: true,
          wakeEpoch: result.wakeEpoch,
          wakeIso: result.wakeIso,
          message:
            "RTC wake alarm programmed. Raspberry Pi will power off in 3 seconds.",
        },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Unsupported action. Expected 'save', 'clear-alarm', or 'sleep-now'." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof PowerScheduleValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof PowerScheduleUnavailableError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[power-schedule] POST /api/power-schedule failed:", error);
    return NextResponse.json(
      { error: "Failed to update power schedule. Check server logs for details." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
