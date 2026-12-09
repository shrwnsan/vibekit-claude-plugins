"""The terminal screen a pty-driven session had drawn at a given moment.

Usage: screen.py <events.jsonl> <seconds|end> [regex] [rows=45] [cols=160]
Prints the non-empty rows of the screen as of that moment (a small VT100 emulation: cursor
moves, erases, line feeds; attributes ignored). With a regex, only the rows around the first
match. Chunk times are seconds since the session started.
"""
import json
import re
import sys

path, when = sys.argv[1], sys.argv[2]
needle = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
ROWS, COLS = (int(sys.argv[4]) if len(sys.argv) > 4 else 45), (int(sys.argv[5]) if len(sys.argv) > 5 else 160)


class Screen:
    def __init__(self):
        self.buf = [[" "] * COLS for _ in range(ROWS)]
        self.r = self.c = 0
        self.saved = (0, 0)

    def lf(self):
        if self.r == ROWS - 1:
            self.buf.pop(0)
            self.buf.append([" "] * COLS)
        else:
            self.r += 1

    def put(self, ch):
        if self.c >= COLS:
            self.c = 0
            self.lf()
        self.buf[self.r][self.c] = ch
        self.c += 1

    def rows(self):
        return ["".join(row).rstrip() for row in self.buf]


CSI = re.compile(r"\x1b\[([0-9;?<>=]*)([ -/]*)([@-~])")
OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def feed(s, text):
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == "\x1b":
            m = CSI.match(text, i)
            if m:
                i = m.end()
                priv, finals, final = m.group(1), m.group(2), m.group(3)
                nums = [int(p) if p.isdigit() else 0 for p in priv.split(";")]
                a = nums[0] if nums else 0
                b = nums[1] if len(nums) > 1 else 0
                if final in "Hf":
                    s.r, s.c = max(0, a - 1), max(0, b - 1)
                elif final == "A":
                    s.r = max(0, s.r - max(1, a))
                elif final in "Be":
                    s.r = min(ROWS - 1, s.r + max(1, a))
                    if final == "e":
                        s.c = 0
                elif final == "F":
                    s.r = max(0, s.r - max(1, a))
                    s.c = 0
                elif final == "C":
                    s.c = min(COLS, s.c + max(1, a))
                elif final == "D":
                    s.c = max(0, s.c - max(1, a))
                elif final == "G":
                    s.c = max(0, a - 1)
                elif final == "d":
                    s.r = max(0, a - 1)
                elif final == "J":
                    if a in (2, 3):
                        s.buf = [[" "] * COLS for _ in range(ROWS)]
                    elif a == 0:
                        s.buf[s.r][s.c:] = [" "] * (COLS - s.c)
                        for k in range(s.r + 1, ROWS):
                            s.buf[k] = [" "] * COLS
                    elif a == 1:
                        s.buf[s.r][:s.c + 1] = [" "] * (s.c + 1)
                        for k in range(0, s.r):
                            s.buf[k] = [" "] * COLS
                elif final == "K":
                    if a == 0:
                        s.buf[s.r][s.c:] = [" "] * (COLS - s.c)
                    elif a == 1:
                        s.buf[s.r][:s.c + 1] = [" "] * (s.c + 1)
                    else:
                        s.buf[s.r] = [" "] * COLS
                continue
            m = OSC.match(text, i)
            if m:
                i = m.end()
                continue
            if i + 1 < n and text[i + 1] == "7":
                s.saved = (s.r, s.c)
            elif i + 1 < n and text[i + 1] == "8":
                s.r, s.c = s.saved
            elif i + 1 < n and text[i + 1] == "M":
                s.r = max(0, s.r - 1)
            i += 2
            continue
        if ch == "\r":
            s.c = 0
        elif ch in "\n\x0b\x0c":
            s.lf()
        elif ch == "\b":
            s.c = max(0, s.c - 1)
        elif ch == "\t":
            s.c = min(COLS, (s.c // 8 + 1) * 8)
        elif ch >= " " and ch != "\x7f":
            s.put(ch)
        i += 1


rows = [json.loads(line) for line in open(path)]
start = rows[0]["t"]
limit = float("inf") if when == "end" else float(when)
s = Screen()
for r in rows:
    if r["ev"] == "out" and r["t"] - start <= limit:
        feed(s, r["s"])
out = [(i + 1, row) for i, row in enumerate(s.rows()) if row.strip()]
if needle:
    hit = next((k for k, (_, row) in enumerate(out) if re.search(needle, row, re.I)), None)
    if hit is None:
        print("(no row matches /%s/ at %s; %d non-empty rows)" % (needle, when, len(out)))
    else:
        for i, row in out[max(0, hit - 1):hit + 26]:
            print("%2d| %s" % (i, row[:COLS]))
else:
    for i, row in out:
        print("%2d| %s" % (i, row[:COLS]))
