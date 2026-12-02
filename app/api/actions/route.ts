import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { executeActionById, getActionsSummary } from "@/lib/actions";
import { validateCsrfRequest } from "@/lib/csrf";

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
            "Permission denied: Admin profile is required to view or execute Raspberry Pi actions.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const data = await getActionsSummary();
    return NextResponse.json(data, {
      headers: NO_STORE_HEADERS,
    });
  } catch (error) {
    unstable_rethrow(error);
    console.error("[actions] GET /api/actions failed:", error);
    return NextResponse.json(
      { error: "Failed to load Raspberry Pi actions" },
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
            "Permission denied: Normal (Read-Only) profile cannot execute actions. Switch to the Admin profile first.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = (await request.json()) as { actionId?: string };
    const actionId = typeof body?.actionId === "string" ? body.actionId.trim() : "";

    if (!actionId) {
      return NextResponse.json(
        { error: "Missing required 'actionId' parameter." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const execution = await executeActionById(actionId);
    const summary = await getActionsSummary();

    return NextResponse.json(
      {
        execution,
        summary,
      },
      {
        status: execution.status === "success" ? 200 : 500,
        headers: NO_STORE_HEADERS,
      }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[actions] POST /api/actions failed:", error);
    return NextResponse.json(
      { error: "Failed to execute Raspberry Pi action" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
