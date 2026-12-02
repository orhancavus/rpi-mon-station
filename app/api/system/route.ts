import { NextResponse } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { getSerializableSystemDetails } from "@/lib/system";

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const data = await getSerializableSystemDetails();
    return NextResponse.json(data, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[system] GET /api/system failed:", error);
    return NextResponse.json(
      { error: "Failed to fetch system details" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
