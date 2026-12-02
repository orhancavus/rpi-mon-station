import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { isRemoteScanAgentConfigured } from "@/lib/remote-scan-auth";
import { getRemoteScansOverview } from "@/lib/remote-scans";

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
            "Permission denied: Admin profile is required to view or manage remote network scans.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const overview = await getRemoteScansOverview(
      isRemoteScanAgentConfigured()
    );
    return NextResponse.json(overview, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[network-scans] GET /api/network-scans failed:", error);
    return NextResponse.json(
      { error: "Failed to load remote network scans." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
