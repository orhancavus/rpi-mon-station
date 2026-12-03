import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  inspectLocalHost,
  NetworkScanBusyError,
  NetworkScanValidationError,
} from "@/lib/network-scans";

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
            "Permission denied: Admin profile is required to inspect network devices.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    let body: { ip?: unknown; interfaceName?: unknown } = {};
    try {
      body = (await request.json()) as {
        ip?: unknown;
        interfaceName?: unknown;
      };
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const ip = typeof body?.ip === "string" ? body.ip.trim() : "";
    if (!ip) {
      return NextResponse.json(
        { error: "Missing required 'ip' parameter." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const interfaceName =
      typeof body?.interfaceName === "string" && body.interfaceName.trim()
        ? body.interfaceName.trim()
        : undefined;

    const inspection = await inspectLocalHost({ ip, interfaceName });
    return NextResponse.json(
      { inspection },
      { status: 200, headers: NO_STORE_HEADERS }
    );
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
    console.error(
      "[network-scans] POST /api/network-scans/inspect failed:",
      error
    );
    return NextResponse.json(
      { error: "Failed to inspect local network device." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
