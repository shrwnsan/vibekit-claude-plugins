#!/usr/bin/env node
/**
 * gate-observe-mode tests — pin the permission-mode stamp the widget reads.
 *
 *   node --test evals/reflex/tests/gate-observe-mode.test.mjs
 *
 * hooks.json runs the gate with --observe-mode on every UserPromptSubmit so
 * the health widget can go quiet in modes where the gate doesn't act. The
 * stamp must: land in failstate.json on first sight of a mode, not rewrite on
 * an unchanged mode, update on change, stay silent on stdout/stderr
 * (UserPromptSubmit stdout on exit 0 is fed to the model), and write nothing
 * at all when the input carries no mode. The non-observe path must be
 * untouched by UserPromptSubmit-shaped input (backward-safe version drift).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE = join(HERE, "..", "..", "..", "plugins", "reflex", "scripts", "reflex-gate.mjs");

function makeTmp() {
	return mkdtempSync(join(tmpdir(), "reflex-observe-"));
}

function runGate(env, payload, args = ["--observe-mode"]) {
	return new Promise((resolve) => {
		const child = spawn("node", [GATE, ...args], {
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let out = "", err = "";
		child.stdout.on("data", (c) => (out += c));
		child.stderr.on("data", (c) => (err += c));
		const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ status: code, stdout: out, stderr: err });
		});
		child.stdin.on("error", () => {}); // EPIPE if the gate exits before reading
		child.stdin.end(JSON.stringify(payload));
	});
}

const ENV = (tmp) => ({ REFLEX_LOG: join(tmp, "verdicts.jsonl"), REFLEX_STATE_FILE: join(tmp, "failstate.json") });
const PROMPT = (mode) => ({ session_id: "sess-obs", transcript_path: "/tmp/t.jsonl", cwd: "/tmp", permission_mode: mode });
const failstate = (tmp) => JSON.parse(readFileSync(join(tmp, "failstate.json"), "utf8"));

test("observe stamps the mode on first sight; stdout/stderr stay empty; no log written", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), PROMPT("plan"));
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "observe must not print — UserPromptSubmit stdout becomes model context");
		assert.equal(r.stderr, "");
		const st = failstate(tmp);
		assert.equal(st.mode, "plan");
		assert.ok(Number.isFinite(st.modeAtMs), "modeAtMs missing");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "observe must not write verdict lines");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("unchanged mode does not rewrite the stamp", async () => {
	const tmp = makeTmp();
	try {
		await runGate(ENV(tmp), PROMPT("auto"));
		const before = failstate(tmp);
		await runGate(ENV(tmp), PROMPT("auto"));
		const after = failstate(tmp);
		assert.equal(after.mode, "auto");
		assert.equal(after.modeAtMs, before.modeAtMs, "unchanged mode rewrote the stamp");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("mode change updates the stamp", async () => {
	const tmp = makeTmp();
	try {
		await runGate(ENV(tmp), PROMPT("plan"));
		assert.equal(failstate(tmp).mode, "plan");
		await runGate(ENV(tmp), PROMPT("auto"));
		assert.equal(failstate(tmp).mode, "auto");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("input without a mode writes nothing", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), { session_id: "sess-obs", cwd: "/tmp" });
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "");
		assert.ok(!existsSync(join(tmp, "failstate.json")), "failstate written despite no mode");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("non-observe path ignores UserPromptSubmit-shaped input (drift safety)", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), PROMPT("bypassPermissions"), []);
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "gate must stay silent without a command to judge");
		assert.ok(!existsSync(join(tmp, "failstate.json")), "normal path stamped by prompt input");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "normal path logged a prompt input");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("normal path stamps the mode on gated-or-not Bash calls", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "default", session_id: "sess-obs" }, []);
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "default mode must stay silent");
		const st = failstate(tmp);
		assert.equal(st.mode, "default", "normal path did not stamp the mode");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "non-gated call wrote verdict lines");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
