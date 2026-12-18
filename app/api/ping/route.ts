import crypto from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { NO_STORE_HEADERS } from "@/lib/auth";
import { extractClientIp } from "@/lib/rate-limit";

const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 60;
const MAX_TRACKED_IPS = 500;

interface PingWindowEntry {
  windowStartMs: number;
  count: number;
}

const globalForPingRateLimit = globalThis as typeof globalThis & {
  __rpiStatPingRateLimit?: Map<string, PingWindowEntry>;
};

const pingWindows =
  globalForPingRateLimit.__rpiStatPingRateLimit ??
  (globalForPingRateLimit.__rpiStatPingRateLimit = new Map<
    string,
    PingWindowEntry
  >());

function checkPingRateLimit(ip: string, nowMs: number): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  const existing = pingWindows.get(ip);
  if (!existing || nowMs - existing.windowStartMs >= WINDOW_MS) {
    if (pingWindows.size >= MAX_TRACKED_IPS) {
      const oldest = pingWindows.keys().next().value;
      if (oldest !== undefined) pingWindows.delete(oldest);
    }
    pingWindows.set(ip, { windowStartMs: nowMs, count: 1 });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if (existing.count >= MAX_REQUESTS_PER_WINDOW) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((existing.windowStartMs + WINDOW_MS - nowMs) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

function timingSafeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuthorizedPing(request: NextRequest): boolean {
  const expectedToken = process.env.PING_TOKEN?.trim();
  if (!expectedToken) return true;

  const authHeader = request.headers.get("authorization")?.trim() ?? "";
  let providedToken = "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    providedToken = authHeader.slice(7).trim();
  } else {
    providedToken = request.headers.get("x-ping-token")?.trim() ?? "";
  }

  if (!providedToken) return false;
  return timingSafeEquals(providedToken, expectedToken);
}

export async function GET(request: NextRequest) {
  try {
    const ip = extractClientIp(request.headers);
    const rate = checkPingRateLimit(ip, Date.now());
    if (!rate.allowed) {
      return NextResponse.json(
        { ok: false, error: "Too many requests" },
        {
          status: 429,
          headers: {
            ...NO_STORE_HEADERS,
            "Retry-After": String(rate.retryAfterSeconds),
          },
        }
      );
    }

    if (!isAuthorizedPing(request)) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { ok: true, ts: new Date().toISOString() },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    unstable_rethrow(error);
    console.error("[ping] GET /api/ping failed:", error);
    return NextResponse.json(
      { ok: false },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
