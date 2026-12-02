#!/usr/bin/env python3
"""
rpi_stat Remote Network Scanner Agent & Push CLI (Python 3.9+ stdlib only).

Runs on a remote laptop (macOS, Linux, or Windows) connected to any local LAN
(e.g., a friend's home network) so nw-util can perform full local Layer-2/Layer-3
scans and send the results securely to your Raspberry Pi rpi_stat server.

Modes:
  1. push  - Run nw-util locally (or read piped stdin / file) and upload once.
  2. agent - Poll rpi_stat for remote scan jobs triggered from the Admin UI.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import platform
import re
import shlex
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Dict, List, Optional, Tuple

ANSI_RE = re.compile(
    r"[\x1b\x9b][\[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]"
)
SAFE_AGENT_ID_RE = re.compile(r"[^a-zA-Z0-9_.:-]+")
DEFAULT_TIMEOUT_SEC = 120
DEFAULT_POLL_SEC = 5
MAX_BACKOFF_SEC = 60

_STOP_REQUESTED = False


def _handle_signal(signum: int, _frame: Any) -> None:
    global _STOP_REQUESTED
    _STOP_REQUESTED = True
    print(f"\n[agent] Received signal {signum}; shutting down...", file=sys.stderr)


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def default_agent_id() -> str:
    host = socket.gethostname() or "laptop"
    node_hex = f"{uuid.getnode() & 0xFFFFFF:06x}"
    raw = f"{host}-{node_hex}".lower()
    cleaned = SAFE_AGENT_ID_RE.sub("-", raw).strip("-")
    return (cleaned or "remote-laptop")[:64]


def detect_local_ip() -> Optional[str]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("1.1.1.1", 80))
        ip = sock.getsockname()[0]
        if ip and not ip.startswith("127."):
            return ip
    except OSError:
        pass
    finally:
        sock.close()
    return None


def detect_subnet_cidr(local_ip: Optional[str]) -> Optional[str]:
    if not local_ip:
        return None
    system = platform.system().lower()
    if system == "linux" and shutil.which("ip"):
        try:
            proc = subprocess.run(
                ["ip", "-o", "-f", "inet", "addr", "show"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            for line in proc.stdout.splitlines():
                match = re.search(rf"\binet\s+{re.escape(local_ip)}/(\d+)\b", line)
                if match:
                    prefix = int(match.group(1))
                    octets = [int(x) for x in local_ip.split(".")]
                    if len(octets) == 4 and 0 <= prefix <= 32:
                        mask = (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF if prefix > 0 else 0
                        ip_int = (
                            (octets[0] << 24)
                            | (octets[1] << 16)
                            | (octets[2] << 8)
                            | octets[3]
                        )
                        net_int = ip_int & mask
                        net_ip = ".".join(
                            str((net_int >> shift) & 0xFF) for shift in (24, 16, 8, 0)
                        )
                        return f"{net_ip}/{prefix}"
        except Exception:
            pass

    # Fallback /24 estimate for standard home LANs
    parts = local_ip.split(".")
    if len(parts) == 4:
        return f"{parts[0]}.{parts[1]}.{parts[2]}.0/24"
    return None


def detect_wifi_ssid() -> Optional[str]:
    system = platform.system().lower()
    try:
        if system == "linux":
            if shutil.which("nmcli"):
                proc = subprocess.run(
                    ["nmcli", "-t", "-f", "ACTIVE,SSID", "dev", "wifi"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                for line in proc.stdout.splitlines():
                    if line.startswith("yes:"):
                        ssid = line.split(":", 1)[1].strip()
                        if ssid:
                            return ssid
            if shutil.which("iwgetid"):
                proc = subprocess.run(
                    ["iwgetid", "-r"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                ssid = proc.stdout.strip()
                if ssid:
                    return ssid
        elif system == "darwin":
            if shutil.which("networksetup"):
                proc = subprocess.run(
                    ["networksetup", "-getairportnetwork", "en0"],
                    capture_output=True,
                    text=True,
                    timeout=3,
                    check=False,
                )
                match = re.search(r"Current Wi-Fi Network:\s*(.+)", proc.stdout)
                if match:
                    return match.group(1).strip()
        elif system == "windows":
            proc = subprocess.run(
                ["netsh", "wlan", "show", "interfaces"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            for line in proc.stdout.splitlines():
                if re.match(r"^\s*SSID\s*:", line):
                    ssid = line.split(":", 1)[1].strip()
                    if ssid:
                        return ssid
    except Exception:
        pass
    return None


def normalize_port_entry(entry: Any) -> Optional[Dict[str, Any]]:
    if isinstance(entry, int) and 1 <= entry <= 65535:
        return {"port": entry, "protocol": "tcp"}
    if isinstance(entry, str):
        m = re.match(r"^(\d+)(?:/(tcp|udp))?$", entry.strip().lower())
        if m:
            port_num = int(m.group(1))
            if 1 <= port_num <= 65535:
                return {"port": port_num, "protocol": m.group(2) or "tcp"}
        return None
    if isinstance(entry, dict):
        port_val = entry.get("port")
        try:
            port_num = int(port_val)
        except (TypeError, ValueError):
            return None
        if not (1 <= port_num <= 65535):
            return None
        proto = str(entry.get("protocol", "tcp")).strip().lower()
        result: Dict[str, Any] = {
            "port": port_num,
            "protocol": "udp" if proto == "udp" else "tcp",
        }
        if entry.get("service"):
            result["service"] = str(entry["service"])[:64]
        if entry.get("banner"):
            result["banner"] = str(entry["banner"])[:200]
        return result
    return None


def normalize_host_entry(entry: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(entry, dict):
        return None
    ip = entry.get("ip") or entry.get("address") or entry.get("host") or entry.get("ip_address")
    if not ip or not isinstance(ip, str):
        return None
    host: Dict[str, Any] = {"ip": ip.strip()[:64]}

    mac = entry.get("mac") or entry.get("macAddress") or entry.get("mac_address")
    if isinstance(mac, str) and mac.strip():
        host["mac"] = mac.strip()[:32]

    hostname = entry.get("hostname") or entry.get("name") or entry.get("dns")
    if isinstance(hostname, str) and hostname.strip():
        host["hostname"] = hostname.strip()[:128]

    vendor = entry.get("vendor") or entry.get("manufacturer") or entry.get("oui")
    if isinstance(vendor, str) and vendor.strip():
        host["vendor"] = vendor.strip()[:128]

    status = entry.get("status") or entry.get("state")
    if isinstance(status, str) and status.strip():
        host["status"] = status.strip()[:32]

    latency = entry.get("latencyMs")
    if latency is None:
        latency = entry.get("latency_ms")
    if latency is None:
        latency = entry.get("rtt_ms")
    if isinstance(latency, (int, float)) and latency >= 0:
        host["latencyMs"] = float(latency)

    os_guess = entry.get("osGuess") or entry.get("os") or entry.get("os_guess")
    if isinstance(os_guess, str) and os_guess.strip():
        host["osGuess"] = os_guess.strip()[:128]

    raw_ports = entry.get("openPorts") or entry.get("open_ports") or entry.get("ports")
    if isinstance(raw_ports, list):
        ports = []
        for p in raw_ports:
            norm = normalize_port_entry(p)
            if norm:
                ports.append(norm)
        if ports:
            host["openPorts"] = ports

    return host


def try_parse_json_payload(text: str) -> Optional[Any]:
    stripped = text.strip()
    if not stripped:
        return None
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        pass

    # Fallback: try extracting the first JSON object/array block if banner lines surround it
    for open_ch, close_ch in (("{", "}"), ("[", "]")):
        start = stripped.find(open_ch)
        end = stripped.rfind(close_ch)
        if start != -1 and end > start:
            try:
                return json.loads(stripped[start : end + 1])
            except json.JSONDecodeError:
                continue
    return None


def parse_scanner_output(raw_text: str) -> Dict[str, Any]:
    cleaned = strip_ansi(raw_text).strip()
    parsed = try_parse_json_payload(cleaned)

    hosts: List[Dict[str, Any]] = []
    extra: Dict[str, Any] = {}

    if isinstance(parsed, list):
        for item in parsed:
            norm = normalize_host_entry(item)
            if norm:
                hosts.append(norm)
    elif isinstance(parsed, dict):
        for key in ("hosts", "devices", "results", "nodes", "targets"):
            if isinstance(parsed.get(key), list):
                for item in parsed[key]:
                    norm = normalize_host_entry(item)
                    if norm:
                        hosts.append(norm)
                break
        if isinstance(parsed.get("subnetCidr") or parsed.get("subnet"), str):
            extra["subnetCidr"] = (parsed.get("subnetCidr") or parsed.get("subnet")).strip()
        if isinstance(parsed.get("gatewayIp") or parsed.get("gateway"), str):
            extra["gatewayIp"] = (parsed.get("gatewayIp") or parsed.get("gateway")).strip()
        if isinstance(parsed.get("markdown"), str) and parsed["markdown"].strip():
            extra["markdown"] = parsed["markdown"].strip()

    if hosts:
        extra["hosts"] = hosts

    # Detect Markdown output directly if not JSON
    if not hosts and cleaned and (cleaned.startswith("# ") or "\n| ---" in cleaned):
        extra["markdown"] = cleaned

    if cleaned:
        extra["rawOutput"] = cleaned

    return extra


def build_ssl_context(insecure: bool) -> Optional[ssl.SSLContext]:
    if not insecure:
        return None
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def http_post_json(
    base_url: str,
    endpoint: str,
    token: str,
    payload: Dict[str, Any],
    timeout_sec: int = 20,
    insecure: bool = False,
) -> Tuple[int, Dict[str, Any]]:
    url = f"{base_url.rstrip('/')}{endpoint}"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": f"rpi-stat-remote-agent/1.0 ({platform.system()})",
        },
    )
    ctx = build_ssl_context(insecure)
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec, context=ctx) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw) if raw.strip() else {"error": str(exc)}
        except json.JSONDecodeError:
            data = {"error": raw.strip() or str(exc)}
        return exc.code, data


def resolve_scanner_argv(
    nw_util_cmd: str,
    profile: str,
    profile_args: Dict[str, str],
) -> List[str]:
    base_argv = shlex.split(nw_util_cmd)
    if not base_argv:
        raise ValueError("nw-util command cannot be empty.")
    extra_str = profile_args.get(profile, "").strip()
    extra_argv = shlex.split(extra_str) if extra_str else []
    return base_argv + extra_argv


def run_local_scanner(
    argv: List[str], timeout_sec: int
) -> Tuple[int, str, str, int]:
    start = time.monotonic()
    proc = subprocess.run(
        argv,
        shell=False,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        check=False,
    )
    duration_ms = int((time.monotonic() - start) * 1000)
    return proc.returncode, proc.stdout or "", proc.stderr or "", duration_ms


def build_base_metadata(
    agent_id: str,
    agent_name: str,
    network_label: Optional[str],
    scanner_name: str,
) -> Dict[str, Any]:
    local_ip = detect_local_ip()
    subnet_cidr = detect_subnet_cidr(local_ip)
    wifi_ssid = detect_wifi_ssid()

    meta: Dict[str, Any] = {
        "agentId": agent_id,
        "agentName": agent_name,
        "agentHostname": socket.gethostname(),
        "agentOs": f"{platform.system()} {platform.release()}",
        "networkLabel": network_label or wifi_ssid or "Remote Network",
        "scannerName": scanner_name,
    }
    if wifi_ssid:
        meta["wifiSsid"] = wifi_ssid
    if local_ip:
        meta["localIp"] = local_ip
    if subnet_cidr:
        meta["subnetCidr"] = subnet_cidr
    return meta


def cmd_push(args: argparse.Namespace) -> int:
    token = args.token or os.environ.get("RPI_STAT_AGENT_TOKEN", "").strip()
    base_url = args.url or os.environ.get("RPI_STAT_URL", "").strip()
    if not base_url:
        print("Error: --url or RPI_STAT_URL is required.", file=sys.stderr)
        return 2
    if not token:
        print("Error: --token or RPI_STAT_AGENT_TOKEN is required.", file=sys.stderr)
        return 2

    agent_id = args.agent_id or default_agent_id()
    agent_name = args.name or socket.gethostname() or "Remote Laptop"
    meta = build_base_metadata(agent_id, agent_name, args.label, args.scanner_name)

    duration_ms: Optional[int] = None
    status = "completed"
    error_message: Optional[str] = None

    if args.stdin:
        raw_text = sys.stdin.read()
    elif args.input_file:
        with open(args.input_file, "r", encoding="utf-8", errors="replace") as fh:
            raw_text = fh.read()
    else:
        argv = resolve_scanner_argv(args.nw_util_cmd, args.profile, {
            "quick": args.quick_args,
            "standard": args.standard_args,
            "ports": args.ports_args,
        })
        print(f"[push] Running local scanner: {' '.join(argv)}", file=sys.stderr)
        try:
            exit_code, stdout, stderr, duration_ms = run_local_scanner(
                argv, args.timeout
            )
        except FileNotFoundError:
            print(
                f"Error: Scanner binary '{argv[0]}' not found. Pass --nw-util-cmd or pipe output with --stdin.",
                file=sys.stderr,
            )
            return 127
        except subprocess.TimeoutExpired:
            print(
                f"Error: Local scanner timed out after {args.timeout}s.",
                file=sys.stderr,
            )
            return 124

        raw_text = stdout if stdout.strip() else stderr
        if exit_code != 0:
            status = "failed"
            error_message = (
                stderr.strip() or f"Scanner exited with code {exit_code}"
            )[:1000]

    parsed = parse_scanner_output(raw_text)
    payload: Dict[str, Any] = {
        **meta,
        "source": "push",
        "scannedAt": utc_now_iso(),
        "profile": args.profile,
        "status": status,
        **parsed,
    }
    if duration_ms is not None:
        payload["durationMs"] = duration_ms
    if error_message:
        payload["errorMessage"] = error_message

    http_status, resp = http_post_json(
        base_url,
        "/api/network-scans/agent/upload",
        token,
        payload,
        timeout_sec=30,
        insecure=args.insecure,
    )
    if 200 <= http_status < 300:
        print(
            f"[push] Uploaded scan successfully: scanId={resp.get('scanId')} "
            f"hosts={resp.get('summary', {}).get('hostCount', 0)}"
        )
        return 0

    print(
        f"[push] Upload failed (HTTP {http_status}): {resp.get('error', resp)}",
        file=sys.stderr,
    )
    return 1


def cmd_agent(args: argparse.Namespace) -> int:
    token = args.token or os.environ.get("RPI_STAT_AGENT_TOKEN", "").strip()
    base_url = args.url or os.environ.get("RPI_STAT_URL", "").strip()
    if not base_url:
        print("Error: --url or RPI_STAT_URL is required.", file=sys.stderr)
        return 2
    if not token:
        print("Error: --token or RPI_STAT_AGENT_TOKEN is required.", file=sys.stderr)
        return 2

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    agent_id = args.agent_id or default_agent_id()
    agent_name = args.name or socket.gethostname() or "Remote Laptop"
    profile_args = {
        "quick": args.quick_args,
        "standard": args.standard_args,
        "ports": args.ports_args,
    }

    base_binary = shlex.split(args.nw_util_cmd)[0] if args.nw_util_cmd.strip() else "nw-util"
    scanner_available = bool(
        shutil.which(base_binary) or os.path.isfile(base_binary)
    )

    print(
        f"[agent] Starting remote scan agent '{agent_name}' (id={agent_id}) -> {base_url}",
        flush=True,
    )
    print(
        f"[agent] Local scanner command: {args.nw_util_cmd} (available={scanner_available})",
        flush=True,
    )
    print("[agent] Press Ctrl+C to stop.", flush=True)

    backoff_sec = DEFAULT_POLL_SEC
    while not _STOP_REQUESTED:
        meta = build_base_metadata(agent_id, agent_name, args.label, args.scanner_name)
        poll_payload = {
            "agentId": agent_id,
            "name": agent_name,
            "hostname": meta["agentHostname"],
            "platform": meta["agentOs"],
            "networkLabel": meta["networkLabel"],
            "wifiSsid": meta.get("wifiSsid"),
            "localIp": meta.get("localIp"),
            "subnetCidr": meta.get("subnetCidr"),
            "scannerName": args.scanner_name,
            "scannerAvailable": scanner_available,
        }

        try:
            http_status, resp = http_post_json(
                base_url,
                "/api/network-scans/agent/poll",
                token,
                poll_payload,
                timeout_sec=15,
                insecure=args.insecure,
            )
        except Exception as exc:
            print(
                f"[agent] Poll connection error: {exc}. Retrying in {backoff_sec}s...",
                file=sys.stderr,
                flush=True,
            )
            _sleep_interruptible(backoff_sec)
            backoff_sec = min(MAX_BACKOFF_SEC, backoff_sec * 2)
            continue

        if http_status in (401, 403):
            print(
                f"[agent] Authentication rejected (HTTP {http_status}): {resp.get('error')}",
                file=sys.stderr,
                flush=True,
            )
            return 1

        if http_status < 200 or http_status >= 300:
            print(
                f"[agent] Poll failed (HTTP {http_status}): {resp.get('error', resp)}. Retrying in {backoff_sec}s...",
                file=sys.stderr,
                flush=True,
            )
            _sleep_interruptible(backoff_sec)
            backoff_sec = min(MAX_BACKOFF_SEC, backoff_sec * 2)
            continue

        backoff_sec = DEFAULT_POLL_SEC
        poll_interval_sec = max(
            2, int(resp.get("pollIntervalMs", DEFAULT_POLL_SEC * 1000)) // 1000
        )
        job = resp.get("job")
        if job and isinstance(job, dict):
            _execute_claimed_job(
                base_url=base_url,
                token=token,
                job=job,
                meta=meta,
                nw_util_cmd=args.nw_util_cmd,
                profile_args=profile_args,
                timeout_sec=args.timeout,
                insecure=args.insecure,
            )
            continue

        _sleep_interruptible(poll_interval_sec)

    print("[agent] Stopped cleanly.", flush=True)
    return 0


def _sleep_interruptible(seconds: int) -> None:
    deadline = time.monotonic() + seconds
    while not _STOP_REQUESTED and time.monotonic() < deadline:
        time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))


def _execute_claimed_job(
    *,
    base_url: str,
    token: str,
    job: Dict[str, Any],
    meta: Dict[str, Any],
    nw_util_cmd: str,
    profile_args: Dict[str, str],
    timeout_sec: int,
    insecure: bool,
) -> None:
    job_id = str(job.get("jobId", ""))
    profile = str(job.get("profile", "standard"))
    network_label = job.get("networkLabel") or meta["networkLabel"]
    print(
        f"[agent] Claimed job {job_id} (profile={profile}, label='{network_label}')",
        flush=True,
    )

    try:
        argv = resolve_scanner_argv(nw_util_cmd, profile, profile_args)
        exit_code, stdout, stderr, duration_ms = run_local_scanner(argv, timeout_sec)
    except FileNotFoundError:
        err = f"Scanner binary not found: '{nw_util_cmd}'"
        print(f"[agent] Job {job_id} failed: {err}", file=sys.stderr, flush=True)
        _report_job_failure(base_url, token, job_id, err, insecure)
        return
    except subprocess.TimeoutExpired:
        err = f"Local scanner timed out after {timeout_sec}s"
        print(f"[agent] Job {job_id} failed: {err}", file=sys.stderr, flush=True)
        _report_job_failure(base_url, token, job_id, err, insecure)
        return
    except Exception as exc:
        err = f"Unexpected execution error: {exc}"
        print(f"[agent] Job {job_id} failed: {err}", file=sys.stderr, flush=True)
        _report_job_failure(base_url, token, job_id, err, insecure)
        return

    raw_text = stdout if stdout.strip() else stderr
    if exit_code != 0 and not raw_text.strip():
        err = f"Scanner exited with non-zero code {exit_code}"
        _report_job_failure(base_url, token, job_id, err, insecure)
        return

    parsed = parse_scanner_output(raw_text)
    upload_payload: Dict[str, Any] = {
        **meta,
        "networkLabel": network_label,
        "source": "agent",
        "jobId": job_id,
        "profile": profile,
        "scannedAt": utc_now_iso(),
        "durationMs": duration_ms,
        "status": "completed" if exit_code == 0 else "failed",
        **parsed,
    }
    if exit_code != 0:
        upload_payload["errorMessage"] = (
            stderr.strip() or f"Scanner exited with code {exit_code}"
        )[:1000]

    try:
        http_status, resp = http_post_json(
            base_url,
            "/api/network-scans/agent/upload",
            token,
            upload_payload,
            timeout_sec=30,
            insecure=insecure,
        )
        if 200 <= http_status < 300:
            print(
                f"[agent] Job {job_id} completed -> scanId={resp.get('scanId')}",
                flush=True,
            )
        else:
            print(
                f"[agent] Upload for job {job_id} failed (HTTP {http_status}): {resp}",
                file=sys.stderr,
                flush=True,
            )
    except Exception as exc:
        print(
            f"[agent] Failed to upload results for job {job_id}: {exc}",
            file=sys.stderr,
            flush=True,
        )


def _report_job_failure(
    base_url: str, token: str, job_id: str, error_message: str, insecure: bool
) -> None:
    try:
        http_post_json(
            base_url,
            f"/api/network-scans/agent/jobs/{urllib.parse.quote(job_id, safe='')}/fail",
            token,
            {"error": error_message},
            timeout_sec=15,
            insecure=insecure,
        )
    except Exception as exc:
        print(
            f"[agent] Could not report failure for job {job_id}: {exc}",
            file=sys.stderr,
            flush=True,
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Remote LAN scanner agent and CLI uploader for rpi_stat."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common_args(p: argparse.ArgumentParser) -> None:
        p.add_argument(
            "--url",
            default=os.environ.get("RPI_STAT_URL", ""),
            help="Base URL of your rpi_stat server (or set RPI_STAT_URL)",
        )
        p.add_argument(
            "--token",
            default="",
            help="Remote scan Bearer token (or set RPI_STAT_AGENT_TOKEN)",
        )
        p.add_argument(
            "--name",
            default=os.environ.get("RPI_STAT_AGENT_NAME", ""),
            help="Friendly name for this laptop/agent (defaults to hostname)",
        )
        p.add_argument(
            "--agent-id",
            default=os.environ.get("RPI_STAT_AGENT_ID", ""),
            help="Stable agent identifier (auto-generated from hostname if omitted)",
        )
        p.add_argument(
            "--label",
            default="",
            help="Network label (e.g. \"Friend's Home Wi-Fi\"; defaults to Wi-Fi SSID)",
        )
        p.add_argument(
            "--nw-util-cmd",
            default=os.environ.get("NW_UTIL_CMD", "nw-util"),
            help="Local nw-util command or path (default: nw-util or NW_UTIL_CMD)",
        )
        p.add_argument(
            "--scanner-name",
            default="nw-util",
            help="Scanner label recorded in report metadata (default: nw-util)",
        )
        p.add_argument(
            "--quick-args",
            default=os.environ.get("NW_UTIL_QUICK_ARGS", ""),
            help="Optional extra CLI args for the 'quick' profile",
        )
        p.add_argument(
            "--standard-args",
            default=os.environ.get("NW_UTIL_STANDARD_ARGS", ""),
            help="Optional extra CLI args for the 'standard' profile",
        )
        p.add_argument(
            "--ports-args",
            default=os.environ.get("NW_UTIL_PORTS_ARGS", ""),
            help="Optional extra CLI args for the 'ports' profile",
        )
        p.add_argument(
            "--timeout",
            type=int,
            default=DEFAULT_TIMEOUT_SEC,
            help=f"Local scanner execution timeout in seconds (default: {DEFAULT_TIMEOUT_SEC})",
        )
        p.add_argument(
            "--insecure",
            action="store_true",
            help="Skip TLS certificate verification (only for local self-signed HTTPS)",
        )

    push_p = sub.add_parser(
        "push",
        help="Run nw-util once (or read stdin/file) and upload scan results to rpi_stat",
    )
    add_common_args(push_p)
    push_p.add_argument(
        "--profile",
        choices=("quick", "standard", "ports"),
        default="standard",
        help="Scan profile tag / preset (default: standard)",
    )
    source_group = push_p.add_mutually_exclusive_group()
    source_group.add_argument(
        "--stdin",
        action="store_true",
        help="Read scanner output from stdin instead of invoking nw-util",
    )
    source_group.add_argument(
        "--input-file",
        default="",
        help="Read scanner output from a local file instead of invoking nw-util",
    )
    push_p.set_defaults(func=cmd_push)

    agent_p = sub.add_parser(
        "agent",
        help="Run polling agent so scans can be triggered remotely from rpi_stat UI",
    )
    add_common_args(agent_p)
    agent_p.set_defaults(func=cmd_agent)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
