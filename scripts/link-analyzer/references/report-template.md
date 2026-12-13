# Architecture & Service Investigation Report: `<App / Target Name>`

- **Target URL:** `<https://...>`
- **Investigated On:** `<YYYY-MM-DD>`
- **Investigation Mode:** Read-only (HTTP headers, static bundle analysis, runtime/API verification, public OSINT)

---

## 1. Executive Summary

> Concise 2–4 sentence answer addressing the user's primary question (e.g., where media/music/data is served from, what backend powers the app, and whether the source or content repo is public or private).

---

## 2. High-Level Architecture Diagram

```mermaid
flowchart LR
    Browser["Browser (SPA / Client)"] --> Host["Frontend Host (e.g. Vercel)"]
    Browser --> Backend["Backend / BaaS (e.g. Supabase / API)"]
    Backend --> DB["Database / Storage / Edge Functions"]
    Browser --> MediaCDN["Media / Content CDN"]
    Backend --> ThirdParty["Third-Party Search / Data APIs"]
```

*(Replace placeholder nodes with the exact verified hosts, endpoints, and protocols observed.)*

---

## 3. Infrastructure & Services Inventory

| Layer | Provider / Host | Role | Verification Source |
| :--- | :--- | :--- | :--- |
| Frontend Hosting | `...` | Static SPA / SSR delivery | HTTP response headers |
| Backend / API | `...` | REST / GraphQL / Edge Functions | Bundle + live read-only probe |
| Database / Realtime | `...` | Tables, WebSocket subscriptions | Bundle + live read-only probe |
| Auth | `...` | Admin / user login flow | Bundle |
| Media / Content CDN | `...` | Audio / video / image delivery | Live payload inspection |
| External APIs / Fallbacks | `...` | Catalog search / enrichment | Bundle + live probe |

---

## 4. Media & Content Delivery Flow

Document the exact request/fallback chain (distinguishing **live-verified primary paths** from **static fallback branches**):

1. **Primary Source:** `<endpoint / CDN URL pattern>` — *Verified live / Static only*
2. **Fallback(s):** `<fallback order and trigger conditions>`
3. **Playback / Rendering Mechanism:** `<e.g. HTML5 new Audio(), <video>, HLS/DASH, <iframe>>`
4. **Notable Quirks / Schema Drift:** `<e.g. legacy column names, URL rewrites, caching>`

---

## 5. Frontend Stack & Route Map

- **Framework & Build:** `<e.g. React + Vite + React Router>`
- **Entry Assets:** `<HTML, main JS/CSS, lazy chunk count>`

| Route | Chunk / Component | Purpose | Auth Required? |
| :--- | :--- | :--- | :--- |
| `/` | `...` | `...` | No |
| `/admin` | `...` | `...` | Yes |

---

## 6. Data Model, Storage & Realtime

- **Tables / Collections Observed:** `<table_a>`, `<table_b>`
- **Storage Buckets:** `<bucket_name>` (`<public/private>`)
- **Realtime Channels:** `<channel patterns & subscribed events>`
- **Serverless / Edge Functions:** `<function names & inputs/outputs>`

---

## 7. Code & Content Repository Assessment

- **Application Source Repo:** `<Public URL if found, or "Private / Not publicly indexed">`
- **Source Maps (`.js.map`):** `<Accessible / Blocked (HTTP 403/404)>`
- **Content / Media Repository:** `<Self-hosted vs. external catalog/CDN>`

---

## 8. Verification & Evidence Log

| Check | Method | Result |
| :--- | :--- | :--- |
| Entry HTML & Headers | `curl -sL -D -` | HTTP 200, `server: ...` |
| Static Bundle Scan | `analyze_bundles.py` | `<N>` chunks scanned |
| Runtime / Live Probe | Browser / DevTools / Read-only `curl` | Confirmed `<primary CDN/API>` |
| Public Repo Search | `search_web` | `<Found / Not found>` |
