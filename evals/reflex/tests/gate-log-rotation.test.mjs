#!/usr/bin/env node
/**
 * gate-log-rotation tests — pin that the verdict log rotates before it
 * outgrows its readers.
 *
 *   node --test evals/reflex/tests/gate-log-rotation.test.mjs
 *
 * The gate's logLine() rotates at 3 MiB: renameSync to verdicts.jsonl.1 (one
 * generation kept), then a kind:"rotation" marker line opens the fresh log.
 * These tests drive the gate as a child process (async spawn — never
 * spawnSync) with a benign fast-path allow command, so no provider chain is
 * touched, and assert the seam: the .1 generation holds the seed verbatim,
 * the fresh log starts with the marker (basename only, no absolute paths),
 * and the new verdict lands after it. A log below the threshold and a
 * non-auto-mode run must not rotate anything.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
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

// Keep in sync with LOG_ROTATE_BYTES in reflex-gate.mjs.
const ROTATE_BYTES = 3 * 1024 * 1024;

function makeTmp() {
	return mkdtempSync(join(tmpdir(), "reflex-log-rotation-"));
}

function runGate(env, payload) {
	return new Promise((resolve) => {
		const child = spawn("node", [GATE], {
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

// Well-formed allow verdicts (~600 bytes each) so the seeded generation is
// exactly what a reader would have parsed pre-rotation.
const seedLine = (i, pad = 380) => JSON.stringify({
	ts: "2026-11-30T00:00:00.000Z",
	kind: "verdict",
	decision: "allow",
	reason: "read-only fast path",
	command: `ls -la ${i}`,
	cwd: "~/project",
	mode: "auto",
	ms: 1,
	fastpath: "allow",
	pad: "r".repeat(pad),
}) + "\n";

// Fills the file one 600-byte line at a time until it crosses `size`.
function seedLog(p, size) {
	let body = "", i = 0;
	while (Buffer.byteLength(body) < size) body += seedLine(i++);
	writeFileSync(p, body, { mode: 0o600 });
	return body;
}

const readLines = (p) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const BENIGN = { tool_input: { command: "ls", tool_name: "Bash" }, permission_mode: "auto", session_id: "sess-rot", tool_use_id: "tool-rot" };

test("log above 3 MiB rotates: .1 holds the seed, fresh log starts with marker", async () => {
	const tmp = makeTmp();
	try {
		const log = join(tmp, "verdicts.jsonl");
		const seedBody = seedLog(log, ROTATE_BYTES + 512 * 1024); // ~3.25 MiB
		assert.ok(statSync(log).size > ROTATE_BYTES);

		const r = await runGate({ REFLEX_LOG: log, REFLEX_STATE_FILE: join(tmp, "failstate.json") }, BENIGN);
		assert.equal(r.status, 0, `gate stderr: ${r.stderr.slice(0, 200)}`);

		// The prior generation holds the seed verbatim — nothing lost, nothing torn.
		const rotated = join(tmp, "verdicts.jsonl.1");
		assert.ok(existsSync(rotated), "verdicts.jsonl.1 missing after oversized write");
		assert.equal(readFileSync(rotated, "utf8"), seedBody, ".1 generation differs from the seed");
		assert.equal((statSync(rotated).mode & 0o777), 0o600, ".1 generation not user-private");

		// Fresh log: marker line first (basename only — no absolute paths in
		// reflex-authored output), then this run's verdict.
		const lines = readLines(log);
		assert.equal(lines.length, 2, `fresh log should hold marker + verdict, got ${lines.length}`);
		const marker = lines[0];
		assert.equal(marker.kind, "rotation");
		assert.equal(marker.rotatedTo, "verdicts.jsonl.1");
		assert.ok(marker.bytes > ROTATE_BYTES, "marker bytes should record the rotated size");
		assert.ok(!marker.rotatedTo.includes("/"), "rotatedTo must be a basename");
		assert.equal(typeof marker.ts, "string");
		assert.equal(lines[1].kind, "verdict");
		assert.equal(lines[1].decision, "allow");
		assert.equal(lines[1].session_id, "sess-rot");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("log below the threshold is not rotated", async () => {
	const tmp = makeTmp();
	try {
		const log = join(tmp, "verdicts.jsonl");
		const seedBody = seedLog(log, 512 * 1024); // ~0.5 MiB — well under

		const r = await runGate({ REFLEX_LOG: log, REFLEX_STATE_FILE: join(tmp, "failstate.json") }, BENIGN);
		assert.equal(r.status, 0);

		assert.ok(!existsSync(join(tmp, "verdicts.jsonl.1")), ".1 created despite small log");
		const lines = readLines(log);
		assert.equal(lines.filter((l) => l.kind === "rotation").length, 0, "rotation marker in an unrotated log");
		assert.equal(readFileSync(log, "utf8").startsWith(seedBody.slice(0, 100)), true);
		assert.equal(lines.length, seedBody.trim().split("\n").length + 1, "verdict not appended");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("non-auto mode neither logs nor rotates", async () => {
	const tmp = makeTmp();
	try {
		const log = join(tmp, "verdicts.jsonl");
		const seedBody = seedLog(log, ROTATE_BYTES + 512 * 1024);

		const r = await runGate(
			{ REFLEX_LOG: log, REFLEX_STATE_FILE: join(tmp, "failstate.json") },
			{ ...BENIGN, permission_mode: "default" }
		);
		assert.equal(r.status, 0);
		assert.equal(r.stdout, "", "gate must stay silent outside auto mode");

		assert.ok(!existsSync(join(tmp, "verdicts.jsonl.1")), "rotation happened without a logged verdict");
		assert.equal(readFileSync(log, "utf8"), seedBody, "log changed outside auto mode");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
