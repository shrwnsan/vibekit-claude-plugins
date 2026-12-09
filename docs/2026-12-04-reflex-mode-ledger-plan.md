# Plan: reflex 0.6.2 — per-session mode ledger (hint suppression root cause)

Working note — update when reality disagrees. Continues the mode-aware display
thread (0.5.1 → 0.6.1): the "✓ reflex ok" hint suffix still showed in every
non-auto mode after five successive fixes.

## Unknowns (checked where marked)

1. ~~Why does the suffix survive non-auto modes?~~ **Measured.** A
   pass-through probe mod (hooks `ui.render` on `PromptHint`, records the raw
   props) run in a disposable interactive session driven through a pty, with
   real Shift+Tab toggles, shows:
   - every toggle renders the hook **twice** within ~10 ms: first `hint` =
     the **previous** mode's pill text (`"auto mode on (shift+tab to cycle)"`
     at the instant the screen switches to manual), then `hint` = **pill-less**
     plain text (`"(shift+tab to cycle)"`, `""`);
   - outside toggles `hint` is pill-less in **every** mode, including at a
     fresh start in manual or plan — but a toggle OUT of manual does carry
     `"manual mode on"`, though manual's own row text is empty;
   - the drawn row is the engine's own live pill **plus** the last hook answer.
   So the current mode is never in the prop when the decision is made. No
   rule over `hint` can work; 0.5.1–0.6.1 differed only in how they were wrong.
2. ~~Where else can a mod read its session's permission mode?~~ From no `$`
   read (checked the build's types: `$.session.info`, the `$.tool.check`
   verdict, `turn.*`, `prompt.submit`, `session.start`, `config.set`; a
   search of the whole types file for "permission mode" turns up only what
   follows here, plus the type a permission *update* carries — a write).
   One event input does carry it — `agent.spawn`'s
   `permissionMode`, the parent's mode, which the subagent inherits — but
   it fires only when a subagent is spawned, so it cannot tell a session
   its mode at start or after a toggle. (`$.agent.register` takes a
   `permissionMode` option too: a setting for that agent type, not a
   read.) First written here as "no event input carries it": `agent.spawn`
   had not been checked. Classic hook stdin does —
   **`permission_mode` is present on `UserPromptSubmit`, `Stop` and
   `PreToolUse` envelopes, absent on `SessionStart`**, and its `session_id`
   equals `$.session.id()`. (0.5.1 removed the prompt hook as "input carries
   no mode" — the gate never implemented `--observe-mode`, so the hook ran the
   Bash path and bailed on the missing command. The mode was there all along.)
3. ~~How is the suffix taken off the row?~~ **Measured (found the hard
   way).** A pass-through does not erase what the hook drew before, and
   neither does an explicit rewrite of the engine's own text: the engine
   keeps the last drawn text on the row when its own text is empty — which
   is exactly the case on a toggle into manual. An empty string is "no
   answer". The line's **`tail` slot** is drawn fresh from every hook
   answer; an answer without one clears it on the next paint (~12 ms after
   the keypress). My first two end-to-end runs passed on the hook's return
   value and failed on the screen; only the raw terminal bytes told.
4. ~~Do timers run only between turns?~~ No (the file-header note was
   wrong): an `after(100)` queued at `turn.start` fires 100 ms later,
   mid-turn, and `every` ticks run through a turn. They do never start one.
5. ~~Does a plugin reload fire classic `SessionStart`?~~ No — only the
   mods `session.start` re-fires. So invalidating the ledger entry on
   classic `SessionStart` fixes resume without touching reload.
6. Open: pill wording drift in a future engine build. Mitigated twice: a
   toggle is detected by a generic leading `"<something> mode on"` segment
   (an unrecognized one is a toggle with an unknown previous mode → hidden),
   and a toggle is an **edge** — the same pill standing across renders
   counts once, so it cannot fence out later stamps.
7. Open: does the engine itself ever set a `tail`? A read of the engine
   binary says a built-in draft hint uses that slot mid-turn; a probe could
   not reproduce a draft render mid-turn on this build. Handled defensively
   regardless: the widget removes only tail segments it wrote.
8. ~~Can the health pane confirm the mode itself when it is opened?~~ No
   (measured after a 0.6.2 field report: the pane said only "Mode not yet
   confirmed" in an auto-mode session). A typed `/reflex:health` is
   answered by the mod's `command.run` hook without `next()`, in-process: a
   probe loaded above it saw `command.run` and no classic hook at all — no
   `UserPromptSubmit`, no `UserPromptExpansion` — so nothing writes a stamp
   and no turn boundary reads one. The poll parks the snapshot, and the
   pane had nothing else to show — in every session, after an update plus
   `/reload-plugins`, until its next prompt or Bash call. `/reflex:status`
   looked like the cure because it is a prompt with a Bash call.

## Approach

### A. Gate writes a per-session mode ledger (out-of-process, as today)

- New `scripts/reflex-mode-ledger.mjs` (I/O; its pure halves — where the
  ledger lives, what an entry parses to — sit in `reflex-mod-logic.mjs`, since
  the hooks module has no Node to import the ledger):
  `<state dir>/session-modes/<session_id>.json` = `{ mode, ts }`, file 0600,
  dir 0700, written by temp-file + rename. State dir follows
  `REFLEX_STATE_FILE`, so existing env plumbing relocates everything
  together. Session ids are validated (`[A-Za-z0-9_-]`) before they touch a
  path.
- `reflex-gate.mjs` stamps this session's entry on **every** Bash call it
  reads (any mode) — dated at the hook's **start**, and `ts` advances per
  call: what lets the widget tell a pre-toggle stamp from a post-toggle one.
  The box-global `failstate.json` `mode` stamp is removed: wrong by
  construction on a multi-session host, and the ledger replaces its only
  reader.
- `SessionStart` → a **tombstone** (`mode: null`) for every source but
  compaction: a session id outlives a process, and a resume keeps the id
  while starting in its launch mode.
- Prune: past 64 entries, idle regular files (lstat — never directories or
  symlinks) over 6 h are unlinked.

### B. Prompt-time stamp

- `hooks.json` registers `UserPromptSubmit` and `SessionStart` →
  `node reflex-stamp-mode.mjs` (reads stdin; stamps or tombstones; never
  prints; always exits 0). The prompt stamp makes the mode known at the
  **start of every turn**.

### C. Widget: a two-source display tracker

- Pure reducer in `reflex-mod-logic.mjs`:
  `state = { verdict: 'show' | 'hide' | 'unknown', mode, toggledAtMs,
  lastPill }`.
  - `stamp { mode, ts }` — ignored when `ts` predates the last toggle;
    `mode: null` (tombstone) → `unknown`; otherwise verdict from
    `isGateActive(mode, allModes)`.
  - `render { text, mode }` — fed on **every** PromptHint render. A pill
    different from the last render's is a toggle: the mode changed away from
    the one it names. Leaving `auto` (default scope) → **hide, certain**;
    leaving `bypassPermissions` under `REFLEX_ALL_MODES=1` → **show,
    certain**; anything else → `unknown`. Pill-less renders end the pill.
  - `unknown` displays as hidden: show the suffix only when this session's
    mode is positively known to be a gating mode.
- Glue: ledger refresh (one small `$.fs.read` keyed by `$.session.id()`) on
  `turn.start` and `turn.complete` and on each poll tick — the only thing
  awaited on a turn's path. A verdict move queues a poll on a timer; a poll
  asked for while one runs runs again when it ends; a verdict that moves
  during a poll asks for its own redraw.
- The hook's one answer (`hintProps`): on the terminal the suffix in the
  `tail` slot when the verdict is `show`, no tail of its own otherwise, and
  other hooks' tails left alone. Surfaces that draw no tail yet get the line
  rewritten (`hintLine`).
- `modeFromLabels`, `renderMode`, `resolveDisplayMode` and the failstate-mode
  read go away.

### D. Tests

- **A glue suite** loads the real `hooks/register-health.js` under plain node
  (a loader hook swaps its `claude-code` import for a stub and marks the file
  as an ES module) and drives the registered hooks with a fake `$` — timers
  the test fires, files the test holds, children the test answers. It is what
  found that the reducer's edge rule was not wired to pill-less renders.
- Reducer + pill parser unit tests seeded with the **captured prop
  sequences** (fresh start per mode, each toggle direction, a standing pill).
- Ledger tests (write/read/tombstone/perms/atomic/invalid id/prune) and the
  gate stamping per session in auto and non-auto modes; `gate-mode-stamp` is
  rewritten for the ledger (its old pin — prompt-shaped input stamps nothing
  — encoded the misdiagnosis).
- CI: the mod suites (`plugins/reflex/scripts/tests/*.test.mjs`) were not run
  in CI; added to `reflex-tests.yml`.

### E. The pane fills while the mode is unconfirmed (0.6.3)

- The pane is explicit inspection, so it gets its own rule,
  `paneView({ ready, verdict })` (logic module): `hide` → the banner; no
  snapshot → one line; otherwise the stats, under a note when the verdict
  is `unknown`. The ambient surfaces keep 'show' only, untouched.
- The poll computes the shared log's stats for an unconfirmed session once
  it has opened the pane (`paneAsked`), flagged `gateOn: false`. Nothing
  ambient is emitted and nothing is marked seen: a trip is a gating
  session's to announce. A move into 'show' recomputes at once
  (`lastPublishGated`), so what was held back speaks then.
- `openHealthPane` reads the stamp (the one small file — never a poll on
  that path) and queues the poll when the verdict moved or the pane has no
  snapshot. A pane that outlived a reload asks again on its first empty
  render, once.

## Rejected alternatives

- Any parse rule over `hint` (0.5.1–0.6.1): the prop never carries the
  current mode at decision time.
- Box-global stamp (0.5.0, 0.6.0): any concurrent session overwrites it.
- Keep-last-known (0.5.2): the toggle render's label is the *old* mode.
- Predict the Shift+Tab ring to un-hide instantly on entering auto: sessions
  whose ring differs (bypass flag, plan tools, `/permissions`) would show the
  suffix in a non-gating mode until the next stamp — the exact bug.
- `$.tool.check` as a mode probe: it runs no classic hook, so it stamps
  nothing.
- All-tools `PreToolUse` matcher for stamping: one process spawn per tool
  call for a display concern. Bash + prompt already bracket every turn.
- `Stop`-hook stamp: redundant with the prompt stamp for a turn's mode.
- Hiding by rewriting the engine's own text back (or by passing through):
  the engine keeps the last drawn text when its own is empty — verified
  stale on a toggle into manual.
- Hiding with a whitespace answer: it works, but leans on the renderer's
  edge trimming. The `tail` slot is the purpose-built answer.
- A `tool.run` (Bash) refresh trigger: nothing it would add — stamps are
  read at turn boundaries and every poll tick, and it would sit on the
  tool path.
- Trusting a ledger entry by age ("ignore stamps older than this module
  instance"): it would hide the suffix after every plugin reload until the
  next prompt. The `SessionStart` tombstone targets exactly the new-process
  case.
- `bun` (or a bare `.ts` hook path) instead of `node` for the stamp hooks:
  no measurable gain and a new PATH dependency — measured, under *Risks*,
  "Hook cost".
- Making `/reflex:health` a model turn so `UserPromptSubmit` stamps the
  mode (0.6.3): a model call and seconds of latency to open a pane.
- A `UserPromptExpansion` stamp for typed commands (0.6.3): a probe hook on
  that event recorded nothing for a typed `/reflex:health` on 2.1.331 — the
  engine answers the command before any prompt exists.
- Computing on every tick for every unconfirmed session (0.6.3): sessions
  that never open the pane would pay for it. Only one that opened the pane
  does.

## Risks

- **Known gaps (accepted):** a fresh or resumed session, and a session just
  toggled INTO a gating mode, show nothing until the next prompt or Bash
  call; a mode changed by some path other than the toggle is learned the
  same way. The engine exposes the mode only on prompt/tool events. Leaving
  a gating mode by toggle is instant and certain. The pane is the exception
  (0.6.3): it fills with the shared log's stats, under a note.
- Two processes sharing one session id (an interactive session and a headless
  `--resume`) overwrite each other's entry; the widget follows the latest.
- Stamps are ordered against the toggle by `ts` vs `toggledAtMs` (one host
  clock), and dated at hook start — a call in flight across a toggle reports
  the mode before it.
- Concurrent writers, same session (parallel Bash calls): identical content,
  unique temp names, atomic rename — last write wins, never a torn file.
- Ledger growth on long-lived hosts → count-triggered prune.
- The engine paints the previous row once, before the hook's answer lands:
  on a toggle out of a gating mode the old suffix is on screen for ~12 ms
  (raw bytes: paint, then an erase-to-end-of-line 12 ms later). Not
  removable from the plugin side — the hide answer is already synchronous.
- Hook cost: one short-lived node process per prompt and per session start,
  off the tool path; the gate's Bash spawn is unchanged. Measured 43 ms per
  run on one 4-core aarch64 Linux host (Node 22): about 24 ms is Node
  starting (a script with no imports first runs that late), several ms load
  the three modules, about 4 ms read stdin and write the entry, the rest is
  exit. Runtime, checked 2026-12-07 on Claude Code 2.1.331: the CLI embeds
  Bun, but a command hook cannot reach it — a hook whose command is a bare
  `.ts`, `.js` or `.mjs` path is handed to the shell and exits 126 — so
  `bun` would mean a separate install on PATH. The same hook called
  directly (median of 15 alternating rounds): node 43.5 ms, bun on the same
  file 43.6 ms, bun on a single-file TypeScript port 40.9 ms. Inside a real
  session the engine's own timing of one session-start hook ranged 58–336
  ms for the same command (5 sessions), so the runtime is below its noise.
  Kept `node`.

## Verification

```
node --test evals/reflex/tests/*.test.mjs plugins/reflex/scripts/tests/*.test.mjs
node evals/reflex/run.mjs
claude plugin validate plugins/reflex && claude plugin validate .
node scripts/check-agent-plugin-manifests.mjs
```

End to end, in a disposable interactive session (pty, probe mod, real
Shift+Tab toggles, the branch's plugin loaded with `--plugin-dir`, the
installed copy disabled for that session, reflex state in a fresh temp dir),
read from the **raw terminal bytes** per keypress. The harness is
`evals/reflex/hint-harness/`: `e2e.sh` for the hint row, `pane.sh` and
`screen.py` for the pane.

| start | before any prompt | after a turn | toggle out of a gating mode | other non-gating modes | toggled into a gating mode | next prompt |
| --- | --- | --- | --- | --- | --- | --- |
| auto | hidden | shown | hidden (12 ms flash) | hidden | hidden | shown |
| manual | hidden | hidden | — | hidden | hidden | hidden |
| bypass | hidden | hidden | — | hidden | hidden | — |
| `REFLEX_ALL_MODES=1`, bypass start, whole ring | hidden | hidden in bypass | — | hidden after every toggle until a stamp | — | shown once stamped |

Plus: after `/reload-plugins` in an auto session the suffix is back on the
row (the reloaded module's own answer, not a cached paint); `--resume` of an
auto session's id in manual mode, against the same ledger, writes the
tombstone and draws no suffix.

The pane (0.6.3), same harness with the probe loaded above the plugin and
the screen read back through a small terminal emulation:

| scenario | pane |
| --- | --- |
| fresh auto session, first action `/reflex:health` (no prompt, no Bash call) | the shared log's stats under the note, within a second |
| default-mode session, first action `/reflex:health` | the same — unconfirmed: nothing has reported the mode yet |
| auto session toggled out of auto, then `/reflex:health` | "Gate inactive in the current mode" banner, no stats |
| after one turn (stamp `auto`), `/reflex:health` | live, no note |
| then `/reload-plugins`, `/reflex:health` again | live, no note |

A plugin folder loaded with `--plugin-dir` picks up two engine-generated
files (`tsconfig.json` and `.claude-plugin/types/`); the harness loads
copies, so the checkout is left alone.

## Review gate

An independent read of the diff (a fresh agent, given the code and the plan)
found the security posture of the ledger and hooks sound, and named gaps that
were then fixed or measured: the stale-entry-after-resume gap (#2, fixed with
the tombstone), a re-sync dropped while a poll runs (#4, fixed), the missing
redraw after a poll-tick move (#6, fixed), level-triggered toggle detection
(#7, fixed — and wiring the fix revealed that pill-less renders never reached
the reducer), the pane's "this mode mode" banner (#8, fixed), a vacuous
failstate test (fixed), and doc claims wider than the code (reworded). Its
claim that a toggle out of manual carries no pill (#3) was measured and does
not hold on this build: the toggle render says "manual mode on".

After the 0.6.2 field report (0.6.3): the same gate re-run on the pane
change, tests first — the pane's rule as a pure function, an unconfirmed
pane's compute and its silence, a known non-gating mode parking whatever
the pane held, and the open's re-sync were written first and seen red;
the announce on confirmation (green before and after — what the change
must not lose) and a pane that outlived a reload pin the rest. Then the
five end-to-end pane scenarios above, read from the screen.
