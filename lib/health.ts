import fs from "fs/promises";
import path from "path";
import { sanitizeHttpUrl } from "./url-validation";
import { SingleFlightCache } from "./single-flight-cache";
import {
  MAX_HEALTH_RESPONSE_BYTES,
  readBoundedResponseText,
} from "./bounded-response";

export type HealthServiceConfig = {
  id?: string;
  name: string;
  description?: string;
  url: string;
  method?: "GET" | "HEAD" | "POST";
  expectedStatus?: number;
  timeoutMs?: number;
  enabled?: boolean;
  headers?: Record<string, string>;
  tags?: string[];
};

export type HealthChecksConfigFile = {
  refreshIntervalMs?: number;
  defaultTimeoutMs?: number;
  services: HealthServiceConfig[];
};

export type HealthStatus = "healthy" | "degraded" | "unhealthy" | "disabled";

export type HealthCheckResult = {
  id: string;
  name: string;
  description?: string;
  url: string;
  method: string;
  expectedStatus: number;
  status: HealthStatus;
  statusCode: number | null;
  statusText: string;
  latencyMs: number | null;
  responsePreview: string | null;
  checkedAt: string;
  error?: string;
  tags: string[];
};

export type HealthCheckSummary = {
  configPath: string;
  configLastModified: string | null;
  refreshIntervalMs: number;
  checkedAt: string;
  summary: {
    total: number;
    healthy: number;
    unhealthy: number;
    degraded: number;
    disabled: number;
  };
  results: HealthCheckResult[];
  configError?: string;
};

export function getHealthConfigPath(): string {
  const envPath = process.env.HEALTH_CHECKS_CONFIG?.trim();
  if (envPath) {
    return path.isAbsolute(envPath)
      ? envPath
      : path.join(/*turbopackIgnore: true*/ process.cwd(), envPath);
  }
  return path.join(
    /*turbopackIgnore: true*/ process.cwd(),
    "config",
    "health-checks.json"
  );
}

export async function loadHealthChecksConfig(): Promise<{
  config: HealthChecksConfigFile;
  configPath: string;
  lastModified: string | null;
  error?: string;
}> {
  const configPath = getHealthConfigPath();
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(/*turbopackIgnore: true*/ configPath, "utf8"),
      fs.stat(/*turbopackIgnore: true*/ configPath),
    ]);
    const parsed = JSON.parse(raw) as HealthChecksConfigFile;
    if (!parsed || !Array.isArray(parsed.services)) {
      return {
        config: { refreshIntervalMs: 30000, defaultTimeoutMs: 5000, services: [] },
        configPath,
        lastModified: stat.mtime.toISOString(),
        error: "Invalid configuration format: 'services' array is required.",
      };
    }
    return {
      config: parsed,
      configPath,
      lastModified: stat.mtime.toISOString(),
    };
  } catch (err) {
    console.error("[health] Failed to read health checks config:", err);
    return {
      config: { refreshIntervalMs: 30000, defaultTimeoutMs: 5000, services: [] },
      configPath,
      lastModified: null,
      error:
        "Failed to load health checks configuration. Check server logs.",
    };
  }
}

async function checkSingleService(
  service: HealthServiceConfig,
  index: number,
  defaultTimeoutMs: number
): Promise<HealthCheckResult> {
  const id =
    service.id ||
    service.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") ||
    `service-${index + 1}`;
  const method = service.method || "GET";
  const expectedStatus = service.expectedStatus ?? 200;
  const timeoutMs = service.timeoutMs ?? defaultTimeoutMs;
  const enabled = service.enabled !== false;
  const tags = Array.isArray(service.tags) ? service.tags : [];
  const checkedAt = new Date().toISOString();

  if (!enabled) {
    return {
      id,
      name: service.name,
      description: service.description,
      url: service.url,
      method,
      expectedStatus,
      status: "disabled",
      statusCode: null,
      statusText: "Disabled",
      latencyMs: null,
      responsePreview: null,
      checkedAt,
      tags,
    };
  }

  const safeUrl = sanitizeHttpUrl(service.url);
  if (!safeUrl) {
    return {
      id,
      name: service.name,
      description: service.description,
      url: typeof service.url === "string" ? service.url : "",
      method,
      expectedStatus,
      status: "unhealthy",
      statusCode: null,
      statusText: "Invalid URL",
      latencyMs: null,
      responsePreview: null,
      checkedAt,
      error:
        "Invalid health check URL: only http:// and https:// URLs are allowed.",
      tags,
    };
  }

  const start = performance.now();
  try {
    const response = await fetch(safeUrl, {
      method,
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": "rpi_stat-health-checker/1.0",
        ...(service.headers || {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    const latencyMs = Math.round(performance.now() - start);
    let responsePreview: string | null = null;
    let bodyIndicatesDegraded = false;
    let bodyIndicatesUnhealthy = false;

    if (method !== "HEAD") {
      try {
        const { text, truncated } = await readBoundedResponseText(
          response,
          MAX_HEALTH_RESPONSE_BYTES
        );
        if (text) {
          const trimmed = text.trim();
          responsePreview = truncated
            ? `${trimmed.slice(0, 480)} [truncated]`
            : trimmed.slice(0, 500);
          try {
            const json = JSON.parse(trimmed);
            responsePreview = JSON.stringify(json, null, 2).slice(0, 600);
            if (json && typeof json === "object") {
              const rawStatus = String(
                json.status ?? json.state ?? json.health ?? ""
              ).toLowerCase();
              if (
                rawStatus === "error" ||
                rawStatus === "unhealthy" ||
                rawStatus === "down" ||
                rawStatus === "fail" ||
                json.healthy === false ||
                json.ok === false
              ) {
                bodyIndicatesUnhealthy = true;
              } else if (rawStatus === "degraded" || rawStatus === "warning") {
                bodyIndicatesDegraded = true;
              }
            }
          } catch {
            // Plain text or truncated response, keep bounded preview
          }
        }
      } catch {
        // Ignore body read error
      }
    }

    const statusMatches = response.status === expectedStatus;
    let status: HealthStatus = "healthy";
    if (!statusMatches || bodyIndicatesUnhealthy) {
      status = "unhealthy";
    } else if (bodyIndicatesDegraded || latencyMs > timeoutMs * 0.8) {
      status = "degraded";
    }

    return {
      id,
      name: service.name,
      description: service.description,
      url: service.url,
      method,
      expectedStatus,
      status,
      statusCode: response.status,
      statusText: response.statusText || (statusMatches ? "OK" : "HTTP Error"),
      latencyMs,
      responsePreview,
      checkedAt,
      error: !statusMatches
        ? `Expected HTTP ${expectedStatus}, received ${response.status}`
        : undefined,
      tags,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    const errorMessage = isTimeout
      ? `Request timed out after ${timeoutMs}ms`
      : err instanceof Error
      ? err.message
      : "Connection failed";

    return {
      id,
      name: service.name,
      description: service.description,
      url: service.url,
      method,
      expectedStatus,
      status: "unhealthy",
      statusCode: null,
      statusText: isTimeout ? "Timeout" : "Unreachable",
      latencyMs,
      responsePreview: null,
      checkedAt,
      error: errorMessage,
      tags,
    };
  }
}

const HEALTH_CHECKS_CACHE_TTL_MS = 10_000;

const globalForHealthCache = globalThis as typeof globalThis & {
  __rpiStatHealthChecksCache?: SingleFlightCache<HealthCheckSummary>;
};

const healthChecksCache =
  globalForHealthCache.__rpiStatHealthChecksCache ??
  (globalForHealthCache.__rpiStatHealthChecksCache =
    new SingleFlightCache<HealthCheckSummary>({
      ttlMs: HEALTH_CHECKS_CACHE_TTL_MS,
    }));

async function getHealthConfigCacheKey(): Promise<string> {
  const configPath = getHealthConfigPath();
  try {
    const stat = await fs.stat(/*turbopackIgnore: true*/ configPath);
    return `${configPath}:${stat.mtimeMs}`;
  } catch {
    return `${configPath}:missing`;
  }
}

async function executeAllHealthChecks(): Promise<HealthCheckSummary> {
  const { config, configPath, lastModified, error } = await loadHealthChecksConfig();
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 5000;
  const refreshIntervalMs = config.refreshIntervalMs ?? 30000;

  const results = await Promise.all(
    config.services.map((service, index) =>
      checkSingleService(service, index, defaultTimeoutMs)
    )
  );

  const summary = {
    total: results.length,
    healthy: results.filter((r) => r.status === "healthy").length,
    unhealthy: results.filter((r) => r.status === "unhealthy").length,
    degraded: results.filter((r) => r.status === "degraded").length,
    disabled: results.filter((r) => r.status === "disabled").length,
  };

  return {
    configPath: path.basename(configPath),
    configLastModified: lastModified,
    refreshIntervalMs,
    checkedAt: new Date().toISOString(),
    summary,
    results,
    ...(error ? { configError: error } : {}),
  };
}

export async function runAllHealthChecks(): Promise<HealthCheckSummary> {
  const cacheKey = await getHealthConfigCacheKey();
  return healthChecksCache.getOrCompute(executeAllHealthChecks, cacheKey);
}
