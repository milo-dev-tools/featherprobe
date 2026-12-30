#!/usr/bin/env python3
"""Minimal stdlib-only WebSocket test server + protocol test for FeatherProbe Agent.

Spawns the agent with env-only config (FEATHERPROBE_* and ID
aliases with an http:// origin), then
verifies: handshake headers, hello, metrics sanity and cadence, ping/pong, multi-session
PTY terminals (frame routing isolation, per-agent limit, replay on attach,
shell-exit term_closed, sessions surviving reconnect), and RSS.
Prints agent VmRSS while running. Exit code 0 = all pass.
"""
import base64
import hashlib
import json
import os
import socket
import struct
import select
import subprocess
import sys
import re
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "featherprobe-agent")
PORT = 18787
TOKEN = "test-token-123"
SERVER_ID = "srv-test-1"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

failures = []


def clean_env():
    return {k: v for k, v in os.environ.items()
            if not k.startswith("FEATHERPROBE_")}


def check(name, cond, detail=""):
    print(f"[{'PASS' if cond else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""))
    if not cond:
        failures.append(name)


class WSConn:
    def __init__(self, sock):
        self.sock = sock
        self.buf = b""
        self.ping_count = 0
        self.respond_ping = True

    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("socket closed by agent")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def handshake(self):
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("closed during handshake")
            data += chunk
        head, self.buf = data.split(b"\r\n\r\n", 1)
        lines = head.decode("latin1").split("\r\n")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        accept = base64.b64encode(
            hashlib.sha1((headers["sec-websocket-key"] + GUID).encode()).digest()
        ).decode()
        self.sock.sendall(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode()
        )
        return lines[0], headers

    def recv_frame(self):
        """Return (opcode, payload bytes). Handles fragmentation minimally."""
        payload = b""
        opcode = None
        while True:
            b0, b1 = self._read_exact(2)
            fin, op = b0 & 0x80, b0 & 0x0F
            masked, length = b1 & 0x80, b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            data = self._read_exact(length) if length else b""
            if mask:
                data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
            if op == 0x9:  # protocol ping -> pong (unless simulating death)
                self.ping_count += 1
                if self.respond_ping:
                    self.send_frame(0xA, data)
                continue
            if op == 0xA:
                continue
            if opcode is None:
                opcode = op
            payload += data
            if fin:
                return opcode, payload

    def send_frame(self, opcode, payload):
        if isinstance(payload, str):
            payload = payload.encode()
        header = bytes([0x80 | opcode])
        if len(payload) < 126:
            header += bytes([len(payload)])
        elif len(payload) < 65536:
            header += bytes([126]) + struct.pack(">H", len(payload))
        else:
            header += bytes([127]) + struct.pack(">Q", len(payload))
        self.sock.sendall(header + payload)

    def send_text(self, obj):
        self.send_frame(0x1, json.dumps(obj) if not isinstance(obj, str) else obj)

    def send_binary(self, data):
        self.send_frame(0x2, data)


def wait_for(ws, predicate, timeout=15, collect=None):
    """Read frames until predicate(opcode, payload, parsed_json_or_None) is true."""
    deadline = time.time() + timeout
    ws.sock.settimeout(max(1, timeout))
    while time.time() < deadline:
        opcode, payload = ws.recv_frame()
        parsed = None
        if opcode == 0x1:
            try:
                parsed = json.loads(payload.decode())
            except Exception:
                pass
        if collect is not None:
            collect.append((opcode, payload, parsed))
        if parsed and parsed.get("type") == "ping":
            # Agent RTT probe: reply pong so it can measure latency_ms.
            ws.send_text({"type": "pong", "ts": parsed.get("ts")})
        if predicate(opcode, payload, parsed):
            return opcode, payload, parsed
    raise TimeoutError("wait_for timed out")



def frame(sid, payload, flags=0):
    if isinstance(payload, str):
        payload = payload.encode()
    sid_b = sid.encode()
    return bytes([1, flags, len(sid_b)]) + sid_b + payload


def parse_frame(data):
    assert data[0] == 1, f"bad frame version {data[0]}"
    sid_len = data[2]
    return data[1], data[3:3 + sid_len].decode(), data[3 + sid_len:]


def term_out(collect, sid):
    out = b""
    for opcode, payload, _ in collect:
        if opcode == 0x2:
            _flags, fsid, data = parse_frame(payload)
            if fsid == sid:
                out += data
    return out


def _relay(a, b):
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 30)
            if not r:
                break
            for src in r:
                data = src.recv(65536)
                if not data:
                    return
                (b if src is a else a).sendall(data)
    except OSError:
        pass
    finally:
        for s_ in (a, b):
            try:
                s_.close()
            except OSError:
                pass


def dead_phase():
    """Half-open connection: server accepts then goes silent (no pong, no
    text reply). Agent must notice via its no-inbound watchdog and
    reconnect on its own instead of waiting for TCP timeouts."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", PORT))
    srv.listen(2)
    srv.settimeout(20)
    env = clean_env()
    env["FEATHERPROBE_SERVER"] = f"http://127.0.0.1:{PORT}/"
    env["FEATHERPROBE_ID"] = SERVER_ID
    env["FEATHERPROBE_TOKEN"] = TOKEN
    env["FEATHERPROBE_INTERVAL"] = "1"
    env["FEATHERPROBE_WS_PING_SECS"] = "1"
    env["FEATHERPROBE_DEAD_AFTER_SECS"] = "3"
    for k in list(env):
        if "PROXY" in k.upper():
            env.pop(k)
    proc = subprocess.Popen([os.path.abspath(AGENT)], env=env, cwd="/tmp",
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        conn, _ = srv.accept()
        ws = WSConn(conn)
        ws.handshake()
        ws.send_text({"type": "metric_demand", "mode": "idle", "threshold": 99})
        ws.respond_ping = False  # go silent: swallow pings, never reply
        started = time.time()
        conn.settimeout(2)
        try:
            while time.time() - started < 12:
                try:
                    ws.recv_frame()  # drain metrics/pings, reply to nothing
                except (socket.timeout, TimeoutError, ConnectionError, OSError):
                    pass  # agent may close its side once the watchdog fires
                # second connection = watchdog fired and agent reconnected
                srv.settimeout(0.2)
                try:
                    conn2, _ = srv.accept()
                except (socket.timeout, TimeoutError):
                    continue
                elapsed = time.time() - started
                ws2 = WSConn(conn2)
                ws2.handshake()
                _, _, hello = wait_for(ws2, lambda o, p, j: j and j.get("type") == "hello",
                                       timeout=10)
                check("dead connection detected, agent reconnected by itself",
                      bool(hello), f"after {elapsed:.1f}s (dead_after=3s + backoff)")
                conn2.close()
                break
            else:
                check("dead connection detected, agent reconnected by itself", False,
                      "no reconnect within 12s")
        finally:
            conn.close()
    finally:
        proc.terminate()
        try:
            log, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill(); log, _ = proc.communicate()
        check("watchdog log explains reconnect", "no inbound traffic" in log,
              log.strip().splitlines()[-3:] if log.strip() else "")
        srv.close()


def proxy_phase():
    """Agent must reach the WS server through an authenticated HTTP CONNECT
    proxy when HTTP_PROXY is set and NO_PROXY does not cover the target."""
    proxy_port = PORT + 1
    seen = {}

    def proxy_server():
        ps = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        ps.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        ps.bind(("127.0.0.1", proxy_port))
        ps.listen(1)
        ps.settimeout(20)
        try:
            conn, _ = ps.accept()
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                data += chunk
            head = data.split(b"\r\n\r\n", 1)[0].decode("latin1")
            seen["request_line"] = head.split("\r\n")[0]
            seen["auth"] = next(
                (ln.split(":", 1)[1].strip() for ln in head.split("\r\n")[1:]
                 if ln.lower().startswith("proxy-authorization:")), None)
            upstream = socket.create_connection(("127.0.0.1", PORT), timeout=10)
            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            _relay(conn, upstream)
        except Exception as e:  # noqa: BLE001 - recorded for the check below
            seen["error"] = repr(e)
        finally:
            ps.close()

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", PORT))
    srv.listen(1)
    srv.settimeout(20)
    threading.Thread(target=proxy_server, daemon=True).start()

    # Existing node with only legacy names, including the SERVER_ID alias.
    env = clean_env()
    for k in list(env):
        if k.lower().endswith("_proxy"):
            del env[k]
    env["HTTP_PROXY"] = f"http://puser:ppass@127.0.0.1:{proxy_port}"
    env["FEATHERPROBE_SERVER"] = f"http://127.0.0.1:{PORT}/"
    env["FEATHERPROBE_SERVER_ID"] = SERVER_ID
    env["FEATHERPROBE_TOKEN"] = TOKEN
    env["FEATHERPROBE_INTERVAL"] = "1"
    proc = subprocess.Popen(
        [os.path.abspath(AGENT)], env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        conn, _ = srv.accept()
        ws = WSConn(conn)
        ws.handshake()
        _, _, hello = wait_for(ws, lambda o, p, j: j and j.get("type") == "hello",
                               timeout=15)
        check("agent connects through HTTP CONNECT proxy",
              bool(hello.get("hostname")), repr(seen))
        check("proxy saw CONNECT to target authority",
              seen.get("request_line") == f"CONNECT 127.0.0.1:{PORT} HTTP/1.1",
              repr(seen.get("request_line")))
        expect = "Basic " + base64.b64encode(b"puser:ppass").decode()
        check("proxy saw Proxy-Authorization basic auth",
              seen.get("auth") == expect)
        conn.close()
    finally:
        proc.terminate()
        try:
            agent_log, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            agent_log, _ = proc.communicate()
        print("--- proxy-phase agent log ---")
        print(agent_log.strip())
        check("proxy credentials not in agent log", "ppass" not in agent_log)
        check("token not in proxy-phase agent log", TOKEN not in agent_log)
        srv.close()


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", PORT))
    srv.listen(2)
    srv.settimeout(20)

    env = clean_env()
    # Accept SERVER_ID when no explicit ID is set.
    env["FEATHERPROBE_SERVER"] = f"http://127.0.0.1:{PORT}/"
    env["FEATHERPROBE_SERVER_ID"] = SERVER_ID
    env["FEATHERPROBE_TOKEN"] = TOKEN
    env["FEATHERPROBE_INTERVAL"] = "1"
    env["FEATHERPROBE_WS_PING_SECS"] = "1"  # exercise protocol keepalive fast
    env["FEATHERPROBE_DEAD_AFTER_SECS"] = "8"
    # Deterministic shell/prompt: Bash under its real name, empty HOME so
    # no user .bashrc overrides the agent-provided default PS1.
    test_home = tempfile.mkdtemp(prefix="featherprobe-test-home-")
    env["SHELL"] = "/bin/bash"
    env["HOME"] = test_home
    env.pop("PS1", None)
    env.pop("PROMPT_COMMAND", None)
    proc = subprocess.Popen(
        [os.path.abspath(AGENT)],
        env=env,
        cwd="/tmp",
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    print(f"agent pid={proc.pid} binary={os.path.abspath(AGENT)}")
    try:
        conn, _ = srv.accept()
        ws = WSConn(conn)
        req_line, headers = ws.handshake()
        print(f"handshake: {req_line}")
        check("path is /ws/agent", req_line.startswith("GET /ws/agent "), req_line)
        check("Authorization header", headers.get("authorization") == f"Bearer {TOKEN}")
        check("X-Server-Id header", headers.get("x-server-id") == SERVER_ID)

        _, _, hello = wait_for(ws, lambda o, p, j: j and j.get("type") == "hello")
        print(f"hello: {json.dumps(hello)}")
        check("hello advertises local interval", hello.get("report_interval_secs") == 1)
        check("hello advertises interval and plugin support",
              {"report_interval_v1", "plugins_v1", "plugin_generic_v1", "adaptive_metrics_v1"}.issubset(hello.get("capabilities", [])))
        for field in ["hostname", "os", "kernel", "cpu_model", "cpu_cores", "arch", "agent_version"]:
            check(f"hello.{field} present", field in hello and hello[field] not in ("", None),
                  repr(hello.get(field)))

        metrics = []
        wait_for(
            ws,
            lambda o, p, j: j and j.get("type") == "metrics" and len(
                [m for m in metrics if m[2] and m[2].get("type") == "metrics"]) >= 3,
            timeout=15,
            collect=metrics,
        )
        ms = [m[2] for m in metrics if m[2] and m[2].get("type") == "metrics"]
        print(f"metrics[0]: {json.dumps(ms[0])}")
        check("received >=3 metrics", len(ms) >= 3, f"count={len(ms)}")
        m = ms[-1]
        for field in ["ts", "cpu_pct", "mem_used", "mem_total", "swap_used", "swap_total",
                      "disk_used", "disk_total", "net_rx_bps", "net_tx_bps", "net_rx_total",
                      "net_tx_total", "load1", "load5", "load15", "uptime_sec", "tcp_conn",
                      "process_count"]:
            check(f"metrics.{field} present", field in m, repr(m.get(field)))
        check("mem_total > 0", m["mem_total"] > 0, str(m["mem_total"]))
        interfaces = m.get("net_interfaces")
        check("metrics.net_interfaces has bounded counter tuples",
              isinstance(interfaces, list) and len(interfaces) <= 32 and all(
                  isinstance(row, list) and len(row) == 3
                  and isinstance(row[0], str) and row[0] not in ("lo", ".", "..")
                  and re.fullmatch(r"[A-Za-z0-9_.-]{1,15}", row[0])
                  and all(type(n) is int and n >= 0 for n in row[1:])
                  for row in interfaces))
        if isinstance(interfaces, list):
            if not m.get("net_interfaces_truncated"):
                check("per-interface counters reconcile with totals",
                      sum(row[1] for row in interfaces) == m["net_rx_total"] and
                      sum(row[2] for row in interfaces) == m["net_tx_total"])
            if "net_default_interface" in m:
                check("IPv4 default hint is selectable",
                      any(row[0] == m["net_default_interface"] for row in interfaces))
        for field in ["cpu_pct", "iowait_pct", "steal_pct"]:
            check(f"metrics.{field} is a percentage",
                  type(m.get(field)) in (int, float) and 0 <= m[field] <= 100, repr(m.get(field)))
        for path, field in [("cpu", "cpu_psi"), ("io", "io_psi"), ("memory", "mem_psi")]:
            try:
                with open("/proc/pressure/" + path) as f:
                    available = f.readline().startswith("some avg10=")
            except OSError:
                available = False
            check(f"metrics.{field} follows kernel availability",
                  (type(m.get(field)) in (int, float) and 0 <= m[field] <= 100)
                  if available else field not in m, repr(m.get(field)))
        check("disk_total > 0", m["disk_total"] > 0, str(m["disk_total"]))
        check("process_count > 0", m["process_count"] > 0, str(m["process_count"]))
        check("agent sent RTT ping", any(x[2] and x[2].get("type") == "ping" for x in metrics))
        # protocol pings are handled inside recv_frame; read until one lands
        wait_for(ws, lambda o, p, j: ws.ping_count >= 1, timeout=10)
        check("agent sent websocket protocol ping frames", ws.ping_count >= 1,
              f"ping_count={ws.ping_count}")
        check("metrics.latency_ms measured via ping/pong",
              isinstance(m.get("latency_ms"), (int, float)) and 0 < m["latency_ms"] < 60000,
              repr(m.get("latency_ms")))

        # RSS while running
        rss_kb = None
        with open(f"/proc/{proc.pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    rss_kb = int(line.split()[1])
        print(f"agent VmRSS: {rss_kb} kB ({rss_kb/1024:.2f} MB)")
        check("RSS < 8 MB", rss_kb is not None and rss_kb < 8 * 1024, f"{rss_kb} kB")

        # ping/pong
        ws.send_text({"type": "ping"})
        wait_for(ws, lambda o, p, j: j and j.get("type") == "pong", timeout=10)
        check("ping -> pong", True)

        # Change the cadence on the live connection, then restore the local
        # 1s value. Protocol pings must continue throughout the 5s interval.
        wait_for(ws, lambda o, p, j: j and j.get("type") == "metrics")
        last_sample = time.monotonic()
        for seconds, expected in [(5, 5), (2, 2), (None, 1)]:
            pings = ws.ping_count
            ws.send_text({"type": "set_report_interval", "seconds": seconds})
            _, _, ack = wait_for(ws, lambda o, p, j: j and j.get("type") == "report_interval",
                                 timeout=1)
            check(f"interval {seconds} acknowledged", ack.get("seconds") == expected, repr(ack))
            wait_for(ws, lambda o, p, j: j and j.get("type") == "metrics", timeout=expected + 2)
            now = time.monotonic()
            elapsed = now - last_sample
            check(f"metrics interval {expected}s", expected - 0.2 <= elapsed < expected + 1,
                  f"{elapsed:.2f}s")
            if expected == 5:
                check("keepalive independent of metrics interval", ws.ping_count - pings >= 3)
            last_sample = now

        # Observe actual frame timing after negotiating adaptive reporting.
        # Leave the socket idle for the PTY test so it also exercises the
        # active session override with no visible browser.
        def demand(mode):
            ws.send_text({"type": "metric_demand", "mode": mode, "threshold": 99})

        def next_metric(timeout):
            wait_for(ws, lambda o, p, j: j and j.get("type") == "metrics", timeout=timeout)
            return time.monotonic()

        ws.send_text({"type": "set_report_interval", "seconds": 5})
        wait_for(ws, lambda o, p, j: j and j.get("type") == "report_interval", timeout=2)
        demand("overview")
        now = next_metric(7)
        check("overview reports at 5s", 4.8 <= now - last_sample < 6)
        demand("detail")
        last_sample = next_metric(4)
        check("detail reports at 2s", 1.8 <= last_sample - now < 3)
        demand("idle")
        next_metric(6)  # acknowledge demand with the next sample
        first = next_metric(33)  # history stays anchored to the initial frame
        pings = ws.ping_count
        elapsed = next_metric(33) - first
        check("idle reports every 30s and keeps transport alive",
              ws.ping_count - pings >= 20 and 29 <= elapsed < 31, f"{elapsed:.2f}s")
        ws.send_text({"type": "set_report_interval", "seconds": None})
        wait_for(ws, lambda o, p, j: j and j.get("type") == "report_interval", timeout=2)

        # ---- multi-session terminals: two shells, routed by session_id ----
        s1, s2 = "term-test-0001", "term-test-0002"
        ws.send_text({"type": "term_open", "session_id": s1, "cols": 120, "rows": 32})
        ws.send_text({"type": "term_open", "session_id": s2, "cols": 80, "rows": 24})
        time.sleep(0.6)
        ws.send_binary(frame(s1, "echo marker-one-$((40+1))\n"))
        ws.send_binary(frame(s2, "echo marker-two-$((40+2))\n"))
        out = []
        wait_for(ws, lambda o, p, j: b"marker-one-41" in term_out(out, s1)
                 and b"marker-two-42" in term_out(out, s2),
                 timeout=10, collect=out)
        check("two terminals execute independently (routed by session_id)", True)
        next_metric(3)
        check("active PTY keeps metrics live with no viewers", True)
        check("session outputs are isolated",
              b"marker-two" not in term_out(out, s1) and b"marker-one" not in term_out(out, s2))

        # Prompt shows user@host and live directory, with color + dots;
        # service credentials must not leak into the shell environment.
        ansi = re.compile(rb"\x1b\[[0-9;]*m")
        plain1 = ansi.sub(b"", term_out(out, s1)).decode(errors="replace")
        check("color prompt has green/blue dots and directory",
              "🟢" in plain1 and "🔵  /tmp" in plain1 and "@" in plain1,
              repr(plain1[-240:]))
        check("color prompt emits ANSI colors",
              b"\x1b[32m" in term_out(out, s1) and b"\x1b[34m" in term_out(out, s1))
        ws.send_binary(frame(
            s1,
            "mkdir -p '/tmp/np space test' && cd '/tmp/np space test' && "
            "printf 'TOKENS=<%s%s> PWD=<%s>\\n' \"$FEATHERPROBE_TOKEN\" \"$FEATHERPROBE_SERVER_ID\" \"$PWD\"\n"))
        outp = []
        wait_for(ws, lambda o, p, j: b"TOKENS=<> PWD=</tmp/np space test>" in term_out(outp, s1)
                 and "🔵  /tmp/np space test".encode() in ansi.sub(b"", term_out(outp, s1)),
                 timeout=10, collect=outp)
        check("prompt follows cd into directory with spaces", True)
        check("both token names excluded from shell env",
              all(value not in term_out(outp, s1) for value in (TOKEN.encode(), b"ignored-token")))
        ws.send_binary(frame(s1, "cd - >/dev/null && printf 'BACK=<%s>\\n' \"$PWD\"\n"))
        outb = []
        wait_for(ws, lambda o, p, j: b"BACK=</tmp>" in term_out(outb, s1)
                 and "🔵  /tmp".encode() in ansi.sub(b"", term_out(outb, s1)),
                 timeout=10, collect=outb)
        check("prompt follows cd - back to previous directory", True)
        ws.send_binary(frame(s2, "printf 'S2PWD=<%s>\\n' \"$PWD\"\n"))
        outs2 = []
        wait_for(ws, lambda o, p, j: b"S2PWD=</tmp>" in term_out(outs2, s2),
                 timeout=10, collect=outs2)
        check("terminal working directories are independent", True)

        # resize applies per session
        ws.send_text({"type": "term_resize", "session_id": s1, "cols": 100, "rows": 30})
        ws.send_binary(frame(s1, "stty size\n"))
        out3 = []
        wait_for(ws, lambda o, p, j: b"30 100" in term_out(out3, s1),
                 timeout=10, collect=out3)
        check("term_resize applied per session (stty size = 30 100)", True)

        # third terminal + RSS with 3 shells open
        s3 = "term-test-0003"
        ws.send_text({"type": "term_open", "session_id": s3, "cols": 80, "rows": 24})
        time.sleep(0.6)
        with open(f"/proc/{proc.pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    rss3 = int(line.split()[1])
        print(f"agent VmRSS with 3 terminals open: {rss3} kB ({rss3/1024:.2f} MB)")
        check("RSS with 3 terminals < 8 MB", rss3 < 8 * 1024, f"{rss3} kB")
        ws.send_text({"type": "term_close", "session_id": s3})
        time.sleep(0.4)
        check("agent alive after closing one of several terminals", proc.poll() is None)

        # per-agent limit: 4 max (s1, s2 + two more), 5th rejected
        s4, s5, s6 = "term-test-0004", "term-test-0005", "term-test-0006"
        ws.send_text({"type": "term_open", "session_id": s4, "cols": 80, "rows": 24})
        ws.send_text({"type": "term_open", "session_id": s5, "cols": 80, "rows": 24})
        time.sleep(0.6)
        ws.send_text({"type": "term_open", "session_id": s6, "cols": 80, "rows": 24})
        _, _, terr = wait_for(
            ws, lambda o, p, j: j and j.get("type") == "term_error"
            and j.get("session_id") == s6, timeout=10)
        check("5th terminal rejected at limit (max 4)", "limit" in terr.get("message", ""),
              terr.get("message", ""))
        ws.send_text({"type": "term_close", "session_id": s4})
        ws.send_text({"type": "term_close", "session_id": s5})
        time.sleep(0.4)

        # replay: attach returns buffered output with replay flag + attach_id
        ws.send_text({"type": "term_attach", "session_id": s1,
                      "attach_id": "att-test-1", "cols": 100, "rows": 30})
        replay = []
        wait_for(ws, lambda o, p, j: j and j.get("type") == "term_attached"
                 and j.get("session_id") == s1, timeout=10, collect=replay)
        replay_frames = [parse_frame(p) for o, p, _ in replay if o == 0x2]
        replay_ok = any(
            flags & 1 and fsid == s1
            and data[1:1 + data[0]] == b"att-test-1"
            and b"marker-one-41" in data[1 + data[0]:]
            for flags, fsid, data in replay_frames)
        check("term_attach replays buffered output (replay flag + attach_id)", replay_ok)

        # shell exit in s2 -> term_closed for s2 only; s1 keeps working
        ws.send_binary(frame(s2, "exit\n"))
        _, _, closed = wait_for(
            ws, lambda o, p, j: j and j.get("type") == "term_closed", timeout=10)
        print(f"term_closed: {json.dumps(closed)}")
        check("shell exit -> term_closed session_id+reason=exit",
              closed.get("session_id") == s2 and closed.get("reason") == "exit")
        ws.send_binary(frame(s1, "echo still-alive-$((6*7))\n"))
        out4 = []
        wait_for(ws, lambda o, p, j: b"still-alive-42" in term_out(out4, s1),
                 timeout=10, collect=out4)
        check("other terminal unaffected by shell exit", True)

        # reconnect: drop connection; agent returns, hello lists surviving
        # session s1, and attach replays its output
        ws.send_text({"type": "set_report_interval", "seconds": 5})
        wait_for(ws, lambda o, p, j: j and j.get("type") == "report_interval"
                 and j.get("seconds") == 5, timeout=2)
        conn.close()
        conn2, _ = srv.accept()
        ws2 = WSConn(conn2)
        ws2.handshake()
        _, _, hello2 = wait_for(ws2, lambda o, p, j: j and j.get("type") == "hello", timeout=15)
        check("reconnect + hello again", hello2.get("hostname") == hello.get("hostname"))
        check("reconnect restores local interval", hello2.get("report_interval_secs") == 1)
        check("hello lists surviving terminal session",
              s1 in (hello2.get("term_sessions") or []), repr(hello2.get("term_sessions")))
        ws2.send_text({"type": "term_attach", "session_id": s1,
                       "attach_id": "att-test-2", "cols": 100, "rows": 30})
        replay2 = []
        wait_for(ws2, lambda o, p, j: j and j.get("type") == "term_attached"
                 and j.get("session_id") == s1, timeout=10, collect=replay2)
        replay2_ok = any(
            (lambda f: f[0] & 1 and f[1] == s1 and b"still-alive-42" in f[2])(parse_frame(p))
            for o, p, _ in replay2 if o == 0x2)
        check("replay after agent reconnect contains prior output", replay2_ok)
        ws2.send_binary(frame(s1, "echo back-again-$((1+1))\n"))
        out5 = []
        wait_for(ws2, lambda o, p, j: b"back-again-2" in term_out(out5, s1),
                 timeout=10, collect=out5)
        check("surviving terminal accepts input after reconnect", True)
        ws2.send_text({"type": "term_close", "session_id": s1})
        time.sleep(0.4)
        conn2.close()
    finally:
        proc.terminate()
        try:
            agent_log, _ = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            agent_log, _ = proc.communicate()
        print("--- agent log ---")
        print(agent_log.strip())
        check("token not in agent log", TOKEN not in agent_log)
        srv.close()

    dead_phase()
    proxy_phase()

    print("RESULT:", "ALL PASS" if not failures else f"FAILURES: {failures}")
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
