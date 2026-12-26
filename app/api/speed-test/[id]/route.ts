import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  deleteSpeedTestReport,
  getSpeedTestOverview,
  SpeedTestNotFoundError,
  SpeedTestValidationError,
} from "@/lib/speed-test";

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const csrf = validateCsrfRequest(request, {
      requireJsonContentType: false,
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
            "Permission denied: Admin profile is required to delete Speed Test Reports.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { id } = await context.params;
    const outcome = await deleteSpeedTestReport(id);
    const overview = await getSpeedTestOverview();

    return NextResponse.json(
      {
        ...outcome,
        ...overview,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SpeedTestValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof SpeedTestNotFoundError) {
      return NextResponse.json(
        { error: error.message },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[speed-test] DELETE /api/speed-test/[id] failed:", error);
    return NextResponse.json(
      { error: "Failed to delete Speed Test Report." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
