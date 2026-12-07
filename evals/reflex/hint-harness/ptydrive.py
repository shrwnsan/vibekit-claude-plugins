#!/usr/bin/env python3
"""Drive an interactive program in a pty.

Answers the terminal queries a TUI makes at start, sends keys on a schedule,
captures everything the program writes (raw, plus a timestamped event log so
screen updates can be aligned with keystrokes), and exits it. Local diagnostic.

  ptydrive.py --out CAP --events EV --keys "10:Z,14:Z" --total 22 -- cmd args...

Key tokens: Z = Shift+Tab (CSI Z), C3 = Ctrl+C, C4 = Ctrl+D, RET = Enter,
ESC = Escape, BS = Backspace; or raw hex such as x1b[Z.
"""
import argparse
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

KEYS = {"Z": b"\x1b[Z", "C3": b"\x03", "C4": b"\x04", "RET": b"\r", "ESC": b"\x1b", "TAB": b"\t", "SPACE": b" ", "BS": b"\x7f", "DOWN": b"\x1b[B", "UP": b"\x1b[A"}


def key_bytes(tok):
    if tok in KEYS:
        return KEYS[tok]
    if tok.startswith("x"):
        return bytes.fromhex(tok[2:])
    return tok.encode()


def parse_keys(spec):
    out = []
    for part in [p for p in spec.split(",") if p.strip()]:
        t, k = part.split(":", 1)
        out.append((float(t), key_bytes(k), k))
    return sorted(out)


def respond(chunk, master, rows):
    """Answer terminal capability queries so an Ink TUI settles."""
    pad = respond.pad + chunk
    replies = []
    if b"\x1b[6n" in pad:
        replies.append(b"\x1b[%d;1R" % rows)
    if b"\x1b[c" in pad:
        replies.append(b"\x1b[?1;2c")
    if b"\x1b[?u" in pad:
        replies.append(b"\x1b[?0u")
    if b"\x1b[>q" in pad:
        replies.append(b"\x1bP>|ptydrive\x1b\\")
    if b"\x1b]11;?" in pad:
        replies.append(b"\x1b]11;rgb:1c1c/1c1c/1c1c\x1b\\")
    if b"\x1b]10;?" in pad:
        replies.append(b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\")
    for r in replies:
        os.write(master, r)
    respond.pad = chunk[-16:]


respond.pad = b""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cols", type=int, default=160)
    ap.add_argument("--rows", type=int, default=45)
    ap.add_argument("--cwd")
    ap.add_argument("--out", required=True)
    ap.add_argument("--events", required=True)
    ap.add_argument("--keys", default="")
    ap.add_argument("--total", type=float, default=20.0)
    ap.add_argument("--set-env", action="append", default=[])
    ap.add_argument("--unset-env", action="append", default=[])
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd and a.cmd[0] == "--" else a.cmd
    if not cmd:
        sys.exit("no command")

    env = dict(os.environ)
    for k in a.unset_env:
        env.pop(k, None)
    for kv in a.set_env:
        k, v = kv.split("=", 1)
        env[k] = v
    env["TERM"] = env.get("PROBE_TERM", "xterm-256color")
    env["COLORTERM"] = "truecolor"

    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", a.rows, a.cols, 0, 0))
    start = time.time()
    proc = subprocess.Popen(
        cmd, stdin=slave, stdout=slave, stderr=slave,
        cwd=a.cwd, env=env, start_new_session=True,
    )
    os.close(slave)

    schedule = parse_keys(a.keys)
    t0 = time.monotonic()
    cap = bytearray()
    events = open(a.events, "w")
    events.write(json.dumps({"t": start, "ev": "start"}) + "\n")
    exited = None

    def log_key(k):
        events.write(json.dumps({"t": time.time(), "ev": "key", "key": k}) + "\n")

    try:
        while True:
            now = time.monotonic() - t0
            if now >= a.total:
                break
            while schedule and schedule[0][0] <= now:
                _, b, k = schedule.pop(0)
                os.write(master, b)
                log_key(k)
            if proc.poll() is not None:
                exited = proc.returncode
                r, _, _ = select.select([master], [], [], 0.5)
                if not r:
                    break
            r, _, _ = select.select([master], [], [], 0.2)
            if r:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                cap += chunk
                events.write(json.dumps({"t": time.time(), "ev": "out", "len": len(chunk), "s": chunk.decode("utf-8", "backslashreplace")}) + "\n")
                events.flush()
                respond(chunk, master, a.rows)
    finally:
        events.write(json.dumps({"t": time.time(), "ev": "exit-begin"}) + "\n")
        for _ in range(2):
            try:
                os.write(master, b"\x03")
            except OSError:
                break
            time.sleep(0.4)
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        try:
            os.close(master)
        except OSError:
            pass
        events.close()
    with open(a.out, "wb") as f:
        f.write(cap)
    print(f"captured {len(cap)} bytes in {time.monotonic() - t0:.1f}s; exit={proc.returncode} (early={exited})")


if __name__ == "__main__":
    main()
