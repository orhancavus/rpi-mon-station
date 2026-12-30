#!/usr/bin/env node
/**
 * rpi_stat Defensive Security Posture Check Suite
 *
 * Runs non-destructive, read-only configuration and security posture checks
 * against a deployed rpi_stat instance from another computer and outputs
 * a summary + detailed Markdown report.
 *
 * Requirements: Node.js >= 18 (zero external dependencies)
 *
 * Usage:
 *   node scripts/security-check.mjs --url https://your-subdomain.example.com
 *   node scripts/security-check.mjs --url https://your-subdomain.example.com --out report.md --json
 *   node scripts/security-check.mjs --url https://your-subdomain.example.com --lan-ip 192.168.1.50 --port 3000 --extra-ports 8080,8443
 *   node scripts/security-check.mjs --url https://your-subdomain.example.com --test-rate-limit
 *   node scripts/security-check.mjs --local-audit --json
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10000;

function parsePortList(raw) {
  const ports = [];
  const seen = new Set();
  for (const part of String(raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`Invalid port in --extra-ports: "${trimmed}"`);
    }
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new Error(`Port out of range (1-65535) in --extra-ports: ${trimmed}`);
    }
    if (!seen.has(num)) {
      seen.add(num);
      ports.push(num);
    }
  }
  return ports;
}

function parseArgs(argv) {
  const opts = {
    url: "",
    out: "",
    json: false,
    jsonOut: "",
    lanIp: "",
    port: 3000,
    extraPorts: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    skipCt: false,
    testRateLimit: false,
    localAudit: false,
    envFile: "",
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--url":
      case "-u":
        opts.url = argv[++i] ?? "";
        break;
      case "--out":
      case "-o":
        opts.out = argv[++i] ?? "";
        break;
      case "--json": {
        opts.json = true;
        const next = argv[i + 1];
        if (
          next &&
          !next.startsWith("-") &&
          !next.startsWith("https://") &&
          !next.startsWith("http://")
        ) {
          opts.jsonOut = argv[++i];
        }
        break;
      }
      case "--lan-ip":
        opts.lanIp = argv[++i] ?? "";
        break;
      case "--port":
        opts.port = Number(argv[++i] ?? "3000");
        break;
      case "--extra-ports":
        opts.extraPorts.push(...parsePortList(argv[++i] ?? ""));
        break;
      case "--timeout":
        opts.timeoutMs = Number(argv[++i] ?? String(DEFAULT_TIMEOUT_MS));
        break;
      case "--skip-ct":
        opts.skipCt = true;
        break;
      case "--test-rate-limit":
        opts.testRateLimit = true;
        break;
      case "--local-audit":
        opts.localAudit = true;
        break;
      case "--env-file":
        opts.envFile = argv[++i] ?? "";
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        if (!arg.startsWith("-") && !opts.url) {
          opts.url = arg;
        } else {
          console.error(`Unknown argument: ${arg}`);
          opts.help = true;
        }
    }
  }
  opts.extraPorts = [...new Set(opts.extraPorts)];
  return opts;
}

function printUsage() {
  console.log(`
rpi_stat Defensive Security Posture Check Suite

Usage:
  node scripts/security-check.mjs --url <https://host> [options]
  node scripts/security-check.mjs --local-audit [options]

Options:
  -u, --url <url>             Target HTTPS URL (required unless --local-audit or --lan-ip is used)
  -o, --out <file.md>         Output Markdown report path (default: security-reports/security-report-<host>-<date>.md)
      --json [file.json]      Also emit a machine-readable JSON report (default: alongside --out)
      --lan-ip <ip>           Optional Raspberry Pi LAN IP to verify app & Docker (2375/2376) ports are NOT exposed
      --port <port>           App port to check with --lan-ip (default: 3000)
      --extra-ports <p1,p2>   Comma-separated additional LAN ports to verify closed (requires --lan-ip)
      --timeout <ms>          Request/socket timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
      --skip-ct               Skip passive Certificate Transparency (crt.sh) lookup
      --test-rate-limit       Opt-in: send controlled invalid POST /api/auth attempts to verify 429 + Retry-After
      --local-audit           Opt-in (CLI): audit local .env permissions (0600), scrypt hashes, AUTH_SECRET & npm audit
      --env-file <path>       Optional custom .env path for --local-audit (default: ./.env)
  -h, --help                  Show this help message
`);
}

/**
 * Fetch wrapper with timeout and manual redirect handling.
 */
async function safeFetch(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: "manual",
      ...options,
      signal: controller.signal,
    });
    const text = await response.text();
    return { ok: true, response, text };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function isCloudflareAccessRedirect(response) {
  const status = response.status;
  const loc = response.headers.get("location") ?? "";
  return (
    status >= 300 &&
    status < 400 &&
    (loc.includes("cloudflareaccess.com") || loc.includes("/cdn-cgi/access/"))
  );
}

function getSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

const MAX_RAW_RESPONSE_BYTES = 16 * 1024;

/**
 * Raw HTTPS request helper for probes that WHATWG fetch restricts or normalizes
 * (e.g. TRACE method, protocol-relative //evil.invalid/ paths, custom Host/X-Forwarded-Host).
 */
function rawHttpsRequest(
  { hostname, port = 443, method = "GET", path: reqPath = "/", headers = {} },
  timeoutMs = DEFAULT_TIMEOUT_MS
) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = https.request(
      {
        hostname,
        port,
        servername: hostname,
        method,
        path: reqPath,
        headers,
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let receivedBytes = 0;

        res.on("data", (chunk) => {
          if (receivedBytes < MAX_RAW_RESPONSE_BYTES) {
            const remaining = MAX_RAW_RESPONSE_BYTES - receivedBytes;
            chunks.push(chunk.subarray(0, remaining));
            receivedBytes += Math.min(chunk.length, remaining);
          }
        });

        res.on("end", () => {
          finish({
            ok: true,
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });

        res.on("error", (err) => {
          finish({ ok: false, error: err.message });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });

    req.on("error", (err) => {
      finish({ ok: false, error: err.code ? `${err.code}: ${err.message}` : err.message });
    });

    req.end();
  });
}

function isCloudflareAccessLocation(location) {
  const loc = String(location ?? "");
  return loc.includes("cloudflareaccess.com") || loc.includes("/cdn-cgi/access/");
}

function getHeaderString(headers, name) {
  const val = headers?.[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(", ");
  return typeof val === "string" ? val : "";
}

/**
 * Directive-level Content-Security-Policy audit.
 */
function auditCsp(cspHeader) {
  if (!cspHeader || !cspHeader.trim()) {
    return {
      ok: false,
      issues: ["Content-Security-Policy header is missing."],
      directives: new Map(),
    };
  }

  // Per CSP3, duplicate directives are ignored after the first occurrence.
  const directives = new Map();
  for (const rawPart of cspHeader.split(";")) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts[0].toLowerCase();
    const values = parts.slice(1);
    if (!directives.has(name)) {
      directives.set(name, values);
    }
  }

  const issues = [];
  const lowerTokens = (name) => (directives.get(name) ?? []).map((t) => t.toLowerCase());

  // 1. Check effective script-src (falls back to default-src)
  const hasScriptSrc = directives.has("script-src");
  const scriptSrcDirective = hasScriptSrc ? "script-src" : "default-src";
  const effectiveScriptSrc = hasScriptSrc
    ? lowerTokens("script-src")
    : lowerTokens("default-src");

  if (effectiveScriptSrc.length === 0) {
    issues.push("Missing `script-src` (and `default-src` fallback).");
  } else {
    if (effectiveScriptSrc.includes("'unsafe-eval'")) {
      issues.push(`\`${scriptSrcDirective}\` allows \`'unsafe-eval'\`.`);
    }
    const wildcardTokens = effectiveScriptSrc.filter(
      (t) => t === "*" || t.includes("*") || t === "http:" || t === "https:"
    );
    if (wildcardTokens.length > 0) {
      issues.push(
        `\`${scriptSrcDirective}\` contains overly broad wildcard/scheme source(s): ${wildcardTokens
          .map((t) => `\`${t}\``)
          .join(", ")}.`
      );
    }
    if (effectiveScriptSrc.includes("data:")) {
      issues.push(`\`${scriptSrcDirective}\` allows \`data:\` script URLs.`);
    }
  }

  // Also flag 'unsafe-eval' if present in any other directive (e.g. script-src-elem)
  for (const [dirName, tokens] of directives.entries()) {
    if (dirName === scriptSrcDirective) continue;
    if (tokens.some((t) => t.toLowerCase() === "'unsafe-eval'")) {
      issues.push(`\`${dirName}\` allows \`'unsafe-eval'\`.`);
    }
  }

  // 2. frame-ancestors 'none'
  const frameAncestors = lowerTokens("frame-ancestors");
  if (frameAncestors.length !== 1 || frameAncestors[0] !== "'none'") {
    issues.push(
      frameAncestors.length === 0
        ? "Missing `frame-ancestors 'none'`."
        : `Expected \`frame-ancestors 'none'\`, found \`frame-ancestors ${directives
            .get("frame-ancestors")
            .join(" ")}\`.`
    );
  }

  // 3. object-src 'none'
  const objectSrc = lowerTokens("object-src");
  if (objectSrc.length !== 1 || objectSrc[0] !== "'none'") {
    issues.push(
      objectSrc.length === 0
        ? "Missing `object-src 'none'`."
        : `Expected \`object-src 'none'\`, found \`object-src ${directives
            .get("object-src")
            .join(" ")}\`.`
    );
  }

  // 4. base-uri 'self' (or 'none')
  const baseUri = lowerTokens("base-uri");
  if (
    baseUri.length === 0 ||
    !baseUri.every((t) => t === "'self'" || t === "'none'")
  ) {
    issues.push(
      baseUri.length === 0
        ? "Missing `base-uri 'self'`."
        : `Expected \`base-uri 'self'\` (or \`'none'\`), found \`base-uri ${directives
            .get("base-uri")
            .join(" ")}\`.`
    );
  }

  // 5. form-action 'self' (or 'none')
  const formAction = lowerTokens("form-action");
  if (
    formAction.length === 0 ||
    !formAction.every((t) => t === "'self'" || t === "'none'")
  ) {
    issues.push(
      formAction.length === 0
        ? "Missing `form-action 'self'`."
        : `Expected \`form-action 'self'\` (or \`'none'\`), found \`form-action ${directives
            .get("form-action")
            .join(" ")}\`.`
    );
  }

  // 6. upgrade-insecure-requests
  if (!directives.has("upgrade-insecure-requests")) {
    issues.push("Missing `upgrade-insecure-requests` directive.");
  }

  return {
    ok: issues.length === 0,
    issues,
    directives,
  };
}

/**
 * Checks whether a redirect Location header resolves to an untrusted host
 * (including protocol-relative //host and backslash /\host variants).
 */
function isRedirectToHost(location, baseUrl, untrustedHost) {
  const trimmed = String(location ?? "").trim();
  if (!trimmed) return false;
  const target = untrustedHost.toLowerCase();

  for (const candidate of [trimmed, trimmed.replace(/\\/g, "/")]) {
    try {
      const resolved = new URL(candidate, baseUrl);
      if (resolved.hostname.toLowerCase() === target) {
        return true;
      }
    } catch {
      // ignore unparseable location values
    }
  }
  return false;
}

function inspectTls(hostname, port = 443, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const socket = tls.connect(
      {
        host: hostname,
        port,
        servername: hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      () => {
        const protocol = socket.getProtocol();
        const cipher = socket.getCipher();
        const cert = socket.getPeerCertificate(true);
        const authorized = socket.authorized;
        socket.end();
        finish({ ok: true, protocol, cipher, cert, authorized });
      }
    );

    socket.on("timeout", () => {
      socket.destroy();
      finish({ ok: false, error: "TLS handshake timed out" });
    });

    socket.on("error", (err) => {
      finish({ ok: false, error: err.message });
    });
  });
}

/**
 * Attempts a legacy TLS 1.0 / 1.1 handshake (maxVersion: "TLSv1.1") to prove
 * deprecated protocols are explicitly refused by the server/edge.
 */
function probeLegacyTls(hostname, port = 443, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let socket;
    try {
      socket = tls.connect(
        {
          host: hostname,
          port,
          servername: hostname,
          minVersion: "TLSv1",
          maxVersion: "TLSv1.1",
          ciphers: "DEFAULT@SECLEVEL=0",
          rejectUnauthorized: false,
          timeout: Math.min(timeoutMs, 5000),
        },
        () => {
          const protocol = socket.getProtocol();
          const cipher = socket.getCipher();
          socket.end();
          finish({
            accepted: true,
            protocol,
            cipher: cipher?.name ?? "unknown",
            reason: `Server negotiated deprecated ${protocol}`,
          });
        }
      );
    } catch (err) {
      finish({
        accepted: false,
        inconclusive: true,
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    socket.on("timeout", () => {
      socket.destroy();
      finish({
        accepted: false,
        inconclusive: false,
        reason: "Legacy TLS handshake timed out / dropped",
      });
    });

    socket.on("error", (err) => {
      const msg = err.message || err.code || String(err);
      const localClientUnsupported =
        /no protocols available|invalid protocol|ERR_TLS_INVALID_PROTOCOL/i.test(msg);
      finish({
        accepted: false,
        inconclusive: localClientUnsupported,
        reason: msg,
      });
    });
  });
}

const STRONG_EC_CURVES = new Set([
  "prime256v1",
  "p-256",
  "secp256r1",
  "secp384r1",
  "p-384",
  "secp521r1",
  "p-521",
]);

function inspectCertKeyStrength(cert) {
  if (!cert) {
    return { type: "unknown", detail: "unknown", strong: false, reason: "Missing certificate" };
  }

  if (Buffer.isBuffer(cert.raw) && cert.raw.length > 0) {
    try {
      const x509 = new crypto.X509Certificate(cert.raw);
      const keyType = x509.publicKey.asymmetricKeyType ?? "unknown";
      const details = x509.publicKey.asymmetricKeyDetails ?? {};

      if (keyType === "rsa" || keyType === "rsa-pss") {
        const bits = details.modulusLength ?? cert.bits ?? 0;
        const strong = bits >= 2048;
        return {
          type: keyType.toUpperCase(),
          detail: `${keyType.toUpperCase()} ${bits}-bit`,
          strong,
          reason: strong ? "" : `RSA key size (${bits}-bit) is below 2048 bits`,
        };
      }

      if (keyType === "ec") {
        const curve = String(details.namedCurve ?? cert.asn1Curve ?? cert.nistCurve ?? "unknown");
        const strong = STRONG_EC_CURVES.has(curve.toLowerCase());
        return {
          type: "ECDSA",
          detail: `ECDSA (${curve})`,
          strong,
          reason: strong ? "" : `ECDSA curve (${curve}) is weaker than P-256`,
        };
      }

      if (keyType === "ed25519" || keyType === "ed448") {
        return {
          type: keyType.toUpperCase(),
          detail: keyType.toUpperCase(),
          strong: true,
          reason: "",
        };
      }

      return {
        type: keyType,
        detail: `${keyType}${cert.bits ? ` ${cert.bits}-bit` : ""}`,
        strong: (cert.bits ?? 0) >= 2048,
        reason: (cert.bits ?? 0) >= 2048 ? "" : `Unrecognized or weak key type (${keyType})`,
      };
    } catch {
      // fall back to peer cert fields below
    }
  }

  if (cert.nistCurve || cert.asn1Curve) {
    const curve = String(cert.nistCurve ?? cert.asn1Curve);
    const strong = STRONG_EC_CURVES.has(curve.toLowerCase());
    return {
      type: "ECDSA",
      detail: `ECDSA (${curve})`,
      strong,
      reason: strong ? "" : `ECDSA curve (${curve}) is weaker than P-256`,
    };
  }
  if (typeof cert.bits === "number") {
    const strong = cert.bits >= 2048;
    return {
      type: "RSA",
      detail: `RSA ${cert.bits}-bit`,
      strong,
      reason: strong ? "" : `Key size (${cert.bits}-bit) is below 2048 bits`,
    };
  }

  return { type: "unknown", detail: "unknown", strong: false, reason: "Unable to determine public key strength" };
}

function extractCertChain(leafCert) {
  const chain = [];
  const seen = new Set();
  let current = leafCert;

  while (current && typeof current === "object" && chain.length < 10) {
    const fp = current.fingerprint256 || current.fingerprint || `${chain.length}`;
    if (seen.has(fp)) break;
    seen.add(fp);

    const validFrom = current.valid_from ? new Date(current.valid_from) : null;
    const validTo = current.valid_to ? new Date(current.valid_to) : null;
    const now = Date.now();
    const notYetValid = Boolean(validFrom && !Number.isNaN(validFrom.getTime()) && validFrom.getTime() > now);
    const daysLeft =
      validTo && !Number.isNaN(validTo.getTime())
        ? Math.floor((validTo.getTime() - now) / (1000 * 60 * 60 * 24))
        : null;

    chain.push({
      subject: current.subject?.CN ?? current.subject?.O ?? "unknown",
      issuer: current.issuer?.O ?? current.issuer?.CN ?? "unknown",
      validFrom: current.valid_from ?? "unknown",
      validTo: current.valid_to ?? "unknown",
      notYetValid,
      daysLeft,
      key: inspectCertKeyStrength(current),
    });

    const next = current.issuerCertificate;
    if (!next || next === current) break;
    current = next;
  }

  return chain;
}

function parseHstsHeader(hstsHeader) {
  if (!hstsHeader || !hstsHeader.trim()) {
    return { present: false, maxAge: 0, includeSubDomains: false, preload: false };
  }
  const directives = hstsHeader
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean);
  let maxAge = 0;
  let includeSubDomains = false;
  let preload = false;

  for (const dir of directives) {
    const lower = dir.toLowerCase();
    if (lower.startsWith("max-age=")) {
      const val = lower.slice("max-age=".length).replace(/^"|"$/g, "");
      if (/^\d+$/.test(val)) {
        maxAge = Number(val);
      }
    } else if (lower === "includesubdomains") {
      includeSubDomains = true;
    } else if (lower === "preload") {
      preload = true;
    }
  }

  return { present: true, maxAge, includeSubDomains, preload };
}

function checkTcpPort(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ reachable: true, reason: "TCP connection accepted" }));
    socket.once("timeout", () => finish({ reachable: false, reason: "Connection timed out (filtered/unreachable)" }));
    socket.once("error", (err) => finish({ reachable: false, reason: err.code || err.message }));

    socket.connect(port, host);
  });
}

function statusBadge(status) {
  switch (status) {
    case "PASS":
      return "✅ PASS";
    case "WARN":
      return "⚠️ WARN";
    case "FAIL":
      return "❌ FAIL";
    default:
      return "ℹ️ INFO";
  }
}

function escapeMd(str) {
  return String(str).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

// Cloudflare published IP ranges (https://www.cloudflare.com/ips-v4 & /ips-v6)
const CLOUDFLARE_IPV4_CIDRS = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

const CLOUDFLARE_IPV6_CIDRS = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

function ipv4ToBigInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = (result << 8n) | BigInt(n);
  }
  return result;
}

function ipv6ToBigInt(rawIp) {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  // Handle embedded IPv4 suffix (e.g. ::ffff:104.16.0.1)
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToBigInt(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;

  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

function ipInCidr(ip, cidr) {
  const [network, prefixStr] = cidr.split("/");
  const prefix = Number(prefixStr);
  const ipVer = net.isIP(ip);
  const netVer = net.isIP(network);
  if (ipVer === 0 || ipVer !== netVer) return false;

  if (ipVer === 4) {
    const ipVal = ipv4ToBigInt(ip);
    const netVal = ipv4ToBigInt(network);
    if (ipVal === null || netVal === null || prefix < 0 || prefix > 32) return false;
    const shift = BigInt(32 - prefix);
    return (ipVal >> shift) === (netVal >> shift);
  }

  const ipVal = ipv6ToBigInt(ip);
  const netVal = ipv6ToBigInt(network);
  if (ipVal === null || netVal === null || prefix < 0 || prefix > 128) return false;
  const shift = BigInt(128 - prefix);
  return (ipVal >> shift) === (netVal >> shift);
}

function isCloudflareIp(rawIp) {
  const ip = String(rawIp ?? "").trim().replace(/^\[|\]$/g, "");
  const ver = net.isIP(ip);
  if (ver === 4) {
    return CLOUDFLARE_IPV4_CIDRS.some((cidr) => ipInCidr(ip, cidr));
  }
  if (ver === 6) {
    return CLOUDFLARE_IPV6_CIDRS.some((cidr) => ipInCidr(ip, cidr));
  }
  return false;
}

function looksLikeSensitiveExposure(reqPath, response, text) {
  if (response.status !== 200 || isCloudflareAccessRedirect(response)) {
    return false;
  }
  const lowerBody = text.slice(0, 512).trim().toLowerCase();
  const isHtmlDoc =
    lowerBody.startsWith("<!doctype html") || lowerBody.startsWith("<html");

  if (reqPath === "/.env" || reqPath === "/.env.local" || reqPath === "/.env.production") {
    if (isHtmlDoc) return false;
    return (
      text.includes("PASSWORD_HASH") ||
      text.includes("AUTH_SECRET") ||
      text.includes("SESSION_SECRET") ||
      text.includes("ADMIN_PASSWORD") ||
      text.includes("NORMAL_PASSWORD") ||
      text.includes("DOCKER_PROXY_URL") ||
      /^[A-Z][A-Z0-9_]{2,}=/m.test(text)
    );
  }
  if (reqPath === "/.git/HEAD") {
    return text.includes("ref: refs/") || /^[0-9a-f]{40}\s*$/i.test(text.trim());
  }
  if (reqPath === "/.git/config") {
    return (
      text.includes("[core]") ||
      text.includes("repositoryformatversion") ||
      text.includes('[remote "')
    );
  }
  if (reqPath === "/package.json") {
    return text.includes('"dependencies"') || text.includes('"devDependencies"');
  }
  if (reqPath === "/config/actions.json" || reqPath === "/config/health-checks.json") {
    return text.includes('"actions"') || text.includes('"checks"');
  }
  if (reqPath === "/security-report.md") {
    return (
      text.includes("# Security Posture Report:") ||
      (text.includes("## Executive Summary") && text.includes("| ID | Category |"))
    );
  }
  if (
    reqPath === "/rpi-stat.sh" ||
    reqPath === "/install.sh" ||
    reqPath === "/start-prod.sh" ||
    reqPath === "/run_with_tunel.sh"
  ) {
    if (isHtmlDoc) return false;
    return (
      text.includes("#!/usr/bin/env bash") ||
      text.includes("#!/bin/bash") ||
      text.includes("cloudflared") ||
      text.includes("next start")
    );
  }
  return false;
}

function extractClientJsBundles(html, maxBundles = 5) {
  if (!html) return [];
  const bundles = [];
  const seen = new Set();
  const regex = /(\/_next\/static\/[^\s"'<>\\]+\.js)(?:\?[^\s"'<>\\]*)?/g;
  let match;
  while ((match = regex.exec(html)) !== null && bundles.length < maxBundles) {
    const jsPath = match[1];
    if (!seen.has(jsPath)) {
      seen.add(jsPath);
      bundles.push(jsPath);
    }
  }
  return bundles;
}

const ERROR_LEAK_PATTERNS = [
  { label: "JS stack frame", regex: /\bat\s+(?:[\w$.<>]+\s+\([^)]+:\d+:\d+\)|\/[^\s)]+:\d+:\d+)/ },
  { label: "raw JS exception", regex: /\b(?:SyntaxError|TypeError|ReferenceError|RangeError|EvalError|URIError):\s/ },
  { label: "absolute server path", regex: /(?:\/home\/|\/Users\/|\/root\/|\/var\/www\/|\/opt\/|\/srv\/|[A-Z]:\\Users\\)[^\s"'<>]+/ },
  { label: "Next.js/Webpack internals", regex: /(?:node_modules\/next\/|next\/dist\/server\/|__webpack_require__)/ },
];

function detectErrorLeakage(text) {
  const snippet = String(text ?? "").slice(0, 16 * 1024);
  const matches = [];
  for (const { label, regex } of ERROR_LEAK_PATTERNS) {
    if (regex.test(snippet)) {
      matches.push(label);
    }
  }
  return matches;
}

/**
 * Resolves DNS CAA records per RFC 8659 by checking hostname and walking up
 * parent domains when no direct CAA records exist on the subdomain.
 */
async function resolveCaaWithFallback(hostname) {
  const cleanHost = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!cleanHost || net.isIP(cleanHost) !== 0 || !cleanHost.includes(".")) {
    return { queried: [], matchedDomain: null, records: [] };
  }

  const labels = cleanHost.split(".");
  const queried = [];
  for (let i = 0; i <= labels.length - 2; i++) {
    const candidate = labels.slice(i).join(".");
    queried.push(candidate);
    try {
      const records = await dns.resolveCaa(candidate);
      if (Array.isArray(records) && records.length > 0) {
        return { queried, matchedDomain: candidate, records };
      }
    } catch {
      // ENODATA / ENOTFOUND -> continue walking up to parent zone
    }
  }

  return { queried, matchedDomain: null, records: [] };
}

// Local host config audit helpers (mirroring lib/auth.ts and lib/password.ts rules)
const MIN_AUTH_SECRET_LENGTH = 32;
const WEAK_AUTH_SECRETS = new Set([
  "rpi-stat-hmac-v1",
  "changeme",
  "secret",
  "default",
  "replace_with_64_char_hex_secret",
]);

function parseEnvFile(content) {
  const envMap = new Map();
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.indexOf(" #");
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }
    envMap.set(key, value);
  }
  return envMap;
}

function parseScryptHashInfo(value) {
  if (!value || typeof value !== "string") return { valid: false };
  const parts = value.trim().split(":");
  if (parts.length !== 6) return { valid: false };
  const [prefix, nStr, rStr, pStr, saltHex, hashHex] = parts;
  if (prefix !== "scrypt") return { valid: false };
  if (!/^\d+$/.test(nStr) || !/^\d+$/.test(rStr) || !/^\d+$/.test(pStr)) {
    return { valid: false };
  }
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  const isPow2 = Number.isInteger(N) && N > 0 && (N & (N - 1)) === 0;
  if (!isPow2 || N < 16384 || N > 1048576) return { valid: false };
  if (!Number.isInteger(r) || r < 1 || r > 32) return { valid: false };
  if (!Number.isInteger(p) || p < 1 || p > 16) return { valid: false };
  if (128 * N * r > 64 * 1024 * 1024) return { valid: false };
  const hexRe = /^[0-9a-f]+$/i;
  if (
    saltHex.length < 32 ||
    saltHex.length > 128 ||
    saltHex.length % 2 !== 0 ||
    !hexRe.test(saltHex)
  ) {
    return { valid: false };
  }
  if (
    hashHex.length < 64 ||
    hashHex.length > 256 ||
    hashHex.length % 2 !== 0 ||
    !hexRe.test(hashHex)
  ) {
    return { valid: false };
  }
  return { valid: true, N, r, p };
}

async function runNpmAuditProd(cwd, timeoutMs) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  try {
    const { stdout } = await execFileAsync(
      npmCmd,
      ["audit", "--omit=dev", "--json"],
      {
        cwd,
        timeout: Math.max(timeoutMs, 15000),
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { ok: true, json: JSON.parse(stdout || "{}") };
  } catch (err) {
    const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout);
        if (parsed?.metadata?.vulnerabilities) {
          return { ok: true, json: parsed };
        }
        if (parsed?.error) {
          return {
            ok: false,
            error:
              parsed.error.summary ||
              parsed.error.code ||
              "npm audit returned an error",
          };
        }
      } catch {
        // fall through to generic error
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runSuite(opts) {
  if (opts.testRateLimit && !opts.url) {
    throw new Error("--test-rate-limit requires --url");
  }
  if (opts.extraPorts.length > 0 && !opts.lanIp) {
    throw new Error("--extra-ports requires --lan-ip");
  }

  let parsed = null;
  let baseUrl = "local-host";
  let hostname = os.hostname() || "localhost";
  let tlsPort = 443;

  if (opts.url) {
    parsed = new URL(opts.url);
    if (parsed.protocol !== "https:") {
      throw new Error("Target --url must use https://");
    }
    baseUrl = `${parsed.protocol}//${parsed.host}`;
    hostname = parsed.hostname;
    tlsPort = parsed.port ? Number(parsed.port) : 443;
  }

  const startedAt = new Date();
  const findings = [];

  const record = (category, id, title, status, summary, details, remediation = "") => {
    findings.push({ category, id, title, status, summary, details, remediation });
  };

  if (parsed) {
  // =========================================================================
  // 1. Transport & TLS Security
  // =========================================================================
  {
    const httpUrl = `http://${parsed.host}/`;
    const res = await safeFetch(httpUrl, { method: "GET" }, opts.timeoutMs);
    if (!res.ok) {
      record(
        "Transport & TLS",
        "TLS-01",
        "HTTP to HTTPS Redirect",
        "INFO",
        "Plain HTTP port 80 did not respond.",
        `Request to \`${httpUrl}\` failed: \`${res.error}\`. If port 80 is intentionally closed, this is acceptable; otherwise enable "Always Use HTTPS" in Cloudflare.`,
        "Ensure Cloudflare SSL/TLS → Edge Certificates → Always Use HTTPS is enabled."
      );
    } else {
      const loc = res.response.headers.get("location") ?? "";
      const redirectsToHttps =
        res.response.status >= 300 &&
        res.response.status < 400 &&
        loc.startsWith("https://");
      record(
        "Transport & TLS",
        "TLS-01",
        "HTTP to HTTPS Redirect",
        redirectsToHttps ? "PASS" : "FAIL",
        redirectsToHttps
          ? `HTTP redirects to HTTPS (${res.response.status} -> ${loc}).`
          : `HTTP returned ${res.response.status} without redirecting to HTTPS.`,
        `HTTP \`GET ${httpUrl}\` returned status \`${res.response.status}\`, \`Location: ${loc || "(none)"}\`.`,
        redirectsToHttps
          ? ""
          : "Enable 'Always Use HTTPS' in Cloudflare SSL/TLS settings."
      );
    }
  }

  {
    const [tlsRes, legacyTlsRes] = await Promise.all([
      inspectTls(hostname, tlsPort, opts.timeoutMs),
      probeLegacyTls(hostname, tlsPort, opts.timeoutMs),
    ]);

    if (!tlsRes.ok) {
      record(
        "Transport & TLS",
        "TLS-02",
        "TLS Handshake, Certificate Strength & Chain",
        "FAIL",
        `TLS verification failed: ${tlsRes.error}`,
        `Connecting to \`${hostname}:${tlsPort}\` with certificate verification failed: \`${tlsRes.error}\`.`,
        "Verify Cloudflare Universal SSL / Edge Certificate status and DNS proxy configuration."
      );
    } else {
      const chain = extractCertChain(tlsRes.cert);
      const leaf = chain[0];
      const validFrom = tlsRes.cert?.valid_from ? new Date(tlsRes.cert.valid_from) : null;
      const validTo = tlsRes.cert?.valid_to ? new Date(tlsRes.cert.valid_to) : null;
      const now = Date.now();
      const validFromInvalid =
        !validFrom || Number.isNaN(validFrom.getTime()) || validFrom.getTime() > now;
      const daysLeft =
        validTo && !Number.isNaN(validTo.getTime())
          ? Math.floor((validTo.getTime() - now) / (1000 * 60 * 60 * 24))
          : null;
      const modernProtocol =
        tlsRes.protocol === "TLSv1.3" || tlsRes.protocol === "TLSv1.2";

      const keyInfo = leaf?.key ?? inspectCertKeyStrength(tlsRes.cert);
      const chainIssues = [];
      const chainWarnings = [];
      for (let idx = 0; idx < chain.length; idx++) {
        const entry = chain[idx];
        const role = idx === 0 ? "Leaf" : `Chain[${idx}]`;
        if (entry.notYetValid) {
          chainIssues.push(`${role} cert (\`${entry.subject}\`) is not yet valid (\`${entry.validFrom}\`).`);
        }
        if (entry.daysLeft !== null && entry.daysLeft <= 0) {
          chainIssues.push(`${role} cert (\`${entry.subject}\`) is expired.`);
        } else if (entry.daysLeft !== null && entry.daysLeft < 14) {
          chainWarnings.push(`${role} cert (\`${entry.subject}\`) expires in ${entry.daysLeft} day(s).`);
        }
        if (!entry.key.strong) {
          chainIssues.push(`${role} cert (\`${entry.subject}\`) has weak key: ${entry.key.reason}.`);
        }
      }

      let status = "PASS";
      let summary = `${tlsRes.protocol} (${tlsRes.cipher?.name ?? "unknown"}), ${keyInfo.detail}, chain depth ${chain.length}, valid for ${daysLeft ?? "?"} days.`;
      let remediation = "";

      if (!modernProtocol) {
        status = "FAIL";
        summary = `Outdated TLS protocol negotiated: ${tlsRes.protocol}`;
        remediation = "Set Minimum TLS Version to TLS 1.2 (or 1.3) in Cloudflare SSL/TLS settings.";
      } else if (validFromInvalid || chainIssues.length > 0) {
        status = "FAIL";
        summary = validFromInvalid
          ? `Certificate valid_from check failed (${tlsRes.cert?.valid_from ?? "missing"}).`
          : chainIssues[0];
        remediation =
          "Re-issue the edge certificate with RSA >= 2048-bit or ECDSA P-256+ and verify the full certificate chain and system clock.";
      } else if (chainWarnings.length > 0) {
        status = "WARN";
        summary = chainWarnings[0];
        remediation = "Check automatic certificate renewal in Cloudflare Edge Certificates.";
      }

      const subject = tlsRes.cert?.subject?.CN ?? "unknown";
      const issuer = tlsRes.cert?.issuer?.O ?? tlsRes.cert?.issuer?.CN ?? "unknown";
      const san = tlsRes.cert?.subjectaltname ?? "none";

      const detailLines = [
        `- **Protocol:** \`${tlsRes.protocol}\``,
        `- **Cipher:** \`${tlsRes.cipher?.name ?? "unknown"}\``,
        `- **Leaf Key Strength:** \`${keyInfo.detail}\` (${keyInfo.strong ? "strong" : "WEAK"})`,
        `- **Subject CN:** \`${subject}\``,
        `- **Issuer:** \`${issuer}\``,
        `- **SANs:** \`${san}\``,
        `- **Valid From:** \`${tlsRes.cert?.valid_from ?? "unknown"}\`${validFromInvalid ? " (INVALID/FUTURE)" : ""}`,
        `- **Valid To:** \`${tlsRes.cert?.valid_to ?? "unknown"}\` (${daysLeft ?? "?"} days remaining)`,
        `- **Certificate Chain (${chain.length} cert(s)):**`,
        ...chain.map(
          (c, idx) =>
            `  - \`[${idx}]\` ${c.subject} (Issuer: ${c.issuer}, Key: \`${c.key.detail}\`, ${c.daysLeft ?? "?"}d left)`
        ),
      ];

      record(
        "Transport & TLS",
        "TLS-02",
        "TLS Handshake, Certificate Strength & Chain",
        status,
        summary,
        detailLines.join("\n"),
        remediation
      );
    }

    // TLS-04: Legacy TLS Rejection (TLSv1.0 / TLSv1.1)
    {
      const legacyStatus = legacyTlsRes.accepted
        ? "FAIL"
        : legacyTlsRes.inconclusive
        ? "INFO"
        : "PASS";
      const legacySummary = legacyTlsRes.accepted
        ? `Server accepted deprecated ${legacyTlsRes.protocol} (${legacyTlsRes.cipher})!`
        : legacyTlsRes.inconclusive
        ? `Local OpenSSL could not initiate a TLS 1.0/1.1 probe (${legacyTlsRes.reason}).`
        : "Server rejected TLSv1.0 / TLSv1.1 downgrade probe.";

      record(
        "Transport & TLS",
        "TLS-04",
        "Legacy TLS Protocol Rejection (TLSv1.0 / TLSv1.1)",
        legacyStatus,
        legacySummary,
        [
          `- **Probe:** \`tls.connect({ minVersion: "TLSv1", maxVersion: "TLSv1.1" })\``,
          `- **Outcome:** \`${legacyTlsRes.accepted ? `ACCEPTED (${legacyTlsRes.protocol})` : "REJECTED"}\``,
          `- **Detail:** \`${legacyTlsRes.reason}\``,
        ].join("\n"),
        legacyTlsRes.accepted
          ? "Set Minimum TLS Version to TLS 1.2 (or TLS 1.3) in Cloudflare SSL/TLS → Edge Certificates."
          : ""
      );
    }
  }

  // Fetch root page once for edge gate + header checks
  const rootRes = await safeFetch(`${baseUrl}/`, { method: "GET" }, opts.timeoutMs);
  let behindCfAccess = false;

  if (!rootRes.ok) {
    record(
      "Edge & Access Control",
      "ACC-01",
      "Root Endpoint Reachability",
      "FAIL",
      `Could not reach ${baseUrl}/: ${rootRes.error}`,
      `HTTPS request to \`${baseUrl}/\` failed with: \`${rootRes.error}\`.`,
      "Verify the Cloudflare Tunnel is running and DNS records are active."
    );
  } else {
    const r = rootRes.response;
    behindCfAccess = isCloudflareAccessRedirect(r);
    const cfRay = r.headers.get("cf-ray");
    const loc = r.headers.get("location") ?? "";

    record(
      "Edge & Access Control",
      "ACC-01",
      "Cloudflare Access Edge Gate",
      behindCfAccess ? "PASS" : "WARN",
      behindCfAccess
        ? `Unauthenticated requests are intercepted by Cloudflare Access (${r.status}).`
        : `Root page responded directly (${r.status}) without a Cloudflare Access redirect.`,
      [
        `- **Status:** \`${r.status}\``,
        `- **Location:** \`${loc || "(none)"}\``,
        `- **CF-Ray:** \`${cfRay || "(not detected)"}\``,
      ].join("\n"),
      behindCfAccess
        ? ""
        : "Configure a Cloudflare Zero Trust Access Self-Hosted Application for this hostname so unauthenticated traffic is blocked at Cloudflare's edge before reaching your Raspberry Pi."
    );

    // Stricter HSTS Check (max-age >= 31536000, includeSubDomains, optional preload)
    const hsts = r.headers.get("strict-transport-security");
    const parsedHsts = parseHstsHeader(hsts);
    const maxAgeOk = parsedHsts.present && parsedHsts.maxAge >= 31536000;
    const hstsOk = maxAgeOk && parsedHsts.includeSubDomains;

    const hstsIssues = [];
    if (!parsedHsts.present) {
      hstsIssues.push("HSTS header missing");
    } else {
      if (!maxAgeOk) {
        hstsIssues.push(`low max-age (${parsedHsts.maxAge}s; expected >= 31536000s)`);
      }
      if (!parsedHsts.includeSubDomains) {
        hstsIssues.push("missing `includeSubDomains`");
      }
    }

    record(
      "Transport & TLS",
      "TLS-03",
      "Strict-Transport-Security (HSTS)",
      hstsOk ? "PASS" : "WARN",
      hstsOk
        ? `HSTS enabled with max-age=${parsedHsts.maxAge}s and includeSubDomains${parsedHsts.preload ? " + preload" : " (preload not set, optional)"}.`
        : `HSTS incomplete: ${hstsIssues.join(", ")}.`,
      [
        `- **Observed Header:** \`Strict-Transport-Security: ${hsts ?? "(missing)"}\``,
        `- **max-age:** \`${parsedHsts.present ? `${parsedHsts.maxAge}s` : "(missing)"}\` (minimum: \`31536000s\`)`,
        `- **includeSubDomains:** \`${parsedHsts.includeSubDomains ? "yes" : "no"}\``,
        `- **preload (optional):** \`${parsedHsts.preload ? "yes" : "no"}\``,
      ].join("\n"),
      hstsOk
        ? ""
        : "Enable HSTS with `max-age=31536000; includeSubDomains` (and optionally `preload` once all subdomains support HTTPS) in Cloudflare SSL/TLS → Edge Certificates or `lib/security-headers.ts`."
    );
  }

  // =========================================================================
  // 2. Protected API, CSRF & Regression Enforcement
  // =========================================================================
  const protectedApis = [
    { id: "API-01", path: "/api/system", name: "System Telemetry API" },
    { id: "API-02", path: "/api/health-checks", name: "Health Checks API" },
    { id: "API-03", path: "/api/actions", name: "Admin Actions API" },
  ];

  const [
    protectedApiResults,
    authRes,
    secCheckGetRes,
    secCheckPostRes,
  ] = await Promise.all([
    Promise.all(
      protectedApis.map(async (api) => ({
        api,
        res: await safeFetch(`${baseUrl}${api.path}`, { method: "GET" }, opts.timeoutMs),
      }))
    ),
    safeFetch(`${baseUrl}/api/auth`, { method: "GET" }, opts.timeoutMs),
    safeFetch(`${baseUrl}/api/security-check`, { method: "GET" }, opts.timeoutMs),
    safeFetch(
      `${baseUrl}/api/security-check`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({}),
      },
      opts.timeoutMs
    ),
  ]);

  for (const { api, res } of protectedApiResults) {
    if (!res.ok) {
      record(
        "Edge & Access Control",
        api.id,
        `Unauthenticated Access Blocked: ${api.path}`,
        "WARN",
        `Request failed: ${res.error}`,
        `Could not test \`GET ${api.path}\`: \`${res.error}\`.`
      );
      continue;
    }

    const { response, text } = res;
    const cfBlocked = isCloudflareAccessRedirect(response);
    const appBlocked = response.status === 401 || response.status === 403;
    const blocked = cfBlocked || appBlocked;
    const cacheControl = response.headers.get("cache-control") ?? "";
    const noStore = cacheControl.toLowerCase().includes("no-store");

    let status = blocked ? "PASS" : "FAIL";
    let summary = cfBlocked
      ? `Blocked at Cloudflare Access edge (${response.status}).`
      : appBlocked
      ? `Blocked by app auth (${response.status})${noStore ? " with Cache-Control: no-store" : ""}.`
      : `Unexpectedly accessible without auth (HTTP ${response.status})!`;

    if (appBlocked && !noStore) {
      status = "WARN";
      summary = `Blocked by app auth (${response.status}), but missing Cache-Control: no-store.`;
    }

    record(
      "Edge & Access Control",
      api.id,
      `Unauthenticated Access Blocked: ${api.path}`,
      status,
      summary,
      [
        `- **Endpoint:** \`GET ${api.path}\` (${api.name})`,
        `- **Status:** \`${response.status}\``,
        `- **Cache-Control:** \`${cacheControl || "(none)"}\``,
        `- **Location:** \`${response.headers.get("location") ?? "(none)"}\``,
        `- **Response Length:** ${text.length} bytes`,
      ].join("\n"),
      blocked
        ? ""
        : "Ensure `proxy.ts` enforces authentication on all `/api/*` routes and Cloudflare Access covers all paths."
    );
  }

  // Auth status endpoint check (also reused by HDR-09 Cache-Control check)
  {
    const res = authRes;
    if (res.ok) {
      const { response, text } = res;
      const cfBlocked = isCloudflareAccessRedirect(response);
      let isAuthed = false;
      try {
        const json = JSON.parse(text);
        if (json?.authenticated === true) isAuthed = true;
      } catch {
        // non-JSON (e.g. HTML redirect) is expected behind CF Access
      }

      const pass = cfBlocked || !isAuthed;
      record(
        "Edge & Access Control",
        "API-04",
        "Unauthenticated Session Check (/api/auth)",
        pass ? "PASS" : "FAIL",
        cfBlocked
          ? `Gated by Cloudflare Access (${response.status}).`
          : pass
          ? `Reports unauthenticated state (${response.status}).`
          : "Reported authenticated=true without credentials!",
        `\`GET /api/auth\` returned \`${response.status}\`.`,
        pass ? "" : "Verify `AUTH_REQUIRED` / password hashes in `.env` so anonymous sessions are not granted."
      );
    }
  }

  // API-05: Full CSRF Guard Matrix (non-destructive verification of all 3 layers in lib/csrf.ts)
  // API-06: Protect /api/security-check (GET & POST)
  // API-07: Next.js Middleware Bypass Regression (x-middleware-subrequest)
  // API-08: Legacy Header Auth Regression (x-admin-token)
  // API-09: Error Sanitization & Stack-Trace Leakage
  const [
    csrfCrossOriginRes,
    csrfSameSiteRes,
    csrfTextPlainRes,
    csrfDeleteAuthRes,
    mwBypassProxyRes,
    mwBypassLegacyRes,
    legacyHeaderAuthRes,
    nonexistentApiRes,
    malformedJsonRes,
  ] = await Promise.all([
    safeFetch(
      `${baseUrl}/api/actions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://untrusted.invalid",
        },
        body: JSON.stringify({}),
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/actions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-site",
        },
        body: JSON.stringify({}),
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/actions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
        body: "{}",
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/auth`,
      { method: "DELETE" },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/system`,
      {
        method: "GET",
        headers: {
          "x-middleware-subrequest": "proxy:proxy:proxy:proxy:proxy",
        },
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/system`,
      {
        method: "GET",
        headers: {
          "x-middleware-subrequest": "middleware:middleware:middleware:middleware:middleware",
        },
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/system`,
      {
        method: "GET",
        headers: {
          "x-admin-token": "dummy-legacy-token",
        },
      },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/nonexistent-check`,
      { method: "GET" },
      opts.timeoutMs
    ),
    safeFetch(
      `${baseUrl}/api/auth`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
        body: "{malformed-json",
      },
      opts.timeoutMs
    ),
  ]);

  // API-05: Full CSRF Guard Matrix
  {
    const csrfCases = [
      {
        label: "Cross-origin POST /api/actions (`Origin: https://untrusted.invalid`)",
        expectedStatus: 403,
        res: csrfCrossOriginRes,
      },
      {
        label: "Sibling-subdomain POST /api/actions (`Sec-Fetch-Site: same-site`)",
        expectedStatus: 403,
        res: csrfSameSiteRes,
      },
      {
        label: "Non-JSON POST /api/actions (`Content-Type: text/plain`)",
        expectedStatus: 415,
        res: csrfTextPlainRes,
      },
      {
        label: "DELETE /api/auth without `Origin`/`Referer`",
        expectedStatus: 403,
        res: csrfDeleteAuthRes,
      },
    ];

    const csrfFailures = [];
    const csrfDetails = [];
    let anyCfBlocked = false;
    let allOk = true;

    for (const c of csrfCases) {
      if (!c.res.ok) {
        allOk = false;
        csrfFailures.push(`${c.label} errored (${c.res.error})`);
        csrfDetails.push(`- **${c.label}:** error (\`${c.res.error}\`)`);
        continue;
      }
      const { response } = c.res;
      const cfBlocked = isCloudflareAccessRedirect(response);
      if (cfBlocked) anyCfBlocked = true;
      const passed = cfBlocked || response.status === c.expectedStatus;
      if (!passed) {
        allOk = false;
        csrfFailures.push(
          `${c.label} returned HTTP ${response.status} (expected ${c.expectedStatus})`
        );
      }
      csrfDetails.push(
        `- **${c.label}:** HTTP \`${response.status}\`${
          cfBlocked
            ? " (Cloudflare Access)"
            : passed
            ? ` (expected \`${c.expectedStatus}\`)`
            : ` (**EXPECTED \`${c.expectedStatus}\`**)`
        }`
      );
    }

    record(
      "Edge & Access Control",
      "API-05",
      "Full CSRF Guard Matrix (Origin, Sec-Fetch-Site, Content-Type, DELETE)",
      allOk ? "PASS" : "FAIL",
      allOk
        ? anyCfBlocked
          ? "All 4 CSRF guard probes blocked (Cloudflare Access / origin CSRF guards)."
          : "All 4 CSRF guard layers enforced (403 cross-origin, 403 same-site, 415 text/plain, 403 DELETE)."
        : `CSRF guard check failed: ${csrfFailures[0]}.`,
      csrfDetails.join("\n"),
      allOk
        ? ""
        : "Verify all three CSRF layers (`Sec-Fetch-Site: same-origin`, exact `Origin`/`Referer`, and `Content-Type: application/json`) in `lib/csrf.ts` and `proxy.ts`."
    );
  }

  // API-06: Protect /api/security-check (GET & POST)
  {
    const secCheckCases = [
      { method: "GET", res: secCheckGetRes },
      { method: "POST", res: secCheckPostRes },
    ];
    const failures = [];
    const warnings = [];
    const details = [];

    for (const c of secCheckCases) {
      if (!c.res.ok) {
        warnings.push(`${c.method} failed: ${c.res.error}`);
        details.push(`- **${c.method} /api/security-check:** error (\`${c.res.error}\`)`);
        continue;
      }
      const { response } = c.res;
      const cfBlocked = isCloudflareAccessRedirect(response);
      const appBlocked = response.status === 401 || response.status === 403;
      const blocked = cfBlocked || appBlocked;
      const cacheControl = response.headers.get("cache-control") ?? "";
      const noStore = cacheControl.toLowerCase().includes("no-store");

      if (!blocked) {
        failures.push(`${c.method} accessible without auth (HTTP ${response.status})`);
      } else if (appBlocked && !noStore) {
        warnings.push(`${c.method} missing Cache-Control: no-store`);
      }

      details.push(
        `- **${c.method} /api/security-check:** HTTP \`${response.status}\`${
          cfBlocked ? " (Cloudflare Access)" : ""
        }, \`Cache-Control: ${cacheControl || "(none)"}\``
      );
    }

    const status =
      failures.length > 0 ? "FAIL" : warnings.length > 0 ? "WARN" : "PASS";
    record(
      "Edge & Access Control",
      "API-06",
      "Unauthenticated Access Blocked: /api/security-check (GET & POST)",
      status,
      failures.length > 0
        ? `Admin security-check endpoint exposed: ${failures.join("; ")}!`
        : warnings.length > 0
        ? `Blocked, with warning(s): ${warnings.join("; ")}.`
        : "Both GET and POST /api/security-check reject unauthenticated requests.",
      details.join("\n"),
      failures.length > 0
        ? "Ensure `proxy.ts` and `app/api/security-check/route.ts` enforce Admin authentication on both GET and POST."
        : warnings.length > 0
        ? "Include `Cache-Control: no-store` on `/api/security-check` error responses."
        : ""
    );
  }

  // API-07: Next.js Middleware Bypass Regression (x-middleware-subrequest)
  {
    const bypassProbes = [
      { headerVal: "proxy:proxy:proxy:proxy:proxy", res: mwBypassProxyRes },
      { headerVal: "middleware:middleware:middleware:middleware:middleware", res: mwBypassLegacyRes },
    ];
    const bypassed = [];
    const details = [];
    let anyOk = false;

    for (const p of bypassProbes) {
      if (!p.res.ok) {
        details.push(`- \`x-middleware-subrequest: ${p.headerVal}\`: error (\`${p.res.error}\`)`);
        continue;
      }
      anyOk = true;
      const { response } = p.res;
      const cfBlocked = isCloudflareAccessRedirect(response);
      const blocked = cfBlocked || response.status === 401 || response.status === 403;
      if (!blocked) {
        bypassed.push(`${p.headerVal} -> HTTP ${response.status}`);
      }
      details.push(
        `- \`GET /api/system\` (\`x-middleware-subrequest: ${p.headerVal}\`): HTTP \`${response.status}\`${
          cfBlocked ? " (Cloudflare Access)" : ""
        }`
      );
    }

    const status = bypassed.length > 0 ? "FAIL" : anyOk ? "PASS" : "WARN";
    record(
      "Edge & Access Control",
      "API-07",
      "Next.js Middleware Bypass Regression (x-middleware-subrequest)",
      status,
      bypassed.length > 0
        ? `Middleware auth bypass detected: ${bypassed.join("; ")}!`
        : anyOk
        ? "Protected API rejects unauthenticated requests even with spoofed `x-middleware-subrequest` headers."
        : "Could not complete middleware bypass probes.",
      details.join("\n"),
      bypassed.length > 0
        ? "Upgrade Next.js to a patched release, strip `x-middleware-subrequest` at the edge/proxy, and enforce route-level auth inside every API handler."
        : ""
    );
  }

  // API-08: Legacy Header Auth Regression (x-admin-token)
  {
    if (!legacyHeaderAuthRes.ok) {
      record(
        "Edge & Access Control",
        "API-08",
        "Legacy Header Auth Disabled (x-admin-token)",
        "WARN",
        `Probe failed: ${legacyHeaderAuthRes.error}`,
        `Could not test \`GET /api/system\` with \`x-admin-token\`: \`${legacyHeaderAuthRes.error}\`.`
      );
    } else {
      const { response } = legacyHeaderAuthRes;
      const cfBlocked = isCloudflareAccessRedirect(response);
      const appBlocked = response.status === 401 || response.status === 403;
      const blocked = cfBlocked || appBlocked;
      const cacheControl = response.headers.get("cache-control") ?? "";
      const noStore = cacheControl.toLowerCase().includes("no-store");

      const status = !blocked ? "FAIL" : appBlocked && !noStore ? "WARN" : "PASS";
      record(
        "Edge & Access Control",
        "API-08",
        "Legacy Header Auth Disabled (x-admin-token)",
        status,
        !blocked
          ? `Unexpectedly accepted \`x-admin-token\` header (HTTP ${response.status})!`
          : cfBlocked
          ? `Blocked at Cloudflare Access edge (${response.status}).`
          : appBlocked && !noStore
          ? `Rejected (${response.status}), but missing Cache-Control: no-store.`
          : `Rejected legacy \`x-admin-token\` header (${response.status}).`,
        [
          `- **Request:** \`GET /api/system\` with \`x-admin-token: dummy-legacy-token\``,
          `- **Status:** \`${response.status}\``,
          `- **Cache-Control:** \`${cacheControl || "(none)"}\``,
        ].join("\n"),
        blocked
          ? ""
          : "Keep cookie-only session authentication enforced and never accept `x-admin-token` headers."
      );
    }
  }

  // API-09: Error Sanitization & Stack-Trace Leakage
  {
    const errorProbes = [
      { label: "GET /api/nonexistent-check", res: nonexistentApiRes },
      { label: "POST /api/auth (malformed JSON)", res: malformedJsonRes },
    ];
    const leaks = [];
    const serverErrors = [];
    const details = [];
    let anyEvaluated = false;

    for (const p of errorProbes) {
      if (!p.res.ok) {
        details.push(`- **${p.label}:** error (\`${p.res.error}\`)`);
        continue;
      }
      anyEvaluated = true;
      const { response, text } = p.res;
      const cfBlocked = isCloudflareAccessRedirect(response);
      const foundLeaks = cfBlocked ? [] : detectErrorLeakage(text);
      if (foundLeaks.length > 0) {
        leaks.push(`${p.label} leaked ${foundLeaks.join(", ")}`);
      }
      if (!cfBlocked && response.status >= 500) {
        serverErrors.push(`${p.label} returned HTTP ${response.status}`);
      }
      details.push(
        `- **${p.label}:** HTTP \`${response.status}\`${
          cfBlocked
            ? " (Cloudflare Access)"
            : foundLeaks.length > 0
            ? ` (**LEAKED:** ${foundLeaks.join(", ")})`
            : " (clean)"
        }`
      );
    }

    const status =
      leaks.length > 0
        ? "FAIL"
        : serverErrors.length > 0
        ? "WARN"
        : anyEvaluated
        ? "PASS"
        : "WARN";

    record(
      "Edge & Access Control",
      "API-09",
      "Error Sanitization & Stack-Trace Leakage",
      status,
      leaks.length > 0
        ? `Internal error details leaked: ${leaks.join("; ")}!`
        : serverErrors.length > 0
        ? `No stack trace leaked, but returned 5xx: ${serverErrors.join("; ")}.`
        : anyEvaluated
        ? "Nonexistent route and malformed JSON responses do not leak stack traces, paths, or framework internals."
        : "Could not complete error sanitization probes.",
      details.join("\n"),
      leaks.length > 0 || serverErrors.length > 0
        ? "Return generic client-safe JSON error messages (400/401/404) and log detailed stack traces only on the server."
        : ""
    );
  }

  // =========================================================================
  // 3. HTTP Security Headers, Cookies & CORS
  // =========================================================================
  if (rootRes.ok) {
    const h = rootRes.response.headers;

    const headerChecks = [
      {
        id: "HDR-01",
        name: "X-Content-Type-Options",
        expected: (v) => v?.toLowerCase() === "nosniff",
        remediation: "Set `X-Content-Type-Options: nosniff` (via Next.js or Cloudflare Transform Rules).",
      },
      {
        id: "HDR-02",
        name: "X-Frame-Options",
        expected: (v) => ["deny", "sameorigin"].includes(v?.toLowerCase() ?? ""),
        remediation: "Set `X-Frame-Options: DENY` to prevent clickjacking.",
      },
      {
        id: "HDR-03",
        name: "Referrer-Policy",
        expected: (v) =>
          [
            "no-referrer",
            "same-origin",
            "strict-origin",
            "strict-origin-when-cross-origin",
          ].includes(v?.toLowerCase() ?? ""),
        remediation: "Set `Referrer-Policy: strict-origin-when-cross-origin` or `no-referrer`.",
      },
      {
        id: "HDR-05",
        name: "Permissions-Policy",
        expected: (v) => Boolean(v && v.length > 0),
        remediation: "Set `Permissions-Policy` to disable unused browser features (camera, mic, geolocation, usb).",
      },
    ];

    for (const hc of headerChecks) {
      const value = h.get(hc.name);
      const ok = hc.expected(value);
      // When behind Cloudflare Access, the 302 redirect is generated by Cloudflare's edge,
      // not by Next.js, so missing origin headers on the 302 are INFO rather than FAIL.
      const status = ok ? "PASS" : behindCfAccess ? "INFO" : "WARN";
      const summary = ok
        ? `Present and valid.`
        : behindCfAccess
        ? `Not present on Cloudflare Access redirect response (origin headers are behind Access).`
        : value
        ? `Present but weak/unexpected: \`${value}\`.`
        : `Missing from response.`;

      record(
        "HTTP Security Headers",
        hc.id,
        `Header: ${hc.name}`,
        status,
        summary,
        `Observed \`${hc.name}: ${value ?? "(missing)"}\`.${
          behindCfAccess && !ok
            ? "\n\n*Note: Because Cloudflare Access intercepted this request at the edge, Next.js origin headers were not evaluated on this unauthenticated request.*"
            : ""
        }`,
        status === "WARN" ? hc.remediation : ""
      );

      // Insert directive-level CSP audit right after HDR-03 to preserve HDR-01..HDR-05 ordering
      if (hc.id === "HDR-03") {
        const cspValue = h.get("content-security-policy");
        const cspAudit = auditCsp(cspValue);
        const cspStatus = cspAudit.ok ? "PASS" : behindCfAccess ? "INFO" : "WARN";
        const cspSummary = cspAudit.ok
          ? "Strict CSP directives verified (`frame-ancestors 'none'`, `object-src 'none'`, `base-uri`, `form-action`, `upgrade-insecure-requests`, safe `script-src`)."
          : behindCfAccess
          ? cspValue
            ? "Cloudflare Access redirect CSP did not match origin policy (origin headers are behind Access)."
            : "Not present on Cloudflare Access redirect response (origin headers are behind Access)."
          : cspValue
          ? `CSP has ${cspAudit.issues.length} weakness(es): ${cspAudit.issues[0]}`
          : "Missing from response.";

        const cspDetailsLines = [
          `- **Observed Header:** \`Content-Security-Policy: ${cspValue ?? "(missing)"}\``,
        ];
        if (cspAudit.ok) {
          cspDetailsLines.push(
            "- **Verified Directives:** `script-src` (no `'unsafe-eval'`, wildcards, or `data:`), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri`, `form-action`, `upgrade-insecure-requests`."
          );
        } else {
          cspDetailsLines.push("- **Findings:**");
          for (const issue of cspAudit.issues) {
            cspDetailsLines.push(`  - ${issue}`);
          }
          if (behindCfAccess) {
            cspDetailsLines.push(
              "\n*Note: Because Cloudflare Access intercepted this request at the edge, Next.js origin CSP was not evaluated on this unauthenticated request.*"
            );
          }
        }

        record(
          "HTTP Security Headers",
          "HDR-04",
          "Header: Content-Security-Policy (Directive Audit)",
          cspStatus,
          cspSummary,
          cspDetailsLines.join("\n"),
          cspStatus === "WARN"
            ? "Serve a strict `Content-Security-Policy` with `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `upgrade-insecure-requests`, and no `'unsafe-eval'`, wildcards (`*`), or `data:` in `script-src`."
            : ""
        );
      }
    }

    // X-Powered-By leakage check
    const poweredBy = h.get("x-powered-by");
    record(
      "HTTP Security Headers",
      "HDR-06",
      "No X-Powered-By Technology Disclosure",
      poweredBy ? "WARN" : "PASS",
      poweredBy ? `Discloses \`X-Powered-By: ${poweredBy}\`.` : "No `X-Powered-By` header exposed.",
      `Observed \`X-Powered-By: ${poweredBy ?? "(absent)"}\`.`,
      poweredBy ? "Set `poweredByHeader: false` in `next.config.ts`." : ""
    );

    // Cookie flags check
    const cookies = getSetCookies(h);
    if (cookies.length === 0) {
      record(
        "HTTP Security Headers",
        "HDR-07",
        "Cookie Security Attributes",
        "PASS",
        "No cookies set on unauthenticated root request.",
        "No `Set-Cookie` headers were returned on unauthenticated `GET /`."
      );
    } else {
      const insecure = cookies.filter((c) => {
        const lower = c.toLowerCase();
        return !lower.includes("secure") || !lower.includes("httponly") || !lower.includes("samesite");
      });
      record(
        "HTTP Security Headers",
        "HDR-07",
        "Cookie Security Attributes",
        insecure.length === 0 ? "PASS" : "WARN",
        insecure.length === 0
          ? `All ${cookies.length} cookie(s) include Secure, HttpOnly, and SameSite.`
          : `${insecure.length} of ${cookies.length} cookie(s) missing Secure/HttpOnly/SameSite.`,
        cookies.map((c) => `- \`${c.split(";")[0]}=...; ${c.split(";").slice(1).join(";")}\``).join("\n"),
        insecure.length === 0
          ? ""
          : "Ensure session cookies always set `HttpOnly; Secure; SameSite=Lax` (or `Strict`)."
      );
    }
  }

  // CORS Reflection, Origin: null & OPTIONS Preflight Check
  {
    const testOrigin = "https://untrusted-origin.invalid";
    const [untrustedGetRes, nullOriginRes, preflightRes] = await Promise.all([
      safeFetch(
        `${baseUrl}/api/system`,
        { method: "GET", headers: { Origin: testOrigin } },
        opts.timeoutMs
      ),
      safeFetch(
        `${baseUrl}/api/system`,
        { method: "GET", headers: { Origin: "null" } },
        opts.timeoutMs
      ),
      safeFetch(
        `${baseUrl}/api/actions`,
        {
          method: "OPTIONS",
          headers: {
            Origin: testOrigin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
          },
        },
        opts.timeoutMs
      ),
    ]);

    const corsFailures = [];
    const corsDetails = [];

    if (untrustedGetRes.ok) {
      const acao = untrustedGetRes.response.headers.get("access-control-allow-origin") ?? "";
      const acac = untrustedGetRes.response.headers.get("access-control-allow-credentials") ?? "";
      const bad =
        acao === testOrigin || (acao === "*" && acac.toLowerCase() === "true");
      if (bad) {
        corsFailures.push(`Untrusted \`Origin\` reflected on GET (\`ACAO: ${acao}\`)`);
      }
      corsDetails.push(
        `- **GET /api/system (\`Origin: ${testOrigin}\`):** HTTP \`${untrustedGetRes.response.status}\`, \`ACAO: ${acao || "(absent)"}\`, \`ACAC: ${acac || "(absent)"}\``
      );
    } else {
      corsDetails.push(
        `- **GET /api/system (\`Origin: ${testOrigin}\`):** error (${untrustedGetRes.error})`
      );
    }

    if (nullOriginRes.ok) {
      const acao = nullOriginRes.response.headers.get("access-control-allow-origin") ?? "";
      const acac = nullOriginRes.response.headers.get("access-control-allow-credentials") ?? "";
      const bad =
        acao.toLowerCase() === "null" ||
        (acao === "*" && acac.toLowerCase() === "true");
      if (bad) {
        corsFailures.push(`\`Origin: null\` allowed on GET (\`ACAO: ${acao}\`)`);
      }
      corsDetails.push(
        `- **GET /api/system (\`Origin: null\`):** HTTP \`${nullOriginRes.response.status}\`, \`ACAO: ${acao || "(absent)"}\`, \`ACAC: ${acac || "(absent)"}\``
      );
    } else {
      corsDetails.push(
        `- **GET /api/system (\`Origin: null\`):** error (${nullOriginRes.error})`
      );
    }

    if (preflightRes.ok) {
      const acao = preflightRes.response.headers.get("access-control-allow-origin") ?? "";
      const acac = preflightRes.response.headers.get("access-control-allow-credentials") ?? "";
      const acam = preflightRes.response.headers.get("access-control-allow-methods") ?? "";
      const allowedMethods = acam
        .split(",")
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean);
      const allowsOrigin = acao === testOrigin || acao === "*";
      const allowsPost =
        allowedMethods.includes("POST") || allowedMethods.includes("*");
      const bad =
        acao === testOrigin ||
        (allowsOrigin && (allowsPost || acac.toLowerCase() === "true"));
      if (bad) {
        corsFailures.push(
          `Permissive OPTIONS preflight (\`ACAO: ${acao}\`, \`ACAM: ${acam || "(absent)"}\`)`
        );
      }
      corsDetails.push(
        `- **OPTIONS /api/actions (\`ACRM: POST\`):** HTTP \`${preflightRes.response.status}\`, \`ACAO: ${acao || "(absent)"}\`, \`ACAM: ${acam || "(absent)"}\`, \`ACAC: ${acac || "(absent)"}\``
      );
    } else {
      corsDetails.push(
        `- **OPTIONS /api/actions (\`ACRM: POST\`):** error (${preflightRes.error})`
      );
    }

    const anyProbeOk =
      untrustedGetRes.ok || nullOriginRes.ok || preflightRes.ok;
    const status = !anyProbeOk
      ? "WARN"
      : corsFailures.length > 0
      ? "FAIL"
      : "PASS";

    record(
      "HTTP Security Headers",
      "HDR-08",
      "CORS Origin, Null-Origin & Preflight Restriction",
      status,
      !anyProbeOk
        ? "Could not complete CORS probes."
        : corsFailures.length > 0
        ? `Dangerous CORS configuration detected: ${corsFailures.join("; ")}.`
        : "Rejects untrusted origins, `Origin: null`, and cross-origin `POST` preflights.",
      corsDetails.join("\n"),
      corsFailures.length > 0
        ? "Remove permissive CORS headers, never reflect arbitrary or `null` `Origin` values, and disallow cross-origin mutating preflights."
        : ""
    );
  }

  // Cross-Origin Isolation & Auth Cacheability Check (Informational / Optional)
  if (rootRes.ok) {
    const h = rootRes.response.headers;
    const coop = h.get("cross-origin-opener-policy");
    const corp = h.get("cross-origin-resource-policy");
    const coopOk = Boolean(
      coop && ["same-origin", "same-origin-allow-popups"].includes(coop.trim().toLowerCase())
    );
    const corpOk = Boolean(
      corp && ["same-origin", "same-site"].includes(corp.trim().toLowerCase())
    );

    const authCfBlocked = authRes.ok && isCloudflareAccessRedirect(authRes.response);
    const authCacheControl = authRes.ok
      ? authRes.response.headers.get("cache-control") ?? ""
      : "";
    const authNoStore = authCacheControl.toLowerCase().includes("no-store");
    const authCacheIssue = authRes.ok && !authCfBlocked && !authNoStore;

    let status = "INFO";
    let summary = "";
    let remediation = "";

    if (authCacheIssue) {
      status = "WARN";
      summary = "`/api/auth` is missing `Cache-Control: no-store`.";
      remediation =
        "Ensure `/api/auth` always returns `Cache-Control: no-store`. Optionally add `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin` in `lib/security-headers.ts`.";
    } else if (coopOk && corpOk && (authNoStore || authCfBlocked)) {
      status = "PASS";
      summary = "Cross-Origin isolation headers (COOP/CORP) and `/api/auth` `no-store` are configured.";
    } else {
      status = "INFO";
      const missingOpt = [];
      if (!coopOk) missingOpt.push("COOP");
      if (!corpOk) missingOpt.push("CORP");
      summary = authCfBlocked
        ? `Optional COOP/CORP not evaluated behind Cloudflare Access; \`/api/auth\` is edge-gated.`
        : `\`/api/auth\` sets \`no-store\`; optional ${missingOpt.join(" & ")} header(s) not set.`;
      remediation =
        "Optionally add `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin` in `lib/security-headers.ts` for stronger browser process isolation.";
    }

    record(
      "HTTP Security Headers",
      "HDR-09",
      "Cross-Origin Isolation & Auth Cacheability",
      status,
      summary,
      [
        `- **Cross-Origin-Opener-Policy:** \`${coop ?? "(absent)"}\``,
        `- **Cross-Origin-Resource-Policy:** \`${corp ?? "(absent)"}\``,
        `- **GET /api/auth Cache-Control:** \`${
          authRes.ok
            ? authCacheControl || "(absent)"
            : `error (${authRes.error})`
        }\`${authCfBlocked ? " (Cloudflare Access redirect)" : ""}`,
      ].join("\n"),
      remediation
    );
  }

  // =========================================================================
  // 3b. HTTP Method & Open-Redirect Probes
  // =========================================================================
  {
    const untrustedHost = "evil.invalid";
    const [traceRes, doubleSlashRes, forwardedHostRes] = await Promise.all([
      rawHttpsRequest(
        {
          hostname,
          port: tlsPort,
          method: "TRACE",
          path: "/",
          headers: {
            Host: parsed.host,
            "X-Security-Probe": "rpi-stat-trace-check",
          },
        },
        opts.timeoutMs
      ),
      rawHttpsRequest(
        {
          hostname,
          port: tlsPort,
          method: "GET",
          path: `//${untrustedHost}/`,
          headers: {
            Host: parsed.host,
          },
        },
        opts.timeoutMs
      ),
      rawHttpsRequest(
        {
          hostname,
          port: tlsPort,
          method: "GET",
          path: "/",
          headers: {
            Host: parsed.host,
            "X-Forwarded-Host": untrustedHost,
          },
        },
        opts.timeoutMs
      ),
    ]);

    // HTTP-01: TRACE / (Cross-Site Tracing check)
    if (!traceRes.ok) {
      record(
        "HTTP Methods & Redirects",
        "HTTP-01",
        "HTTP TRACE Method Disabled (XST Protection)",
        "PASS",
        `TRACE request rejected at transport/edge layer (${traceRes.error}).`,
        `\`TRACE /\` did not receive an HTTP response: \`${traceRes.error}\`.`
      );
    } else {
      const traceLoc = getHeaderString(traceRes.headers, "location");
      const traceCfBlocked =
        traceRes.status >= 300 &&
        traceRes.status < 400 &&
        isCloudflareAccessLocation(traceLoc);
      const traceRejected =
        [400, 403, 405, 501].includes(traceRes.status) || traceCfBlocked;
      const echoedProbe = traceRes.text.includes("rpi-stat-trace-check");
      const traceEnabled = traceRes.status === 200 || echoedProbe;

      const status = traceEnabled ? "FAIL" : traceRejected ? "PASS" : "WARN";
      const summary = traceEnabled
        ? `TRACE method appears enabled (HTTP ${traceRes.status}${echoedProbe ? ", echoed probe header" : ""})!`
        : traceCfBlocked
        ? `TRACE intercepted by Cloudflare Access (HTTP ${traceRes.status}).`
        : traceRejected
        ? `TRACE rejected cleanly (HTTP ${traceRes.status}).`
        : `TRACE returned unexpected HTTP ${traceRes.status}.`;

      record(
        "HTTP Methods & Redirects",
        "HTTP-01",
        "HTTP TRACE Method Disabled (XST Protection)",
        status,
        summary,
        [
          `- **Request:** \`TRACE /\``,
          `- **Status:** \`${traceRes.status}\``,
          `- **Probe Header Echoed:** \`${echoedProbe ? "yes" : "no"}\``,
        ].join("\n"),
        status === "PASS"
          ? ""
          : "Ensure the reverse proxy/CDN and origin server reject `TRACE` requests with `405 Method Not Allowed` or `403 Forbidden`."
      );
    }

    // HTTP-02: Open-Redirect Probes (//evil.invalid/ & X-Forwarded-Host)
    const redirectIssues = [];
    const redirectDetails = [];

    const checkRedirectProbe = (label, res) => {
      if (!res.ok) {
        redirectDetails.push(`- **${label}:** error (${res.error})`);
        return false;
      }
      const loc = getHeaderString(res.headers, "location");
      const refresh = getHeaderString(res.headers, "refresh");
      const is3xx = res.status >= 300 && res.status < 400;
      const badLoc = is3xx && isRedirectToHost(loc, baseUrl, untrustedHost);
      const badRefresh = refresh.toLowerCase().includes(untrustedHost);
      if (badLoc) {
        redirectIssues.push(`${label} redirected to untrusted host (\`Location: ${loc}\`)`);
      } else if (badRefresh) {
        redirectIssues.push(`${label} returned Refresh header pointing to \`${untrustedHost}\``);
      }
      redirectDetails.push(
        `- **${label}:** HTTP \`${res.status}\`, \`Location: ${loc || "(none)"}\``
      );
      return true;
    };

    const p1Ok = checkRedirectProbe(`GET //${untrustedHost}/`, doubleSlashRes);
    const p2Ok = checkRedirectProbe(
      `GET / (X-Forwarded-Host: ${untrustedHost})`,
      forwardedHostRes
    );

    const status =
      redirectIssues.length > 0 ? "FAIL" : p1Ok || p2Ok ? "PASS" : "WARN";

    record(
      "HTTP Methods & Redirects",
      "HTTP-02",
      "Open-Redirect & Host-Header Injection Protection",
      status,
      redirectIssues.length > 0
        ? `Open redirect detected: ${redirectIssues.join("; ")}.`
        : p1Ok || p2Ok
        ? "No open redirect observed for protocol-relative path or spoofed `X-Forwarded-Host`."
        : "Could not complete open-redirect probes.",
      redirectDetails.join("\n"),
      redirectIssues.length > 0
        ? "Ensure proxy/application redirects never trust unvalidated `X-Forwarded-Host` headers or protocol-relative (`//host`) paths."
        : ""
    );
  }

  // =========================================================================
  // 4. Sensitive File, Script & Source Map Exposure
  // =========================================================================
  const sensitivePaths = [
    "/.env",
    "/.env.local",
    "/.env.production",
    "/.git/HEAD",
    "/.git/config",
    "/config/actions.json",
    "/config/health-checks.json",
    "/package.json",
    "/security-report.md",
    "/rpi-stat.sh",
    "/install.sh",
  ];

  const sensitiveProbes = await Promise.all(
    sensitivePaths.map(async (p) => ({
      path: p,
      res: await safeFetch(`${baseUrl}${p}`, { method: "GET" }, opts.timeoutMs),
    }))
  );

  const exposed = [];
  const fileResults = [];

  for (const { path: p, res } of sensitiveProbes) {
    if (!res.ok) {
      fileResults.push(`- \`${p}\`: error (${res.error})`);
      continue;
    }
    const { response, text } = res;
    const cfBlocked = isCloudflareAccessRedirect(response);
    const isExposed = looksLikeSensitiveExposure(p, response, text);

    if (isExposed) exposed.push(p);
    fileResults.push(
      `- \`${p}\`: HTTP \`${response.status}\`${cfBlocked ? " (Cloudflare Access)" : isExposed ? " (**EXPOSED**)" : ""}`
    );
  }

  record(
    "Sensitive File Exposure",
    "FILE-01",
    "Config, .env, Scripts & Git Metadata Not Publicly Served",
    exposed.length === 0 ? "PASS" : "FAIL",
    exposed.length === 0
      ? `All ${sensitivePaths.length} sensitive paths blocked or not found.`
      : `Exposed sensitive path(s): ${exposed.join(", ")}`,
    fileResults.join("\n"),
    exposed.length === 0
      ? ""
      : "Ensure sensitive files, reports, and shell scripts are never placed in `public/` and are blocked by Next.js / reverse proxy."
  );

  // Client JS bundle source map (.js.map) exposure check
  {
    if (!rootRes.ok) {
      record(
        "Sensitive File Exposure",
        "FILE-02",
        "Client JS Source Map (.js.map) Exposure",
        "INFO",
        "Root page unavailable; skipped client bundle source map check.",
        `Could not inspect root HTML for \`/_next/static/*.js\` bundles: \`${rootRes.error}\`.`
      );
    } else if (behindCfAccess) {
      record(
        "Sensitive File Exposure",
        "FILE-02",
        "Client JS Source Map (.js.map) Exposure",
        "PASS",
        "Protected by Cloudflare Access (client bundles are not publicly accessible).",
        "Root HTML was gated by Cloudflare Access, so unauthenticated visitors cannot download client bundles or `.js.map` source maps."
      );
    } else {
      const bundles = extractClientJsBundles(rootRes.text, 5);
      if (bundles.length === 0) {
        record(
          "Sensitive File Exposure",
          "FILE-02",
          "Client JS Source Map (.js.map) Exposure",
          "INFO",
          "No `/_next/static/*.js` bundle URLs found in root HTML to probe.",
          "Inspecting root HTML did not yield any `/_next/static/.../*.js` script references."
        );
      } else {
        const mapProbes = await Promise.all(
          bundles.map(async (jsPath) => {
            const mapPath = `${jsPath}.map`;
            const res = await safeFetch(`${baseUrl}${mapPath}`, { method: "GET" }, opts.timeoutMs);
            return { mapPath, res };
          })
        );

        const exposedMaps = [];
        const mapDetails = [];
        for (const { mapPath, res } of mapProbes) {
          if (!res.ok) {
            mapDetails.push(`- \`${mapPath}\`: error (${res.error})`);
            continue;
          }
          const cfBlocked = isCloudflareAccessRedirect(res.response);
          const looksLikeSourceMap =
            res.response.status === 200 &&
            !cfBlocked &&
            res.text.includes('"version"') &&
            (res.text.includes('"mappings"') || res.text.includes('"sources"'));
          if (looksLikeSourceMap) exposedMaps.push(mapPath);
          mapDetails.push(
            `- \`${mapPath}\`: HTTP \`${res.response.status}\`${looksLikeSourceMap ? " (**SOURCE MAP EXPOSED**)" : ""}`
          );
        }

        record(
          "Sensitive File Exposure",
          "FILE-02",
          "Client JS Source Map (.js.map) Exposure",
          exposedMaps.length === 0 ? "PASS" : "WARN",
          exposedMaps.length === 0
            ? `Checked ${bundles.length} client JS bundle(s); no public \`.js.map\` source maps exposed.`
            : `Exposed ${exposedMaps.length} of ${bundles.length} client source map(s)!`,
          mapDetails.join("\n"),
          exposedMaps.length === 0
            ? ""
            : "Keep `productionBrowserSourceMaps: false` (default) in `next.config.ts` so TypeScript/React source code is not served publicly."
        );
      }
    }
  }

  // =========================================================================
  // 5. DNS, Privacy & Subdomain Discoverability
  // =========================================================================
  {
    let aRecords = [];
    let aaaaRecords = [];
    try {
      aRecords = await dns.resolve4(hostname);
    } catch {
      // ignore if no A record
    }
    try {
      aaaaRecords = await dns.resolve6(hostname);
    } catch {
      // ignore if no AAAA record
    }

    const allIps = [...aRecords, ...aaaaRecords];
    const cfIps = allIps.filter((ip) => isCloudflareIp(ip));
    const nonCfIps = allIps.filter((ip) => !isCloudflareIp(ip));
    const cfRay = rootRes.ok ? rootRes.response.headers.get("cf-ray") : null;
    const hasCfRay = Boolean(cfRay);
    const allIpsAreCloudflare = allIps.length > 0 && nonCfIps.length === 0;

    let status = "WARN";
    let summary = "";
    let remediation = "";

    if (allIpsAreCloudflare && hasCfRay) {
      status = "PASS";
      summary = `All ${allIps.length} DNS IP(s) fall within Cloudflare's published ranges and CF-Ray is present.`;
    } else if (allIpsAreCloudflare) {
      status = "PASS";
      summary = `All ${allIps.length} DNS IP(s) fall within Cloudflare's published edge ranges.`;
    } else if (nonCfIps.length > 0) {
      status = "WARN";
      summary = `DNS resolves to ${nonCfIps.length} non-Cloudflare IP(s) (${nonCfIps.join(", ")}) — origin IP may be directly exposed!`;
      remediation =
        "Ensure all DNS A/AAAA records are Proxied (orange cloud) or point via CNAME to your Cloudflare Tunnel (`*.cfargotunnel.com`) so your home/origin IP is never published in DNS.";
    } else if (hasCfRay) {
      status = "PASS";
      summary = "Traffic is proxied through Cloudflare (CF-Ray detected; no public A/AAAA records resolved locally).";
    } else {
      status = "WARN";
      summary = "CF-Ray header not detected and no Cloudflare edge IPs resolved; confirm traffic is routed through Cloudflare Tunnel.";
      remediation =
        "Ensure the DNS record is Proxied (orange cloud) and points to your Cloudflare Tunnel.";
    }

    record(
      "DNS & Subdomain Exposure",
      "DNS-01",
      "Cloudflare Proxy & Origin IP Masking",
      status,
      summary,
      [
        `- **A Records:** \`${aRecords.length ? aRecords.join(", ") : "(none)"}\``,
        `- **AAAA Records:** \`${aaaaRecords.length ? aaaaRecords.join(", ") : "(none)"}\``,
        `- **Matched Cloudflare Edge IPs:** \`${cfIps.length ? cfIps.join(", ") : "(none)"}\``,
        `- **Non-Cloudflare IPs:** \`${nonCfIps.length ? nonCfIps.join(", ") : "(none)"}\``,
        `- **CF-Ray Header:** \`${cfRay ?? "(absent)"}\``,
      ].join("\n"),
      remediation
    );
  }

  // robots.txt / X-Robots-Tag
  {
    const res = await safeFetch(`${baseUrl}/robots.txt`, { method: "GET" }, opts.timeoutMs);
    const xRobots = rootRes.ok ? rootRes.response.headers.get("x-robots-tag") : null;
    const cfBlocked = res.ok && isCloudflareAccessRedirect(res.response);
    const disallowsAll = res.ok && res.response.status === 200 && /disallow:\s*\//i.test(res.text);
    const hasNoindex = Boolean(xRobots && /noindex/i.test(xRobots));
    const ok = cfBlocked || disallowsAll || hasNoindex;

    record(
      "DNS & Subdomain Exposure",
      "DNS-02",
      "Search Engine Indexing Controls",
      ok ? "PASS" : "INFO",
      cfBlocked
        ? "Protected by Cloudflare Access (crawlers cannot index content)."
        : ok
        ? "Search engine indexing is discouraged via robots.txt or X-Robots-Tag."
        : "No `robots.txt` Disallow or `X-Robots-Tag: noindex` detected.",
      [
        `- \`/robots.txt\` status: \`${res.ok ? res.response.status : res.error}\``,
        `- \`X-Robots-Tag\`: \`${xRobots ?? "(absent)"}\``,
      ].join("\n"),
      ok ? "" : "Optionally add `X-Robots-Tag: noindex, nofollow` or a `robots.txt` with `Disallow: /`."
    );
  }

  // Passive Certificate Transparency (crt.sh) check
  if (!opts.skipCt) {
    const ctUrl = `https://crt.sh/?q=${encodeURIComponent(hostname)}&output=json`;
    const ctRes = await safeFetch(ctUrl, { method: "GET" }, opts.timeoutMs);
    if (!ctRes.ok || ctRes.response.status !== 200) {
      record(
        "DNS & Subdomain Exposure",
        "DNS-03",
        "Certificate Transparency (CT) Log Exposure",
        "INFO",
        "Could not query crt.sh (service unavailable or rate-limited).",
        `Query to \`crt.sh\` returned: \`${ctRes.ok ? `HTTP ${ctRes.response.status}` : ctRes.error}\`.`
      );
    } else {
      let exactMatches = [];
      try {
        const entries = JSON.parse(ctRes.text);
        if (Array.isArray(entries)) {
          exactMatches = entries.filter((e) => {
            const names = String(e.name_value ?? "")
              .toLowerCase()
              .split("\n");
            return names.includes(hostname.toLowerCase());
          });
        }
      } catch {
        // ignore JSON parse issues
      }

      const exposedInCt = exactMatches.length > 0;
      record(
        "DNS & Subdomain Exposure",
        "DNS-03",
        "Certificate Transparency (CT) Log Exposure",
        exposedInCt ? "INFO" : "PASS",
        exposedInCt
          ? `Exact subdomain appears in ${exactMatches.length} public CT log record(s).`
          : "Exact subdomain not found in crt.sh CT logs (likely covered by wildcard cert).",
        exposedInCt
          ? `Found ${exactMatches.length} certificate record(s) explicitly listing \`${hostname}\`. Because CT logs are public and immutable, rely on Cloudflare Access + app authentication rather than subdomain secrecy.`
          : `No exact-match certificates for \`${hostname}\` were returned by \`crt.sh\`. Note that DNS enumeration can still discover common subdomain names.`,
        exposedInCt && !behindCfAccess
          ? "Enable Cloudflare Access so discovering the hostname grants zero access to the app."
          : ""
      );
    }
  }

  // DNS CAA Records check (RFC 8659)
  {
    const caa = await resolveCaaWithFallback(hostname);
    const issueRecords = caa.records.filter(
      (r) => typeof r.issue === "string" || typeof r.issuewild === "string"
    );
    const hasIssuanceRestriction = issueRecords.length > 0;

    const formattedRecords = caa.records.map((r) => {
      const tag =
        typeof r.issue === "string"
          ? `issue "${r.issue}"`
          : typeof r.issuewild === "string"
          ? `issuewild "${r.issuewild}"`
          : typeof r.iodef === "string"
          ? `iodef "${r.iodef}"`
          : JSON.stringify(r);
      return `- \`${r.critical ?? 0} ${tag}\``;
    });

    record(
      "DNS & Subdomain Exposure",
      "DNS-04",
      "DNS CAA Certificate Authority Restrictions",
      hasIssuanceRestriction ? "PASS" : "INFO",
      hasIssuanceRestriction
        ? `CAA records on \`${caa.matchedDomain}\` restrict certificate issuance (${issueRecords.length} issue/issuewild rule(s)).`
        : caa.queried.length === 0
        ? "Skipped CAA lookup (target host is not a public domain name)."
        : `No DNS CAA issuance records found for \`${hostname}\` (checked: ${caa.queried.join(", ")}).`,
      hasIssuanceRestriction
        ? [
            `- **Matched Zone:** \`${caa.matchedDomain}\``,
            `- **Records:**`,
            ...formattedRecords,
          ].join("\n")
        : `- **Zones Checked:** \`${caa.queried.length ? caa.queried.join(", ") : "(none)"}\`\n- **Records:** \`(none)\``,
      hasIssuanceRestriction || caa.queried.length === 0
        ? ""
        : "Optionally add DNS CAA records (e.g., for Cloudflare Universal SSL CAs such as `pki.goog`, `letsencrypt.org`, `digicert.com`) to restrict which CAs can issue certificates for your domain."
    );
  }

  // =========================================================================
  // 5b. Opt-In Auth Rate-Limit Verification (--test-rate-limit)
  // =========================================================================
  if (opts.testRateLimit) {
    const maxAttempts = 12;
    const probeStatuses = [];
    let rateLimited = false;
    let retryAfter = "";
    let cfBlocked = false;
    let blockedReason = "";

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await safeFetch(
        `${baseUrl}/api/auth`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: baseUrl,
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            password: `rpi-stat-rate-limit-probe-invalid-${attempt}`,
            role: "normal",
          }),
        },
        opts.timeoutMs
      );

      if (!res.ok) {
        blockedReason = `Network error on attempt ${attempt}: ${res.error}`;
        break;
      }

      const { response } = res;
      probeStatuses.push(response.status);

      if (isCloudflareAccessRedirect(response)) {
        cfBlocked = true;
        break;
      }

      if (response.status === 429) {
        rateLimited = true;
        retryAfter = response.headers.get("retry-after") ?? "";
        break;
      }

      if (response.status === 403 || response.status === 415 || response.status === 503) {
        blockedReason = `Stopped early on HTTP ${response.status} at attempt ${attempt}.`;
        break;
      }
    }

    const retryAfterSeconds = Number(retryAfter);
    const hasValidRetryAfter =
      Boolean(retryAfter) && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0;

    let status = "FAIL";
    let summary = "";
    let remediation = "";

    if (cfBlocked) {
      status = "INFO";
      summary = "Gated by Cloudflare Access (origin rate limiter not directly reachable).";
    } else if (rateLimited && hasValidRetryAfter) {
      status = "PASS";
      summary = `HTTP 429 triggered on attempt ${probeStatuses.length} with Retry-After: ${retryAfter}s.`;
    } else if (rateLimited) {
      status = "WARN";
      summary = `HTTP 429 triggered on attempt ${probeStatuses.length}, but missing valid Retry-After header.`;
      remediation = "Include a positive numeric `Retry-After` header on `429 Too Many Requests` responses.";
    } else if (blockedReason) {
      status = "INFO";
      summary = `Rate-limit verification did not reach auth limiter (${blockedReason})`;
    } else {
      status = "FAIL";
      summary = `Sent ${probeStatuses.length} consecutive invalid login attempts without receiving HTTP 429!`;
      remediation = "Verify per-IP and global rate limiting in `lib/rate-limit.ts` and `app/api/auth/route.ts`.";
    }

    record(
      "Edge & Access Control",
      "AUTH-01",
      "Auth Brute-Force Rate Limiting (POST /api/auth)",
      status,
      summary,
      [
        `- **Attempts Sent:** ${probeStatuses.length} (max ${maxAttempts})`,
        `- **Observed Statuses:** \`${probeStatuses.join(" -> ") || "(none)"}\``,
        `- **Retry-After Header:** \`${retryAfter || "(absent)"}\``,
      ].join("\n"),
      remediation
    );
  }
  } // end if (parsed)

  // =========================================================================
  // 6. Optional LAN Port Isolation Checks (127.0.0.1 bind & Docker exposure)
  // =========================================================================
  if (opts.lanIp) {
    const portTimeout = Math.min(opts.timeoutMs, 5000);
    const dockerPorts = [
      { port: 2375, label: "Docker daemon (unencrypted TCP)" },
      { port: 2376, label: "Docker daemon (TLS TCP)" },
    ];

    const [appTcp, dockerResults, extraResults] = await Promise.all([
      checkTcpPort(opts.lanIp, opts.port, portTimeout),
      Promise.all(
        dockerPorts.map(async (d) => ({
          ...d,
          ...(await checkTcpPort(opts.lanIp, d.port, portTimeout)),
        }))
      ),
      Promise.all(
        opts.extraPorts.map(async (p) => ({
          port: p,
          ...(await checkTcpPort(opts.lanIp, p, portTimeout)),
        }))
      ),
    ]);

    record(
      "Network Isolation",
      "NET-01",
      `LAN Port Isolation (${opts.lanIp}:${opts.port})`,
      appTcp.reachable ? "FAIL" : "PASS",
      appTcp.reachable
        ? `Port ${opts.port} is reachable on LAN IP ${opts.lanIp}!`
        : `Port ${opts.port} is NOT reachable on LAN IP ${opts.lanIp} (${appTcp.reason}).`,
      `TCP connect probe to \`${opts.lanIp}:${opts.port}\` result: \`${appTcp.reason}\`.`,
      appTcp.reachable
        ? "Bind `rpi_stat` to `127.0.0.1` (`./rpi-stat.sh start --host 127.0.0.1`) so only the local `cloudflared` tunnel can reach it."
        : ""
    );

    const openDocker = dockerResults.filter((r) => r.reachable);
    record(
      "Network Isolation",
      "NET-02",
      `LAN Docker Daemon Exposure (${opts.lanIp}:2375/2376)`,
      openDocker.length > 0 ? "FAIL" : "PASS",
      openDocker.length > 0
        ? `Docker port(s) exposed on LAN IP ${opts.lanIp}: ${openDocker.map((d) => d.port).join(", ")}!`
        : `Docker ports 2375 and 2376 are NOT reachable on LAN IP ${opts.lanIp}.`,
      dockerResults
        .map(
          (d) =>
            `- **Port ${d.port} (${d.label}):** ${d.reachable ? "REACHABLE" : "closed/filtered"} (\`${d.reason}\`)`
        )
        .join("\n"),
      openDocker.length > 0
        ? "Never expose Docker TCP sockets on LAN interfaces. Bind any read-only `docker-socket-proxy` strictly to `127.0.0.1:2375`."
        : ""
    );

    if (extraResults.length > 0) {
      const openExtra = extraResults.filter((r) => r.reachable);
      record(
        "Network Isolation",
        "NET-03",
        `LAN Extra Ports Isolation (${opts.lanIp})`,
        openExtra.length > 0 ? "FAIL" : "PASS",
        openExtra.length > 0
          ? `Exposed extra port(s) on LAN IP ${opts.lanIp}: ${openExtra.map((r) => r.port).join(", ")}!`
          : `All ${extraResults.length} extra port(s) are closed/filtered on LAN IP ${opts.lanIp}.`,
        extraResults
          .map(
            (r) =>
              `- **Port ${r.port}:** ${r.reachable ? "REACHABLE" : "closed/filtered"} (\`${r.reason}\`)`
          )
          .join("\n"),
        openExtra.length > 0
          ? "Close or bind internal services to `127.0.0.1` and restrict LAN ingress with `ufw` / firewall rules."
          : ""
      );
    }
  }

  // =========================================================================
  // 7. Opt-In Local Host Configuration Audit (--local-audit, CLI only)
  // =========================================================================
  if (opts.localAudit) {
    const envPath = opts.envFile
      ? path.resolve(process.cwd(), opts.envFile)
      : path.resolve(process.cwd(), ".env");
    const envDisplay = path.basename(envPath);

    let envContent = null;
    let envStat = null;
    let envError = "";
    try {
      [envStat, envContent] = await Promise.all([
        fs.stat(envPath),
        fs.readFile(envPath, "utf8"),
      ]);
    } catch (err) {
      envError = err instanceof Error ? err.message : String(err);
    }

    // LOCAL-01: .env file permissions (0600)
    if (!envStat) {
      record(
        "Local Host Audit",
        "LOCAL-01",
        `Environment File Permissions (${envDisplay})`,
        "WARN",
        `Could not inspect \`${envDisplay}\` (${envError}).`,
        `Failed to stat \`${envDisplay}\`: \`${envError}\`.`,
        "Create `.env` from `.env.example` and lock permissions with `chmod 600 .env`."
      );
    } else if (process.platform === "win32") {
      record(
        "Local Host Audit",
        "LOCAL-01",
        `Environment File Permissions (${envDisplay})`,
        "INFO",
        "POSIX mode bits are not enforced on Windows; verify NTFS ACLs manually.",
        `Located \`${envDisplay}\` on Windows platform.`
      );
    } else {
      const mode = envStat.mode & 0o777;
      const octal = `0${mode.toString(8).padStart(3, "0")}`;
      const worldAccessible = (mode & 0o007) !== 0;
      const groupAccessible = (mode & 0o070) !== 0;
      const ownerOnly = !worldAccessible && !groupAccessible;
      const status = ownerOnly ? "PASS" : worldAccessible ? "FAIL" : "WARN";
      record(
        "Local Host Audit",
        "LOCAL-01",
        `Environment File Permissions (${envDisplay})`,
        status,
        ownerOnly
          ? `\`${envDisplay}\` permissions are owner-only (\`${octal}\`).`
          : worldAccessible
          ? `\`${envDisplay}\` is world-accessible (\`${octal}\`, expected \`0600\`)!`
          : `\`${envDisplay}\` is group-accessible (\`${octal}\`, expected \`0600\`).`,
        `- **File:** \`${envDisplay}\`\n- **Mode:** \`${octal}\` (recommended: \`0600\`)`,
        ownerOnly ? "" : `Restrict permissions immediately: \`chmod 600 ${envDisplay}\`.`
      );
    }

    // LOCAL-02 & LOCAL-03: Password hashes & AUTH_SECRET audit (values are never logged)
    if (envContent !== null) {
      const envMap = parseEnvFile(envContent);

      const adminHash = envMap.get("ADMIN_PASSWORD_HASH")?.trim() ?? "";
      const normalHash = (
        envMap.get("NORMAL_PASSWORD_HASH") ??
        envMap.get("USER_PASSWORD_HASH") ??
        ""
      ).trim();
      const adminPlain = envMap.get("ADMIN_PASSWORD")?.trim() ?? "";
      const normalPlain = (
        envMap.get("NORMAL_PASSWORD") ??
        envMap.get("USER_PASSWORD") ??
        ""
      ).trim();

      const adminInfo = parseScryptHashInfo(adminHash);
      const normalInfo = parseScryptHashInfo(normalHash);

      const deprecatedPlainVars = [];
      if (adminPlain) deprecatedPlainVars.push("ADMIN_PASSWORD");
      if (envMap.get("NORMAL_PASSWORD")?.trim()) deprecatedPlainVars.push("NORMAL_PASSWORD");
      if (envMap.get("USER_PASSWORD")?.trim()) deprecatedPlainVars.push("USER_PASSWORD");

      const hashIssues = [];
      if (!adminHash) {
        hashIssues.push("`ADMIN_PASSWORD_HASH` is not set.");
      } else if (!adminInfo.valid) {
        hashIssues.push("`ADMIN_PASSWORD_HASH` is not a valid salted `scrypt` hash.");
      }
      if (!normalHash) {
        hashIssues.push("`NORMAL_PASSWORD_HASH` is not set.");
      } else if (!normalInfo.valid) {
        hashIssues.push("`NORMAL_PASSWORD_HASH` is not a valid salted `scrypt` hash.");
      }

      let hashStatus = "PASS";
      let hashSummary = "Both Admin and Normal profiles use valid salted `scrypt` hashes with no plaintext fallbacks.";
      let hashRemediation = "";

      if (hashIssues.length > 0) {
        hashStatus = "FAIL";
        hashSummary = `Password hash configuration incomplete/invalid (${hashIssues.length} issue(s)).`;
        hashRemediation =
          "Generate salted scrypt hashes with `npm run hash-password`, set `ADMIN_PASSWORD_HASH` and `NORMAL_PASSWORD_HASH`, and remove plaintext `ADMIN_PASSWORD`/`NORMAL_PASSWORD`.";
      } else if (deprecatedPlainVars.length > 0) {
        hashStatus = "WARN";
        hashSummary = `Valid scrypt hashes found, but deprecated plaintext var(s) remain set: ${deprecatedPlainVars.join(", ")}.`;
        hashRemediation = `Remove deprecated plaintext variable(s) (${deprecatedPlainVars.join(", ")}) from \`${envDisplay}\`.`;
      }

      record(
        "Local Host Audit",
        "LOCAL-02",
        "Salted scrypt Password Hashes (No Plaintext Passwords)",
        hashStatus,
        hashSummary,
        [
          `- **ADMIN_PASSWORD_HASH:** ${
            adminInfo.valid
              ? `valid scrypt (\`N=${adminInfo.N}, r=${adminInfo.r}, p=${adminInfo.p}\`)`
              : adminHash
              ? "invalid format"
              : "missing"
          }`,
          `- **NORMAL_PASSWORD_HASH:** ${
            normalInfo.valid
              ? `valid scrypt (\`N=${normalInfo.N}, r=${normalInfo.r}, p=${normalInfo.p}\`)`
              : normalHash
              ? "invalid format"
              : "missing"
          }`,
          `- **Deprecated Plaintext Vars Present:** ${
            deprecatedPlainVars.length > 0
              ? deprecatedPlainVars.map((v) => `\`${v}\``).join(", ")
              : "none"
          }${!adminHash && adminPlain ? " (Admin currently relies on plaintext!)" : ""}${
            !normalHash && normalPlain ? " (Normal currently relies on plaintext!)" : ""
          }`,
        ].join("\n"),
        hashRemediation
      );

      // LOCAL-03: AUTH_SECRET strength & length
      const authSecret = envMap.get("AUTH_SECRET")?.trim() ?? "";
      const isWeakSecret = WEAK_AUTH_SECRETS.has(authSecret.toLowerCase());
      const secretLen = authSecret.length;
      const secretOk = secretLen >= MIN_AUTH_SECRET_LENGTH && !isWeakSecret;

      record(
        "Local Host Audit",
        "LOCAL-03",
        "Session Signing Secret (AUTH_SECRET) Strength",
        secretOk ? "PASS" : "FAIL",
        !authSecret
          ? "`AUTH_SECRET` is missing."
          : isWeakSecret
          ? "`AUTH_SECRET` uses a known weak/placeholder value!"
          : secretLen < MIN_AUTH_SECRET_LENGTH
          ? `\`AUTH_SECRET\` is too short (${secretLen} chars; minimum ${MIN_AUTH_SECRET_LENGTH}).`
          : `\`AUTH_SECRET\` meets length and strength requirements (${secretLen} chars).`,
        `- **Configured:** ${authSecret ? "yes" : "no"}\n- **Length:** ${secretLen} characters (minimum ${MIN_AUTH_SECRET_LENGTH}, recommended 64 hex chars via \`openssl rand -hex 32\`)`,
        secretOk
          ? ""
          : "Generate a strong 64-character hex secret with `openssl rand -hex 32` and set `AUTH_SECRET` in `.env`."
      );
    }

    // LOCAL-04: Production dependency vulnerabilities (npm audit --omit=dev)
    const auditRes = await runNpmAuditProd(process.cwd(), opts.timeoutMs);
    if (!auditRes.ok) {
      record(
        "Local Host Audit",
        "LOCAL-04",
        "Production Dependency Audit (npm audit --omit=dev)",
        "INFO",
        `Could not run \`npm audit --omit=dev\` (${auditRes.error}).`,
        `\`npm audit --omit=dev --json\` failed or could not reach the npm registry: \`${auditRes.error}\`.`,
        "Run `npm audit --omit=dev` manually when online."
      );
    } else {
      const vulns = auditRes.json?.metadata?.vulnerabilities ?? {};
      const critical = Number(vulns.critical ?? 0);
      const high = Number(vulns.high ?? 0);
      const moderate = Number(vulns.moderate ?? 0);
      const low = Number(vulns.low ?? 0);
      const info = Number(vulns.info ?? 0);
      const total = Number(vulns.total ?? critical + high + moderate + low + info);

      const status =
        critical > 0 || high > 0
          ? "FAIL"
          : moderate > 0 || low > 0
          ? "WARN"
          : "PASS";
      const summary =
        total === 0
          ? "Zero known vulnerabilities in production dependencies."
          : `Found ${total} production vulnerability(ies): ${critical} critical, ${high} high, ${moderate} moderate, ${low} low.`;

      record(
        "Local Host Audit",
        "LOCAL-04",
        "Production Dependency Audit (npm audit --omit=dev)",
        status,
        summary,
        [
          `- **Critical:** ${critical}`,
          `- **High:** ${high}`,
          `- **Moderate:** ${moderate}`,
          `- **Low:** ${low}`,
          `- **Info:** ${info}`,
          `- **Total:** ${total}`,
        ].join("\n"),
        total > 0
          ? "Inspect with `npm audit --omit=dev` and upgrade affected packages (`npm update` or targeted dependency bump)."
          : ""
      );
    }
  }

  return {
    targetUrl: baseUrl,
    hostname,
    startedAt,
    completedAt: new Date(),
    findings,
  };
}

function buildJsonReport(result, opts, counts, overall) {
  const overallStatus =
    counts.FAIL > 0 ? "fail" : counts.WARN > 0 ? "warn" : "pass";

  return {
    schemaVersion: 1,
    generator: "scripts/security-check.mjs",
    targetUrl: result.targetUrl,
    hostname: result.hostname,
    startedAt: result.startedAt.toISOString(),
    completedAt: result.completedAt.toISOString(),
    durationMs: Math.max(
      0,
      result.completedAt.getTime() - result.startedAt.getTime()
    ),
    overallStatus,
    verdict: overall,
    counts: {
      pass: counts.PASS,
      warn: counts.WARN,
      fail: counts.FAIL,
      info: counts.INFO,
    },
    options: {
      skipCt: Boolean(opts.skipCt),
      testRateLimit: Boolean(opts.testRateLimit),
      localAudit: Boolean(opts.localAudit),
      lanIp: opts.lanIp || null,
      port: opts.lanIp ? opts.port : null,
      extraPorts: opts.lanIp ? opts.extraPorts : [],
    },
    findings: result.findings.map((f) => ({
      id: f.id,
      category: f.category,
      title: f.title,
      status: f.status,
      summary: f.summary,
      details: f.details,
      remediation: f.remediation,
    })),
  };
}

function buildMarkdownReport(result) {
  const counts = { PASS: 0, WARN: 0, FAIL: 0, INFO: 0 };
  for (const f of result.findings) {
    counts[f.status] = (counts[f.status] ?? 0) + 1;
  }

  const overall =
    counts.FAIL > 0
      ? "❌ ACTION REQUIRED (Failures Detected)"
      : counts.WARN > 0
      ? "⚠️ GOOD WITH WARNINGS"
      : "✅ ALL CHECKS PASSED";

  const lines = [];
  lines.push(`# Security Posture Report: \`${result.hostname}\``);
  lines.push("");
  lines.push("## Executive Summary");
  lines.push("");
  lines.push(`- **Target URL:** ${result.targetUrl}`);
  lines.push(`- **Scan Timestamp (UTC):** ${result.startedAt.toISOString()}`);
  lines.push(`- **Overall Verdict:** ${overall}`);
  lines.push(
    `- **Results:** ✅ **${counts.PASS} Pass** | ⚠️ **${counts.WARN} Warn** | ❌ **${counts.FAIL} Fail** | ℹ️ **${counts.INFO} Info**`
  );
  lines.push("");
  lines.push("| ID | Category | Check | Status | Summary |");
  lines.push("|---|---|---|---|---|");
  for (const f of result.findings) {
    lines.push(
      `| ${f.id} | ${escapeMd(f.category)} | ${escapeMd(f.title)} | ${statusBadge(f.status)} | ${escapeMd(f.summary)} |`
    );
  }

  lines.push("");
  lines.push("## Detailed Findings");
  lines.push("");

  const categories = [...new Set(result.findings.map((f) => f.category))];
  for (const cat of categories) {
    lines.push(`### ${cat}`);
    lines.push("");
    for (const f of result.findings.filter((item) => item.category === cat)) {
      lines.push(`#### ${f.id}: ${f.title} — ${statusBadge(f.status)}`);
      lines.push("");
      lines.push(`**Summary:** ${f.summary}`);
      lines.push("");
      lines.push("**Details:**");
      lines.push(f.details);
      if (f.remediation) {
        lines.push("");
        lines.push(`**Remediation:** ${f.remediation}`);
      }
      lines.push("");
    }
  }

  lines.push("---");
  lines.push(
    "*Generated by `scripts/security-check.mjs` (non-destructive defensive configuration verification).*"
  );
  lines.push("");

  return { markdown: lines.join("\n"), counts, overall };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    printUsage();
    process.exit(1);
  }

  if (opts.help || (!opts.url && !opts.localAudit && !opts.lanIp)) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
  }

  try {
    const result = await runSuite(opts);
    const { markdown, counts, overall } = buildMarkdownReport(result);

    const timestamp = result.startedAt
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const outPath = opts.out
      ? path.resolve(process.cwd(), opts.out)
      : path.resolve(
          process.cwd(),
          "security-reports",
          `security-report-${result.hostname}-${timestamp}.md`
        );

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, markdown, "utf8");

    let jsonPath = "";
    if (opts.json) {
      jsonPath = opts.jsonOut
        ? path.resolve(process.cwd(), opts.jsonOut)
        : outPath.endsWith(".md")
        ? `${outPath.slice(0, -3)}.json`
        : `${outPath}.json`;
      const jsonReport = buildJsonReport(result, opts, counts, overall);
      await fs.mkdir(path.dirname(jsonPath), { recursive: true });
      await fs.writeFile(
        jsonPath,
        `${JSON.stringify(jsonReport, null, 2)}\n`,
        "utf8"
      );
    }

    console.log("");
    console.log(`Security Posture Check Complete: ${result.targetUrl}`);
    console.log(`Verdict : ${overall}`);
    console.log(
      `Summary : ${counts.PASS} PASS | ${counts.WARN} WARN | ${counts.FAIL} FAIL | ${counts.INFO} INFO`
    );
    console.log(`Report  : ${outPath}`);
    if (jsonPath) {
      console.log(`JSON    : ${jsonPath}`);
    }
    console.log("");

    if (counts.FAIL > 0) {
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main();
