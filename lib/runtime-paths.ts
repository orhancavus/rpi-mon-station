import path from "path";

export type AppEnvironment = "development" | "production";

export const RUNTIME_ENV_KEYS = [
  "RPI_STAT_CONFIG_DIR",
  "RPI_STAT_DATA_DIR",
  "RPI_STAT_ENV",
  "NEXT_DIST_DIR",
  "AGY_BIN",
  "BWRAP_BIN",
  "NETDIAG_BIN",
  "LINK_ANALYZER_SKILL_DIR",
  "CLOUDFLARED_METRICS_URL",
] as const;

function resolveDir(envValue: string | undefined, defaultSubdir: string): string {
  const cwd = /*turbopackIgnore: true*/ process.cwd();
  const trimmed = envValue?.trim();
  if (trimmed) {
    return path.isAbsolute(trimmed)
      ? path.normalize(trimmed)
      : path.resolve(cwd, trimmed);
  }
  return path.join(cwd, defaultSubdir);
}

/**
 * Directory for runtime JSON configs (`actions.json`, `health-checks.json`,
 * `dashboard-layout.json`). Controlled by `RPI_STAT_CONFIG_DIR` (defaults to `<cwd>/config`).
 */
export function getConfigDir(): string {
  return resolveDir(process.env.RPI_STAT_CONFIG_DIR, "config");
}

/**
 * Directory for persisted runtime data (`metrics-history.json`, and
 * `security-reports/` when `RPI_STAT_DATA_DIR` is explicitly configured).
 * Controlled by `RPI_STAT_DATA_DIR` (defaults to `<cwd>/data`).
 */
export function getDataDir(): string {
  return resolveDir(process.env.RPI_STAT_DATA_DIR, "data");
}

/**
 * Resolve a runtime config file, honoring an explicit per-file env override
 * (such as `ACTIONS_CONFIG` or `HEALTH_CHECKS_CONFIG`) before falling back to
 * `<getConfigDir()>/<defaultFileName>`.
 */
export function resolveConfigFilePath(
  overrideEnvKey: "ACTIONS_CONFIG" | "HEALTH_CHECKS_CONFIG",
  defaultFileName: string
): string {
  const cwd = /*turbopackIgnore: true*/ process.cwd();
  const envPath = process.env[overrideEnvKey]?.trim();
  if (envPath) {
    return path.isAbsolute(envPath)
      ? path.normalize(envPath)
      : path.resolve(cwd, envPath);
  }
  return path.join(getConfigDir(), defaultFileName);
}

export function getDashboardLayoutPath(): string {
  return path.join(getConfigDir(), "dashboard-layout.json");
}

export function getMetricsHistoryPath(): string {
  return path.join(getDataDir(), "metrics-history.json");
}

export function getAccessibilityHistoryPath(): string {
  return path.join(getDataDir(), "accessibility-history.json");
}

/**
 * When `RPI_STAT_DATA_DIR` is explicitly configured, store security reports under
 * `<RPI_STAT_DATA_DIR>/security-reports` so all runtime artifacts live together.
 * Otherwise preserve the legacy `<cwd>/security-reports` location.
 */
export function getSecurityReportsDir(): string {
  const dataDirOverride = process.env.RPI_STAT_DATA_DIR?.trim();
  if (dataDirOverride) {
    return path.join(getDataDir(), "security-reports");
  }
  return path.join(/*turbopackIgnore: true*/ process.cwd(), "security-reports");
}

/**
 * Directory for persisted Link Analyzer reports (`reports.json`).
 * Always stored under `<getDataDir()>/link-analyses`.
 */
export function getLinkAnalysesDir(): string {
  return path.join(getDataDir(), "link-analyses");
}

/**
 * Directory for persisted Speed Test reports (`reports.json`).
 * Always stored under `<getDataDir()>/speed-tests`.
 */
export function getSpeedTestsDir(): string {
  return path.join(getDataDir(), "speed-tests");
}

/**
 * File path for persisted authentication lockout state (`auth-rate-limit.json`).
 */
export function getAuthRateLimitPath(): string {
  return path.join(getDataDir(), "auth-rate-limit.json");
}

/**
 * Detect whether the app is running in development or production mode.
 * Explicit `RPI_STAT_ENV` (`dev`/`development` or `prod`/`production`) takes precedence
 * over `NODE_ENV`.
 */
export function getAppEnvironment(): AppEnvironment {
  const explicit = process.env.RPI_STAT_ENV?.trim().toLowerCase();
  if (explicit === "dev" || explicit === "development") {
    return "development";
  }
  if (explicit === "prod" || explicit === "production") {
    return "production";
  }
  return process.env.NODE_ENV === "production" ? "production" : "development";
}
