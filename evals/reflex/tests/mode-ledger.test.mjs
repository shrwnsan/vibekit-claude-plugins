#!/usr/bin/env node
/**
 * mode-ledger tests — the per-session permission-mode ledger.
 *
 *   node --test evals/reflex/tests/mode-ledger.test.mjs
 *
 * The ledger is the health widget's per-session mode source: the gate and the
 * prompt hook each write `<state dir>/session-modes/<session_id>.json` =
 * `{ mode, ts }`. One file per session, so concurrent sessions never clobber
 * one another (the 0.5.0 box-global stamp's failure mode); a session id only
 * reaches a path after validation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	ledgerDir,
	readSessionMode,
	tombstoneSessionMode,
	validSessionId,
	writeSessionMode,
} from "../../../plugins/reflex/scripts/reflex-mode-ledger.mjs";
import { ledgerDirFor, parseSessionMode, sessionModePath } from "../../../plugins/reflex/scripts/reflex-mod-logic.mjs";

const makeTmp = () => mkdtempSync(join(tmpdir(), "reflex-mode-ledger-"));
const entryPath = (dir, sid) => join(dir, sid + ".json");
// Test isolation: an inherited REFLEX_* knob must not redirect the default-path assertions.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("REFLEX_")));

test("write + read round trip; file 0600, dir 0700", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		assert.equal(dir, join(tmp, "session-modes"), "ledger sits beside the state file");
		assert.equal(writeSessionMode(dir, "sess-a", "auto", 1_700_000_000_000), true);
		assert.deepEqual(readSessionMode(dir, "sess-a"), { mode: "auto", ts: 1_700_000_000_000 });
		assert.equal(statSync(entryPath(dir, "sess-a")).mode & 0o777, 0o600, "entry must be user-private");
		assert.equal(statSync(dir).mode & 0o777, 0o700, "ledger dir must be user-private");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("ledger dir follows the state file, else REFLEX_STATE_FILE, else the default state location", () => {
	assert.equal(ledgerDir(join("/x", "y", "failstate.json")), join("/x", "y", "session-modes"));
	assert.equal(ledgerDir(null, { REFLEX_STATE_FILE: join("/x", "state.json") }), join("/x", "session-modes"));
	assert.equal(ledgerDir(null, cleanEnv()), join(homedir(), ".local", "share", "reflex", "session-modes"));
});

test("session ids are validated before they can touch a path", () => {
	assert.equal(validSessionId("8f2c1d0e-1234-4abc-9def-00112233aabb"), true);
	assert.equal(validSessionId("sess_A-1"), true);
	for (const bad of ["", "../escape", "a/b", "a.b", "x".repeat(129), undefined, 42, null]) {
		assert.equal(validSessionId(bad), false, "accepted " + String(bad));
	}
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		for (const bad of ["", "../escape", "a/b", ".", undefined, 42]) {
			assert.equal(writeSessionMode(dir, bad, "auto"), false, "wrote for invalid id " + String(bad));
			assert.equal(readSessionMode(dir, bad), null, "read for invalid id " + String(bad));
		}
		assert.ok(!existsSync(dir), "an invalid id created the ledger dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a missing or empty mode writes nothing", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		for (const bad of [undefined, null, "", 7, {}]) {
			assert.equal(writeSessionMode(dir, "sess-a", bad), false, "wrote for mode " + String(bad));
		}
		assert.ok(!existsSync(dir), "an empty mode created the ledger dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("each write replaces the entry whole and advances ts; no temp files linger", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		writeSessionMode(dir, "sess-a", "auto", 1_000);
		writeSessionMode(dir, "sess-a", "plan", 2_000);
		assert.deepEqual(readSessionMode(dir, "sess-a"), { mode: "plan", ts: 2_000 });
		assert.deepEqual(readdirSync(dir), ["sess-a.json"]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("read: absent, corrupt, or modeless entries read as null; a missing ts reads as 0", () => {
	const tmp = makeTmp();
	try {
		const dir = join(tmp, "session-modes");
		assert.equal(readSessionMode(dir, "sess-none"), null, "absent entry (and absent dir)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(entryPath(dir, "corrupt"), "{not json");
		writeFileSync(entryPath(dir, "modeless"), JSON.stringify({ ts: 5 }));
		writeFileSync(entryPath(dir, "array"), "[1,2]");
		writeFileSync(entryPath(dir, "nots"), JSON.stringify({ mode: "auto" }) + "\n");
		assert.equal(readSessionMode(dir, "corrupt"), null);
		assert.equal(readSessionMode(dir, "modeless"), null);
		assert.equal(readSessionMode(dir, "array"), null);
		assert.deepEqual(readSessionMode(dir, "nots"), { mode: "auto", ts: 0 });
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

// seed an entry as an earlier writer left it: given ts, given mtime. Written
// directly — through the public writer the 65th seed would prune the rest.
function seed(dir, sid, mode, ts, mtimeMs) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(entryPath(dir, sid), JSON.stringify({ mode, ts }) + "\n");
	utimesSync(entryPath(dir, sid), mtimeMs / 1000, mtimeMs / 1000);
}

test("prune: past 64 entries, entries idle over 6 h go; fresh and small dirs stay", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		const now = 1_700_000_000_000;
		for (let i = 0; i < 70; i++) seed(dir, "stale-" + i, "auto", now, now - 7 * 3600_000);
		for (let i = 0; i < 3; i++) seed(dir, "fresh-" + i, "plan", now, now - 60_000);
		assert.equal(readdirSync(dir).length, 73);
		writeSessionMode(dir, "writer", "auto", now);
		assert.deepEqual(
			readdirSync(dir).sort(),
			["fresh-0.json", "fresh-1.json", "fresh-2.json", "writer.json"],
			"stale entries were not pruned past the threshold",
		);
		// at or under the threshold nothing is pruned, however old
		for (let i = 0; i < 10; i++) seed(dir, "old-" + i, "auto", now, now - 48 * 3600_000);
		writeSessionMode(dir, "writer", "plan", now + 1);
		assert.equal(readdirSync(dir).length, 14, "pruned a small dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("gate side and widget side agree: same dir, same path, same parsed entry", () => {
	// The hooks module cannot import the ledger (no Node there); it rebuilds the
	// path and parses the entry with the pure halves. They must not drift.
	const tmp = makeTmp();
	try {
		const stateFile = join(tmp, "failstate.json");
		const dir = ledgerDir(stateFile);
		assert.equal(dir, ledgerDirFor(stateFile, homedir()));
		assert.equal(ledgerDir(null, { REFLEX_STATE_FILE: stateFile }), ledgerDirFor(stateFile, homedir()));
		writeSessionMode(dir, "sess-agree", "acceptEdits", 42);
		const path = sessionModePath(dir, "sess-agree");
		assert.equal(path, entryPath(dir, "sess-agree"));
		assert.deepEqual(parseSessionMode(readFileSync(path, "utf8")), readSessionMode(dir, "sess-agree"));
		tombstoneSessionMode(dir, "sess-agree", 43);
		assert.deepEqual(parseSessionMode(readFileSync(path, "utf8")), readSessionMode(dir, "sess-agree"));
		assert.equal(parseSessionMode(readFileSync(path, "utf8")).mode, null, "a tombstone reads the same on both sides");
		assert.equal(sessionModePath(dir, "../escape"), null);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a tombstone is written like an entry and reads back as mode null — only through its own function", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		assert.equal(writeSessionMode(dir, "sess-t", "auto", 1_000), true);
		assert.equal(tombstoneSessionMode(dir, "sess-t", 2_000), true);
		assert.deepEqual(readSessionMode(dir, "sess-t"), { mode: null, ts: 2_000 });
		assert.deepEqual(JSON.parse(readFileSync(entryPath(dir, "sess-t"), "utf8")), { mode: null, ts: 2_000 });
		assert.equal(statSync(entryPath(dir, "sess-t")).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(dir), ["sess-t.json"]);
		// a stamp of null/undefined is NOT a tombstone: that is "no mode", and writes nothing
		const before = readFileSync(entryPath(dir, "sess-t"), "utf8");
		assert.equal(writeSessionMode(dir, "sess-t", null, 3_000), false);
		assert.equal(writeSessionMode(dir, "sess-t", undefined, 3_000), false);
		assert.equal(readFileSync(entryPath(dir, "sess-t"), "utf8"), before, "a null mode rewrote the entry");
		// and a tombstone never lands for an unsafe id
		assert.equal(tombstoneSessionMode(dir, "../escape", 1), false);
		assert.ok(!existsSync(join(tmp, "escape.json")));
		// the next real stamp replaces it whole
		writeSessionMode(dir, "sess-t", "plan", 4_000);
		assert.deepEqual(readSessionMode(dir, "sess-t"), { mode: "plan", ts: 4_000 });
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("prune never removes anything but idle regular files directly inside the ledger dir", () => {
	const tmp = makeTmp();
	try {
		const dir = ledgerDir(join(tmp, "failstate.json"));
		const now = 1_700_000_000_000;
		const old = now - 7 * 3600_000;
		for (let i = 0; i < 70; i++) seed(dir, "stale-" + i, "auto", now, old);
		// non-entries, all idle well past the prune age
		mkdirSync(join(dir, "a-directory"));
		utimesSync(join(dir, "a-directory"), old / 1000, old / 1000);
		const outside = join(tmp, "outside.txt");
		writeFileSync(outside, "keep me");
		symlinkSync(outside, join(dir, "a-symlink"));
		utimesSync(join(dir, "a-symlink"), old / 1000, old / 1000);
		seed(dir, "live", "auto", now, now - 1000);
		writeSessionMode(dir, "writer", "auto", now);
		const left = readdirSync(dir).sort();
		assert.deepEqual(left, ["a-directory", "a-symlink", "live.json", "writer.json"], "pruned a non-entry, or a live one");
		assert.equal(readFileSync(outside, "utf8"), "keep me", "prune followed a symlink out of the ledger dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("an unwritable ledger dir fails closed: false and null, no throw", () => {
	const tmp = makeTmp();
	try {
		const blocker = join(tmp, "blocker");
		writeFileSync(blocker, "x"); // a regular file where the dir should be
		const dir = join(blocker, "session-modes");
		assert.equal(writeSessionMode(dir, "sess-a", "auto"), false);
		assert.equal(readSessionMode(dir, "sess-a"), null);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
