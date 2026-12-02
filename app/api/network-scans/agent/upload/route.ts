import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { NO_STORE_HEADERS } from "@/lib/auth";
import { authenticateRemoteAgentRequest } from "@/lib/remote-scan-auth";
import {
  MAX_UPLOAD_BODY_BYTES,
  readBoundedJsonBody,
  RemoteScanPayloadTooLargeError,
  RemoteScanValidationError,
  saveUploadedScan,
} from "@/lib/remote-scans";

export async function POST(request: NextRequest) {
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

    const body = await readBoundedJsonBody(request, MAX_UPLOAD_BODY_BYTES);
    const saved = await saveUploadedScan(body);

    return NextResponse.json(
      {
        scanId: saved.id,
        receivedAt: saved.receivedAt,
        summary: saved.summary,
      },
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
    console.error(
      "[network-scans] POST /api/network-scans/agent/upload failed:",
      error
    );
    return NextResponse.json(
      { error: "Failed to store remote network scan." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
