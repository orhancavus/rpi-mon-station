import crypto from "crypto";
import { cookies } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { connection, type NextRequest } from "next/server";
import {
  isValidPasswordHash,
  safeCompare,
  verifyPasswordHash,
} from "./password";
import { sessionStore } from "./session-store";

export type UserProfileRole = "normal" | "admin";

export type UserProfileInfo = {
  authenticated: boolean;
  role: UserProfileRole;
  label: string;
  description: string;
  canExecuteActions: boolean;
};

export class AuthConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Authentication configuration error: ${issues.join("; ")}`);
    this.name = "AuthConfigError";
    this.issues = issues;
  }
}

export const ADMIN_COOKIE_NAME = "rpi_stat_admin_session";
export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
} as const;
const SESSION_TOKEN_VERSION = "v2";
const SESSION_ID_REGEX = /^[0-9a-f]{32}$/;
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 12; // 12 hours
const MIN_PASSWORD_LENGTH = 8;
const MIN_AUTH_SECRET_LENGTH = 32;

const WEAK_PASSWORDS = new Set([
  "admin",
  "normal",
  "user",
  "root",
  "raspberry",
  "password",
  "password123",
  "123456",
  "12345678",
  "123456789",
  "1234567890",
  "qwerty123",
  "changeme",
  "default",
  "secret",
  "rpi_stat",
  "your_normal_user_password",
  "your_secure_admin_password",
  "replace_with_strong_normal_password",
  "replace_with_strong_admin_password",
]);

const WEAK_AUTH_SECRETS = new Set([
  "rpi-stat-hmac-v1",
  "changeme",
  "secret",
  "default",
  "replace_with_64_char_hex_secret",
]);

function isStrongPassword(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length < MIN_PASSWORD_LENGTH) return false;
  if (WEAK_PASSWORDS.has(trimmed.toLowerCase())) return false;
  return true;
}

function isStrongAuthSecret(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length < MIN_AUTH_SECRET_LENGTH) return false;
  if (WEAK_AUTH_SECRETS.has(trimmed.toLowerCase())) return false;
  return true;
}

type ConfiguredCredential = {
  type: "hash" | "plaintext";
  value: string;
};

let warnedPlaintextAdmin = false;
let warnedPlaintextNormal = false;

function getConfiguredAdminCredential(): ConfiguredCredential | null {
  const envHash = process.env.ADMIN_PASSWORD_HASH?.trim();
  if (envHash) {
    return isValidPasswordHash(envHash)
      ? { type: "hash", value: envHash }
      : null;
  }

  const envPass = process.env.ADMIN_PASSWORD?.trim();
  if (isStrongPassword(envPass)) {
    if (!warnedPlaintextAdmin) {
      warnedPlaintextAdmin = true;
      console.warn(
        "[auth] DEPRECATION: Using plaintext ADMIN_PASSWORD. Migrate to salted scrypt ADMIN_PASSWORD_HASH (run `npm run hash-password`)."
      );
    }
    return { type: "plaintext", value: envPass };
  }
  return null;
}

function getConfiguredNormalCredential(): ConfiguredCredential | null {
  const envHash = (
    process.env.NORMAL_PASSWORD_HASH ?? process.env.USER_PASSWORD_HASH
  )?.trim();
  if (envHash) {
    return isValidPasswordHash(envHash)
      ? { type: "hash", value: envHash }
      : null;
  }

  const envPass = (
    process.env.NORMAL_PASSWORD ?? process.env.USER_PASSWORD
  )?.trim();
  if (isStrongPassword(envPass)) {
    if (!warnedPlaintextNormal) {
      warnedPlaintextNormal = true;
      console.warn(
        "[auth] DEPRECATION: Using plaintext NORMAL_PASSWORD. Migrate to salted scrypt NORMAL_PASSWORD_HASH (run `npm run hash-password`)."
      );
    }
    return { type: "plaintext", value: envPass };
  }
  return null;
}

function getConfiguredAuthSecret(): string | null {
  const envSecret = process.env.AUTH_SECRET?.trim();
  return isStrongAuthSecret(envSecret) ? envSecret : null;
}

export function getAuthConfigErrors(): string[] {
  const errors: string[] = [];

  if (!getConfiguredAuthSecret()) {
    errors.push(
      `AUTH_SECRET must be set to a strong secret of at least ${MIN_AUTH_SECRET_LENGTH} characters`
    );
  }

  const rawAdminHash = process.env.ADMIN_PASSWORD_HASH?.trim();
  if (rawAdminHash && !isValidPasswordHash(rawAdminHash)) {
    errors.push(
      "ADMIN_PASSWORD_HASH is invalid (expected scrypt:N:r:p:saltHex:hashHex format)"
    );
  } else if (!getConfiguredAdminCredential()) {
    errors.push(
      `ADMIN_PASSWORD_HASH (recommended) or ADMIN_PASSWORD (min ${MIN_PASSWORD_LENGTH} chars, non-default) must be set`
    );
  }

  const rawNormalHash = (
    process.env.NORMAL_PASSWORD_HASH ?? process.env.USER_PASSWORD_HASH
  )?.trim();
  if (rawNormalHash && !isValidPasswordHash(rawNormalHash)) {
    errors.push(
      "NORMAL_PASSWORD_HASH is invalid (expected scrypt:N:r:p:saltHex:hashHex format)"
    );
  } else if (!getConfiguredNormalCredential()) {
    errors.push(
      `NORMAL_PASSWORD_HASH (recommended) or NORMAL_PASSWORD (min ${MIN_PASSWORD_LENGTH} chars, non-default) must be set`
    );
  }

  return errors;
}

export function isAuthConfigured(): boolean {
  return getAuthConfigErrors().length === 0;
}

function getSigningSecret(role: UserProfileRole): string | null {
  if (!isAuthConfigured()) {
    return null;
  }
  const baseSecret = getConfiguredAuthSecret();
  const roleCredential =
    role === "admin"
      ? getConfiguredAdminCredential()
      : getConfiguredNormalCredential();
  if (!baseSecret || !roleCredential) {
    return null;
  }
  return `${baseSecret}:${role}:${roleCredential.value}`;
}

function signPayload(payload: string, role: UserProfileRole): string | null {
  const secret = getSigningSecret(role);
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

async function verifyCredential(
  candidate: string,
  credential: ConfiguredCredential | null
): Promise<boolean> {
  if (!credential) return false;
  if (credential.type === "hash") {
    return verifyPasswordHash(candidate, credential.value);
  }
  return safeCompare(candidate, credential.value);
}

export async function verifyAdminPassword(candidate: string): Promise<boolean> {
  if (!isAuthConfigured()) return false;
  return verifyCredential(candidate, getConfiguredAdminCredential());
}

export async function verifyNormalPassword(
  candidate: string
): Promise<boolean> {
  if (!isAuthConfigured()) return false;
  return verifyCredential(candidate, getConfiguredNormalCredential());
}

export async function verifyPasswordForRole(
  candidate: string,
  requestedRole?: UserProfileRole
): Promise<UserProfileRole | null> {
  if (!isAuthConfigured()) return null;
  if (requestedRole === "admin") {
    return (await verifyAdminPassword(candidate)) ? "admin" : null;
  }
  if (requestedRole === "normal") {
    const [isNormal, isAdmin] = await Promise.all([
      verifyNormalPassword(candidate),
      verifyAdminPassword(candidate),
    ]);
    return isNormal || isAdmin ? "normal" : null;
  }
  const [isAdmin, isNormal] = await Promise.all([
    verifyAdminPassword(candidate),
    verifyNormalPassword(candidate),
  ]);
  if (isAdmin) return "admin";
  if (isNormal) return "normal";
  return null;
}

type VerifiedTokenPayload = {
  sid: string;
  role: UserProfileRole;
  expiresAt: number;
};

function parseAndVerifyTokenSignature(
  token: string | undefined | null
): VerifiedTokenPayload | null {
  if (!token || !isAuthConfigured()) return null;
  const parts = token.split(":");
  if (parts.length !== 5) return null;

  const [version, sid, roleStr, expiresStr, providedSig] = parts;
  if (version !== SESSION_TOKEN_VERSION) return null;
  if (!SESSION_ID_REGEX.test(sid)) return null;
  if (roleStr !== "admin" && roleStr !== "normal") return null;

  const role: UserProfileRole = roleStr;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return null;
  }

  const payload = `${SESSION_TOKEN_VERSION}:${sid}:${role}:${expiresStr}`;
  const expectedSig = signPayload(payload, role);
  if (!expectedSig) return null;
  if (!safeCompare(providedSig, expectedSig)) return null;

  return { sid, role, expiresAt };
}

export function createSessionToken(role: UserProfileRole): {
  token: string;
  sid: string;
  maxAge: number;
} {
  const configErrors = getAuthConfigErrors();
  if (configErrors.length > 0) {
    throw new AuthConfigError(configErrors);
  }
  const record = sessionStore.register(role, SESSION_MAX_AGE_SECONDS * 1000);
  const payload = `${SESSION_TOKEN_VERSION}:${record.sid}:${role}:${record.expiresAt}`;
  const sig = signPayload(payload, role);
  if (!sig) {
    sessionStore.revoke(record.sid);
    throw new AuthConfigError(getAuthConfigErrors());
  }
  return {
    token: `${payload}:${sig}`,
    sid: record.sid,
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

export function createAdminSessionToken(): {
  token: string;
  sid: string;
  maxAge: number;
} {
  return createSessionToken("admin");
}

export function verifySessionToken(
  token: string | undefined | null
): UserProfileRole | null {
  const verified = parseAndVerifyTokenSignature(token);
  if (!verified) return null;
  if (!sessionStore.isActive(verified.sid, verified.role)) {
    return null;
  }
  return verified.role;
}

export function verifyAdminSessionToken(
  token: string | undefined | null
): boolean {
  return verifySessionToken(token) === "admin";
}

export function revokeSessionToken(token: string | undefined | null): boolean {
  const verified = parseAndVerifyTokenSignature(token);
  if (!verified) return false;
  return sessionStore.revoke(verified.sid);
}

/**
 * Determines whether the incoming request arrived over HTTPS (directly or via
 * a reverse proxy / Cloudflare Tunnel) or if FORCE_SECURE_COOKIES is enabled.
 */
export function isSecureRequest(
  request: Pick<NextRequest, "headers" | "nextUrl">
): boolean {
  if (process.env.FORCE_SECURE_COOKIES?.trim().toLowerCase() === "true") {
    return true;
  }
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

export function getSessionCookieOptions(
  request: Pick<NextRequest, "headers" | "nextUrl">,
  maxAge: number
) {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: isSecureRequest(request),
    path: "/",
    maxAge,
  };
}

export function buildProfileInfo(
  role: UserProfileRole,
  authenticated = true
): UserProfileInfo {
  if (!authenticated) {
    return {
      authenticated: false,
      role: "normal",
      label: "Locked (Sign In Required)",
      description:
        "Sign in with a Normal (Read-Only) or Admin account to access Raspberry Pi telemetry.",
      canExecuteActions: false,
    };
  }

  if (role === "admin") {
    return {
      authenticated: true,
      role: "admin",
      label: "Admin",
      description:
        "Full access: view all system telemetry, health checks, and execute Raspberry Pi actions.",
      canExecuteActions: true,
    };
  }

  return {
    authenticated: true,
    role: "normal",
    label: "Normal (Read-Only)",
    description:
      "Read-only access: view all system telemetry and application health checks. Switch to Admin to run actions.",
    canExecuteActions: false,
  };
}

export function sanitizeProfileForClient(
  profile: UserProfileInfo
): UserProfileInfo {
  return {
    authenticated: profile.authenticated,
    role: profile.role,
    label: profile.label,
    description: profile.description,
    canExecuteActions: profile.canExecuteActions,
  };
}

export async function getServerUserProfile(): Promise<UserProfileInfo> {
  try {
    await connection();
    const cookieStore = await cookies();
    const cookieToken = cookieStore.get(ADMIN_COOKIE_NAME)?.value;
    const role = verifySessionToken(cookieToken);

    if (role) {
      return buildProfileInfo(role, true);
    }

    return buildProfileInfo("normal", false);
  } catch (error) {
    unstable_rethrow(error);
    return buildProfileInfo("normal", false);
  }
}
