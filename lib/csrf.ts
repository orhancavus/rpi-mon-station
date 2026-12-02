export type CsrfRequestLike = {
  method?: string;
  headers: Pick<Headers, "get">;
  nextUrl?: {
    protocol?: string;
    origin?: string;
  };
};

export type CsrfValidationResult =
  | { ok: true }
  | {
      ok: false;
      status: 403 | 415;
      error: string;
    };

export type CsrfValidationOptions = {
  requireJsonContentType?: boolean;
  allowedOriginsEnv?: string;
};

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isMutatingMethod(method: string | undefined): boolean {
  if (!method) return false;
  return MUTATING_METHODS.has(method.toUpperCase());
}

function isHttpsRequest(request: CsrfRequestLike): boolean {
  if (request.nextUrl?.protocol === "https:") {
    return true;
  }
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === "https") {
    return true;
  }
  const cfVisitor = request.headers.get("cf-visitor")?.toLowerCase();
  if (cfVisitor && cfVisitor.includes('"https"')) {
    return true;
  }
  return false;
}

function parseExactOrigin(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "null" || trimmed.includes("*")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function getExpectedOrigins(
  request: CsrfRequestLike,
  allowedOriginsEnv = process.env.ALLOWED_ORIGINS
): Set<string> {
  const origins = new Set<string>();
  const scheme = isHttpsRequest(request) ? "https" : "http";

  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  if (forwardedHost) {
    const origin = parseExactOrigin(`${scheme}://${forwardedHost}`);
    if (origin) origins.add(origin);
  }

  const host = request.headers.get("host")?.trim();
  if (host) {
    const origin = parseExactOrigin(`${scheme}://${host}`);
    if (origin) origins.add(origin);
  }

  const nextUrlOrigin = parseExactOrigin(request.nextUrl?.origin);
  if (nextUrlOrigin) {
    origins.add(nextUrlOrigin);
  }

  if (allowedOriginsEnv) {
    for (const entry of allowedOriginsEnv.split(",")) {
      const origin = parseExactOrigin(entry);
      if (origin) origins.add(origin);
    }
  }

  return origins;
}

export function validateCsrfRequest(
  request: CsrfRequestLike,
  options: CsrfValidationOptions = {}
): CsrfValidationResult {
  // 1. Fetch Metadata check: reject cross-site and sibling-subdomain same-site requests
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return {
      ok: false,
      status: 403,
      error:
        "Forbidden: Cross-origin or same-site request blocked by CSRF protection.",
    };
  }

  // 2. Strict exact-origin Origin / Referer validation
  const expectedOrigins = getExpectedOrigins(
    request,
    options.allowedOriginsEnv
  );
  const rawOrigin = request.headers.get("origin");
  const rawReferer = request.headers.get("referer");

  if (rawOrigin !== null && rawOrigin.trim() !== "") {
    const parsedOrigin = parseExactOrigin(rawOrigin);
    if (!parsedOrigin || !expectedOrigins.has(parsedOrigin)) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden: Request origin is not allowed.",
      };
    }
  } else if (rawReferer !== null && rawReferer.trim() !== "") {
    const parsedRefererOrigin = parseExactOrigin(rawReferer);
    if (!parsedRefererOrigin || !expectedOrigins.has(parsedRefererOrigin)) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden: Request referer origin is not allowed.",
      };
    }
  } else {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: Missing Origin or Referer header.",
    };
  }

  // 3. Strict Content-Type: application/json check for body-bearing mutating routes
  if (options.requireJsonContentType) {
    const contentType = request.headers.get("content-type") ?? "";
    const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      return {
        ok: false,
        status: 415,
        error:
          "Unsupported Media Type: Content-Type must be application/json.",
      };
    }
  }

  return { ok: true };
}
