#!/usr/bin/env bash
# One run of the /reflex:health pane in a disposable interactive session.
#
#   pane.sh <label> <seconds> <keys> [-- claude flags...]
#
# The same kind of session as e2e.sh, for the pane instead of the hint row.
# The plugin under test and the pane-probe are loaded from COPIES, so the
# checkout gets none of the files a folder picks up when loaded with
# --plugin-dir, and the probe is loaded BEFORE the plugin's copy: a hook that
# answers an event without next() hides it from every plugin beneath it, so
# a probe loaded after the plugin sees nothing of /reflex:health.
#
# Prints the keys, the classic hook envelopes, the probe's records, this
# session's ledger entry, and the pane as it stood at the end of the run.
#
#   REFLEX_HINT_WORK, REFLEX_HINT_REPO, REFLEX_DIR, E2E_ALLMODES: as for e2e.sh.
#
# A new working directory raises the workspace-trust dialog, whose default is
# "No, exit": accept it with 4:DOWN,4.4:RET. Opening the pane needs no
# prompt; a key schedule that submits one costs a model call. A pane opened
# with focus takes the keys: send ESC before typing the next command.
#
# Local diagnostic tool. Not part of any install; never in CI.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=${REFLEX_HINT_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)}
[ -n "$REPO" ] || { echo "pane.sh: not inside a git checkout — set REFLEX_HINT_REPO" >&2; exit 2; }
REFLEX_DIR=${REFLEX_DIR-$REPO/plugins/reflex}
[ -f "$REFLEX_DIR/hooks/hooks.json" ] || { echo "pane.sh: no plugin at '$REFLEX_DIR' — set REFLEX_DIR" >&2; exit 2; }
label=$1; total=$2; keys=$3; shift 3

WORK=${REFLEX_HINT_WORK:-$(mktemp -d)}
mkdir -p "$WORK/scratch-cwd"
STATE=$(mktemp -d "$WORK/pane-$label.XXXXXX")
printf '%s\n' "$STATE" > "$WORK/pane-$label.state"
PLUGIN="$STATE/reflex"
cp -r "$REFLEX_DIR" "$PLUGIN"
PROBE="$STATE/pane-probe"
cp -r "$HERE/pane-probe" "$PROBE"
# Seed the isolated state like a real install: a verdict log that exists.
echo '{"tool_name":"Bash","tool_input":{"command":"ls"},"permission_mode":"auto","session_id":"seed-session"}' \
	| REFLEX_STATE_FILE="$STATE/failstate.json" REFLEX_LOG="$STATE/verdicts.jsonl" node "$PLUGIN/scripts/reflex-gate.mjs" >/dev/null

# The child is a top-level session of its own: drop this session's nesting
# and identity variables, and anything that ties it to a pane multiplexer.
unset_args=()
for v in CLAUDECODE CLAUDE_CODE_CHILD_NOTES_DIR CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_SESSION_ID CLAUDE_PID CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_SESSION_ATTENDED CLAUDE_JOB_DIR HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH HERDR_BIN_PATH; do
	unset_args+=(--unset-env "$v")
done

(cd "$WORK" && python3 "$HERE/ptydrive.py" --out "pane-$label.raw" --events "pane-$label.events.jsonl" --total "$total" --keys "$keys" \
	--cwd "$WORK/scratch-cwd" "${unset_args[@]}" \
	--set-env "PANE_PROBE_OUT=$STATE/mod.jsonl" --set-env "HINT_PROBE_OUT2=$STATE/classic.jsonl" \
	${E2E_ALLMODES:+--set-env "REFLEX_ALL_MODES=$E2E_ALLMODES"} \
	--set-env "REFLEX_STATE_FILE=$STATE/failstate.json" --set-env "REFLEX_LOG=$STATE/verdicts.jsonl" \
	-- claude --plugin-dir "$PROBE" --plugin-dir "$PLUGIN" \
	--settings '{"enabledPlugins":{"reflex@vibekit":false}}' --debug-file "$STATE/debug.log" "$@")

echo "=== $label (flags: $*) — work dir: $WORK, state: $STATE ==="
node "$HERE/pane-report.mjs" "$WORK/pane-$label.events.jsonl" "$STATE"
echo "--- pane on screen at the end of the run ---"
python3 "$HERE/screen.py" "$WORK/pane-$label.events.jsonl" end "Reflex gate health" | cut -c1-200
