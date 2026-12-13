# Execute Link Analyzer via Asynchronous Local `agy --print` Jobs

We implement the **Link Analyzer** tool (`Tools` -> `link-analyzer`, `/api/link-analyzer`) as an **Admin Profile**-only asynchronous background job runner that invokes the local Antigravity CLI (`agy --print --output-format stream-json`, resolved via `AGY_BIN` or `$HOME/.local/bin/agy`) against a Git-tracked **Skill Runtime Pack** (`scripts/link-analyzer/`, overridable via `LINK_ANALYZER_SKILL_DIR`). Each **Link Analysis Job** validates the target URL against strict SSRF rules (blocking loopback, link-local, RFC1918, and reserved IPs like `lib/security-check.ts`), isolates any optional user focus note from system instructions, runs inside an ephemeral temp directory with sanitized environment variables, enforces single concurrency and a 5-minute timeout with cancel support, streams step progress for client polling, and persists up to 20 completed **Architecture Reports** under `<RPI_STAT_DATA_DIR>/link-analyses/`. On the frontend, `MarkdownReport.tsx` is extended to render fenced code blocks, blockquotes, ordered lists, and client-side Mermaid SVG diagrams (strict mode, zero `dangerouslySetInnerHTML`, with raw code + Copy fallback) in a Security Check-style history and report viewer.

## Considered Options

- **Deterministic local Python/Node analyzer without an LLM**: Rejected because it cannot replicate the full `link-architecture-investigator` skill workflow (web OSINT repo lookup, adaptive multi-chunk reasoning, and executive architecture synthesis).
- **Synchronous `POST /api/link-analyzer` waiting for `agy` to finish**: Rejected because full investigations take 1–4 minutes, exceeding Cloudflare Tunnel's ~100-second HTTP request timeout and preventing live step progress or mid-run cancellation.
- **Reading `.agents/skills/link-architecture-investigator/` directly at runtime**: Rejected because `.agents/` is gitignored and excluded from `git archive` exports in `scripts/deploy-prod.sh`, which would break isolated production releases under `/opt/rpi_stat/current`.
- **Keeping `mermaid` blocks as plain text without visual SVG rendering**: Rejected because the skill's report template centers on a high-level Mermaid architecture diagram that is far more readable when rendered visually with a safe fallback.

## Consequences

- Production deployments under `/opt/rpi_stat/current` are self-contained for skill instructions and `analyze_bundles.py`, while still depending on a logged-in `agy` binary on the host (the UI must surface a clear diagnostic if `agy` is missing or unauthenticated).
- Adding `mermaid` introduces the project's first non-Next/React runtime npm dependency; it should be dynamically imported client-side only when a report contains a `mermaid` block so initial dashboard load weight is unaffected.
- Any persisted `"running"` job discovered without an active in-memory child process after a server restart must be automatically transitioned to `"failed"` (`Interrupted by server restart`) to prevent stuck polling states.
- Both `proxy.ts` (`isAdminOnlyApi`) and `/api/link-analyzer/*` route handlers must enforce **Admin Profile** auth, CSRF checks on mutating endpoints (`POST`/`DELETE`), and `NO_STORE_HEADERS`.
