import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import { getAccessibilityStatus } from "@/lib/accessibility";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const data = await getAccessibilityStatus();
    return NextResponse.json(data, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[accessibility] GET /api/accessibility failed:", error);
    return NextResponse.json(
      { error: "Failed to load accessibility status" },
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
        { error: "Admin privileges required to trigger an on-demand probe." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const data = await getAccessibilityStatus({ forceProbe: true });
    return NextResponse.json(data, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[accessibility] POST /api/accessibility failed:", error);
    return NextResponse.json(
      { error: "Failed to run accessibility probe" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
