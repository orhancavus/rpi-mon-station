import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  getLocalNetworkScansOverview,
  NetworkScanBusyError,
  NetworkScanValidationError,
  runLocalNetworkScan,
  type LocalScanProfile,
} from "@/lib/network-scans";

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
            "Permission denied: Admin profile is required to view or run network scans.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const overview = await getLocalNetworkScansOverview();
    return NextResponse.json(overview, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[network-scans] GET /api/network-scans failed:", error);
    return NextResponse.json(
      { error: "Failed to load local network scan status." },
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
            "Permission denied: Admin profile is required to run network scans.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: { profile?: unknown; interfaceName?: unknown } = {};
    try {
      body = (await request.json()) as {
        profile?: unknown;
        interfaceName?: unknown;
      };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rawProfile =
      typeof body?.profile === "string" ? body.profile.trim() : "quick";
    if (rawProfile !== "quick" && rawProfile !== "ports") {
      return NextResponse.json(
        { error: "Invalid scan profile. Expected 'quick' or 'ports'." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const interfaceName =
      typeof body?.interfaceName === "string" && body.interfaceName.trim()
        ? body.interfaceName.trim()
        : undefined;

    const result = await runLocalNetworkScan({
      profile: rawProfile as LocalScanProfile,
      interfaceName,
    });

    return NextResponse.json(result, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof NetworkScanValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof NetworkScanBusyError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[network-scans] POST /api/network-scans failed:", error);
    return NextResponse.json(
      { error: "Failed to run local network scan." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
