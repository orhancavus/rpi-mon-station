import crypto from "crypto";
import fs from "fs";
import fsPromises from "fs/promises";
import path from "path";
import { getAuthRateLimitPath } from "./runtime-paths";

export type RateLimitScope = "ip" | "global";
export type RateLimitTier = "short" | "daily";

export type RateLimitCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterSeconds: number;
      scope: RateLimitScope;
      tier: RateLimitTier;
    };

export type AuthRateLimiterOptions = {
  /** Failed attempts from one IP before triggering the short lockout (default: 10). */
  ipShortLockoutThreshold?: number;
  /** Duration of the short per-IP lockout in ms (default: 5 minutes). */
  ipShortLockoutMs?: number;
  /** Total failed attempts from one IP in a calendar day before blocking for the rest of the day (default: 20). */
  ipDailyMaxFailures?: number;
  /** Global failed attempts across all IPs before triggering a short global lockout (default: 25). */
  globalShortLockoutThreshold?: number;
  /** Duration of the short global lockout in ms (default: 5 minutes). */
  globalShortLockoutMs?: number;
  /** Total global failed attempts across all IPs in a calendar day before blocking for the rest of the day (default: 50). */
  globalDailyMaxFailures?: number;
  maxTrackedIps?: number;
  /** Override persistence file path, or pass `null` to disable disk persistence (e.g. in tests). */
  persistPath?: string | null;
  now?: () => number;
};

type IpRateLimitEntry = {
  dayKey: string;
  dailyFailures: number;
  burstFailures: number;
  blockedUntil: number;
  blockTier: RateLimitTier | null;
  lastSeen: number;
};

type GlobalRateLimitState = {
  dayKey: string;
  dailyFailures: number;
  burstFailures: number;
  blockedUntil: number;
  blockTier: RateLimitTier | null;
};

type PersistedRateLimitPayload = {
  version: 2;
  global: GlobalRateLimitState;
  ips: Record<string, IpRateLimitEntry>;
};

const DEFAULT_IP_SHORT_LOCKOUT_THRESHOLD = 10;
const DEFAULT_IP_SHORT_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_IP_DAILY_MAX_FAILURES = 20;

const DEFAULT_GLOBAL_SHORT_LOCKOUT_THRESHOLD = 25;
const DEFAULT_GLOBAL_SHORT_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_GLOBAL_DAILY_MAX_FAILURES = 50;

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
 * Returns the local calendar day key (`YYYY-MM-DD`) for a given timestamp.
 */
function getLocalDayKey(timestampMs: number): string {
  const d = new Date(timestampMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Returns the epoch timestamp (ms) for 00:00:00.000 of the next local calendar day.
 */
function getNextLocalMidnightMs(timestampMs: number): number {
  const d = new Date(timestampMs);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return next.getTime();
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
  private readonly ipShortLockoutThreshold: number;
  private readonly ipShortLockoutMs: number;
  private readonly ipDailyMaxFailures: number;
  private readonly globalShortLockoutThreshold: number;
  private readonly globalShortLockoutMs: number;
  private readonly globalDailyMaxFailures: number;
  private readonly maxTrackedIps: number;
  private readonly persistPath: string | null;
  private readonly now: () => number;

  private readonly ipEntries = new Map<string, IpRateLimitEntry>();
  private globalState: GlobalRateLimitState;
  private loaded = false;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: AuthRateLimiterOptions = {}) {
    this.ipShortLockoutThreshold =
      options.ipShortLockoutThreshold ?? DEFAULT_IP_SHORT_LOCKOUT_THRESHOLD;
    this.ipShortLockoutMs =
      options.ipShortLockoutMs ?? DEFAULT_IP_SHORT_LOCKOUT_MS;
    this.ipDailyMaxFailures =
      options.ipDailyMaxFailures ?? DEFAULT_IP_DAILY_MAX_FAILURES;
    this.globalShortLockoutThreshold =
      options.globalShortLockoutThreshold ??
      DEFAULT_GLOBAL_SHORT_LOCKOUT_THRESHOLD;
    this.globalShortLockoutMs =
      options.globalShortLockoutMs ?? DEFAULT_GLOBAL_SHORT_LOCKOUT_MS;
    this.globalDailyMaxFailures =
      options.globalDailyMaxFailures ?? DEFAULT_GLOBAL_DAILY_MAX_FAILURES;
    this.maxTrackedIps = options.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS;
    this.persistPath =
      options.persistPath === undefined
        ? getAuthRateLimitPath()
        : options.persistPath;
    this.now = options.now ?? (() => Date.now());
    this.globalState = {
      dayKey: getLocalDayKey(this.now()),
      dailyFailures: 0,
      burstFailures: 0,
      blockedUntil: 0,
      blockTier: null,
    };
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.persistPath) return;

    try {
      const raw = fs.readFileSync(this.persistPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedRateLimitPayload>;
      if (parsed?.version !== 2) return;

      const currentTime = this.now();
      const today = getLocalDayKey(currentTime);

      if (parsed.global && parsed.global.dayKey === today) {
        this.globalState = {
          dayKey: today,
          dailyFailures: Math.max(0, Number(parsed.global.dailyFailures) || 0),
          burstFailures: Math.max(0, Number(parsed.global.burstFailures) || 0),
          blockedUntil: Math.max(0, Number(parsed.global.blockedUntil) || 0),
          blockTier:
            parsed.global.blockTier === "daily" ||
            parsed.global.blockTier === "short"
              ? parsed.global.blockTier
              : null,
        };
      }

      if (parsed.ips && typeof parsed.ips === "object") {
        for (const [ip, entry] of Object.entries(parsed.ips)) {
          if (!entry || entry.dayKey !== today) continue;
          this.ipEntries.set(normalizeIp(ip), {
            dayKey: today,
            dailyFailures: Math.max(0, Number(entry.dailyFailures) || 0),
            burstFailures: Math.max(0, Number(entry.burstFailures) || 0),
            blockedUntil: Math.max(0, Number(entry.blockedUntil) || 0),
            blockTier:
              entry.blockTier === "daily" || entry.blockTier === "short"
                ? entry.blockTier
                : null,
            lastSeen: Number(entry.lastSeen) || currentTime,
          });
        }
        this.pruneIpEntries(today, currentTime);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        console.error("[auth] Failed to load persisted rate-limit state:", err);
      }
    }
  }

  private schedulePersist(): void {
    if (!this.persistPath) return;
    const targetPath = this.persistPath;
    const ipsRecord: Record<string, IpRateLimitEntry> = {};
    for (const [ip, entry] of this.ipEntries.entries()) {
      ipsRecord[ip] = { ...entry };
    }
    const payload: PersistedRateLimitPayload = {
      version: 2,
      global: { ...this.globalState },
      ips: ipsRecord,
    };

    this.persistQueue = this.persistQueue
      .catch(() => {
        // Keep queue alive after a prior write error
      })
      .then(async () => {
        await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
        const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
        await fsPromises.writeFile(
          tmpPath,
          JSON.stringify(payload, null, 2),
          { encoding: "utf8", mode: 0o600 }
        );
        await fsPromises.rename(tmpPath, targetPath);
      })
      .catch((err) => {
        console.error("[auth] Failed to persist rate-limit state:", err);
      });
  }

  private syncGlobalDay(today: string, currentTime: number): void {
    if (this.globalState.dayKey !== today) {
      this.globalState = {
        dayKey: today,
        dailyFailures: 0,
        burstFailures: 0,
        blockedUntil: 0,
        blockTier: null,
      };
      return;
    }
    if (
      this.globalState.blockTier === "short" &&
      currentTime >= this.globalState.blockedUntil
    ) {
      this.globalState.blockedUntil = 0;
      this.globalState.blockTier = null;
    }
  }

  private pruneIpEntries(today: string, currentTime: number): void {
    for (const [key, entry] of this.ipEntries.entries()) {
      if (entry.dayKey !== today && currentTime >= entry.blockedUntil) {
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
    this.ensureLoaded();
    const currentTime = this.now();
    const today = getLocalDayKey(currentTime);
    const ip = normalizeIp(rawIp);

    this.syncGlobalDay(today, currentTime);

    let ipBlockedUntil = 0;
    let ipTier: RateLimitTier | null = null;
    const entry = this.ipEntries.get(ip);
    if (entry) {
      if (entry.dayKey !== today && currentTime >= entry.blockedUntil) {
        this.ipEntries.delete(ip);
      } else {
        if (entry.blockTier === "short" && currentTime >= entry.blockedUntil) {
          entry.blockedUntil = 0;
          entry.blockTier = null;
        }
        if (entry.blockedUntil > currentTime && entry.blockTier) {
          ipBlockedUntil = entry.blockedUntil;
          ipTier = entry.blockTier;
        }
      }
    }

    const globalBlockedUntil =
      this.globalState.blockedUntil > currentTime && this.globalState.blockTier
        ? this.globalState.blockedUntil
        : 0;
    const globalTier = globalBlockedUntil > 0 ? this.globalState.blockTier : null;

    if (ipBlockedUntil > currentTime || globalBlockedUntil > currentTime) {
      const useGlobal = globalBlockedUntil > ipBlockedUntil;
      const blockedUntil = useGlobal ? globalBlockedUntil : ipBlockedUntil;
      const tier: RateLimitTier =
        (useGlobal ? globalTier : ipTier) ?? "short";
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((blockedUntil - currentTime) / 1000)
      );
      return {
        allowed: false,
        retryAfterSeconds,
        scope: useGlobal ? "global" : "ip",
        tier,
      };
    }

    return { allowed: true };
  }

  recordFailure(rawIp: string): void {
    this.ensureLoaded();
    const currentTime = this.now();
    const today = getLocalDayKey(currentTime);
    const ip = normalizeIp(rawIp);

    // 1. Update per-IP counters (10 attempts -> 5m lockout; 20 daily attempts -> blocked for rest of day)
    let entry = this.ipEntries.get(ip);
    if (!entry || entry.dayKey !== today) {
      entry = {
        dayKey: today,
        dailyFailures: 0,
        burstFailures: 0,
        blockedUntil: 0,
        blockTier: null,
        lastSeen: currentTime,
      };
    } else if (
      entry.blockTier === "short" &&
      currentTime >= entry.blockedUntil
    ) {
      entry.blockedUntil = 0;
      entry.blockTier = null;
    }

    entry.dailyFailures += 1;
    entry.burstFailures += 1;
    entry.lastSeen = currentTime;

    if (entry.dailyFailures >= this.ipDailyMaxFailures) {
      entry.blockedUntil = Math.max(
        entry.blockedUntil,
        getNextLocalMidnightMs(currentTime)
      );
      entry.blockTier = "daily";
      entry.burstFailures = 0;
    } else if (entry.burstFailures >= this.ipShortLockoutThreshold) {
      entry.blockedUntil = Math.max(
        entry.blockedUntil,
        currentTime + this.ipShortLockoutMs
      );
      entry.blockTier = "short";
      entry.burstFailures = 0;
    }

    // Re-insert so Map iteration order reflects most-recently-seen entries
    this.ipEntries.delete(ip);
    this.ipEntries.set(ip, entry);
    this.pruneIpEntries(today, currentTime);

    // 2. Update global counters (distributed brute-force protection)
    this.syncGlobalDay(today, currentTime);
    this.globalState.dailyFailures += 1;
    this.globalState.burstFailures += 1;

    if (this.globalState.dailyFailures >= this.globalDailyMaxFailures) {
      this.globalState.blockedUntil = Math.max(
        this.globalState.blockedUntil,
        getNextLocalMidnightMs(currentTime)
      );
      this.globalState.blockTier = "daily";
      this.globalState.burstFailures = 0;
    } else if (
      this.globalState.burstFailures >= this.globalShortLockoutThreshold
    ) {
      this.globalState.blockedUntil = Math.max(
        this.globalState.blockedUntil,
        currentTime + this.globalShortLockoutMs
      );
      this.globalState.blockTier = "short";
      this.globalState.burstFailures = 0;
    }

    this.schedulePersist();
  }

  recordSuccess(rawIp: string): void {
    this.ensureLoaded();
    const ip = normalizeIp(rawIp);
    const hadIp = this.ipEntries.delete(ip);
    let changed = hadIp;
    if (this.globalState.blockTier === "short") {
      this.globalState.blockedUntil = 0;
      this.globalState.blockTier = null;
      this.globalState.burstFailures = 0;
      changed = true;
    }
    if (changed) {
      this.schedulePersist();
    }
  }

  getTrackedIpCount(): number {
    this.ensureLoaded();
    return this.ipEntries.size;
  }

  reset(): void {
    this.ipEntries.clear();
    this.globalState = {
      dayKey: getLocalDayKey(this.now()),
      dailyFailures: 0,
      burstFailures: 0,
      blockedUntil: 0,
      blockTier: null,
    };
    this.loaded = true;
    this.schedulePersist();
  }
}

const globalForRateLimiter = globalThis as typeof globalThis & {
  __rpiStatAuthRateLimiter?: AuthRateLimiter;
};

export const authRateLimiter: AuthRateLimiter =
  globalForRateLimiter.__rpiStatAuthRateLimiter ??
  (globalForRateLimiter.__rpiStatAuthRateLimiter = new AuthRateLimiter());
