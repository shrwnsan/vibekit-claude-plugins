#!/usr/bin/env node
/**
 * reflex-stamp-mode — prompt and session-start hooks for the widget's mode
 * ledger.
 *
 *   UserPromptSubmit  the envelope carries `permission_mode` and `session_id`
 *                     (SessionStart's carries no mode on this build): stamp
 *                     this session's entry (reflex-mode-ledger.mjs), so the
 *                     widget knows its session's mode from the start of every
 *                     turn — in every mode, since the gate itself only runs on
 *                     Bash calls and exits before stamping when disabled.
 *   SessionStart      a new process has the session: write a TOMBSTONE, so a
 *                     stamp from an earlier process is not trusted for this
 *                     one (a resume keeps the session id and starts in its
 *                     launch mode). Compaction is the one source that keeps
 *                     the process — nothing to forget there.
 *
 * Observability only: it never decides anything, prints nothing, and always
 * exits 0 — a broken stamp must not touch the prompt or the session. Bad
 * stdin, a missing mode or session id, or an unwritable ledger all mean "no
 * entry", and the widget keeps its last verdict.
 */
import { ledgerDir, tombstoneSessionMode, writeSessionMode } from "./reflex-mode-ledger.mjs";

// The stamp's time is when this hook STARTED, not when it wrote: a hook that
// was already running when the user toggled the mode reports the mode before
// the toggle, and a later ts would let the widget read it as the mode after.
const startedAt = Date.now();

try {
	let raw = "";
	for await (const chunk of process.stdin) raw += chunk;
	const input = JSON.parse(raw);
	const dir = ledgerDir();
	if (input?.hook_event_name === "SessionStart") {
		if (input?.source !== "compact") tombstoneSessionMode(dir, input?.session_id, startedAt);
	} else {
		writeSessionMode(dir, input?.session_id, input?.permission_mode ?? input?.permissionMode, startedAt);
	}
} catch {
	/* never break the prompt */
}
