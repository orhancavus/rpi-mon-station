export type RateLimitScope = "ip" | "global";

export type RateLimitCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterSeconds: number;
      scope: RateLimitScope;
    };

export type AuthRateLimiterOptions = {
  windowMs?: number;
  ipFreeAttempts?: number;
  ipMaxFailuresPerWindow?: number;
  ipBaseBackoffMs?: number;
  ipMaxBackoffMs?: number;
  globalBackoffThreshold?: number;
  globalMaxFailuresPerWindow?: number;
  globalBaseBackoffMs?: number;
  globalMaxBackoffMs?: number;
  maxTrackedIps?: number;
  now?: () => number;
};

type IpRateLimitEntry = {
  consecutiveFailures: number;
  windowFailures: number;
  windowStart: number;
  blockedUntil: number;
  lastSeen: number;
};

const DEFAULT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_IP_FREE_ATTEMPTS = 3;
const DEFAULT_IP_MAX_FAILURES_PER_WINDOW = 10;
const DEFAULT_IP_BASE_BACKOFF_MS = 2_000; // 2s
const DEFAULT_IP_MAX_BACKOFF_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_GLOBAL_BACKOFF_THRESHOLD = 10;
const DEFAULT_GLOBAL_MAX_FAILURES_PER_WINDOW = 25;
const DEFAULT_GLOBAL_BASE_BACKOFF_MS = 2_000; // 2s
const DEFAULT_GLOBAL_MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_TRACKED_IPS = 1_000;
const MAX_IP_LENGTH = 64;

function normalizeIp(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  if (!cleaned) return "unknown";
  return cleaned.slice(0, MAX_IP_LENGTH);
}

/**
 * Extracts a normalized client IP from incoming request headers.
 * Prioritizes Cloudflare Tunnel's `cf-connecting-ip`, then `x-forwarded-for`,
 * then `x-real-ip`, falling back to `"unknown"`.
 */
export function extractClientIp(headers: Pick<Headers, "get">): string {
  const cfIp = headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) {
    return normalizeIp(cfIp);
  }

  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) {
      return normalizeIp(first);
    }
  }

  const realIp = headers.get("x-real-ip");
  if (realIp && realIp.trim()) {
    return normalizeIp(realIp);
  }

  return "unknown";
}

export class AuthRateLimiter {
  private readonly windowMs: number;
  private readonly ipFreeAttempts: number;
  private readonly ipMaxFailuresPerWindow: number;
  private readonly ipBaseBackoffMs: number;
  private readonly ipMaxBackoffMs: number;
  private readonly globalBackoffThreshold: number;
  private readonly globalMaxFailuresPerWindow: number;
  private readonly globalBaseBackoffMs: number;
  private readonly globalMaxBackoffMs: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;

  private readonly ipEntries = new Map<string, IpRateLimitEntry>();
  private globalFailureTimestamps: number[] = [];
  private globalBlockedUntil = 0;

  constructor(options: AuthRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.ipFreeAttempts = options.ipFreeAttempts ?? DEFAULT_IP_FREE_ATTEMPTS;
    this.ipMaxFailuresPerWindow =
      options.ipMaxFailuresPerWindow ?? DEFAULT_IP_MAX_FAILURES_PER_WINDOW;
    this.ipBaseBackoffMs =
      options.ipBaseBackoffMs ?? DEFAULT_IP_BASE_BACKOFF_MS;
    this.ipMaxBackoffMs = options.ipMaxBackoffMs ?? DEFAULT_IP_MAX_BACKOFF_MS;
    this.globalBackoffThreshold =
      options.globalBackoffThreshold ?? DEFAULT_GLOBAL_BACKOFF_THRESHOLD;
    this.globalMaxFailuresPerWindow =
      options.globalMaxFailuresPerWindow ??
      DEFAULT_GLOBAL_MAX_FAILURES_PER_WINDOW;
    this.globalBaseBackoffMs =
      options.globalBaseBackoffMs ?? DEFAULT_GLOBAL_BASE_BACKOFF_MS;
    this.globalMaxBackoffMs =
      options.globalMaxBackoffMs ?? DEFAULT_GLOBAL_MAX_BACKOFF_MS;
    this.maxTrackedIps = options.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneGlobal(currentTime: number): void {
    const cutoff = currentTime - this.windowMs;
    if (this.globalFailureTimestamps.length === 0) return;
    let firstValidIdx = 0;
    while (
      firstValidIdx < this.globalFailureTimestamps.length &&
      this.globalFailureTimestamps[firstValidIdx] <= cutoff
    ) {
      firstValidIdx++;
    }
    if (firstValidIdx > 0) {
      this.globalFailureTimestamps =
        this.globalFailureTimestamps.slice(firstValidIdx);
    }
  }

  private pruneIpEntries(currentTime: number): void {
    for (const [key, entry] of this.ipEntries.entries()) {
      const windowExpired = currentTime - entry.windowStart >= this.windowMs;
      const backoffExpired = currentTime >= entry.blockedUntil;
      if (windowExpired && backoffExpired) {
        this.ipEntries.delete(key);
      }
    }

    while (this.ipEntries.size > this.maxTrackedIps) {
      const oldestKey = this.ipEntries.keys().next().value;
      if (oldestKey === undefined) break;
      this.ipEntries.delete(oldestKey);
    }
  }

  check(rawIp: string): RateLimitCheckResult {
    const currentTime = this.now();
    const ip = normalizeIp(rawIp);

    this.pruneGlobal(currentTime);

    let ipBlockedUntil = 0;
    const entry = this.ipEntries.get(ip);
    if (entry) {
      const windowExpired = currentTime - entry.windowStart >= this.windowMs;
      if (windowExpired && currentTime >= entry.blockedUntil) {
        this.ipEntries.delete(ip);
      } else {
        if (entry.blockedUntil > currentTime) {
          ipBlockedUntil = entry.blockedUntil;
        }
        if (
          !windowExpired &&
          entry.windowFailures >= this.ipMaxFailuresPerWindow
        ) {
          ipBlockedUntil = Math.max(
            ipBlockedUntil,
            entry.windowStart + this.windowMs
          );
        }
      }
    }

    let globalBlockedUntil =
      this.globalBlockedUntil > currentTime ? this.globalBlockedUntil : 0;
    if (
      this.globalFailureTimestamps.length >= this.globalMaxFailuresPerWindow
    ) {
      const oldest = this.globalFailureTimestamps[0];
      globalBlockedUntil = Math.max(
        globalBlockedUntil,
        oldest + this.windowMs
      );
    }

    if (ipBlockedUntil > currentTime || globalBlockedUntil > currentTime) {
      const useGlobal = globalBlockedUntil > ipBlockedUntil;
      const blockedUntil = useGlobal ? globalBlockedUntil : ipBlockedUntil;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((blockedUntil - currentTime) / 1000)
      );
      return {
        allowed: false,
        retryAfterSeconds,
        scope: useGlobal ? "global" : "ip",
      };
    }

    return { allowed: true };
  }

  recordFailure(rawIp: string): void {
    const currentTime = this.now();
    const ip = normalizeIp(rawIp);

    // 1. Update per-IP failure state & exponential backoff
    let entry = this.ipEntries.get(ip);
    if (!entry) {
      entry = {
        consecutiveFailures: 0,
        windowFailures: 0,
        windowStart: currentTime,
        blockedUntil: 0,
        lastSeen: currentTime,
      };
    } else if (currentTime - entry.windowStart >= this.windowMs) {
      entry.windowFailures = 0;
      entry.windowStart = currentTime;
      if (currentTime >= entry.blockedUntil) {
        entry.consecutiveFailures = 0;
      }
    }

    entry.consecutiveFailures += 1;
    entry.windowFailures += 1;
    entry.lastSeen = currentTime;

    if (entry.consecutiveFailures >= this.ipFreeAttempts) {
      const exponent = entry.consecutiveFailures - this.ipFreeAttempts;
      const backoffMs = Math.min(
        this.ipMaxBackoffMs,
        this.ipBaseBackoffMs * Math.pow(2, exponent)
      );
      entry.blockedUntil = Math.max(entry.blockedUntil, currentTime + backoffMs);
    }

    if (entry.windowFailures >= this.ipMaxFailuresPerWindow) {
      entry.blockedUntil = Math.max(
        entry.blockedUntil,
        entry.windowStart + this.windowMs
      );
    }

    // Re-insert so Map iteration order reflects most-recently-seen entries
    this.ipEntries.delete(ip);
    this.ipEntries.set(ip, entry);
    this.pruneIpEntries(currentTime);

    // 2. Update global failure sliding window & exponential backoff
    this.pruneGlobal(currentTime);
    this.globalFailureTimestamps.push(currentTime);

    const globalCount = this.globalFailureTimestamps.length;
    if (globalCount >= this.globalMaxFailuresPerWindow) {
      const oldest = this.globalFailureTimestamps[0];
      this.globalBlockedUntil = Math.max(
        this.globalBlockedUntil,
        oldest + this.windowMs
      );
    } else if (globalCount >= this.globalBackoffThreshold) {
      const exponent = globalCount - this.globalBackoffThreshold;
      const backoffMs = Math.min(
        this.globalMaxBackoffMs,
        this.globalBaseBackoffMs * Math.pow(2, exponent)
      );
      this.globalBlockedUntil = Math.max(
        this.globalBlockedUntil,
        currentTime + backoffMs
      );
    }
  }

  recordSuccess(rawIp: string): void {
    const ip = normalizeIp(rawIp);
    this.ipEntries.delete(ip);
    this.globalBlockedUntil = 0;
  }

  getTrackedIpCount(): number {
    return this.ipEntries.size;
  }

  reset(): void {
    this.ipEntries.clear();
    this.globalFailureTimestamps = [];
    this.globalBlockedUntil = 0;
  }
}

const globalForRateLimiter = globalThis as typeof globalThis & {
  __rpiStatAuthRateLimiter?: AuthRateLimiter;
};

export const authRateLimiter: AuthRateLimiter =
  globalForRateLimiter.__rpiStatAuthRateLimiter ??
  (globalForRateLimiter.__rpiStatAuthRateLimiter = new AuthRateLimiter());
