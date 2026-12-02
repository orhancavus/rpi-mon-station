import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import {
  getDashboardLayout,
  resetDashboardLayout,
  saveDashboardLayout,
} from "@/lib/dashboard-layout";
import { validatePortletLayoutInput } from "@/lib/portlet-layout-shared";

const MAX_LAYOUT_BODY_BYTES = 8 * 1024;

export async function GET() {
  try {
    const profile = await getServerUserProfile();
    if (!profile.authenticated) {
      return NextResponse.json(
        { error: "Authentication required. Please sign in first." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const layout = await getDashboardLayout(profile.role);
    return NextResponse.json(
      { role: profile.role, layout },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[layout] GET /api/layout failed:", error);
    return NextResponse.json(
      { error: "Failed to load dashboard layout." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PUT(request: NextRequest) {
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

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const parsedLength = Number(contentLengthHeader);
      if (
        Number.isFinite(parsedLength) &&
        parsedLength > MAX_LAYOUT_BODY_BYTES
      ) {
        return NextResponse.json(
          { error: "Layout payload exceeds maximum allowed size." },
          { status: 413, headers: NO_STORE_HEADERS }
        );
      }
    }

    const rawBody = await request.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_LAYOUT_BODY_BYTES) {
      return NextResponse.json(
        { error: "Layout payload exceeds maximum allowed size." },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const validated = validatePortletLayoutInput(parsedBody);
    if (!validated.ok) {
      return NextResponse.json(
        { error: validated.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const saved = await saveDashboardLayout(profile.role, validated.data);
    return NextResponse.json(
      { role: profile.role, layout: saved },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[layout] PUT /api/layout failed:", error);
    return NextResponse.json(
      { error: "Failed to save dashboard layout." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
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

    const layout = await resetDashboardLayout(profile.role);
    return NextResponse.json(
      { role: profile.role, layout },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[layout] DELETE /api/layout failed:", error);
    return NextResponse.json(
      { error: "Failed to reset dashboard layout." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
