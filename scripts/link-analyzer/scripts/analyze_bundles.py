#!/usr/bin/env python3
"""Static analyzer for downloaded web app HTML/JS/CSS bundles.

Scans a directory (or single file) of downloaded frontend assets and extracts:
- Lazy-loaded chunk paths (Vite, Webpack, Next.js)
- External HTTP/HTTPS and WebSocket URLs grouped by domain
- Detected BaaS / Cloud / Auth / Analytics / Media services
- API paths, REST/GraphQL/RPC calls, Supabase/Firebase patterns, HTML5 media players
- Client-side route paths

Usage:
    python3 analyze_bundles.py <dir_or_file> [--json]
"""

import argparse
import json
import os
import re
import sys
from collections import defaultdict
from urllib.parse import urlparse

NOISE_DOMAINS = {
    "www.w3.org",
    "w3.org",
    "react.dev",
    "reactjs.org",
    "reactrouter.com",
    "github.com",
    "localhost",
    "127.0.0.1",
    "example.com",
    "developer.mozilla.org",
    "nextjs.org",
}

SERVICE_SIGNATURES = {
    "Supabase": [r"\.supabase\.co", r"supabase-js", r"sb_publishable_"],
    "Firebase": [r"firebaseapp\.com", r"firebasestorage\.googleapis\.com", r"firestore\.googleapis\.com", r"identitytoolkit\.googleapis\.com"],
    "Convex": [r"\.convex\.cloud", r"\.convex\.site"],
    "Appwrite": [r"appwrite\.io", r"/v1/databases/"],
    "PocketBase": [r"pocketbase", r"/api/collections/"],
    "Clerk": [r"clerk\.accounts\.dev", r"clerk\.com"],
    "Auth0": [r"\.auth0\.com"],
    "Stripe": [r"js\.stripe\.com", r"api\.stripe\.com"],
    "Apple iTunes / Music": [r"itunes\.apple\.com", r"audio-ssl\.itunes\.apple\.com", r"mzstatic\.com"],
    "Deezer": [r"api\.deezer\.com", r"dzcdn\.net"],
    "Spotify": [r"api\.spotify\.com", r"open\.spotify\.com", r"scdn\.co"],
    "YouTube": [r"youtube\.com/embed", r"youtu\.be", r"googleapis\.com/youtube"],
    "SoundCloud": [r"api\.soundcloud\.com", r"w\.soundcloud\.com"],
    "Cloudflare R2 / Stream": [r"\.r2\.dev", r"cloudflarestream\.com", r"imagedelivery\.net"],
    "AWS S3 / CloudFront": [r"\.s3[.-][a-z0-9-]*\.amazonaws\.com", r"\.cloudfront\.net"],
    "Mux": [r"stream\.mux\.com", r"image\.mux\.com"],
    "PostHog": [r"posthog\.com", r"us\.i\.posthog\.com", r"eu\.i\.posthog\.com"],
    "Sentry": [r"sentry\.io", r"ingest\.sentry\.io"],
    "Google Analytics / GTM": [r"googletagmanager\.com", r"google-analytics\.com"],
    "Pusher / Ably": [r"pusher\.com", r"ably\.io", r"realtime\.ably\.net"],
}


def collect_files(target: str) -> list[str]:
    if os.path.isfile(target):
        return [target]
    files = []
    for root, _, names in os.walk(target):
        for name in sorted(names):
            if name.endswith((".js", ".mjs", ".cjs", ".html", ".css", ".json")):
                files.append(os.path.join(root, name))
    return files


def analyze_file(path: str) -> dict:
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        text = f.read()

    # 1. URLs (http/https/ws/wss)
    raw_urls = set(re.findall(r"(?:https?|wss?)://[^\s\"'`<>\\)}\]]+", text))
    clean_urls = []
    for u in sorted(raw_urls):
        u_clean = u.rstrip(".,;:")
        host = urlparse(u_clean).hostname or ""
        if host in NOISE_DOMAINS:
            continue
        clean_urls.append(u_clean)

    # 2. Lazy chunks (Vite, Next.js, generic assets/*.js)
    chunks = sorted(
        set(
            re.findall(
                r"(?:assets/|_next/static/chunks/|chunks/)[A-Za-z0-9_.-]+\.(?:js|mjs|css)",
                text,
            )
        )
    )

    # 3. Relative API paths
    api_paths = sorted(
        set(
            re.findall(
                r"(?:/api/[A-Za-z0-9_./:-]+|/rest/v\d+/[A-Za-z0-9_./:-]+|/functions/v\d+/[A-Za-z0-9_./:-]+|/graphql\b)",
                text,
            )
        )
    )

    # 4. BaaS / DB / Realtime / Media primitives
    supabase_tables = sorted(set(re.findall(r"\.from\([\"'`]([A-Za-z0-9_.-]+)[\"'`]\)", text)))
    supabase_rpcs = sorted(set(re.findall(r"\.rpc\([\"'`]([A-Za-z0-9_.-]+)[\"'`]", text)))
    supabase_functions = sorted(
        set(re.findall(r"functions\.invoke\([\"'`]([A-Za-z0-9_.-]+)[\"'`]", text))
    )
    realtime_channels = sorted(
        set(re.findall(r"\.channel\(([^)]{1,80})\)", text))
    )
    storage_buckets = sorted(
        set(re.findall(r"\.storage\.from\(([^)]{1,60})\)", text))
    )
    audio_calls = sorted(set(re.findall(r"new Audio\([^)]{0,80}\)", text)))
    routes = sorted(
        set(re.findall(r"path\s*:\s*[\"'`](/[^\"'`]{0,60})[\"'`]", text))
    )

    # 5. Service fingerprint detection
    detected_services = []
    for svc, patterns in SERVICE_SIGNATURES.items():
        if any(re.search(p, text, re.I) for p in patterns):
            detected_services.append(svc)

    return {
        "file": os.path.basename(path),
        "bytes": len(text),
        "services": detected_services,
        "urls": clean_urls,
        "chunks": chunks,
        "api_paths": api_paths,
        "supabase_tables": supabase_tables,
        "supabase_rpcs": supabase_rpcs,
        "supabase_functions": supabase_functions,
        "realtime_channels": realtime_channels,
        "storage_buckets": storage_buckets,
        "audio_calls": audio_calls,
        "routes": routes,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze downloaded web app bundles.")
    parser.add_argument("target", help="Directory or file containing downloaded bundles")
    parser.add_argument("--json", action="store_true", help="Output full structured JSON")
    args = parser.parse_args()

    files = collect_files(args.target)
    if not files:
        print(f"No analyzable files found in: {args.target}", file=sys.stderr)
        return 1

    per_file = [analyze_file(p) for p in files]

    # Aggregate summary
    all_services = sorted({s for item in per_file for s in item["services"]})
    all_chunks = sorted({c for item in per_file for c in item["chunks"]})
    all_routes = sorted({r for item in per_file for r in item["routes"]})
    all_tables = sorted({t for item in per_file for t in item["supabase_tables"]})
    all_functions = sorted({fn for item in per_file for fn in item["supabase_functions"]})
    urls_by_domain: dict[str, set[str]] = defaultdict(set)
    for item in per_file:
        for u in item["urls"]:
            host = urlparse(u).hostname or "unknown"
            urls_by_domain[host].add(u)

    summary = {
        "files_scanned": len(files),
        "detected_services": all_services,
        "routes": all_routes,
        "lazy_chunks": all_chunks,
        "supabase_tables": all_tables,
        "supabase_functions": all_functions,
        "urls_by_domain": {k: sorted(v) for k, v in sorted(urls_by_domain.items())},
        "per_file": per_file,
    }

    if args.json:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 0

    print(f"Scanned {len(files)} file(s) in {args.target}\n")
    print(f"Detected Services: {', '.join(all_services) if all_services else 'None'}")
    if all_routes:
        print(f"Client Routes:     {', '.join(all_routes)}")
    if all_tables:
        print(f"DB/Storage .from(): {', '.join(all_tables)}")
    if all_functions:
        print(f"Edge Functions:    {', '.join(all_functions)}")

    if all_chunks:
        print("\nLazy Chunks / Assets:")
        for c in all_chunks:
            print(f"  - {c}")

    if urls_by_domain:
        print("\nExternal URLs by Domain:")
        for domain, urls in sorted(urls_by_domain.items()):
            sorted_urls = sorted(urls)
            print(f"  [{domain}]")
            for u in sorted_urls[:10]:
                print(f"    {u}")
            if len(sorted_urls) > 10:
                print(f"    ... (+{len(sorted_urls) - 10} more)")

    print("\nPer-File Highlights:")
    for item in per_file:
        interesting = []
        if item["services"]:
            interesting.append(f"services={item['services']}")
        if item["api_paths"]:
            interesting.append(f"api={item['api_paths'][:8]}")
        if item["supabase_tables"]:
            interesting.append(f"from={item['supabase_tables']}")
        if item["supabase_functions"]:
            interesting.append(f"functions={item['supabase_functions']}")
        if item["realtime_channels"]:
            interesting.append(f"channels={item['realtime_channels'][:5]}")
        if item["storage_buckets"]:
            interesting.append(f"buckets={item['storage_buckets']}")
        if item["audio_calls"]:
            interesting.append(f"audio={item['audio_calls']}")
        if interesting:
            print(f"  * {item['file']} ({item['bytes']} bytes): " + " | ".join(interesting))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
