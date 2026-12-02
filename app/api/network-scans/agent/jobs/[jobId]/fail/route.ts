import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { NO_STORE_HEADERS } from "@/lib/auth";
import { authenticateRemoteAgentRequest } from "@/lib/remote-scan-auth";
import {
  failRemoteScanJob,
  MAX_POLL_BODY_BYTES,
  readBoundedJsonBody,
  RemoteScanNotFoundError,
  RemoteScanPayloadTooLargeError,
  RemoteScanValidationError,
} from "@/lib/remote-scans";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const auth = await authenticateRemoteAgentRequest(request.headers);
    if (!auth.ok) {
      const headers: Record<string, string> = { ...NO_STORE_HEADERS };
      if (auth.retryAfterSeconds !== undefined) {
        headers["Retry-After"] = String(auth.retryAfterSeconds);
      }
      return NextResponse.json(
        { error: auth.error },
        { status: auth.status, headers }
      );
    }

    const { jobId } = await params;
    const body = await readBoundedJsonBody(request, MAX_POLL_BODY_BYTES);
    const job = failRemoteScanJob(jobId, body);

    return NextResponse.json({ job }, { status: 200, headers: NO_STORE_HEADERS });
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
    console.error(
      "[network-scans] POST /api/network-scans/agent/jobs/[jobId]/fail failed:",
      error
    );
    return NextResponse.json(
      { error: "Failed to record job failure." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
