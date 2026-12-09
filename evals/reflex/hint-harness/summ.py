#!/usr/bin/env python3
"""One line per event that matters: keys, turn boundaries, and every screen write
that shows or erases a mode pill or the reflex tail. Local diagnostic tool.

  summ.py <label> [min_t] [max_t]
"""
import os
import json, re, sys
# captures live under the work dir (REFLEX_HINT_WORK; the runner's default is its own mktemp dir)
BASE = os.environ.get("REFLEX_HINT_WORK", ".")
label = sys.argv[1]
lo = float(sys.argv[2]) if len(sys.argv) > 2 else 0.0
hi = float(sys.argv[3]) if len(sys.argv) > 3 else 1e9
ev = [json.loads(l) for l in open(os.path.join(BASE, f"{label}.events.jsonl")) if l.strip()]
start = next(e["t"] for e in ev if e.get("ev") == "start")
KEY = re.compile(r"reflex ok|tune candidates|mode on|accept edits on|don.t ask on|trust this folder|Reply with|Run the shell")
def clean(s):
    s = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", s)
    return s
out = []
for e in ev:
    t = e["t"] - start
    if not (lo <= t <= hi): continue
    if e.get("ev") == "key":
        out.append((t, "KEY   ", e["key"] if len(e["key"]) < 40 else e["key"][:37] + "…"))
    elif e.get("ev") == "out":
        raw = e["s"].encode("utf-8", "backslashreplace").decode("unicode_escape")
        if not KEY.search(raw) and "\x1b[K" not in raw and "\x1b[2K" not in raw:
            continue
        # keep the cell writes (text) and note erases, drop the cursor addressing
        text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", " ", re.sub(r"\x1b\[[0-9;]*m", "", raw))
        text = re.sub(r"\x1b[()][0-9A-B]|\x1b[=>78]|\x1b\][0-9;]*|[\x00-\x08\x0b-\x1f\x7f]", "", text)
        text = re.sub(r"\s+", " ", text).strip()
        erases = raw.count("\x1b[K")
        # where did an erase start? the column address just before it
        m = re.findall(r"\x1b\[(\d+)C(?:\x1b\[44B)?\x1b\[K", raw)
        cols = ",".join(m)
        tag = f"ERASE{(' from col ' + cols) if cols else ''} x{erases}" if erases else ""
        if text or tag:
            out.append((t, "SCREEN", (text[:110] + "  " if text else "") + tag))
try:
    d = open(os.path.join(BASE, f"{label}.state")).read()  # the run's state dir
    for l in open(os.path.join(BASE, d.strip(), "probe.jsonl")):
        if not l.strip(): continue
        r = json.loads(l); t = r["t"] / 1000 - start
        if lo <= t <= hi and r["kind"] in ("turn.start", "turn.complete", "session.start"):
            out.append((t, "TURN  ", r["kind"]))
except FileNotFoundError:
    pass
out.sort(key=lambda x: x[0])
for t, kind, text in out:
    print(f"{t:7.3f}  {kind} {text}")
