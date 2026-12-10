import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  getOnboardLedsState,
  OnboardLedUnavailableError,
  OnboardLedValidationError,
  setOnboardLedState,
} from "@/lib/leds";
import { invalidateSystemTelemetryCache } from "@/lib/system";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const state = await getOnboardLedsState();
    return NextResponse.json(state, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[leds] GET /api/leds failed:", error);
    return NextResponse.json(
      { error: "Failed to read onboard LED status." },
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
            "Permission denied: Admin profile is required to change onboard LED settings.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: { led?: unknown; enabled?: unknown };
    try {
      body = (await request.json()) as { led?: unknown; enabled?: unknown };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const state = await setOnboardLedState(body?.led, body?.enabled);
    invalidateSystemTelemetryCache();

    return NextResponse.json(
      { ok: true, state },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof OnboardLedValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof OnboardLedUnavailableError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[leds] POST /api/leds failed:", error);
    return NextResponse.json(
      { error: "Failed to update onboard LED setting." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
