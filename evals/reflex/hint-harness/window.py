#!/usr/bin/env python3
"""Print every screen write and probe record inside a time window. Local diagnostic tool."""
import os
import json, re, sys
# captures live under the work dir (REFLEX_HINT_WORK; the runner's default is its own mktemp dir)
BASE = os.environ.get("REFLEX_HINT_WORK", ".")
label, lo, hi = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
ev = [json.loads(l) for l in open(os.path.join(BASE, f"{label}.events.jsonl")) if l.strip()]
start = next(e["t"] for e in ev if e.get("ev") == "start")
def strip(s):
    s = re.sub(r'\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)', '', s)
    s = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', ' ¶ ', s)
    return re.sub(r'\x1b[()][0-9A-B]|\x1b[=>78]|\x1b\][0-9;]*|[\x00-\x08\x0b-\x1f\x7f]', '', s)
out = []
for e in ev:
    t = e["t"] - start
    if not (lo <= t <= hi): continue
    if e.get("ev") == "out":
        out.append((t, "SCREEN ", strip(e["s"])))
    elif e.get("ev") == "key":
        out.append((t, "KEY    ", e["key"]))
try:
    d = open(os.path.join(BASE, f"{label}.state")).read()  # the run's state dir
    for l in open(os.path.join(BASE, d.strip(), "probe.jsonl")):
        if not l.strip(): continue
        r = json.loads(l); t = r["t"] / 1000 - start
        if lo <= t <= hi:
            d = r.get("data", {})
            out.append((t, "PROBE  ", f"{r['kind']} " + json.dumps({k: v for k, v in d.items() if k in ('hint', 'isDraft', 'isWorking')}, ensure_ascii=False)))
except FileNotFoundError:
    pass
out.sort(key=lambda x: x[0])
for t, kind, text in out:
    print(f"{t:7.3f}  {kind}{text[:230]}")
