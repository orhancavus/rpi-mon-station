import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  getLinkAnalyzerOverview,
  LinkAnalyzerBusyError,
  LinkAnalyzerUnavailableError,
  LinkAnalyzerValidationError,
  startLinkAnalysisJob,
} from "@/lib/link-analyzer";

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
            "Permission denied: Admin profile is required to view or run Link Analyzer.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const overview = await getLinkAnalyzerOverview();
    return NextResponse.json(overview, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[link-analyzer] GET /api/link-analyzer failed:", error);
    return NextResponse.json(
      { error: "Failed to load Link Analyzer status." },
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
            "Permission denied: Admin profile is required to run Link Analyzer.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: { url?: unknown; focusNote?: unknown } = {};
    try {
      body = (await request.json()) as { url?: unknown; focusNote?: unknown };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawUrl = typeof body?.url === "string" ? body.url : "";
    const job = await startLinkAnalysisJob({
      url: rawUrl,
      focusNote: body?.focusNote,
    });
    const overview = await getLinkAnalyzerOverview();

    return NextResponse.json(
      {
        job,
        ...overview,
      },
      { status: 202, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof LinkAnalyzerValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof LinkAnalyzerBusyError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof LinkAnalyzerUnavailableError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[link-analyzer] POST /api/link-analyzer failed:", error);
    return NextResponse.json(
      { error: "Failed to start Link Analysis Job." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
