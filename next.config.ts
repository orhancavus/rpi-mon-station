import os from "node:os";
import type { NextConfig } from "next";

function getLocalNetworkOrigins(): string[] {
  const origins = new Set<string>(["localhost", "127.0.0.1"]);

  try {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.family === "IPv4" && entry.address) {
          origins.add(entry.address);
        }
      }
    }
  } catch {
    // Ignore network interface lookup errors
  }

  if (process.env.ALLOWED_DEV_ORIGINS) {
    for (const origin of process.env.ALLOWED_DEV_ORIGINS.split(",")) {
      const trimmed = origin.trim();
      if (trimmed && !trimmed.includes("*")) {
        origins.add(trimmed);
      }
    }
  }

  return Array.from(origins);
}

function getValidatedDistDir(): string | undefined {
  const raw = process.env.NEXT_DIST_DIR?.trim();
  if (!raw || raw === ".next") {
    return undefined;
  }
  // Allow only a safe single-segment dot-prefixed directory name inside the repo (e.g. ".next-dev")
  if (!/^\.[A-Za-z0-9._-]+$/.test(raw) || raw.includes("..")) {
    throw new Error(
      `Invalid NEXT_DIST_DIR '${raw}'. Expected a safe relative dot-directory name like '.next-dev'.`
    );
  }
  return raw;
}

const customDistDir = getValidatedDistDir();

const nextConfig: NextConfig = {
  ...(customDistDir ? { distDir: customDistDir } : {}),
  poweredByHeader: false,
  cacheComponents: true,
  partialPrefetching: true,
  allowedDevOrigins: getLocalNetworkOrigins(),
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
        ],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
