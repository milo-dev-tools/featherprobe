#!/usr/bin/env python3
"""Linux loopback regression probe. Run in an isolated VM, once per fresh Agent.

python3 tests/perf_agent.py --agent ./featherprobe-agent --case burst --pause 2
python3 tests/perf_agent.py --agent ./featherprobe-agent --case fair --interval 2
python3 tests/perf_agent.py --agent ./featherprobe-agent --case tcp --pairs 5000
python3 tests/perf_agent.py --agent ./featherprobe-agent --case idle --seconds 86400
python3 tests/perf_agent.py --agent ./featherprobe-agent --case idle --idle-ptys 4 --seconds 30

For WSS, supply --cert and --key for --host. Use a test binary that trusts
the lab CA. This script never disables certificate validation. JSON on stdout.
Use --check for candidate thresholds. Integrity and count errors always fail.
"""
import argparse
import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import resource
import shlex
import signal
import socket
from statistics import median
import subprocess
import sys
import tempfile
import time
from collections import Counter
from contextlib import ExitStack
from time import monotonic

BLOCK = 4096
FILL = bytes(range(256)) * 15 + bytes(range(248))
READY = b"\x00FP-READY\x00"


def blocks(mib):
    for seq in range(mib * (1024 * 1024 // BLOCK)):
        yield seq.to_bytes(8, "big") + FILL


def pty_child(sid, mib, rate):
    """Run inside the PTY. Raw mode preserves LF, NUL, ETX and all other bytes."""
    import tty
    tty.setraw(0)
    os.write(1, READY + sid.encode())
    if mib:
        if os.read(0, 1) == b"!":
            start = monotonic()
            for i, block in enumerate(blocks(mib)):
                sys.stdout.buffer.write(block)
                if rate and i % 16 == 15:
                    # Pace the producer every 64 KiB, not the WS receiver.
                    due = start + (i + 1) * BLOCK / (rate * 1024 * 1024)
                    if due > monotonic():
                        time.sleep(max(0, due - monotonic()))
            sys.stdout.buffer.flush()
    else:
        while True:
            buf = os.read(0, 4096)
            if not buf:
                break
            sys.stdout.buffer.write(buf)
            sys.stdout.buffer.flush()


if __name__ == "__main__" and sys.argv[1:2] == ["--pty-child"]:
    pty_child(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
    sys.exit(0)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_agent import WSConn, TOKEN, SERVER_ID, frame, parse_frame


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


class Receiver(WSConn):
    # Agent frames are unfragmented. Avoid a Python loop over 16 million bytes
    # in WSConn.recv_frame that would throttle the receiver in throughput tests.
    metrics_bytes = 0

    def message(self, deadline):
        while True:
            left = deadline - monotonic()
            if left <= 0:
                raise TimeoutError("Agent did not deliver the expected frames")
            self.sock.settimeout(left)
            op, n = self._read_exact(2)
            require(op in (0x81, 0x82, 0x89, 0x8A) and n & 128, "unexpected WS frame")
            n &= 127
            if n > 125:
                n = int.from_bytes(self._read_exact(2 if n == 126 else 8), "big")
            require(n <= 1 << 20, "oversize test frame")
            mask = self._read_exact(4)
            raw = int.from_bytes(self._read_exact(n), "little")
            key = int.from_bytes((mask * ((n + 3) // 4))[:n], "little")
            data = (raw ^ key).to_bytes(n, "little")
            if op == 0x89:
                self.send_frame(0xA, data)
            elif op == 0x82:
                flags, sid, payload = parse_frame(data)
                require(flags == 0, "unexpected terminal replay")
                return sid, payload
            elif op == 0x81:
                msg = json.loads(data)
                if msg["type"] == "ping":
                    self.send_text({"type": "pong"})
                elif msg["type"] == "term_error":
                    raise RuntimeError(msg)
                else:
                    if msg["type"] == "metrics":
                        self.metrics_bytes += len(data)
                    return None, msg

    def metrics(self, deadline):
        while True:
            sid, msg = self.message(deadline)
            if sid is None and msg["type"] == "metrics":
                return msg
            if sid is None and msg["type"] == "term_closed":
                raise RuntimeError("terminal closed during sampling (idle limit is 600 s)")

    def terminal(self, sid, mib, rate=0):
        self.send_text({"type": "term_open", "session_id": sid, "cols": 120, "rows": 32})
        command = shlex.join([sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                              "--pty-child", sid, str(mib), str(rate)])
        self.send_binary(frame(sid, "exec " + command + "\n"))
        ready = READY + sid.encode()
        tail = b""
        deadline = monotonic() + 10
        while not tail.endswith(ready):
            source, data = self.message(deadline)
            if source is None:
                require(data["type"] != "term_closed", "PTY fixture exited prematurely")
                continue
            require(source == sid, "output routed to another session during setup")
            tail = (tail + data)[-len(ready):]


def status(pid, details=None):
    proc = Path("/proc") / str(pid)
    def fields(path):
        return {k: int(v.split()[0]) for line in path.read_text().splitlines()
                if ":" in line for k, v in [line.split(":", 1)]
                if k in ("Rss", "VmHWM", "VmRSS", "RssAnon", "Threads",
                         "voluntary_ctxt_switches")}

    s = fields(proc / "status")
    if details is not None:
        switches = s["voluntary_ctxt_switches"]
        if s["Threads"] > 1:
            for thread in (proc / "task").iterdir():
                if thread.name != str(pid):
                    try:
                        switches += fields(thread / "status")["voluntary_ctxt_switches"]
                    except FileNotFoundError:
                        pass  # A worker exited between listing and sampling.
        details.update(anon_kib=s.get("RssAnon"), threads=s["Threads"],
                       fds=len(list((proc / "fd").iterdir())), switches=switches)
    try:
        rss = fields(proc / "smaps_rollup")["Rss"]
    except (FileNotFoundError, PermissionError):
        rss = s["VmRSS"]
    return rss, s["VmHWM"], s["Threads"]


def p95(samples):
    return sorted(samples)[math.ceil(.95 * len(samples)) - 1] if samples else None


def interval_p95(bins, count):
    left = math.ceil(.95 * count)
    for ms in sorted(bins):
        left -= bins[ms]
        if left <= 0:
            return ms / 1000


def burst(ws, pid, args):
    busy = "perf-output"
    peers = ["perf-echo-%d" % i for i in range(3)] if args.case == "fair" else []
    expected = hashlib.sha256()
    for block in blocks(args.mib):
        expected.update(block)
    ws.terminal(busy, args.mib, args.rate_mib)
    for sid in peers:
        ws.terminal(sid, 0)
    baseline, _, threads = status(pid)
    pause = args.pause if not peers else 0
    count, total = 0, args.mib * 1024 * 1024
    digest = hashlib.sha256()
    samples = {sid: [] for sid in peers}
    pending = {}
    overlap = {sid: 0 for sid in peers}

    def probe(sid):
        marker = ("%s:%06d" % (sid, len(samples[sid]))).encode()
        pending[sid] = (monotonic(), marker)
        ws.send_binary(frame(sid, marker))

    intervals = []
    last_metric = None
    started = monotonic()
    ws.send_binary(frame(busy, b"!"))
    if pause:
        time.sleep(pause)
    after_pause = status(pid)[0]
    resumed = monotonic()
    deadline = resumed + args.timeout
    closed = False
    delivered = None
    while not closed or pending:
        sid, data = ws.message(deadline)
        now = monotonic()
        if sid is None:
            if data["type"] == "metrics":
                if last_metric is not None:
                    intervals.append(now - last_metric)
                last_metric = now
            if data["type"] == "term_closed":
                require(data["session_id"] == busy and delivered, "unexpected PTY exit")
                closed = True
            continue
        if sid == busy:
            if count == 0:
                for other in peers:
                    probe(other)
            count += len(data)
            require(count <= total, "duplicate terminal bytes")
            digest.update(data)
            if count == total:
                delivered = now
        else:
            require(sid in pending, "misrouted or duplicate echo")
            sent, marker = pending[sid]
            require(marker.startswith(data), "cross-session data or echo mismatch")
            if len(data) < len(marker):
                pending[sid] = (sent, marker[len(data):])
            else:
                del pending[sid]
                samples[sid].append((now - sent) * 1000)
                if delivered is None:
                    overlap[sid] += 1
                if len(samples[sid]) < 100:
                    probe(sid)

    require(count == total and digest.digest() == expected.digest(), "output digest mismatch")
    rss, hwm, _ = status(pid)
    result = dict(burst_mib=args.mib, pause_ms=pause * 1000, ptys=1 + len(peers),
                  received_bytes=count, sha256=digest.hexdigest(), threads=threads,
                  baseline_kib=baseline, rss_after_pause_kib=after_pause, rss_end_kib=rss,
                  vmhwm_kib=hwm, observed_max_kib=max(baseline, after_pause, rss, hwm),
                  delivered_s=delivered - started, post_resume_s=delivered - resumed)
    if args.rate_mib:
        result.update(rate_mib=args.rate_mib, metrics=len(intervals) + int(last_metric is not None),
                      interval_p95_s=p95(intervals))
    if peers:
        result["echo"] = {sid: dict(count=len(ms), during_burst=overlap[sid], first_ms=ms[0],
                                    p95_ms=p95(ms), max_ms=max(ms),
                                    busy_p95_ms=p95(ms[:overlap[sid]]))
                          for sid, ms in samples.items()}
    return result


def open_pairs(stack, pairs):
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    need = 2 * pairs + 64
    if soft < need:
        require(hard == resource.RLIM_INFINITY or hard >= need, "raise nofile hard limit")
        resource.setrlimit(resource.RLIMIT_NOFILE, (need, hard))
    with socket.socket() as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        for _ in range(pairs):
            stack.enter_context(socket.create_connection(srv.getsockname(), timeout=5))
            stack.enter_context(srv.accept()[0])


def monitor(ws, pid, args):
    with ExitStack() as stack:
        if args.case == "tcp":
            open_pairs(stack, args.pairs)
        # Only use full samples collected after all pairs were established.
        ws.metrics(monotonic() + 15)
        first = ws.metrics(monotonic() + 15)
        # A VPS may have other established sessions (including SSH). Only the
        # isolated synthetic TCP case has an exact expected connection count.
        expected = 2 + 2 * args.pairs if args.case == "tcp" else None
        require(expected is None or first["tcp_conn"] == expected, "unexpected TCP count; use isolated loopback")
        # Linux MAKE_PROCESS_CPUCLOCK(pid, CPUCLOCK_SCHED). Unlike /proc stat,
        # the process clock has enough precision to compare sub-percent CPU.
        clock = ((~pid) << 3) | 2
        cpu0 = time.clock_gettime(clock)
        bytes0 = ws.metrics_bytes
        started = last = monotonic()
        next_progress = started + 300
        # Store a bounded millisecond histogram, never individual JSON samples.
        intervals = Counter()
        count = 0
        details = {}
        rss, hwm, threads = status(pid, details)
        baseline = details.copy()
        low = high = rss
        # Compare the last five minutes of each hour, not isolated RSS spikes.
        window = []
        hourly = []
        while last - started < args.seconds:
            sample = ws.metrics(last + args.interval + 10)
            now = monotonic()
            require(expected is None or sample["tcp_conn"] == expected, "TCP count changed during monitoring")
            intervals[min(60000, round((now - last) * 1000))] += 1
            count += 1
            last = now
            rss, hwm, threads = status(pid, details)
            low, high = min(low, rss), max(high, rss)
            if now >= next_progress:
                print(json.dumps(dict(elapsed_s=round(now-started), metrics=count, rss_kib=rss,
                                      peak_kib=max(high, hwm), fds=details["fds"], threads=threads)),
                      file=sys.stderr, flush=True)
                next_progress = now + 300
            hour_end = (len(hourly) + 1) * 3600
            if now - started >= hour_end - 300:
                window.append(dict(rss_kib=rss, **details))
            if now - started >= hour_end:
                hourly.append({k: median(row[k] for row in window)
                               for k in ("rss_kib", "anon_kib", "threads", "fds")
                               if window[0][k] is not None})
                window.clear()
        elapsed = last - started
        cpu = time.clock_gettime(clock) - cpu0
        return dict(duration_s=elapsed, cpu_pct_one_core=cpu * 100 / elapsed,
                    interval_avg_s=elapsed / count, interval_p95_s=interval_p95(intervals, count),
                    json_bytes_avg=(ws.metrics_bytes - bytes0) / count,
                    metrics=count, tcp=sample["tcp_conn"], threads=threads,
                    voluntary_switches_sec=(details["switches"] - baseline["switches"]) / elapsed,
                    rss_min_kib=low, rss_max_kib=high, rss_end_kib=rss,
                    hourly_medians=hourly, vmhwm_kib=hwm, observed_max_kib=max(high, hwm),
                    fds_delta=details["fds"] - baseline["fds"],
                    threads_delta=threads - baseline["threads"])


def regressions(result):
    """Per-run candidate checks. Compare throughput and multi-run P95 separately."""
    case = result["case"]
    if result.get("rate_mib") and result["pause_ms"] == 0:
        if result["metrics"] < int(result["delivered_s"] / result["interval_s"]) - 1:
            yield "missing metrics during continuous output"
        if (result.get("interval_p95_s") or 0) > 1.1 * result["interval_s"]:
            yield "delayed metrics during continuous output"
    if case == "burst":
        if result["observed_max_kib"] > 4096:
            yield "burst peak > 4096 KiB"
        if result["pause_ms"] and result["post_resume_s"] > .5:
            yield "post-resume delivery > 500 ms"
    elif case == "fair":
        for sid, echo in result["echo"].items():
            if echo["during_burst"] == 0:
                yield f"{sid} starved during burst"
            if echo["p95_ms"] > 100:
                yield f"{sid} echo P95 > 100 ms"
    else:
        if case == "tcp" and result["observed_max_kib"] > 2560:
            yield "TCP peak > 2560 KiB"
        if (case == "idle" and not result.get("idle_ptys") and result["interval_s"] == 5
                and result["cpu_pct_one_core"] > .15):
            yield "idle CPU > 0.15%"
        if result["interval_p95_s"] > 1.1 * result["interval_s"]:
            yield "P95 interval > 110% of configured interval"
        hourly = [row["rss_kib"] for row in result["hourly_medians"]]
        if hourly and hourly[-1] - hourly[0] > 128:
            yield "hourly median RSS grew by > 128 KiB"
        for i in range(5, len(hourly)):
            if all(hourly[j] < hourly[j + 1] for j in range(i - 5, i)):
                yield "hourly median RSS increased for six successive windows"
                break
        if result["fds_delta"] > 0:
            yield "open descriptors increased"
        if result["threads_delta"] > 0:
            yield "threads increased"


def run(args):
    host = args.host
    if host != "localhost":
        require(ipaddress.ip_address(host).is_loopback, "--host must be loopback")
    ipv6 = ":" in host
    agent = Path(args.agent).resolve()
    with ExitStack() as stack:
        srv = stack.enter_context(socket.socket(socket.AF_INET6 if ipv6 else socket.AF_INET))
        srv.bind(("127.0.0.1" if host == "localhost" else host, 0))
        srv.listen()
        srv.settimeout(12)
        tls = None
        if args.cert:
            import ssl
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(args.cert, args.key)
        transport = "wss" if tls else "ws"
        endpoint = "[%s]" % host if ipv6 else host
        home = stack.enter_context(tempfile.TemporaryDirectory())
        env = dict(HOME=home, SHELL="/bin/sh", PATH=os.defpath,
                   FEATHERPROBE_SERVER=f"{transport}://{endpoint}:{srv.getsockname()[1]}",
                   FEATHERPROBE_ID=SERVER_ID, FEATHERPROBE_TOKEN=TOKEN,
                   FEATHERPROBE_INTERVAL=str(args.interval))
        proc = stack.enter_context(subprocess.Popen([str(agent)], env=env, cwd=home,
                                                    stdout=subprocess.DEVNULL))
        stack.callback(proc.kill)
        conn = stack.enter_context(srv.accept()[0])
        conn.settimeout(12)
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if tls:
            conn = stack.enter_context(tls.wrap_socket(conn, server_side=True))
        ws = Receiver(conn)
        _, headers = ws.handshake()
        require(headers.get("authorization") == "Bearer " + TOKEN, "bad handshake")
        ws.metrics(monotonic() + 12)
        if args.case in ("burst", "fair"):
            result = burst(ws, proc.pid, args)
            ws.send_text({"type": "term_close_all"})
        else:
            for i in range(args.idle_ptys):
                ws.terminal("perf-idle-%d" % i, 0)
            result = monitor(ws, proc.pid, args)
            if args.idle_ptys:
                result["idle_ptys"] = args.idle_ptys
                ws.send_text({"type": "term_close_all"})
        return dict(case=args.case, interval_s=args.interval, transport=transport,
                    agent_sha256=hashlib.sha256(agent.read_bytes()).hexdigest(), **result)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--agent", required=True)
    parser.add_argument("--case", choices=["burst", "fair", "idle", "tcp"], default="burst")
    parser.add_argument("--interval", type=int, choices=[1, 2, 5], default=5)
    parser.add_argument("--mib", type=int, default=16)
    parser.add_argument("--rate-mib", type=int, default=0, help="producer MiB/s, default unpaced")
    parser.add_argument("--pause", type=float, default=2, help="burst receiver pause in seconds")
    parser.add_argument("--timeout", type=float, default=45, help="timeout after resuming reads")
    parser.add_argument("--seconds", type=int, default=30, help="idle or TCP duration")
    parser.add_argument("--pairs", type=int, default=5000)
    parser.add_argument("--idle-ptys", type=int, default=0, choices=range(5),
                        help="idle only; keep the run below the Agent's 600 s PTY expiry")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--cert")
    parser.add_argument("--key")
    parser.add_argument("--check", action="store_true", help="fail on candidate performance regressions")
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("pass --cert and --key together")
    if args.rate_mib < 0 or (args.rate_mib and args.case not in ("fair", "burst")):
        parser.error("--rate-mib must be positive and requires burst or fair")
    if args.idle_ptys and args.case != "idle":
        parser.error("--idle-ptys requires --case idle")
    if args.idle_ptys and args.seconds + 3 * args.interval >= 600:
        parser.error("idle PTY measurement would exceed the session timeout")
    if min(args.mib, args.seconds, args.pairs, args.timeout) <= 0 or args.pause < 0:
        parser.error("expected positive sizes and durations, non-negative pause")
    if args.seconds > 7 * 86400:
        parser.error("maximum monitoring duration is 7 days")
    # Unwind the ExitStack and reap the test Agent on a normal service stop.
    def stop(signum, _frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, stop)
    if signal.getsignal(signal.SIGHUP) != signal.SIG_IGN:
        signal.signal(signal.SIGHUP, stop)
    result = run(args)
    if args.check:
        result["regressions"] = list(regressions(result))
    print(json.dumps(result, sort_keys=True), flush=True)
    if result.get("regressions"):
        sys.exit(1)


if __name__ == "__main__":
    main()
