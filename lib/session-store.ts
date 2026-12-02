import crypto from "crypto";

export type SessionRole = "normal" | "admin";

export type SessionRecord = {
  sid: string;
  role: SessionRole;
  createdAt: number;
  expiresAt: number;
};

export type SessionStoreOptions = {
  maxSessions?: number;
  now?: () => number;
};

const DEFAULT_MAX_SESSIONS = 500;
const SESSION_ID_BYTES = 16; // 128-bit random session ID (32 hex chars)

export class SessionStore {
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(options: SessionStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(currentTime: number): void {
    for (const [sid, record] of this.sessions.entries()) {
      if (record.expiresAt <= currentTime) {
        this.sessions.delete(sid);
      }
    }
  }

  private enforceCapacity(): void {
    while (this.sessions.size > this.maxSessions) {
      const oldestSid = this.sessions.keys().next().value;
      if (oldestSid === undefined) break;
      this.sessions.delete(oldestSid);
    }
  }

  register(role: SessionRole, ttlMs: number): SessionRecord {
    const currentTime = this.now();
    this.pruneExpired(currentTime);

    const sid = crypto.randomBytes(SESSION_ID_BYTES).toString("hex");
    const record: SessionRecord = {
      sid,
      role,
      createdAt: currentTime,
      expiresAt: currentTime + ttlMs,
    };

    this.sessions.set(sid, record);
    this.enforceCapacity();
    return record;
  }

  isActive(sid: string, expectedRole: SessionRole): boolean {
    if (!sid) return false;
    const record = this.sessions.get(sid);
    if (!record) return false;

    const currentTime = this.now();
    if (record.expiresAt <= currentTime) {
      this.sessions.delete(sid);
      return false;
    }

    return record.role === expectedRole;
  }

  revoke(sid: string): boolean {
    if (!sid) return false;
    return this.sessions.delete(sid);
  }

  revokeAll(): void {
    this.sessions.clear();
  }

  getActiveCount(): number {
    this.pruneExpired(this.now());
    return this.sessions.size;
  }
}

const globalForSessionStore = globalThis as typeof globalThis & {
  __rpiStatSessionStore?: SessionStore;
};

export const sessionStore: SessionStore =
  globalForSessionStore.__rpiStatSessionStore ??
  (globalForSessionStore.__rpiStatSessionStore = new SessionStore());
