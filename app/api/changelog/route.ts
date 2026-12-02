import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { getChangelogData } from "@/lib/changelog";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const payload = getChangelogData();
    return NextResponse.json(payload, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[changelog] GET /api/changelog failed:", error);
    return NextResponse.json(
      { error: "Failed to load release history" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
