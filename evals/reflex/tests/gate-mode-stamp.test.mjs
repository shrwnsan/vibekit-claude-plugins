#!/usr/bin/env node
/**
 * gate-mode-stamp tests — the per-session permission-mode ledger.
 *
 *   node --test evals/reflex/tests/gate-mode-stamp.test.mjs
 *
 * Permission mode is per-session and a mod cannot read it in-process; classic
 * hook stdin carries it (UserPromptSubmit, Stop, PreToolUse). The gate stamps
 * this session's ledger entry on every gated-or-not Bash call, the prompt hook
 * stamps it at every prompt, the SessionStart hook writes a tombstone when a
 * new process takes the session over, and the widget reads the entry keyed by
 * its own session id. This replaces the 0.5.0 box-global `failstate.json` stamp, which
 * any concurrent session overwrote — and the 0.5.1 pin that prompt-shaped
 * input stamps nothing, which encoded a misdiagnosis (the prompt input does
 * carry `permission_mode`; the hook's `--observe-mode` flag was never
 * implemented).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSessionMode } from "../../../plugins/reflex/scripts/reflex-mode-ledger.mjs";

function childEnv(env) {
	// Test isolation: strip every inherited REFLEX_* knob before applying the
	// test's own env. The gate's precedence is env > config > defaults, so a
	// single REFLEX_THRESHOLD_DENY exported in the session environment silently
	// rewires every threshold test.
	const clean = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!k.startsWith("REFLEX_")) clean[k] = v;
	}
	return { ...clean, ...env };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "..", "..", "..", "plugins", "reflex", "scripts");
const GATE = join(SCRIPTS, "reflex-gate.mjs");
const STAMP = join(SCRIPTS, "reflex-stamp-mode.mjs");
const HOOKS_JSON = join(HERE, "..", "..", "..", "plugins", "reflex", "hooks", "hooks.json");

const makeTmp = () => mkdtempSync(join(tmpdir(), "reflex-mode-stamp-"));
// async spawn only (never spawnSync): a hung child must not wedge the runner
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(script, env, payload, { raw = null, args = [], delayMs = 0 } = {}) {
	return new Promise((resolve) => {
		const spawnedAt = Date.now();
		const child = spawn("node", [script, ...args], { env: childEnv(env), stdio: ["pipe", "pipe", "pipe"] });
		let out = "", err = "", fedAt = null;
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (err += c));
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000 + delayMs);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ status: code, stdout: out, stderr: err, spawnedAt, fedAt, exitedAt: Date.now() });
		});
		child.stdin.on("error", () => {}); // EPIPE if the script exits before reading
		// delayMs: hold the envelope back, so "when the hook started" and
		// "when it read stdin" are tellable apart. fedAt is when it was handed over.
		setTimeout(() => {
			fedAt = Date.now();
			child.stdin.end(raw ?? JSON.stringify(payload));
		}, delayMs);
	});
}

// opts: { delayMs } — or, as older cases pass it, the argv array itself
const runGate = (env, payload, opts = {}) => run(GATE, env, payload, Array.isArray(opts) ? { args: opts } : { args: [], ...opts });
const runStamp = (env, payload, opts) => run(STAMP, env, payload, opts);

const ENV = (tmp) => ({ REFLEX_LOG: join(tmp, "verdicts.jsonl"), REFLEX_STATE_FILE: join(tmp, "failstate.json") });
const ledger = (tmp) => join(tmp, "session-modes");
const bashCall = (mode, sessionId, command = "ls") => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, permission_mode: mode, session_id: sessionId });
const prompt = (mode, sessionId) => ({ hook_event_name: "UserPromptSubmit", prompt: "list the files", permission_mode: mode, session_id: sessionId });

test("every gated-or-not Bash call stamps this session's mode — non-auto too", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), bashCall("default", "sess-default"));
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "default mode must stay silent");
		const entry = readSessionMode(ledger(tmp), "sess-default");
		assert.equal(entry?.mode, "default", "non-gated call did not stamp its session");
		assert.ok(Number.isFinite(entry.ts) && entry.ts > 0, "stamp ts missing");
		assert.equal(statSync(join(ledger(tmp), "sess-default.json")).mode & 0o777, 0o600, "ledger entry must be user-private");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "non-gated call wrote verdict lines");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a gated (auto) call stamps the same ledger and logs its verdict", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), bashCall("auto", "sess-auto"));
		assert.equal(r.status, 0);
		assert.equal(readSessionMode(ledger(tmp), "sess-auto")?.mode, "auto");
		assert.ok(existsSync(join(tmp, "verdicts.jsonl")), "auto-mode call did not log its verdict");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("sessions never clobber one another: one entry each", async () => {
	const tmp = makeTmp();
	try {
		await runGate(ENV(tmp), bashCall("auto", "sess-A"));
		await runGate(ENV(tmp), bashCall("plan", "sess-B"));
		await runGate(ENV(tmp), bashCall("auto", "sess-A"));
		assert.equal(readSessionMode(ledger(tmp), "sess-A")?.mode, "auto", "a later session overwrote sess-A's mode");
		assert.equal(readSessionMode(ledger(tmp), "sess-B")?.mode, "plan");
		assert.deepEqual(readdirSync(ledger(tmp)).sort(), ["sess-A.json", "sess-B.json"]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("ts advances on every call, so a pre-toggle stamp is tellable from a post-toggle one", async () => {
	const tmp = makeTmp();
	try {
		await runGate(ENV(tmp), bashCall("auto", "sess-t"));
		const first = readSessionMode(ledger(tmp), "sess-t").ts;
		await sleep(5);
		await runGate(ENV(tmp), bashCall("auto", "sess-t"));
		const second = readSessionMode(ledger(tmp), "sess-t").ts;
		assert.equal(readSessionMode(ledger(tmp), "sess-t").mode, "auto");
		assert.ok(second > first, `unchanged mode did not re-stamp (${first} → ${second})`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("no box-global mode stamp is written any more — failstate.json is left exactly as it was", async () => {
	// Seed the file the 0.5.0–0.6.1 stamp lived in (with a stale mode of its
	// own): neither kind of call may touch it. A gated-or-not call returns
	// before any failstate save, so "unchanged" is the whole assertion.
	const tmp = makeTmp();
	try {
		const state = join(tmp, "failstate.json");
		const seeded = JSON.stringify({ mode: "plan", modeAtMs: 1, typesafe: { count: 2, since: 3 } }, null, 2) + "\n";
		writeFileSync(state, seeded);
		await runGate(ENV(tmp), bashCall("default", "sess-p"));
		await runGate(ENV(tmp), bashCall("auto", "sess-p"));
		await runStamp(ENV(tmp), prompt("plan", "sess-p"));
		assert.equal(readFileSync(state, "utf8"), seeded, "failstate.json was rewritten — a box-global mode is back, or a stamp landed in it");
		assert.equal(readSessionMode(ledger(tmp), "sess-p")?.mode, "plan", "the per-session ledger is where the mode went");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a stamp carries when the hook STARTED, not when it wrote: a call already running across a mode toggle reports the mode before it", async () => {
	const tmp = makeTmp();
	try {
		// The envelope is held back for DELAY after the process starts. A stamp
		// dated at the hook's start predates it; one dated at the write follows
		// it. DELAY leaves node's boot (about 25 ms here, 70 ms on a loaded CI
		// runner) an order of magnitude of room. An earlier bound was derived
		// from the exit time instead and left that boot about 30 ms — it failed
		// on a slow runner by 1 ms.
		const DELAY = 1000;
		const gate = await runGate(ENV(tmp), bashCall("auto", "sess-when"), { delayMs: DELAY });
		assert.equal(gate.status, 0);
		const gateTs = readSessionMode(ledger(tmp), "sess-when").ts;
		assert.ok(gateTs >= gate.spawnedAt && gateTs < gate.fedAt, `gate stamp ${gateTs} is not older than its envelope (spawned ${gate.spawnedAt}, fed ${gate.fedAt}, exited ${gate.exitedAt})`);
		const hook = await runStamp(ENV(tmp), prompt("plan", "sess-when"), { delayMs: DELAY });
		const hookTs = readSessionMode(ledger(tmp), "sess-when").ts;
		assert.ok(hookTs >= hook.spawnedAt && hookTs < hook.fedAt, `prompt stamp ${hookTs} is not older than its envelope (spawned ${hook.spawnedAt}, fed ${hook.fedAt}, exited ${hook.exitedAt})`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("SessionStart: a new process has the session → a tombstone replaces whatever an earlier process stamped", async () => {
	// A resumed session keeps its id but starts in its launch mode; the entry
	// an earlier process left must not be trusted for this one.
	for (const source of ["resume", "startup", "fork", "somethingNew"]) {
		const tmp = makeTmp();
		try {
			await runStamp(ENV(tmp), prompt("auto", "sess-r"));
			assert.equal(readSessionMode(ledger(tmp), "sess-r")?.mode, "auto");
			const start = { hook_event_name: "SessionStart", source, session_id: "sess-r" };
			const r = await runStamp(ENV(tmp), start);
			assert.equal(r.status, 0, source);
			assert.equal(r.stdout + r.stderr, "", source);
			assert.deepEqual(readSessionMode(ledger(tmp), "sess-r"), { mode: null, ts: readSessionMode(ledger(tmp), "sess-r").ts }, `${source}: not tombstoned`);
			assert.equal(JSON.parse(readFileSync(join(ledger(tmp), "sess-r.json"), "utf8")).mode, null, source);
			assert.equal(statSync(join(ledger(tmp), "sess-r.json")).mode & 0o777, 0o600, source);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}
});

test("SessionStart by compaction keeps the entry — the process and its mode did not change", async () => {
	const tmp = makeTmp();
	try {
		await runStamp(ENV(tmp), prompt("auto", "sess-c"));
		const before = readFileSync(join(ledger(tmp), "sess-c.json"), "utf8");
		const r = await runStamp(ENV(tmp), { hook_event_name: "SessionStart", source: "compact", session_id: "sess-c" });
		assert.equal(r.status, 0);
		assert.equal(readFileSync(join(ledger(tmp), "sess-c.json"), "utf8"), before, "compaction rewrote the entry");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("SessionStart with no session id, or an unsafe one, writes nothing", async () => {
	const tmp = makeTmp();
	try {
		for (const bad of [undefined, "", "../escape", 42]) {
			const r = await runStamp(ENV(tmp), { hook_event_name: "SessionStart", source: "resume", session_id: bad });
			assert.equal(r.status, 0);
			assert.equal(r.stdout + r.stderr, "");
		}
		assert.ok(!existsSync(ledger(tmp)), "a SessionStart without a safe session id created the ledger");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("input without a session id or without a mode writes nothing", async () => {
	const tmp = makeTmp();
	try {
		const noSid = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, permission_mode: "auto" };
		const noMode = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, session_id: "sess-x" };
		assert.equal((await runGate(ENV(tmp), noSid)).status, 0);
		assert.equal((await runGate(ENV(tmp), noMode)).status, 0);
		assert.equal((await runStamp(ENV(tmp), { hook_event_name: "UserPromptSubmit", prompt: "x", session_id: "sess-x" })).status, 0);
		assert.ok(!existsSync(ledger(tmp)), "a stamp was written without a session id or a mode");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("a session id that is not a safe file name writes nothing", async () => {
	const tmp = makeTmp();
	try {
		for (const bad of ["../escape", "a/b", "", ".", 42]) {
			const r = await runGate(ENV(tmp), bashCall("auto", bad));
			assert.equal(r.status, 0, "gate must exit clean for id " + String(bad));
			const s = await runStamp(ENV(tmp), prompt("auto", bad));
			assert.equal(s.status, 0, "stamp must exit clean for id " + String(bad));
		}
		assert.ok(!existsSync(ledger(tmp)), "an unsafe session id created the ledger");
		assert.ok(!existsSync(join(tmp, "..", "escape.json")), "an unsafe session id escaped the ledger dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("prompt hook: a UserPromptSubmit envelope stamps the session, silently", async () => {
	const tmp = makeTmp();
	try {
		const r = await runStamp(ENV(tmp), prompt("plan", "sess-prompt"));
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "a UserPromptSubmit hook must answer nothing");
		assert.equal(r.stderr, "", "a UserPromptSubmit hook must not warn");
		assert.deepEqual(readSessionMode(ledger(tmp), "sess-prompt")?.mode, "plan");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("prompt hook: empty, corrupt, or modeless stdin stays silent and writes nothing", async () => {
	const tmp = makeTmp();
	try {
		for (const raw of ["", "{", "null", JSON.stringify({ session_id: "sess-q" }), JSON.stringify({ prompt: "x", permission_mode: "auto" })]) {
			const r = await runStamp(ENV(tmp), null, { raw });
			assert.equal(r.status, 0, "exit for stdin " + JSON.stringify(raw));
			assert.equal(r.stdout + r.stderr, "", "output for stdin " + JSON.stringify(raw));
		}
		assert.ok(!existsSync(ledger(tmp)), "a bad envelope created the ledger");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("prompt hook: an unwritable ledger still exits 0 and silent (never breaks the prompt)", async () => {
	const tmp = makeTmp();
	try {
		const blocker = join(tmp, "blocker");
		writeFileSync(blocker, "x");
		const env = { REFLEX_STATE_FILE: join(blocker, "failstate.json") };
		const r = await runStamp(env, prompt("auto", "sess-w"));
		assert.equal(r.status, 0);
		assert.equal(r.stdout + r.stderr, "");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("prompt hook: parallel stamps for one session leave one valid entry and no temp files", async () => {
	const tmp = makeTmp();
	try {
		const env = ENV(tmp);
		const runs = Array.from({ length: 12 }, (_, i) => runStamp(env, prompt(i % 2 ? "auto" : "plan", "sess-par")));
		const results = await Promise.all(runs);
		assert.ok(results.every((r) => r.status === 0 && r.stdout === "" && r.stderr === ""));
		const names = readdirSync(ledger(tmp));
		assert.deepEqual(names, ["sess-par.json"], "temp files lingered: " + names.join(", "));
		const entry = JSON.parse(readFileSync(join(ledger(tmp), "sess-par.json"), "utf8"));
		assert.ok(entry.mode === "auto" || entry.mode === "plan", "torn entry: " + JSON.stringify(entry));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("hooks.json registers the stamps and no stale --observe-mode registration", () => {
	const hooks = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
	const registered = (event) => (hooks.hooks?.[event] ?? []).flatMap((h) => h.hooks ?? []).map((h) => h.command);
	const STAMP = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-stamp-mode.mjs"';
	assert.deepEqual(registered("UserPromptSubmit"), [STAMP], "UserPromptSubmit must run the mode stamp alone");
	assert.deepEqual(registered("SessionStart"), [STAMP], "SessionStart must run the mode stamp alone (the resume tombstone)");
	assert.deepEqual(registered("PreToolUse"), ['node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-gate.mjs"'], "PreToolUse must run the gate alone");
	// nothing else is hooked: every entry is display accounting or the gate
	assert.deepEqual(Object.keys(hooks.hooks).sort(), ["PreToolUse", "SessionStart", "UserPromptSubmit"]);
	assert.doesNotMatch(JSON.stringify(hooks), /observe-mode/, "the unimplemented 0.5.0 flag is still registered");
});

test("the gate does not stamp when it exits before reading stdin (disabled, or no provider left) — the prompt hook covers those", async () => {
	const tmp = makeTmp();
	try {
		const disabled = await runGate({ ...ENV(tmp), REFLEX_DISABLED: "1" }, bashCall("auto", "sess-d"));
		assert.equal(disabled.status, 0);
		assert.ok(!existsSync(ledger(tmp)), "a disabled gate still stamped");
		const providerless = await runGate({ ...ENV(tmp), REFLEX_PROVIDERS: "none" }, bashCall("auto", "sess-d"));
		assert.equal(providerless.status, 0);
		assert.ok(!existsSync(ledger(tmp)), "a provider-less gate still stamped");
		const promptHook = await runStamp({ ...ENV(tmp), REFLEX_DISABLED: "1" }, prompt("auto", "sess-d"));
		assert.equal(readSessionMode(ledger(tmp), "sess-d")?.mode, "auto", "the prompt hook is the stamp that always runs");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
