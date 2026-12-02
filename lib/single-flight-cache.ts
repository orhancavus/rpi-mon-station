export type SingleFlightCacheOptions = {
  ttlMs: number;
  now?: () => number;
};

/**
 * In-memory TTL cache with single-flight request coalescing.
 * Concurrent callers share a single active compute() invocation, and completed
 * results are served from cache until ttlMs elapses or cacheKey changes.
 */
export class SingleFlightCache<T> {
  private readonly ttlMs: number;
  private readonly now: () => number;

  private cachedValue: T | null = null;
  private cachedKey: string | undefined = undefined;
  private expiresAt = 0;

  private inFlight: Promise<T> | null = null;
  private inFlightKey: string | undefined = undefined;

  constructor(options: SingleFlightCacheOptions) {
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? (() => Date.now());
  }

  async getOrCompute(
    compute: () => Promise<T>,
    cacheKey?: string
  ): Promise<T> {
    const currentTime = this.now();

    if (
      this.cachedValue !== null &&
      this.cachedKey === cacheKey &&
      currentTime < this.expiresAt
    ) {
      return this.cachedValue;
    }

    if (this.inFlight !== null && this.inFlightKey === cacheKey) {
      return this.inFlight;
    }

    const promise = compute()
      .then((value) => {
        this.cachedValue = value;
        this.cachedKey = cacheKey;
        this.expiresAt = this.now() + this.ttlMs;
        return value;
      })
      .finally(() => {
        if (this.inFlight === promise) {
          this.inFlight = null;
          this.inFlightKey = undefined;
        }
      });

    this.inFlight = promise;
    this.inFlightKey = cacheKey;
    return promise;
  }

  invalidate(): void {
    this.cachedValue = null;
    this.cachedKey = undefined;
    this.expiresAt = 0;
  }
}
