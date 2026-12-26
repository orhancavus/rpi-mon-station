import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  cancelActiveSpeedTestRun,
  getSpeedTestOverview,
  SpeedTestBusyError,
  SpeedTestUnavailableError,
  startSpeedTestRun,
} from "@/lib/speed-test";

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
            "Permission denied: Admin profile is required to view or run Speed Test.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const overview = await getSpeedTestOverview();
    return NextResponse.json(overview, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[speed-test] GET /api/speed-test failed:", error);
    return NextResponse.json(
      { error: "Failed to load Speed Test status." },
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
            "Permission denied: Admin profile is required to run Speed Test.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const job = await startSpeedTestRun();
    const overview = await getSpeedTestOverview();

    return NextResponse.json(
      {
        job,
        ...overview,
      },
      { status: 202, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SpeedTestBusyError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof SpeedTestUnavailableError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[speed-test] POST /api/speed-test failed:", error);
    return NextResponse.json(
      { error: "Failed to start Speed Test Run." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const csrf = validateCsrfRequest(request, {
      requireJsonContentType: false,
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
            "Permission denied: Admin profile is required to cancel Speed Test.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const result = await cancelActiveSpeedTestRun();
    const overview = await getSpeedTestOverview();

    return NextResponse.json(
      {
        ...result,
        ...overview,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[speed-test] DELETE /api/speed-test failed:", error);
    return NextResponse.json(
      { error: "Failed to cancel Speed Test Run." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
