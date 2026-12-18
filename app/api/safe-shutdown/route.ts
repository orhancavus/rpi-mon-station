import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  cancelScheduledSafeShutdown,
  getSafeShutdownPreflight,
  parseSafeShutdownAction,
  SafeShutdownUnavailableError,
  SafeShutdownValidationError,
  scheduleSafeShutdown,
} from "@/lib/safe-shutdown";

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
        { error: "Admin privileges required for Safe Shutdown preflight." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const preflight = await getSafeShutdownPreflight();
    return NextResponse.json(preflight, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[safe-shutdown] GET /api/safe-shutdown failed:", error);
    return NextResponse.json(
      { error: "Failed to load Safe Shutdown preflight status" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const csrf = validateCsrfRequest(request, { requireJsonContentType: true });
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
        { error: "Admin privileges required to execute Safe Shutdown actions." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const action = parseSafeShutdownAction(body);

    if (action === "cancel") {
      const result = await cancelScheduledSafeShutdown();
      return NextResponse.json(result, {
        status: 200,
        headers: NO_STORE_HEADERS,
      });
    }

    const result = await scheduleSafeShutdown(action);
    return NextResponse.json(result, {
      status: 202,
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SafeShutdownValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof SafeShutdownUnavailableError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[safe-shutdown] POST /api/safe-shutdown failed:", error);
    return NextResponse.json(
      { error: "Failed to schedule Safe Shutdown action" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
