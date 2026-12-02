import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { runAllHealthChecks } from "@/lib/health";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const data = await runAllHealthChecks();
    return NextResponse.json(data, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[health] GET /api/health-checks failed:", error);
    return NextResponse.json(
      { error: "Failed to run application health checks" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
