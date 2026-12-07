#!/usr/bin/env node
/**
 * reflex-mode-ledger — the per-session permission-mode ledger (I/O side).
 *
 * The health widget's mode source. Permission mode is per-session, and a mod
 * has no `$` read for it (the one event input that names it, `agent.spawn`,
 * fires only when a subagent is spawned): the only per-session source is
 * classic hook stdin, which names `permission_mode` on PreToolUse,
 * UserPromptSubmit and Stop. The gate (every Bash call) and the
 * prompt hook each write this session's entry here; the widget reads the one
 * keyed by its own `$.session.id()` — through `$`, using the pure halves of
 * this contract (ledgerDirFor, sessionModePath, parseSessionMode) from
 * reflex-mod-logic.mjs, since the hooks module has no Node to import this file.
 *
 * One file per session — `<state dir>/session-modes/<session_id>.json` =
 * `{ mode, ts }`, 0600 in a 0700 dir, written by temp file + rename — so
 * concurrent sessions never clobber one another. (The 0.5.0–0.6.1 box-global
 * `failstate.json` stamp was overwritten by whichever session last ran Bash,
 * which on a multi-session host is never reliably this one.)
 *
 * A session id outlives a process: `claude --resume` keeps it and starts in
 * its launch mode. So the SessionStart hook writes a TOMBSTONE
 * (`{ "mode": null }`) when a new process takes a session over — whatever an
 * earlier process stamped no longer describes it.
 *
 * `ts` is the write time and advances on every write: the widget compares it
 * against the moment it saw a mode toggle, so a stamp written BEFORE the
 * toggle is never mistaken for the mode after it.
 *
 * Everything here fails closed: a bad session id, an unwritable directory or
 * a corrupt entry reads as "no entry" — the widget then simply keeps its last
 * verdict. Display accounting must never break gating or the prompt.
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { ledgerDirFor, parseSessionMode, validSessionId } from "./reflex-mod-logic.mjs";

// Prune past this many entries: files idle longer than PRUNE_IDLE_MS go. Each
// write refreshes the live session's mtime, so "idle" means "session ended".
const PRUNE_OVER = 64;
const PRUNE_IDLE_MS = 6 * 60 * 60 * 1000;

/** Where the ledger lives: beside the failstate file, so REFLEX_STATE_FILE relocates both. */
export function ledgerDir(stateFile = null, env = process.env) {
	return ledgerDirFor(stateFile ?? env.REFLEX_STATE_FILE, homedir());
}

export { validSessionId };

/** This session's last stamped mode and when — `mode: null` for a tombstone — or null when there is no usable entry. */
export function readSessionMode(dir, sessionId) {
	try {
		return validSessionId(sessionId) ? parseSessionMode(readFileSync(`${dir}/${sessionId}.json`, "utf8")) : null;
	} catch {
		return null; // absent or unreadable: no entry
	}
}

/** Stamp `mode` for `sessionId`. Returns whether an entry landed. */
export function writeSessionMode(dir, sessionId, mode, now = Date.now()) {
	if (typeof mode !== "string" || !mode) return false;
	return writeEntry(dir, sessionId, mode, now);
}

/** A new process took this session over: its mode is unseen until it reports one. */
export function tombstoneSessionMode(dir, sessionId, now = Date.now()) {
	return writeEntry(dir, sessionId, null, now);
}

function writeEntry(dir, sessionId, mode, now) {
	if (!validSessionId(sessionId)) return false;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// Unique temp name per process: parallel calls from one session (and
		// the prompt hook racing a Bash call) each rename their own file over
		// the entry — identical content, never a torn read.
		const tmp = `${dir}/.${sessionId}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ mode, ts: now }) + "\n", { mode: 0o600 });
			renameSync(tmp, `${dir}/${sessionId}.json`);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
		prune(dir, now);
		return true;
	} catch {
		return false;
	}
}

function prune(dir, now) {
	try {
		const names = readdirSync(dir);
		if (names.length <= PRUNE_OVER) return;
		for (const name of names) {
			const p = `${dir}/${name}`;
			try {
				// lstat: only ever an idle REGULAR file directly inside the
				// ledger dir goes. A directory, a symlink (not followed), a
				// socket — anything that is not an entry — is left alone.
				const st = lstatSync(p);
				if (st.isFile() && now - st.mtimeMs > PRUNE_IDLE_MS) rmSync(p, { force: true });
			} catch {
				/* a file that vanished or will not stat is not worth a stamp failing */
			}
		}
	} catch {
		/* pruning is hygiene */
	}
}
