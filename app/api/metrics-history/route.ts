import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { getMetricsHistory } from "@/lib/metrics-history";
import {
  isValidHistoryRange,
  type HistoryRangeKey,
} from "@/lib/metrics-history-shared";

export async function GET(request: NextRequest) {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const rangeParam = request.nextUrl.searchParams.get("range");
    if (rangeParam !== null && !isValidHistoryRange(rangeParam)) {
      return NextResponse.json(
        {
          error:
            "Invalid range parameter. Supported values: 1h, 6h, 12h, 24h.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const range: HistoryRangeKey = rangeParam ?? "24h";
    const data = await getMetricsHistory(range);
    return NextResponse.json(data, { headers: NO_STORE_HEADERS });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[metrics-history] GET /api/metrics-history failed:", error);
    return NextResponse.json(
      { error: "Failed to load telemetry history" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
