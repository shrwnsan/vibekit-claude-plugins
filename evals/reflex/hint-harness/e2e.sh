#!/usr/bin/env bash
# One end-to-end run of a reflex checkout in a disposable interactive session.
#
#   e2e.sh <label> <seconds> <keys> [-- claude flags...]
#
# Launches `claude` in a pty with a COPY of this checkout's plugins/reflex
# loaded via --plugin-dir (the installed reflex is disabled for that session
# only) and the hint-probe after it, drives it with <keys>, and prints a
# timeline of what the terminal received. Reflex state goes to a FRESH
# directory per run (the real ledger and verdict log are never touched);
# nothing is deleted, and the checkout gets no engine-generated files.
#
#   REFLEX_HINT_WORK=<dir>  where captures and state dirs go (default: a
#                           fresh mktemp dir); the readers look there too
#   REFLEX_HINT_REPO=<dir>  the checkout (default: the one this file is in)
#   REFLEX_DIR=<path>       plugin under test (default: that checkout's
#                           plugins/reflex; "" = the probe alone)
#   E2E_ALLMODES=1          REFLEX_ALL_MODES=1 for the session
#   E2E_STATE=<dir>         reuse an earlier run's state dir — the resume
#                           scenario: --resume <id> --permission-mode default
#
# Keys: a comma-separated "t:TOKEN" schedule. Z = Shift+Tab, DOWN, RET,
# C3 = Ctrl+C, BS, TAB; or raw hex such as x1b5b42. A bare word is typed.
# A new working directory raises the workspace-trust dialog, whose default
# is "No, exit": accept it with 4:DOWN,4.4:RET. Mode cycling needs no prompt;
# a prompt costs a model call.
#
# Local diagnostic tool. Not part of any install; never in CI.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=${REFLEX_HINT_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)}
[ -n "$REPO" ] || { echo "e2e.sh: not inside a git checkout — set REFLEX_HINT_REPO" >&2; exit 2; }
REFLEX_DIR=${REFLEX_DIR-$REPO/plugins/reflex}
label=$1; total=$2; keys=$3; shift 3

WORK=${REFLEX_HINT_WORK:-$(mktemp -d)}
mkdir -p "$WORK/scratch-cwd"
FRESH=0
if [ -n "${E2E_STATE:-}" ]; then
	STATE="$E2E_STATE"
else
	STATE=$(mktemp -d "$WORK/e2e-$label.XXXXXX")
	FRESH=1
fi
printf '%s\n' "$STATE" > "$WORK/$label.state"
# The plugin under test and the probe are loaded from COPIES: a folder
# loaded with --plugin-dir picks up two engine-generated files (tsconfig.json,
# .claude-plugin/types/), which would otherwise land in the checkout.
REFLEX_COPY=""
[ -n "$REFLEX_DIR" ] && { REFLEX_COPY="$STATE/reflex"; [ -d "$REFLEX_COPY" ] || cp -r "$REFLEX_DIR" "$REFLEX_COPY"; }
PROBE="$STATE/hint-probe"
[ -d "$PROBE" ] || cp -r "$HERE/hint-probe" "$PROBE"
# A fresh state is seeded like a real install: a verdict log that exists.
[ "$FRESH" = 1 ] && [ -n "$REFLEX_COPY" ] && echo '{"tool_name":"Bash","tool_input":{"command":"ls"},"permission_mode":"auto","session_id":"seed-session"}' \
	| REFLEX_STATE_FILE="$STATE/failstate.json" REFLEX_LOG="$STATE/verdicts.jsonl" node "$REFLEX_COPY/scripts/reflex-gate.mjs" >/dev/null

# The child is a top-level session of its own: drop this session's nesting
# and identity variables, and anything that ties it to a pane multiplexer.
unset_args=()
for v in CLAUDECODE CLAUDE_CODE_CHILD_NOTES_DIR CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_SESSION_ID CLAUDE_PID CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_SESSION_ATTENDED CLAUDE_JOB_DIR HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH HERDR_BIN_PATH; do
	unset_args+=(--unset-env "$v")
done

(cd "$WORK" && python3 "$HERE/ptydrive.py" --out "$label.raw" --events "$label.events.jsonl" --total "$total" --keys "$keys" \
	--cwd "$WORK/scratch-cwd" "${unset_args[@]}" \
	--set-env "HINT_PROBE_OUT=$STATE/probe.jsonl" --set-env "HINT_PROBE_OUT2=$STATE/classic.jsonl" \
	${E2E_ALLMODES:+--set-env "REFLEX_ALL_MODES=$E2E_ALLMODES"} \
	--set-env "REFLEX_STATE_FILE=$STATE/failstate.json" --set-env "REFLEX_LOG=$STATE/verdicts.jsonl" \
	-- claude ${REFLEX_COPY:+--plugin-dir "$REFLEX_COPY"} --plugin-dir "$PROBE" \
	--settings '{"enabledPlugins":{"reflex@vibekit":false}}' "$@")

echo "=== $label (flags: $*) — work dir: $WORK, state: $STATE ==="
(cd "$WORK" && python3 "$HERE/summ.py" "$label")
echo "--- reflex state (the state dir's own files; the plugin and probe copies live there too) ---"
find "$STATE" -maxdepth 1 -type f | sort | while read -r f; do printf '   %s (%s bytes)\n' "${f#"$STATE"/}" "$(wc -c <"$f")"; done
for f in "$STATE"/session-modes/*.json; do
	[ -f "$f" ] && printf '   ledger %s…: %s\n' "$(basename "$f" .json | cut -c1-8)" "$(tr -d '\n' <"$f")"
done
