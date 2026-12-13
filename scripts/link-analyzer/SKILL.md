---
name: link-architecture-investigator
description: >-
  Investigates any given web URL to reverse-engineer and document its full
  architecture, hosting, backend services, APIs, realtime channels, media/content
  servers, frontend routes, and public source repositories. Uses Antigravity
  tools (terminal, static bundle analysis, web search, browser/DevTools MCP or
  Playwright when available, and subagents) to produce a detailed Markdown
  report. Use whenever the user provides a URL and asks to inspect, analyze,
  reverse-engineer, or understand how the web app works or where its data/media
  is served from.
---

# Link Architecture Investigator

Systematically discovers the architecture, backend services, content/media
servers, APIs, and code/content repositories behind any target URL, and writes a
verified Markdown report.

## Safety & Scope Guardrails

- **Read-only investigation only:** Only perform `GET`, `HEAD`, `OPTIONS`, or
  strictly read-only search/query calls that a normal visitor triggers. Never
  `POST`/`PUT`/`PATCH`/`DELETE` mutating payloads to user data.
- **Respect boundaries:** Never attempt to bypass authentication, WAFs, rate
  limits, CAPTCHAs, or access controls. Only inspect publicly served client
  assets, public endpoints, and public metadata.
- **No secret leakage:** If public client bundles contain publishable keys
  (e.g., Supabase anon/publishable keys, Firebase web config), note their
  presence for architecture mapping but never expose or probe private/admin
  credentials.
- **Scratch hygiene:** Download temporary HTML/JS/CSS artifacts into the
  conversation scratch directory (`<appDataDir>/brain/<conversation-id>/scratch/inv-<slug>/`)
  so the user's workspace stays clean; write only the final Markdown report to
  the workspace.

---

## Workflow

### Step 1: Initial Recon & Parallel OSINT

Run these in parallel:

1. **HTTP Headers & Entry HTML (`run_command`):**
   Fetch headers, redirect chain, and entry HTML (`curl -sL -D - <URL> -o <scratch>/index.html`).
   Inspect:
   - Hosting/CDN headers (`server`, `x-vercel-id`, `cf-ray`, `x-nf-request-id`, `x-amz-cf-id`, `via`).
   - Framework clues (`__NEXT_DATA__`, `/_next/`, `/assets/index-*.js`, `data-sveltekit`, `nuxt`, `astro-island`).
   - Security/caching headers (`content-security-policy`, `access-control-allow-origin`, `x-robots-tag`).
2. **Public Repo & OSINT Lookup (`search_web` or `research` subagent):**
   Search for the app domain, title, and distinctive slug/project names across
   GitHub, GitLab, Vercel, npm, and the web to identify whether the app is
   open-source, based on a known template, or deployed from a private repo.
3. **Metadata & Source Map Probes (`run_command`):**
   Check `robots.txt`, `manifest.webmanifest`/`manifest.json`, and whether
   `.js.map` source maps are publicly accessible (never assume; record HTTP
   status).

### Step 2: Static Asset & Lazy-Chunk Extraction

For SPAs and modern frontend frameworks:

1. Download the main JS entry bundle(s) referenced in `index.html` into
   `<scratch>/bundles/`.
2. Run the bundled analyzer script on `<scratch>/bundles/`:
   ```bash
   python3 .agents/skills/link-architecture-investigator/scripts/analyze_bundles.py <scratch>/bundles/
   ```
3. Check the script's **Lazy Chunks / Manifests** section (e.g., Vite
   `__vite__mapDeps`, Webpack chunk arrays, Next.js `_buildManifest.js`).
   Download all relevant page/service chunks into `<scratch>/bundles/chunks/`
   and re-run `analyze_bundles.py` over the full directory.
4. For large apps (>10 non-vendor chunks or multiple complex subsystems), fan out
   analysis using Antigravity agents:
   - **`invoke_subagent` (`research` or `self`):** Delegate independent chunk
     groups (e.g., auth/admin flows vs. media/search flows vs. OSINT/docs
     verification) in parallel.
   - **`run_workflow`:** Use only when fanning out across dozens of chunks or
     multi-stage aggregation pipelines.

### Step 3: Live Runtime & Media Server Verification

Verify what is actually called at runtime rather than relying solely on static
strings (code often has dead fallback branches or legacy column names):

1. **Browser / DevTools Inspection (preferred when available):**
   - If the `chrome-devtools` MCP server is connected, load the `chrome-devtools`
     skill, open the URL, inspect the **Network** tab (XHR/fetch, WebSockets,
     Media/Audio/Video, Images), console logs, and rendered DOM.
   - Else if Playwright is installed locally (`which playwright` or Python
     `playwright`), run a short headless script to capture all network requests,
     response content-types, and WebSocket URLs.
2. **Direct Read-Only Verification (`curl`):**
   - When no browser tool is available (or to confirm specific endpoints), send
     read-only requests to discovered public endpoints (e.g., public REST
     queries for the target slug, public search edge functions) to verify:
     - Actual media/audio/video/image CDN domains returned in live payloads.
     - Which provider in a fallback chain is actually serving traffic.
     - Schema quirks (e.g., legacy field names like `spotify_track_id` storing
       iTunes/Deezer IDs).

### Step 4: Synthesize the Markdown Report

1. Read the report template:
   [report-template.md](./references/report-template.md)
2. Write the completed report to the workspace as
   `<target-slug>-architecture.md` (or a filename requested by the user).
3. Ensure the report includes:
   - **Executive Summary** answering the user's specific focus (e.g., music
     server, API backend, auth provider) up front.
   - **Mermaid Architecture Diagram** (`flowchart LR` or `flowchart TD`, quoting
     labels with special characters).
   - **Verified Services & Infrastructure Table** (hosting, BaaS/DB, auth,
     storage, realtime, edge functions, CDNs, third-party APIs).
   - **Media / Content Delivery & Fallback Chain** with exact observed URLs.
   - **Frontend Routes & Stack** mapped to chunks/pages.
   - **Data Model & Realtime Subscriptions** (tables, buckets, channels, quirks).
   - **Source & Content Repository Assessment** (public vs. private repo,
     source maps, self-hosted vs. external content).
   - **Evidence & Verification Summary** distinguishing statically discovered
     code vs. live-verified runtime responses.

### Step 5: Validation Checklist

Before finalizing your response to the user, confirm:
- [ ] Every claimed domain, endpoint, table, and CDN was directly observed in
      downloaded bundles, headers, or live responses (no guessing).
- [ ] Static-only fallbacks are clearly distinguished from live-verified
      primary paths.
- [ ] The Markdown report is saved in the workspace and linked with a clickable
      `file://` link.
- [ ] No temporary scratch files were left inside the user's workspace.
