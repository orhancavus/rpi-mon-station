import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  ADMIN_COOKIE_NAME,
  NO_STORE_HEADERS,
  isSecureRequest,
  verifySessionToken,
} from "@/lib/auth";
import { isMutatingMethod, validateCsrfRequest } from "@/lib/csrf";
import { getSecurityHeaders } from "@/lib/security-headers";

function withSecurityHeaders(
  response: NextResponse,
  request: NextRequest
): NextResponse {
  const headers = getSecurityHeaders({
    isDev: process.env.NODE_ENV === "development",
    isHttps: isSecureRequest(request),
  });
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value);
  }
  return response;
}

export function proxy(request: NextRequest) {
  const timestamp = new Date().toISOString();
  const ip =
    request.headers.get("x-forwarded-for") ??
    request.headers.get("x-real-ip") ??
    "unknown";
  const host = request.headers.get("host") ?? "unknown";
  const referer = request.headers.get("referer") ?? "-";
  const userAgent = request.headers.get("user-agent") ?? "unknown";
  const pathname = request.nextUrl.pathname;

  console.log(
    `[${timestamp}] ${request.method} ${pathname}${request.nextUrl.search} | Host: ${host} | IP: ${ip} | Referer: ${referer} | UA: ${userAgent}`
  );

  const isAgentApi =
    pathname === "/api/network-scans/agent" ||
    pathname.startsWith("/api/network-scans/agent/");

  if (isAgentApi) {
    // Machine-to-machine Bearer-only endpoints: never rely on cookies,
    // still block cross-site browser Fetch Metadata and require JSON on mutations.
    const secFetchSite = request.headers
      .get("sec-fetch-site")
      ?.trim()
      .toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin") {
      return withSecurityHeaders(
        NextResponse.json(
          { error: "Forbidden: Cross-site browser requests are not allowed on agent endpoints." },
          { status: 403, headers: NO_STORE_HEADERS }
        ),
        request
      );
    }

    const authHeader = request.headers.get("authorization") ?? "";
    if (!/^\s*Bearer\s+\S+/i.test(authHeader)) {
      return withSecurityHeaders(
        NextResponse.json(
          { error: "Authorization: Bearer token required." },
          { status: 401, headers: NO_STORE_HEADERS }
        ),
        request
      );
    }

    if (isMutatingMethod(request.method)) {
      const contentType = request.headers.get("content-type") ?? "";
      const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mediaType !== "application/json") {
        return withSecurityHeaders(
          NextResponse.json(
            {
              error:
                "Unsupported Media Type: Content-Type must be application/json.",
            },
            { status: 415, headers: NO_STORE_HEADERS }
          ),
          request
        );
      }
    }

    return withSecurityHeaders(NextResponse.next(), request);
  }

  if (pathname.startsWith("/api/") && isMutatingMethod(request.method)) {
    const csrf = validateCsrfRequest(request, {
      requireJsonContentType: request.method.toUpperCase() !== "DELETE",
    });
    if (!csrf.ok) {
      console.warn(
        `[csrf] Blocked ${request.method} ${pathname} | IP: ${ip} | Origin: ${request.headers.get("origin") ?? "-"} | Sec-Fetch-Site: ${request.headers.get("sec-fetch-site") ?? "-"} | Reason: ${csrf.error}`
      );
      return withSecurityHeaders(
        NextResponse.json(
          { error: csrf.error },
          {
            status: csrf.status,
            headers: NO_STORE_HEADERS,
          }
        ),
        request
      );
    }
  }

  const isProtectedApi =
    pathname.startsWith("/api/") &&
    pathname !== "/api/auth" &&
    !pathname.startsWith("/api/auth/");

  if (isProtectedApi) {
    const cookieToken = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
    const role = verifySessionToken(cookieToken);

    if (!role) {
      return withSecurityHeaders(
        NextResponse.json(
          { error: "Authentication required. Please sign in first." },
          {
            status: 401,
            headers: NO_STORE_HEADERS,
          }
        ),
        request
      );
    }

    const isAdminOnlyApi =
      pathname === "/api/actions" ||
      pathname.startsWith("/api/actions/") ||
      pathname === "/api/security-check" ||
      pathname.startsWith("/api/security-check/") ||
      pathname === "/api/network-scans" ||
      pathname.startsWith("/api/network-scans/") ||
      pathname === "/api/power-schedule" ||
      pathname.startsWith("/api/power-schedule/");

    if (isAdminOnlyApi && role !== "admin") {
      return withSecurityHeaders(
        NextResponse.json(
          {
            error:
              "Permission denied: Admin profile is required for this endpoint.",
          },
          {
            status: 403,
            headers: NO_STORE_HEADERS,
          }
        ),
        request
      );
    }
  }

  return withSecurityHeaders(NextResponse.next(), request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

