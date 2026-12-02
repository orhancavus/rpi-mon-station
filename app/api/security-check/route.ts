import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  getSecurityCheckHistory,
  runSecurityCheckSuite,
  SecurityScanBusyError,
  SecurityScanValidationError,
} from "@/lib/security-check";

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
            "Permission denied: Admin profile is required to view or run security checks.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(getSecurityCheckHistory(), {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[security-check] GET /api/security-check failed:", error);
    return NextResponse.json(
      { error: "Failed to load security check history" },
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
            "Permission denied: Admin profile is required to run security checks.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: { url?: unknown; skipCt?: unknown };
    try {
      body = (await request.json()) as { url?: unknown; skipCt?: unknown };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawUrl = typeof body?.url === "string" ? body.url.trim() : "";
    const skipCt = body?.skipCt === true;

    if (!rawUrl) {
      return NextResponse.json(
        { error: "Missing required 'url' parameter." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const report = await runSecurityCheckSuite(rawUrl, { skipCt });
    const historyState = getSecurityCheckHistory();

    return NextResponse.json(
      {
        report,
        history: historyState.history,
      },
      {
        status: 200,
        headers: NO_STORE_HEADERS,
      }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SecurityScanValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof SecurityScanBusyError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[security-check] POST /api/security-check failed:", error);
    return NextResponse.json(
      { error: "Failed to run security check. Check server logs for details." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
