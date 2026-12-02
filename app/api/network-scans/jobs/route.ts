import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getServerUserProfile, NO_STORE_HEADERS } from "@/lib/auth";
import { validateCsrfRequest } from "@/lib/csrf";
import { isRemoteScanAgentConfigured } from "@/lib/remote-scan-auth";
import {
  getRemoteScansOverview,
  MAX_POLL_BODY_BYTES,
  queueRemoteScanJob,
  readBoundedJsonBody,
  RemoteScanConflictError,
  RemoteScanNotFoundError,
  RemoteScanPayloadTooLargeError,
  RemoteScanValidationError,
} from "@/lib/remote-scans";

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
            "Permission denied: Admin profile is required to trigger remote scans.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const configured = isRemoteScanAgentConfigured();
    if (!configured) {
      return NextResponse.json(
        {
          error:
            "Remote scan agent token is not configured. Run `npm run generate-agent-token` and set REMOTE_SCAN_AGENT_TOKEN_HASH in .env.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const body = await readBoundedJsonBody(request, MAX_POLL_BODY_BYTES);
    const job = queueRemoteScanJob(body);
    const overview = await getRemoteScansOverview(configured);

    return NextResponse.json(
      { job, overview },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof RemoteScanPayloadTooLargeError) {
      return NextResponse.json(
        { error: error.message },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof RemoteScanValidationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof RemoteScanNotFoundError) {
      return NextResponse.json(
        { error: error.message },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
    if (error instanceof RemoteScanConflictError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[network-scans] POST /api/network-scans/jobs failed:", error);
    return NextResponse.json(
      { error: "Failed to queue remote network scan job." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
