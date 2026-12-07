# reflex hint harness

Drives a disposable interactive Claude Code session through a pty, so a
`ui.render` hook can be tested without a person at the keyboard. Built to
verify the per-session mode tracker (#214): `node --test` cannot exercise
`ui.render`, and what a hook returns is not what the terminal receives.

Not part of any install and never in CI. It launches real sessions under the
current login, and a run that submits a prompt spends a model call.

## What is here

| File | Role |
| --- | --- |
| `hint-probe/` | A pass-through mod. Records every `PromptHint` render's raw props, and the mode fields of the classic `SessionStart` / `UserPromptSubmit` envelopes, to files. |
| `ptydrive.py` | The pty driver. Answers the terminal queries a TUI makes, sends keys on a schedule, logs every output chunk with a timestamp, and exits the session. |
| `e2e.sh` | One run: a fresh state directory with a seeded verdict log, the installed reflex disabled for that session, this checkout's `plugins/reflex` loaded with `--plugin-dir`, then a timeline. |
| `summ.py`, `window.py` | Turn a capture into a timeline: keys, turn boundaries, and the screen writes that show or erase a mode pill or the reflex tail. `window.py` takes a time range and also lists each hook call. |

## Use

```bash
export REFLEX_HINT_WORK=$(mktemp -d)   # captures and state dirs; nothing here is deleted
evals/reflex/hint-harness/e2e.sh toggle 22 "4:DOWN,4.4:RET,9:Z,13:Z"   # accept trust, then two toggles
evals/reflex/hint-harness/window.py toggle 8.9 13.6                    # what the screen got, per keypress
```

Keys are a comma-separated `t:TOKEN` schedule. `Z` is Shift+Tab, `DOWN`,
`RET`, `C3` Ctrl+C, `BS`, `TAB`; `x1b5b42` is raw hex; a bare word is typed.
A new working directory raises the workspace-trust dialog, whose default is
"No, exit" — `4:DOWN,4.4:RET` accepts it. Mode cycling needs no prompt.

| Variable | Effect |
| --- | --- |
| `REFLEX_HINT_WORK` | Where captures and state go (default: a fresh `mktemp -d`). The readers look there. |
| `REFLEX_HINT_REPO` | The checkout (default: the one this file is in). |
| `REFLEX_DIR` | The plugin under test (default: the checkout's `plugins/reflex`; `""` runs the probe alone). |
| `E2E_ALLMODES=1` | `REFLEX_ALL_MODES=1` for the session. |
| `E2E_STATE=<dir>` | Reuse an earlier run's state directory — the resume scenario: `--resume <id> --permission-mode default`. |

## Read the screen, not the hook

Judge a display fix by what the terminal received, per keypress, including
the erase sequences — `ERASE from col N` is a row being cleared from that
column. Two runs of the tracker fix passed on the hook's return value while
the screen still showed the old suffix.

Hook-chain order is `--plugin-dir` order: the probe is loaded after the
plugin under test, so it records the props as that plugin left them. For the
engine's own props, run the probe alone.

## What a run leaves behind

- Transcripts under `~/.claude/projects/`, one per session (about 250 KB
  each), in a folder named after the working directory.
- Prompt-history lines in `~/.claude/history.jsonl`, scoped to that folder.
- In any plugin folder loaded with `--plugin-dir`, two engine-generated
  files: `tsconfig.json` and `.claude-plugin/types/`. Trash them before
  committing.
- The capture and state directories under `REFLEX_HINT_WORK`. They hold
  session ids; keep them local.

## What it established (engine build 2.1.331)

- A mode toggle renders `PromptHint` twice: the first `hint` is the previous
  mode's pill text, the second is pill-less. Outside toggles `hint` is
  pill-less in every mode.
- A rewritten `hint` cannot be taken back when the engine's own text is
  empty; the `tail` slot is redrawn from every hook answer.
- Timers fire during a turn. Plugin reload does not fire classic
  `SessionStart`. `UserPromptSubmit` carries `permission_mode`.

The design that follows from this is in
`docs/2026-12-04-reflex-mode-ledger-plan.md`.
