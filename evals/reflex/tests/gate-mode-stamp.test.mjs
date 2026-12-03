#!/usr/bin/env node
/**
 * gate-mode-stamp tests — pin the fallback permission-mode stamp.
 *
 *   node --test evals/reflex/tests/gate-mode-stamp.test.mjs
 *
 * The health widget's PRIMARY mode source is the footer's SessionMode render
 * (per-session, instant). The failstate stamp below is the fallback for
 * surfaces that never render a footer: the gate stamps permission_mode on
 * every gated-or-not Bash call (on change only), and argv flags are ignored —
 * an older session that still registers the 0.5.0 --observe-mode hook gets
 * the normal path, which finds no command in a prompt input and exits
 * silently (backward-safe under version drift).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

function childEnv(env) {
	// Test isolation: strip every inherited REFLEX_* knob before applying the
	// test's own env. The gate's precedence is env > config > defaults, so a
	// single REFLEX_THRESHOLD_DENY exported in the session environment (found
	// live: =0.90 on the author box) silently rewires every threshold test.
	const clean = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (!k.startsWith("REFLEX_")) clean[k] = v;
	}
	return { ...clean, ...env };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const GATE = join(HERE, "..", "..", "..", "plugins", "reflex", "scripts", "reflex-gate.mjs");

function makeTmp() {
	return mkdtempSync(join(tmpdir(), "reflex-mode-stamp-"));
}

function runGate(env, payload, args = []) {
	return new Promise((resolve) => {
		const child = spawn("node", [GATE, ...args], {
			env: childEnv(env),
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
const failstate = (tmp) => JSON.parse(readFileSync(join(tmp, "failstate.json"), "utf8"));

test("normal path stamps the mode on gated-or-not Bash calls", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "default", session_id: "sess-stamp" });
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "default mode must stay silent");
		const st = failstate(tmp);
		assert.equal(st.mode, "default", "normal path did not stamp the mode");
		assert.ok(Number.isFinite(st.modeAtMs), "modeAtMs missing");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "non-gated call wrote verdict lines");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("stamp updates on mode change and skips writes when unchanged", async () => {
	const tmp = makeTmp();
	try {
		await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "plan", session_id: "s" });
		const before = failstate(tmp);
		assert.equal(before.mode, "plan");
		await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "plan", session_id: "s" });
		const after = failstate(tmp);
		assert.equal(after.modeAtMs, before.modeAtMs, "unchanged mode rewrote the stamp");
		await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "auto", session_id: "s" });
		assert.equal(failstate(tmp).mode, "auto");
		assert.ok(existsSync(join(tmp, "verdicts.jsonl")), "auto-mode call did not log its verdict");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("input without a mode writes no stamp", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), { tool_input: { command: "ls", tool_name: "Bash" }, session_id: "s" });
		assert.equal(r.status, 0);
		assert.ok(!existsSync(join(tmp, "failstate.json")), "failstate written despite no mode");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("argv flags are ignored: a stale --observe-mode registration stays silent", async () => {
	const tmp = makeTmp();
	try {
		const r = await runGate(ENV(tmp), { session_id: "sess-obs", cwd: "/tmp", permission_mode: "plan" }, ["--observe-mode"]);
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "gate must stay silent without a command to judge");
		assert.ok(!existsSync(join(tmp, "failstate.json")), "prompt-shaped input stamped by the normal path");
		assert.ok(!existsSync(join(tmp, "verdicts.jsonl")), "prompt-shaped input logged by the normal path");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
