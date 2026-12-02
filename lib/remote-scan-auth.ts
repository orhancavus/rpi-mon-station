import crypto from "crypto";
import { isValidPasswordHash, safeCompare, verifyPasswordHash } from "./password";
import { AuthRateLimiter, extractClientIp } from "./rate-limit";

const SHA256_PREFIX = "sha256:";
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const MIN_BEARER_TOKEN_LENGTH = 32;
const MAX_BEARER_TOKEN_LENGTH = 256;

type ConfiguredAgentCredential =
  | { type: "sha256"; digestHex: string }
  | { type: "scrypt"; hash: string };

export type AgentAuthResult =
  | { ok: true; clientIp: string }
  | {
      ok: false;
      status: 401 | 429 | 503;
      error: string;
      retryAfterSeconds?: number;
    };

const globalForAgentRateLimiter = globalThis as typeof globalThis & {
  __rpiStatRemoteAgentRateLimiter?: AuthRateLimiter;
};

export const remoteAgentRateLimiter: AuthRateLimiter =
  globalForAgentRateLimiter.__rpiStatRemoteAgentRateLimiter ??
  (globalForAgentRateLimiter.__rpiStatRemoteAgentRateLimiter =
    new AuthRateLimiter({
      windowMs: 15 * 60 * 1000,
      ipFreeAttempts: 5,
      ipMaxFailuresPerWindow: 20,
      ipBaseBackoffMs: 2_000,
      ipMaxBackoffMs: 10 * 60 * 1000,
      globalBackoffThreshold: 15,
      globalMaxFailuresPerWindow: 50,
    }));

function parseConfiguredAgentCredential(): ConfiguredAgentCredential | null {
  const rawHash = process.env.REMOTE_SCAN_AGENT_TOKEN_HASH?.trim();
  if (!rawHash) {
    return null;
  }

  if (rawHash.toLowerCase().startsWith(SHA256_PREFIX)) {
    const hex = rawHash.slice(SHA256_PREFIX.length).trim().toLowerCase();
    if (SHA256_HEX_REGEX.test(hex)) {
      return { type: "sha256", digestHex: hex };
    }
    return null;
  }

  if (isValidPasswordHash(rawHash)) {
    return { type: "scrypt", hash: rawHash };
  }

  return null;
}

export function isRemoteScanAgentConfigured(): boolean {
  return parseConfiguredAgentCredential() !== null;
}

export function extractBearerToken(
  headers: Pick<Headers, "get">
): string | null {
  const raw = headers.get("authorization");
  if (!raw) return null;
  const match = raw.match(/^\s*Bearer\s+([^\s]+)\s*$/i);
  if (!match) return null;
  const token = match[1];
  if (
    token.length < MIN_BEARER_TOKEN_LENGTH ||
    token.length > MAX_BEARER_TOKEN_LENGTH
  ) {
    return null;
  }
  return token;
}

export async function verifyRemoteAgentToken(
  candidate: string
): Promise<boolean> {
  const credential = parseConfiguredAgentCredential();
  if (!credential) return false;

  if (credential.type === "sha256") {
    const candidateDigest = crypto
      .createHash("sha256")
      .update(candidate, "utf8")
      .digest("hex");
    return safeCompare(candidateDigest, credential.digestHex);
  }

  return verifyPasswordHash(candidate, credential.hash);
}

/**
 * Authenticates a machine-to-machine remote scanner agent request strictly via
 * `Authorization: Bearer <token>` (never via browser session cookies).
 */
export async function authenticateRemoteAgentRequest(
  headers: Pick<Headers, "get">
): Promise<AgentAuthResult> {
  const clientIp = extractClientIp(headers);

  if (!isRemoteScanAgentConfigured()) {
    return {
      ok: false,
      status: 503,
      error:
        "Remote scan agent authentication is not configured on the server. Set REMOTE_SCAN_AGENT_TOKEN_HASH in .env (run `npm run generate-agent-token`).",
    };
  }

  const rateCheck = remoteAgentRateLimiter.check(clientIp);
  if (!rateCheck.allowed) {
    return {
      ok: false,
      status: 429,
      error: `Too many failed agent authentication attempts. Retry in ${rateCheck.retryAfterSeconds}s.`,
      retryAfterSeconds: rateCheck.retryAfterSeconds,
    };
  }

  const token = extractBearerToken(headers);
  if (!token) {
    remoteAgentRateLimiter.recordFailure(clientIp);
    return {
      ok: false,
      status: 401,
      error: "Missing or invalid Authorization: Bearer token.",
    };
  }

  const valid = await verifyRemoteAgentToken(token);
  if (!valid) {
    remoteAgentRateLimiter.recordFailure(clientIp);
    return {
      ok: false,
      status: 401,
      error: "Invalid remote scan agent token.",
    };
  }

  remoteAgentRateLimiter.recordSuccess(clientIp);
  return { ok: true, clientIp };
}
