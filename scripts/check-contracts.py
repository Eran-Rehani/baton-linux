#!/usr/bin/env python3
"""Contract checks catching UI/Android <-> Rust RPC and cookie-auth drift."""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def extract_rust_array(path: Path, name: str) -> set[str]:
    text = path.read_text(encoding="utf-8")
    m = re.search(rf"pub const {re.escape(name)}: &\[&str\] = &\[(.*?)\];", text, re.S)
    if not m:
        raise RuntimeError(f"Could not find {name} in {path}")
    return set(re.findall(r'"([^"]+)"', m.group(1)))


def check_static_rpcs() -> list[str]:
    api_methods = extract_rust_array(ROOT / "crates/baton-core-rs/src/api.rs", "API_METHODS")
    phone_methods = extract_rust_array(ROOT / "crates/baton-core-rs/src/remote.rs", "ALLOWED_METHODS")
    errors: list[str] = []

    ui_rpc_re = re.compile(r'\brpc(?:<[^>]*>)?\(\s*"([A-Za-z][A-Za-z0-9]*)"')
    ui_calls: dict[str, set[str]] = {}
    for p in sorted((ROOT / "ui").rglob("*.ts*")):
        txt = p.read_text(encoding="utf-8")
        for m in ui_rpc_re.finditer(txt):
            method = m.group(1)
            ui_calls.setdefault(method, set()).add(str(p.relative_to(ROOT)))

    for method, files in sorted(ui_calls.items()):
        if method not in api_methods:
            errors.append(f"UI calls unknown RPC '{method}' (not in API_METHODS): {', '.join(sorted(files))}")

    kt_rpc_re = re.compile(r'\bsendRpc\(\s*"([A-Za-z][A-Za-z0-9]*)"')
    kt_calls: dict[str, set[str]] = {}
    for p in sorted((ROOT / "android/app/src/main/java").rglob("*.kt")):
        txt = p.read_text(encoding="utf-8")
        for m in kt_rpc_re.finditer(txt):
            method = m.group(1)
            kt_calls.setdefault(method, set()).add(str(p.relative_to(ROOT)))

    for method, files in sorted(kt_calls.items()):
        if method not in api_methods:
            errors.append(f"Android calls unknown RPC '{method}' (not in API_METHODS): {', '.join(sorted(files))}")
        if method not in phone_methods:
            errors.append(
                f"Android calls RPC '{method}' not in phone ALLOWED_METHODS: {', '.join(sorted(files))}"
            )

    print(f"static check: {len(ui_calls)} UI RPCs, {len(kt_calls)} Android RPCs, {len(api_methods)} API_METHODS")
    return errors


def ws_connect(host: str, port: int, cookie: str) -> socket.socket:
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    sock = socket.create_connection((host, port), timeout=5)
    req = (
        f"GET /ws HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Origin: http://{host}:{port}\r\n"
        f"Cookie: {cookie}\r\n"
        f"Upgrade: websocket\r\n"
        f"Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        f"Sec-WebSocket-Version: 13\r\n\r\n"
    )
    sock.sendall(req.encode("ascii"))
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("WebSocket handshake closed early")
        buf += chunk
    header = buf.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
    if "101" not in header:
        raise RuntimeError(f"WebSocket handshake failed: {header}")
    return sock


def ws_send_text(sock: socket.socket, text: str) -> None:
    payload = text.encode("utf-8")
    mask = os.urandom(4)
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x81, 0x80 | n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x81, 0x80 | 126, n)
    else:
        head = struct.pack("!BBQ", 0x81, 0x80 | 127, n)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    sock.sendall(head + mask + masked)


def ws_recv_exact(sock: socket.socket, n: int) -> bytes:
    out = bytearray()
    while len(out) < n:
        chunk = sock.recv(n - len(out))
        if not chunk:
            raise RuntimeError("WebSocket EOF")
        out.extend(chunk)
    return bytes(out)


def ws_recv_json(sock: socket.socket, target_id: str) -> dict:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        b0, b1 = ws_recv_exact(sock, 2)
        opcode = b0 & 0x0F
        masked = (b1 & 0x80) != 0
        length = b1 & 0x7F
        if length == 126:
            length = struct.unpack("!H", ws_recv_exact(sock, 2))[0]
        elif length == 127:
            length = struct.unpack("!Q", ws_recv_exact(sock, 8))[0]
        mask = ws_recv_exact(sock, 4) if masked else None
        data = ws_recv_exact(sock, length)
        if mask is not None:
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        if opcode == 0x8:
            raise RuntimeError("WebSocket closed by server")
        if opcode != 0x1:
            continue
        msg = json.loads(data.decode("utf-8"))
        if str(msg.get("id")) == target_id:
            return msg
    raise RuntimeError(f"Timed out waiting for WS reply id={target_id}")


def run_smoke(binary: Path) -> list[str]:
    errors: list[str] = []
    if not binary.is_file():
        return [f"Binary not found: {binary}"]
    with tempfile.TemporaryDirectory(prefix="baton-smoke-") as tmp:
        env = os.environ.copy()
        env["BATON_DATA"] = tmp
        env["BATON_NO_INDEX"] = "1"
        env["BATON_NO_SCHED"] = "1"
        env["BATON_UI"] = str(ROOT / "dist/ui")
        proc = subprocess.Popen(
            [str(binary)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        try:
            assert proc.stdout is not None
            line = proc.stdout.readline().strip()
            if not line.startswith("ready "):
                return [f"Expected 'ready <port>', got {line!r}"]
            port = int(line.split()[1])
            core = json.loads((Path(tmp) / "core.json").read_text(encoding="utf-8"))
            token = core["token"]
            base = f"http://127.0.0.1:{port}"

            # 1. Unauthorized root must be 401
            try:
                urllib.request.urlopen(f"{base}/", timeout=3)
                errors.append("Unauthorized GET / did not return 401")
            except urllib.error.HTTPError as e:
                if e.code != 401:
                    errors.append(f"Unauthorized GET / returned {e.code}, expected 401")

            # 2. Authorized index must return 200 and Set-Cookie
            r = urllib.request.urlopen(f"{base}/?t={token}", timeout=3)
            set_cookie = r.headers.get("Set-Cookie", "")
            cookie_kv = set_cookie.split(";", 1)[0].strip()
            if not cookie_kv.startswith("baton="):
                errors.append(f"Unexpected Set-Cookie header: {set_cookie!r}")

            # 3. Reuse exact Set-Cookie to fetch assets (catches hex-vs-base32 bug)
            for asset in ("/app.js", "/app.css"):
                req = urllib.request.Request(f"{base}{asset}", headers={"Cookie": cookie_kv})
                try:
                    ar = urllib.request.urlopen(req, timeout=3)
                    if ar.status != 200:
                        errors.append(f"{asset} with cookie returned {ar.status}")
                except urllib.error.HTTPError as e:
                    errors.append(f"{asset} with cookie returned HTTP {e.code}")

            # 4. WebSocket boot + phones contract checks
            sock = ws_connect("127.0.0.1", port, cookie_kv)
            try:
                ws_send_text(sock, json.dumps({"id": "1", "m": "boot", "p": {}}))
                boot = ws_recv_json(sock, "1")
                if boot.get("e"):
                    errors.append(f"boot RPC error: {boot['e']}")
                else:
                    accounts = boot.get("r", {}).get("accounts", [])
                    if not isinstance(accounts, list):
                        errors.append("boot.accounts is not a list")
                    for acc in accounts:
                        if not isinstance(acc.get("installed"), bool):
                            errors.append(f"boot account {acc.get('id')} missing boolean 'installed'")

                ws_send_text(sock, json.dumps({"id": "2", "m": "phones", "p": {}}))
                phones = ws_recv_json(sock, "2")
                if phones.get("e"):
                    errors.append(f"phones RPC error: {phones['e']}")
                else:
                    pr = phones.get("r", {})
                    for key in ("tailscale", "devices", "activity"):
                        if key not in pr:
                            errors.append(f"phones RPC missing key '{key}'")
            finally:
                sock.close()
            print(f"smoke check: port={port}, cookie=ok, assets=ok, boot=ok, phones=ok")
        finally:
            proc.send_signal(signal.SIGINT)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        if (Path(tmp) / "core.json").exists():
            errors.append("core.json was not removed on SIGINT")
    return errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--smoke", action="store_true", help="Run live cookie/boot/phones smoke test")
    ap.add_argument(
        "--bin",
        type=Path,
        default=ROOT / "crates/target/release/baton-core-rs",
        help="Path to baton-core-rs binary for --smoke",
    )
    args = ap.parse_args()

    errors = check_static_rpcs()
    if args.smoke:
        errors.extend(run_smoke(args.bin))
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
