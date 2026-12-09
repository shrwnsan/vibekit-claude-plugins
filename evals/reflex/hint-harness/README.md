# reflex display harness

Drives a disposable interactive Claude Code session through a pty, so a
`ui.render` hook can be tested without a person at the keyboard — the hint
row and the `/reflex:health` pane. Built to verify the per-session mode
tracker (#214) and the pane fix (#215): `node --test` cannot exercise
`ui.render`, and what a hook returns is not what the terminal receives.

Not part of any install and never in CI. It launches real sessions under the
current login, and a run that submits a prompt spends a model call.

## What is here

| File | Role |
| --- | --- |
| `hint-probe/` | A pass-through mod. Records every `PromptHint` render's raw props, and the mode fields of the classic `SessionStart` / `UserPromptSubmit` envelopes, to files. |
| `pane-probe/` | A pass-through mod that records when the health command runs and when its pane renders, plus the mode fields of the classic envelopes a typed command fires (including `UserPromptExpansion`). |
| `ptydrive.py` | The pty driver. Answers the terminal queries a TUI makes, sends keys on a schedule, logs every output chunk with a timestamp, and exits the session. |
| `e2e.sh` | One run for the hint row: a fresh state directory with a seeded verdict log, the installed reflex disabled for that session, a copy of this checkout's `plugins/reflex` loaded with `--plugin-dir`, then a timeline. |
| `pane.sh` | One run for the pane: the same session, the probe loaded BEFORE the plugin's copy, then what was recorded and the pane as it stood at the end (`pane-report.mjs`). |
| `summ.py`, `window.py` | Turn a capture into a timeline: keys, turn boundaries, and the screen writes that show or erase a mode pill or the reflex tail. `window.py` takes a time range and also lists each hook call. |
| `screen.py` | The screen a session had drawn at a given moment — a small terminal emulation over the logged output chunks. |

## Use

```bash
export REFLEX_HINT_WORK=$(mktemp -d)   # captures and state dirs; nothing here is deleted
evals/reflex/hint-harness/e2e.sh toggle 22 "4:DOWN,4.4:RET,9:Z,13:Z"                                  # hint row: accept trust, then two toggles
evals/reflex/hint-harness/window.py toggle 8.9 13.6                                                   # what the screen got, per keypress
evals/reflex/hint-harness/pane.sh first-open 13 "4:DOWN,4.4:RET,7:/reflex:health,7.8:RET" --permission-mode auto
python3 evals/reflex/hint-harness/screen.py "$REFLEX_HINT_WORK/pane-first-open.events.jsonl" end "Reflex gate health"
```

Keys are a comma-separated `t:TOKEN` schedule. `Z` is Shift+Tab, `DOWN`,
`RET`, `C3` Ctrl+C, `ESC`, `BS`, `TAB`; `x1b5b42` is raw hex; a bare word
is typed (a slash command included). A new working directory raises the
workspace-trust dialog, whose default is "No, exit" — `4:DOWN,4.4:RET`
accepts it. Mode cycling and opening the pane need no prompt. A pane opened
with focus takes the keys: send `ESC` before typing the next command.

| Variable | Effect |
| --- | --- |
| `REFLEX_HINT_WORK` | Where captures and state go (default: a fresh `mktemp -d`). The readers look there. |
| `REFLEX_HINT_REPO` | The checkout (default: the one this file is in). |
| `REFLEX_DIR` | The plugin under test (default: the checkout's `plugins/reflex`; `""` runs the hint probe alone). |
| `E2E_ALLMODES=1` | `REFLEX_ALL_MODES=1` for the session. |
| `E2E_STATE=<dir>` | `e2e.sh` only: reuse an earlier run's state directory — the resume scenario: `--resume <id> --permission-mode default`. |

Both scripts load the plugin under test and their probe from copies inside
the state directory. The start mode is whatever the flags say: add
`--permission-mode auto` or `--permission-mode default`.

`screen.py` takes a moment in seconds since the session started (or `end`)
and, optionally, a regex: with one it prints the rows around the first
match. Stripping escape sequences without following the cursor gives one
unreadable line — the interface positions, it does not newline.

## Read the screen, not the hook

Judge a display fix by what the terminal received. For the hint row, per
keypress and including the erase sequences — `ERASE from col N` is a row
being cleared from that column. Two runs of the tracker fix passed on the
hook's return value while the screen still showed the old suffix. For the
pane, the screen as of a moment is enough.

Hook-chain order is `--plugin-dir` order. For the hint row the probe is
loaded after the plugin under test, so it records the props as that plugin
left them (for the engine's own props, run the probe alone). For the pane it
is loaded first: a hook that answers an event without `next()` hides it from
every plugin beneath — the engine's debug log says "answered command.run
without next() … nothing beneath it ran for this dispatch".

## What a run leaves behind

- Transcripts under `~/.claude/projects/`, one per session that got a
  prompt (about 250 KB each), in a folder named after the working directory.
- Prompt-history lines in `~/.claude/history.jsonl`, scoped to that folder.
- The capture and state directories under `REFLEX_HINT_WORK`. They hold
  session ids; keep them local.

The checkout itself is left alone. A plugin folder loaded with
`--plugin-dir` picks up two engine-generated files (`tsconfig.json` and
`.claude-plugin/types/`) — which is why both scripts load copies.

## What it established (engine build 2.1.331)

- A mode toggle renders `PromptHint` twice: the first `hint` is the previous
  mode's pill text, the second is pill-less. Outside toggles `hint` is
  pill-less in every mode.
- A rewritten `hint` cannot be taken back when the engine's own text is
  empty; the `tail` slot is redrawn from every hook answer.
- A typed `/reflex:health`, answered by the mod's `command.run` hook, fires
  no classic hook and starts no turn — probes on `SessionStart`,
  `UserPromptSubmit`, `UserPromptExpansion`, `PreToolUse` and `Stop`
  recorded only `SessionStart`.
- Timers fire during a turn. Plugin reload does not fire classic
  `SessionStart`. `UserPromptSubmit` carries `permission_mode`.

The design that follows from this is in
`docs/2026-12-04-reflex-mode-ledger-plan.md`.
