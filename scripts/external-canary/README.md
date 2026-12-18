# External Canary (Cloudflare Worker)

An off-device prober that runs on Cloudflare Workers Cron Triggers (`*/2 * * * *`) to verify your Raspberry Pi's public Cloudflare Tunnel endpoints from outside your home network. Because it runs on Cloudflare's edge, it alerts you even when your Raspberry Pi loses power, Wi-Fi, or ISP connectivity completely.

## Quick Setup

1. Copy `wrangler.toml.example` to a local `wrangler.toml` (keep real domains and secrets out of Git):
   ```bash
   cp scripts/external-canary/wrangler.toml.example scripts/external-canary/wrangler.toml
   ```
2. Create a KV namespace for transition tracking (prevents repeat spam and reports recovery duration):
   ```bash
   cd scripts/external-canary
   npx wrangler kv namespace create CANARY_KV
   ```
   Uncomment the `[[kv_namespaces]]` section in `wrangler.toml` and paste the returned `id`.
3. Update `TARGETS_JSON` in your local `wrangler.toml` with your public endpoints (for example, your `rpi_stat` `/api/ping` URL and any other tunneled apps).
4. Set one or more notification secrets:
   ```bash
   # Telegram Bot API
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID

   # ntfy.sh push notifications
   npx wrangler secret put NTFY_URL
   npx wrangler secret put NTFY_TOKEN   # optional

   # Generic JSON webhook / Healthchecks.io heartbeat
   npx wrangler secret put WEBHOOK_URL
   npx wrangler secret put HEARTBEAT_URL

   # Optional: only if PING_TOKEN is enabled on rpi_stat /api/ping
   npx wrangler secret put PING_TOKEN
   ```
5. Deploy:
   ```bash
   npx wrangler deploy
   ```
