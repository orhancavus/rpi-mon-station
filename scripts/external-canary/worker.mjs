/**
 * Cloudflare Worker External Canary for Raspberry Pi Accessibility Monitoring.
 *
 * Probes configured public endpoints (e.g., rpi_stat `/api/ping` and other
 * tunneled subdomains) from Cloudflare's edge on a Cron Trigger schedule.
 * Alerts on state transitions (DOWN / RECOVERED) via Telegram, ntfy.sh,
 * and/or a generic JSON webhook, and optionally pings a dead-man's-switch URL.
 *
 * Required secrets/vars (configure via `wrangler secret put` or `wrangler.toml`):
 *   TARGETS_JSON        - JSON array of { id, name, url, expectedStatus?, timeoutMs?, usePingToken? }
 * Optional:
 *   PING_TOKEN          - Bearer token sent when target.usePingToken === true
 *   FAILURE_THRESHOLD   - Consecutive failures before alerting DOWN (default: 2)
 *   TELEGRAM_BOT_TOKEN  - Telegram Bot token
 *   TELEGRAM_CHAT_ID    - Telegram chat/group ID
 *   NTFY_URL            - ntfy.sh topic URL (e.g. https://ntfy.sh/<topic>)
 *   NTFY_TOKEN          - Optional Bearer token for protected ntfy topics
 *   WEBHOOK_URL         - Generic JSON webhook URL
 *   HEARTBEAT_URL       - Dead-man's-switch URL pinged when all targets are healthy
 *   STATUS_TOKEN        - Optional Bearer token for GET / JSON status summary
 *   CANARY_KV           - Optional KV namespace binding for transition state tracking
 */

function parseTargets(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t) =>
        t &&
        typeof t.id === "string" &&
        typeof t.name === "string" &&
        typeof t.url === "string" &&
        (t.url.startsWith("https://") || t.url.startsWith("http://"))
    );
  } catch {
    return [];
  }
}

async function probeTarget(target, env) {
  const expectedStatus = Number(target.expectedStatus ?? 200);
  const timeoutMs = Math.min(15_000, Math.max(1000, Number(target.timeoutMs ?? 8000)));
  const headers = {
    "User-Agent": "rpi-external-canary/1.0",
    Accept: "application/json, text/plain, */*",
  };
  if (target.usePingToken && env.PING_TOKEN) {
    headers.Authorization = `Bearer ${env.PING_TOKEN}`;
  }

  const start = Date.now();
  try {
    const res = await fetch(target.url, {
      method: target.method || "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - start;
    const ok = res.status === expectedStatus;
    return {
      id: target.id,
      name: target.name,
      url: target.url,
      ok,
      statusCode: res.status,
      latencyMs,
      error: ok ? null : `Expected HTTP ${expectedStatus}, received ${res.status}`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      id: target.id,
      name: target.name,
      url: target.url,
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "Network/timeout error",
      checkedAt: new Date().toISOString(),
    };
  }
}

async function dispatchAlert(env, title, message, severity, payload) {
  const jobs = [];

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const url = `https://api.telegram.org/bot${encodeURIComponent(env.TELEGRAM_BOT_TOKEN)}/sendMessage`;
    jobs.push(
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          text: `${title}\n${message}`,
          disable_web_page_preview: true,
        }),
      })
    );
  }

  if (env.NTFY_URL) {
    const headers = {
      Title: title,
      Priority: severity === "down" ? "high" : "default",
      Tags: severity === "down" ? "rotating_light" : "white_check_mark",
    };
    if (env.NTFY_TOKEN) {
      headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
    }
    jobs.push(
      fetch(env.NTFY_URL, {
        method: "POST",
        headers,
        body: message,
      })
    );
  }

  if (env.WEBHOOK_URL) {
    jobs.push(
      fetch(env.WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "cloudflare-external-canary",
          severity,
          title,
          message,
          ...payload,
          timestamp: new Date().toISOString(),
        }),
      })
    );
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
}

async function runCanaryCheck(env) {
  const targets = parseTargets(env.TARGETS_JSON);
  if (targets.length === 0) {
    return { ok: false, error: "No valid TARGETS_JSON configured", results: [] };
  }

  const threshold = Math.max(1, Number(env.FAILURE_THRESHOLD ?? 2));
  const results = await Promise.all(targets.map((t) => probeTarget(t, env)));
  const kv = env.CANARY_KV || null;

  for (const res of results) {
    const stateKey = `target:${res.id}`;
    const prev = kv
      ? (await kv.get(stateKey, { type: "json" })) || {
          status: "up",
          consecutiveFailures: 0,
          downSince: null,
        }
      : { status: "up", consecutiveFailures: 0, downSince: null };

    if (res.ok) {
      if (prev.status === "down") {
        const downDurationSec = prev.downSince
          ? Math.max(1, Math.round((Date.now() - Date.parse(prev.downSince)) / 1000))
          : null;
        await dispatchAlert(
          env,
          `[External Canary] RECOVERED — ${res.name}`,
          `${res.url} is reachable again (HTTP ${res.statusCode}, ${res.latencyMs}ms).` +
            (downDurationSec !== null ? ` Outage lasted ~${downDurationSec}s.` : ""),
          "recovered",
          { target: res, downDurationSec }
        );
      }
      if (kv) {
        await kv.put(
          stateKey,
          JSON.stringify({
            status: "up",
            consecutiveFailures: 0,
            downSince: null,
            lastCheckedAt: res.checkedAt,
            lastLatencyMs: res.latencyMs,
          })
        );
      }
    } else {
      const nextFailures = (prev.consecutiveFailures || 0) + 1;
      const shouldAlert =
        (!kv && nextFailures >= 1) ||
        (prev.status !== "down" && nextFailures >= threshold);
      const downSince = prev.downSince || res.checkedAt;

      if (shouldAlert) {
        await dispatchAlert(
          env,
          `[External Canary] UNREACHABLE — ${res.name}`,
          `${res.url} failed ${nextFailures} consecutive check(s): ${res.error} (${res.latencyMs}ms).`,
          "down",
          { target: res, consecutiveFailures: nextFailures }
        );
      }

      if (kv) {
        await kv.put(
          stateKey,
          JSON.stringify({
            status: nextFailures >= threshold ? "down" : prev.status,
            consecutiveFailures: nextFailures,
            downSince: nextFailures >= threshold ? downSince : null,
            lastCheckedAt: res.checkedAt,
            lastError: res.error,
          })
        );
      }
    }
  }

  const allOk = results.every((r) => r.ok);
  if (allOk && env.HEARTBEAT_URL) {
    await fetch(env.HEARTBEAT_URL, { method: "GET" }).catch(() => undefined);
  }

  const summary = {
    ok: allOk,
    checkedAt: new Date().toISOString(),
    results,
  };
  if (kv) {
    await kv.put("latest_summary", JSON.stringify(summary));
  }
  return summary;
}

const worker = {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCanaryCheck(env));
  },

  async fetch(request, env) {
    const authHeader = request.headers.get("authorization") || "";
    const hasValidToken =
      Boolean(env.STATUS_TOKEN) &&
      authHeader === `Bearer ${env.STATUS_TOKEN}`;

    if (!hasValidToken) {
      return new Response(
        JSON.stringify({ ok: true, service: "external-canary" }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const kv = env.CANARY_KV || null;
    const latest = kv ? await kv.get("latest_summary", { type: "json" }) : null;
    return new Response(
      JSON.stringify(latest ?? { ok: true, message: "No cron runs recorded yet" }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  },
};

export default worker;
