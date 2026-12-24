#!/usr/bin/env python3
"""Linux loopback test for closing a blocked PTY, reusing its ID and replaying it.

Run python3 tests/test_term_pressure.py ./featherprobe-agent in an isolated Linux VM.
"""
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import time

BUSY = "pressure-reused"
PEER = "pressure-peer"
OLD = b"\xff"  # Distinct from the UTF-8 shell prompt and all other fixture data.
OUTPUT = b"".join(b"%07d|" % i for i in range(13000))


def child(role):
    import tty
    tty.setraw(0)
    os.write(1, b"\0ready:%s:%d\0" % (role.encode(), os.getpid()))
    while True:
        command = os.read(0, 1)
        if not command:
            return
        if role == "old":
            # Finite even when run against an older, unbounded Agent.
            for _ in range(4096):
                sys.stdout.buffer.write(OLD * 8192)
        elif role == "new" and command == b"r":
            sys.stdout.buffer.write(OUTPUT)
        else:
            sys.stdout.buffer.write(role.encode() + b":" + command)
        sys.stdout.buffer.flush()


if __name__ == "__main__" and sys.argv[1:2] == ["--child"]:
    child(sys.argv[2])
    sys.exit(0)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_agent import AGENT, SERVER_ID, TOKEN, WSConn, frame, parse_frame, wait_for


def open_terminal(ws, sid, role):
    ws.send_text({"type": "term_open", "session_id": sid})
    args = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--child", role]
    ws.send_binary(frame(sid, "exec " + shlex.join(args) + "\n"))


def main():
    with socket.socket() as listener, tempfile.TemporaryDirectory() as home:
        # Limit how much pressure can be hidden by TCP auto-tuning.
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 32768)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(10)
        env = dict(HOME=home, PATH=os.defpath, SHELL="/bin/sh",
                   FEATHERPROBE_ID=SERVER_ID, FEATHERPROBE_TOKEN=TOKEN,
                   FEATHERPROBE_SERVER="ws://127.0.0.1:%d" % listener.getsockname()[1])
        proc = subprocess.Popen([os.path.abspath(AGENT)], cwd=home, env=env)
        output = {BUSY: bytearray(), PEER: bytearray()}
        replay = []
        old_bytes = 0
        barrier = False

        def until(predicate):
            def receive(op, payload, msg):
                nonlocal old_bytes, barrier
                if op == 2:
                    flags, sid, body = parse_frame(payload)
                    if flags == 1:
                        replay.append((sid, body))
                    else:
                        assert flags == 0 and sid in output
                        # Frames serialized before the pong may still be in TCP.
                        if OLD in body:
                            assert sid == BUSY and not barrier, "old PTY leaked into new session"
                            old_bytes += body.count(OLD)
                            body = body.replace(OLD, b"")
                        output[sid].extend(body)
                elif msg:
                    assert msg["type"] not in ("term_error", "term_closed"), msg
                    if msg["type"] == "pong":
                        barrier = True
                return predicate(msg or {})
            return wait_for(ws, receive, timeout=8)[2]

        def ready(sid, role):
            marker = rb"\0ready:" + role.encode() + rb":(\d+)\0$"
            until(lambda _: re.search(marker, output[sid]))
            pid = int(re.search(marker, output[sid]).group(1))
            output[sid].clear()
            return pid

        try:
            with listener.accept()[0] as conn:
                conn.settimeout(8)
                ws = WSConn(conn)
                ws.handshake()
                until(lambda msg: msg.get("type") == "hello")
                open_terminal(ws, PEER, "peer")
                ready(PEER, "peer")
                open_terminal(ws, BUSY, "old")
                old_pid = ready(BUSY, "old")
                ws.send_binary(frame(BUSY, b"!"))
                until(lambda _: old_bytes > 0)
                time.sleep(.3)
                ws.send_text({"type": "term_close", "session_id": BUSY})
                ws.send_text({"type": "ping"})
                open_terminal(ws, BUSY, "new")
                ws.send_binary(frame(PEER, b"x"))

                # Do not resume reading until the old process has been reaped.
                deadline = time.monotonic() + 3
                while Path(f"/proc/{old_pid}").exists():
                    assert time.monotonic() < deadline, "closing a blocked PTY stalled"
                    time.sleep(.02)

                new_pid = ready(BUSY, "new")
                assert new_pid != old_pid and barrier
                assert old_bytes < 32 * 1024 * 1024, "test did not build backpressure"
                if len(output[PEER]) < 6:
                    until(lambda _: len(output[PEER]) >= 6)
                assert output[PEER] == b"peer:x"
                print("PASS blocked PTY reaped, pong and peer echo delivered, session ID reused")

                ws.send_binary(frame(BUSY, b"r"))
                until(lambda _: len(output[BUSY]) >= len(OUTPUT))
                assert output[BUSY] == OUTPUT
                output[BUSY].clear()

            with listener.accept()[0] as conn:
                conn.settimeout(8)
                ws = WSConn(conn)
                ws.handshake()
                hello = until(lambda msg: msg.get("type") == "hello")
                assert set(hello["term_sessions"]) == {BUSY, PEER}
                ws.send_text({"type": "term_attach", "session_id": BUSY,
                              "attach_id": "pressure"})
                until(lambda msg: msg.get("type") == "term_attached" and
                      msg.get("session_id") == BUSY and msg.get("attach_id") == "pressure")
                assert replay == [(BUSY, b"\x08pressure" + OUTPUT[-65536:])]
                ws.send_binary(frame(BUSY, b"y"))
                ws.send_binary(frame(PEER, b"z"))
                until(lambda _: len(output[BUSY]) >= 5 and len(output[PEER]) >= 12)
                assert output == {BUSY: b"new:y", PEER: b"peer:xpeer:z"}
                ws.send_text({"type": "term_close_all"})
                print("PASS exact last 64 KiB replayed and both PTYs still isolated after reconnect")
        finally:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    main()
