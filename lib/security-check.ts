import crypto from "crypto";
import dns from "dns/promises";
import fs from "fs/promises";
import net from "net";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { getSecurityReportsDir, RUNTIME_ENV_KEYS } from "./runtime-paths";

const execFileAsync = promisify(execFile);

export type SecurityCheckCounts = {
  pass: number;
  warn: number;
  fail: number;
  info: number;
};

export type SecurityCheckReport = {
  id: string;
  targetUrl: string;
  hostname: string;
  verdict: string;
  overallStatus: "pass" | "warn" | "fail";
  counts: SecurityCheckCounts;
  markdown: string;
  exitCode: number;
  durationMs: number;
  checkedAt: string;
  skipCt: boolean;
};

export type SecurityCheckHistoryResponse = {
  running: boolean;
  history: SecurityCheckReport[];
};

const MAX_HISTORY_ITEMS = 5;
const SCAN_TIMEOUT_MS = 45_000;
const PER_REQUEST_TIMEOUT_MS = 10_000;
const MAX_URL_LENGTH = 512;

const SANITIZED_EXACT_ENV_KEYS = new Set([
  "APP_DIR",
  "PORT",
  "NODE_ENV",
  "ADMIN_PASSWORD",
  "ADMIN_PASSWORD_HASH",
  "NORMAL_PASSWORD",
  "NORMAL_PASSWORD_HASH",
  "USER_PASSWORD",
  "USER_PASSWORD_HASH",
  "AUTH_SECRET",
  "FORCE_SECURE_COOKIES",
  "ACTIONS_CONFIG",
  "HEALTH_CHECKS_CONFIG",
  "ALLOWED_DEV_ORIGINS",
  "ALLOWED_ORIGINS",
  "DOCKER_PROXY_URL",
  "REMOTE_SCAN_AGENT_TOKEN",
  "REMOTE_SCAN_AGENT_TOKEN_HASH",
  "REMOTE_SCANS_DIR",
  "REMOTE_SCANS_MAX_ITEMS",
  "NEXT_RUNTIME",
  "INIT_CWD",
  ...RUNTIME_ENV_KEYS,
]);

const SANITIZED_ENV_PREFIXES = ["NEXT_PRIVATE_", "__NEXT_", "npm_"];

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SANITIZED_EXACT_ENV_KEYS.has(key)) continue;
    if (SANITIZED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    sanitized[key] = value;
  }
  if (!sanitized.HOME) {
    sanitized.HOME = os.homedir();
  }
  return sanitized as NodeJS.ProcessEnv;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);
  if (version === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice("::ffff:".length);
      if (net.isIPv4(mapped)) {
        return isPrivateOrReservedIpv4(mapped);
      }
      return true;
    }
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
];

export type TargetUrlValidationResult =
  | { ok: true; url: string; hostname: string }
  | { ok: false; error: string };

export async function validateSecurityCheckTarget(
  rawInput: string
): Promise<TargetUrlValidationResult> {
  if (typeof rawInput !== "string") {
    return { ok: false, error: "Please enter a valid HTTPS web address." };
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "Please enter a web address to check." };
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, error: "Web address is too long." };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return {
      ok: false,
      error: "Web address must not contain spaces or control characters.",
    };
  }

  // Allow users to enter bare hostnames like "rpi.example.com"
  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return {
      ok: false,
      error: "Invalid URL format. Example: https://rpi.example.com",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Only https:// web addresses are supported by the security check.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "Web address must not include embedded credentials.",
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || !hostname.includes(".")) {
    return {
      ok: false,
      error: "Please enter a public domain name (e.g. https://rpi.example.com).",
    };
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return {
      ok: false,
      error: "Loopback and local-network hostnames cannot be scanned.",
    };
  }

  const strippedHost = hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(strippedHost) !== 0) {
    if (isPrivateOrReservedIp(strippedHost)) {
      return {
        ok: false,
        error: "Private, loopback, or reserved IP addresses cannot be scanned.",
      };
    }
  } else {
    // Resolve DNS to block hostnames pointing to internal/loopback/metadata IPs
    try {
      const addresses = await dns.lookup(hostname, { all: true });
      if (!addresses.length) {
        return {
          ok: false,
          error: `Could not resolve DNS for '${hostname}'.`,
        };
      }
      for (const addr of addresses) {
        if (isPrivateOrReservedIp(addr.address)) {
          return {
            ok: false,
            error: `Target '${hostname}' resolves to a private or reserved IP address and cannot be scanned.`,
          };
        }
      }
    } catch {
      return {
        ok: false,
        error: `DNS lookup failed for '${hostname}'. Verify the domain name is reachable.`,
      };
    }
  }

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: "Invalid port number in web address." };
    }
  }

  // Normalize strictly to scheme + host (origin)
  return {
    ok: true,
    url: `${parsed.protocol}//${parsed.host}`,
    hostname,
  };
}

function parseReportSummary(markdown: string): {
  verdict: string;
  overallStatus: "pass" | "warn" | "fail";
  counts: SecurityCheckCounts;
} {
  const verdictMatch = markdown.match(/-\s+\*\*Overall Verdict:\*\*\s*(.+)/);
  const countsMatch = markdown.match(
    /\*\*(\d+)\s+Pass\*\*\s*\|\s*[^*]*\*\*(\d+)\s+Warn\*\*\s*\|\s*[^*]*\*\*(\d+)\s+Fail\*\*\s*\|\s*[^*]*\*\*(\d+)\s+Info\*\*/i
  );

  const counts: SecurityCheckCounts = countsMatch
    ? {
        pass: Number(countsMatch[1]) || 0,
        warn: Number(countsMatch[2]) || 0,
        fail: Number(countsMatch[3]) || 0,
        info: Number(countsMatch[4]) || 0,
      }
    : { pass: 0, warn: 0, fail: 0, info: 0 };

  const overallStatus: "pass" | "warn" | "fail" =
    counts.fail > 0 ? "fail" : counts.warn > 0 ? "warn" : "pass";

  const verdict = verdictMatch?.[1]?.trim() ||
    (overallStatus === "fail"
      ? "ACTION REQUIRED (Failures Detected)"
      : overallStatus === "warn"
      ? "GOOD WITH WARNINGS"
      : "ALL CHECKS PASSED");

  return { verdict, overallStatus, counts };
}

export class SecurityScanBusyError extends Error {
  constructor() {
    super("A security check is already in progress. Please wait for it to finish.");
    this.name = "SecurityScanBusyError";
  }
}

export class SecurityScanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityScanValidationError";
  }
}

type GlobalScanState = {
  running: boolean;
  history: SecurityCheckReport[];
};

const globalForSecurityCheck = globalThis as typeof globalThis & {
  __rpiStatSecurityCheckState?: GlobalScanState;
};

const scanState: GlobalScanState =
  globalForSecurityCheck.__rpiStatSecurityCheckState ??
  (globalForSecurityCheck.__rpiStatSecurityCheckState = {
    running: false,
    history: [],
  });

export function getSecurityCheckHistory(): SecurityCheckHistoryResponse {
  return {
    running: scanState.running,
    history: [...scanState.history],
  };
}

function recordScanReport(report: SecurityCheckReport) {
  scanState.history.unshift(report);
  if (scanState.history.length > MAX_HISTORY_ITEMS) {
    scanState.history.length = MAX_HISTORY_ITEMS;
  }
}

export async function runSecurityCheckSuite(
  rawUrl: string,
  options: { skipCt?: boolean } = {}
): Promise<SecurityCheckReport> {
  if (scanState.running) {
    throw new SecurityScanBusyError();
  }

  const validation = await validateSecurityCheckTarget(rawUrl);
  if (!validation.ok) {
    throw new SecurityScanValidationError(validation.error);
  }

  const skipCt = Boolean(options.skipCt);
  const projectRoot = /*turbopackIgnore: true*/ process.cwd();
  const scriptPath = path.join(projectRoot, "scripts", "security-check.mjs");
  const reportsDir = getSecurityReportsDir();
  await fs.mkdir(reportsDir, { recursive: true });

  const checkedAt = new Date().toISOString();
  const timestamp = checkedAt.replace(/[:.]/g, "-").slice(0, 19);
  const safeHostname = validation.hostname.replace(/[^a-zA-Z0-9._-]/g, "_");
  const reportPath = path.join(
    reportsDir,
    `security-report-${safeHostname}-${timestamp}.md`
  );

  const args = [
    scriptPath,
    "--url",
    validation.url,
    "--out",
    reportPath,
    "--timeout",
    String(PER_REQUEST_TIMEOUT_MS),
  ];
  if (skipCt) {
    args.push("--skip-ct");
  }

  scanState.running = true;
  const start = performance.now();
  let savedReport = false;

  try {
    let exitCode = 0;

    try {
      await execFileAsync(process.execPath, args, {
        cwd: projectRoot,
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: buildSanitizedEnv(),
      });
    } catch (err) {
      const execErr = err as {
        code?: number | string;
        killed?: boolean;
        stderr?: string;
        message?: string;
      };
      // scripts/security-check.mjs exits with code 2 when FAIL findings exist,
      // after successfully writing the full Markdown report.
      if (execErr.code === 2) {
        exitCode = 2;
      } else if (execErr.killed) {
        throw new Error(
          `Security check timed out after ${Math.round(SCAN_TIMEOUT_MS / 1000)}s.`
        );
      } else {
        throw new Error("Security check script failed to complete.");
      }
    }

    const markdown = await fs.readFile(reportPath, "utf8");
    savedReport = true;
    const durationMs = Math.round(performance.now() - start);
    const { verdict, overallStatus, counts } = parseReportSummary(markdown);

    const report: SecurityCheckReport = {
      id: crypto.randomUUID(),
      targetUrl: validation.url,
      hostname: validation.hostname,
      verdict,
      overallStatus,
      counts,
      markdown,
      exitCode,
      durationMs,
      checkedAt,
      skipCt,
    };

    recordScanReport(report);
    return report;
  } finally {
    scanState.running = false;
    if (!savedReport) {
      await fs.unlink(reportPath).catch(() => {
        // Ignore cleanup errors if report file was not created
      });
    }
  }
}
