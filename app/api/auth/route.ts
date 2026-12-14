import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  ADMIN_COOKIE_NAME,
  AuthConfigError,
  NO_STORE_HEADERS,
  buildProfileInfo,
  createSessionToken,
  getAuthConfigErrors,
  getServerUserProfile,
  getSessionCookieOptions,
  revokeSessionToken,
  verifyPasswordForRole,
  type UserProfileRole,
} from "@/lib/auth";
import { authRateLimiter, extractClientIp } from "@/lib/rate-limit";
import { validateCsrfRequest } from "@/lib/csrf";

export async function GET() {
  const profile = await getServerUserProfile();
  return NextResponse.json(profile, {
    headers: NO_STORE_HEADERS,
  });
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

    const configErrors = getAuthConfigErrors();
    if (configErrors.length > 0) {
      console.error(
        "[auth] Authentication disabled due to invalid configuration:",
        configErrors.join("; ")
      );
      return NextResponse.json(
        {
          error:
            "Authentication is unavailable due to incomplete server configuration. Check server logs.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const body = (await request.json()) as {
      password?: string;
      role?: UserProfileRole;
      downgradeToNormal?: boolean;
    };

    const existingCookieToken = request.cookies.get(ADMIN_COOKIE_NAME)?.value;

    // Allow an authenticated Admin user to switch down to Normal (Read-Only) without re-entering a password
    if (body?.downgradeToNormal) {
      const current = await getServerUserProfile();
      if (current.authenticated && current.role === "admin") {
        revokeSessionToken(existingCookieToken);
        const { token, maxAge } = createSessionToken("normal");
        const profile = buildProfileInfo("normal", true);
        const response = NextResponse.json(profile, {
          headers: NO_STORE_HEADERS,
        });
        response.cookies.set(
          ADMIN_COOKIE_NAME,
          token,
          getSessionCookieOptions(request, maxAge)
        );
        return response;
      }
    }

    const clientIp = extractClientIp(request.headers);
    const rateLimit = authRateLimiter.check(clientIp);
    if (!rateLimit.allowed) {
      console.warn(
        `[auth] Rate limit (${rateLimit.scope}/${rateLimit.tier}) exceeded for IP ${clientIp}; retry after ${rateLimit.retryAfterSeconds}s`
      );
      const errorMessage =
        rateLimit.tier === "daily"
          ? "Maximum daily unsuccessful login attempts (20) reached. Login is blocked for the rest of the day."
          : `Too many failed login attempts. Login is temporarily blocked for 5 minutes (try again in ${rateLimit.retryAfterSeconds} seconds).`;
      return NextResponse.json(
        {
          error: errorMessage,
          retryAfterSeconds: rateLimit.retryAfterSeconds,
          lockoutTier: rateLimit.tier,
        },
        {
          status: 429,
          headers: {
            ...NO_STORE_HEADERS,
            "Retry-After": String(rateLimit.retryAfterSeconds),
          },
        }
      );
    }

    const password = typeof body?.password === "string" ? body.password : "";
    const requestedRole: UserProfileRole | undefined =
      body?.role === "admin" || body?.role === "normal" ? body.role : undefined;

    const matchedRole = await verifyPasswordForRole(password, requestedRole);

    if (!matchedRole) {
      authRateLimiter.recordFailure(clientIp);
      const roleLabel =
        requestedRole === "admin"
          ? "Admin"
          : requestedRole === "normal"
            ? "Normal (Read-Only)"
            : "User";
      return NextResponse.json(
        { error: `Invalid ${roleLabel} password/PIN. Access denied.` },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    authRateLimiter.recordSuccess(clientIp);

    // Rotate session ID on re-authentication / privilege change
    revokeSessionToken(existingCookieToken);

    const { token, maxAge } = createSessionToken(matchedRole);
    const profile = buildProfileInfo(matchedRole, true);
    const response = NextResponse.json(profile, {
      headers: NO_STORE_HEADERS,
    });

    response.cookies.set(
      ADMIN_COOKIE_NAME,
      token,
      getSessionCookieOptions(request, maxAge)
    );

    return response;
  } catch (error) {
    if (error instanceof AuthConfigError) {
      console.error("[auth]", error.message);
      return NextResponse.json(
        {
          error:
            "Authentication is unavailable due to incomplete server configuration. Check server logs.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    console.error("[auth] POST /api/auth failed:", error);
    return NextResponse.json(
      { error: "Failed to authenticate user profile" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  const csrf = validateCsrfRequest(request, {
    requireJsonContentType: false,
  });
  if (!csrf.ok) {
    return NextResponse.json(
      { error: csrf.error },
      { status: csrf.status, headers: NO_STORE_HEADERS }
    );
  }

  const existingCookieToken = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
  revokeSessionToken(existingCookieToken);

  const profile = buildProfileInfo("normal", false);
  const response = NextResponse.json(profile, {
    headers: NO_STORE_HEADERS,
  });
  response.cookies.set(
    ADMIN_COOKIE_NAME,
    "",
    getSessionCookieOptions(request, 0)
  );
  return response;
}
