#!/usr/bin/env node
/**
 * reflex-mod-logic tests — pure functions, no runtime, no I/O.
 *
 *   node --test plugins/reflex/scripts/tests/reflex-mod-logic.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	parseTuneJson,
	parseCheckOutput,
	computeBandLine,
	formatClassTable,
	diffTrips,
	diffCandidates,
	shouldRecompute,
	classDisablePlan,
	mergeDisableConfig,
	pickClassLayout,
	formatClassCompact,
} from "../reflex-mod-logic.mjs";

const okStats = (over = {}) => ({
	status: "ok",
	asks: 457,
	denyOverridden: 0,
	perClass: [],
	candidates: [],
	...over,
});

// -- parseTuneJson ----------------------------------------------------------------

test("parseTuneJson: ok path", () => {
	const r = parseTuneJson('{"status":"ok","asks":3}');
	assert.equal(r.ok, true);
	assert.equal(r.data.asks, 3);
});
test("parseTuneJson: log-off status is ok data", () => {
	const r = parseTuneJson('{"status":"log-off"}');
	assert.equal(r.ok, true);
	assert.equal(r.data.status, "log-off");
});
test("parseTuneJson: garbage and non-object and status-less all fail soft", () => {
	assert.equal(parseTuneJson("reflex tune — human output").ok, false);
	assert.equal(parseTuneJson("[1,2]").ok, false);
	assert.equal(parseTuneJson('{"asks":3}').ok, false);
});

// -- parseCheckOutput ----------------------------------------------------------------

test("parseCheckOutput: splits TRIP and INFO lines", () => {
	const { trips, infos } = parseCheckOutput("TRIP: deny overridden\nINFO: log off by config\n", 1);
	assert.deepEqual(trips, ["deny overridden"]);
	assert.deepEqual(infos, ["log off by config"]);
});
test("parseCheckOutput: exit 1 with no parseable trips is a placeholder trip, not an all-clear", () => {
	const { trips } = parseCheckOutput("", 1);
	assert.equal(trips.length, 1);
	assert.match(trips[0], /not parsed/);
});
test("parseCheckOutput: exit 0 stays clean", () => {
	const { trips } = parseCheckOutput("", 0);
	assert.equal(trips.length, 0);
});

// -- computeBandLine -------------------------------------------------------------------

test("computeBandLine: never computed → null (band renders nothing)", () => {
	assert.equal(computeBandLine({ stats: null }), null);
});
test("computeBandLine: log-off and no-log states", () => {
	assert.equal(computeBandLine({ stats: { status: "log-off" } }), "log off (accounting dark)");
	assert.equal(computeBandLine({ stats: { status: "no-log" } }), "no verdicts yet");
});
test("computeBandLine: healthy line carries asks, denies-overridden, candidates", () => {
	const line = computeBandLine({ stats: okStats({ asks: 457, candidates: [{ class: "x", reasons: [] }, { class: "y", reasons: [] }] }) });
	assert.match(line, /^✓ ok \(asks 457, no denies overridden, 2 tune candidates\)$/);
});
test("computeBandLine: zero candidates and overridden denies word the line plainly", () => {
	const line = computeBandLine({ stats: okStats({ asks: 41, denyOverridden: 2 }) });
	assert.match(line, /^✓ ok \(asks 41, 2 denies overridden\)$/);
});
test("computeBandLine: trips dominate the line, first trip truncated", () => {
	const line = computeBandLine({
		stats: okStats(),
		trips: ["a very long trip message that goes on well past sixty characters and keeps going and going", "second trip"],
	});
	assert.match(line, /^trip — a very long trip message that goes on well past sixty/);
	assert.match(line, /\(\+1 more\)$/);
});
test("computeBandLine: overly long healthy line truncates to 120", () => {
	const line = computeBandLine({ stats: okStats({ asks: 1, candidates: [{ class: "c".repeat(200), reasons: [] }] }) });
	assert.ok(line.length <= 121);
});

// -- rising edges ------------------------------------------------------------------------

test("diffTrips: only new trips fire", () => {
	const { newTrips } = diffTrips(["known"], ["known", "fresh"]);
	assert.deepEqual(newTrips, ["fresh"]);
});
test("diffTrips: empty prev → everything fires; unchanged → nothing", () => {
	assert.deepEqual(diffTrips([], ["a"]).newTrips, ["a"]);
	assert.deepEqual(diffTrips(["a"], ["a"]).newTrips, []);
});
test("diffCandidates: rising edge by class, nextClasses returned for store", () => {
	const prev = ["fastpath:ask:force push"];
	const next = [
		{ class: "fastpath:ask:force push", reasons: ["x"] },
		{ class: "model:typesafe", reasons: ["y"] },
	];
	const { newCandidates, nextClasses } = diffCandidates(prev, next);
	assert.deepEqual(newCandidates.map((c) => c.class), ["model:typesafe"]);
	assert.deepEqual(nextClasses.sort(), ["fastpath:ask:force push", "model:typesafe"]);
});

// -- stat-gating ---------------------------------------------------------------------------

test("shouldRecompute: size or mtime change triggers", () => {
	assert.equal(shouldRecompute({ size: 1, mtimeMs: 100 }, { size: 2, mtimeMs: 100 }, 0), true);
	assert.equal(shouldRecompute({ size: 1, mtimeMs: 100 }, { size: 1, mtimeMs: 200 }, 0), true);
});
test("shouldRecompute: unchanged + young cache → skip; aged cache → recompute", () => {
	assert.equal(shouldRecompute({ size: 1, mtimeMs: 100 }, { size: 1, mtimeMs: 100 }, 60_000), false);
	assert.equal(shouldRecompute({ size: 1, mtimeMs: 100 }, { size: 1, mtimeMs: 100 }, 11 * 60_000), true);
});
test("shouldRecompute: null next (log appeared or vanished) triggers", () => {
	assert.equal(shouldRecompute({ size: 1, mtimeMs: 1 }, null, 0), true);
});

// -- mergeDisabledClass ------------------------------------------------------------------------

test("mergeDisabledClass: empty/missing config → fresh file with the class", () => {
	const { text, added, error } = mergeDisableConfig(null, "disabledClasses", ".env file");
	assert.equal(error, undefined);
	assert.equal(added, true);
	assert.deepEqual(JSON.parse(text), { version: 1, disabledClasses: [".env file"] });
});
test("mergeDisabledClass: preserves existing keys and entries", () => {
	const raw = JSON.stringify({ version: 1, thresholds: { deny: 0.7 }, disabledClasses: ["force push"] });
	const { text, added } = mergeDisableConfig(raw, "disabledClasses", ".env file");
	assert.equal(added, true);
	const cfg = JSON.parse(text);
	assert.deepEqual(cfg.thresholds, { deny: 0.7 });
	assert.deepEqual(cfg.disabledClasses, ["force push", ".env file"]);
});
test("mergeDisabledClass: idempotent — already present → unchanged, added false", () => {
	const raw = JSON.stringify({ version: 1, disabledClasses: [".env file"] });
	const { text, added } = mergeDisableConfig(raw, "disabledClasses", ".env file");
	assert.equal(added, false);
	assert.equal(text, null);
});
test("mergeDisabledClass: unparseable existing file is REFUSED, not overwritten", () => {
	const { error } = mergeDisableConfig("this is { not json", "disabledClasses", ".env file");
	assert.match(error, /refusing to overwrite/);
});
test("mergeDisabledClass: non-object existing file is REFUSED", () => {
	const { error } = mergeDisableConfig("[1,2]", "disabledClasses", ".env file");
	assert.match(error, /not a JSON object/);
});
test("mergeDisabledClass: empty label refused", () => {
	assert.ok(mergeDisableConfig(null, "disabledClasses", "  ").error);
});
test("mergeDisabledClass: config without disabledClasses key gains one", () => {
	const { text, added } = mergeDisableConfig(JSON.stringify({ version: 1, thresholds: { ask: 0.6 } }), "disabledClasses", "x");
	assert.equal(added, true);
	assert.deepEqual(JSON.parse(text).disabledClasses, ["x"]);
});

// -- classDisablePlan -------------------------------------------------------------------------

test("classDisablePlan: model class → disabledProviders with the provider name", () => {
	assert.deepEqual(classDisablePlan("model:typesafe", {}), { field: "disabledProviders", value: "typesafe" });
});
test("classDisablePlan: fastpath class → disabledClasses with the exact pattern label", () => {
	assert.deepEqual(
		classDisablePlan("fastpath:secrets:.env file", {}),
		{ field: "disabledClasses", value: ".env file" }
	);
	assert.deepEqual(
		classDisablePlan("fastpath:secrets:inline credential (Authorization/Bearer header)", {}),
		{ field: "disabledClasses", value: "inline credential (Authorization/Bearer header)" }
	);
});
test("classDisablePlan: already-disabled → null (no-op button must not be offered)", () => {
	assert.equal(classDisablePlan("model:typesafe", { disabledProviders: ["typesafe"] }), null);
	assert.equal(classDisablePlan("fastpath:secrets:.env file", { disabledClasses: [".env file"] }), null);
});
test("classDisablePlan: unlabeled and exotic classes → null", () => {
	assert.equal(classDisablePlan("fastpath:allow", {}), null);
	assert.equal(classDisablePlan("other", {}), null);
	assert.equal(classDisablePlan("", {}), null);
	assert.equal(classDisablePlan(undefined, {}), null);
});

// -- formatClassTable ---------------------------------------------------------

const tableRows = [
	{ class: "model:typesafe", asks: 337, distinctSessions: 30, overrideRate: 0.99, approvalLatencyMs: { p50: 5, p95: 7 }, costUsd: 0.0123, disabled: false },
	{ class: "fastpath:secrets:.env file", asks: 58, distinctSessions: 14, overrideRate: null, approvalLatencyMs: null, costUsd: null, disabled: true },
];
test("formatClassTable: fixed columns, numbers right-aligned, class left-aligned", () => {
	const { head, rows } = formatClassTable(tableRows);
	assert.equal(head[0], "class".padEnd(26)); // widest class name is 26 chars
	assert.equal(head[1], "asks"); // header counts toward column width
	assert.equal(rows[0][1], " 337");
	assert.equal(rows[1][1], "  58"); // width includes the "asks" header (4)
		assert.equal(rows[1][2], "  14");
	assert.equal(rows[0][3], " 99%");
	assert.equal(rows[0][5], "$0.0123");
	assert.equal(rows[1][6], "DISABLED");
	assert.equal(rows[0][6], "");
});
test("formatClassTable: missing values render as em dashes in fixed cells", () => {
	const { rows } = formatClassTable([{ class: "other", asks: 1, distinctSessions: 1, overrideRate: null, approvalLatencyMs: null, costUsd: null }]);
	assert.equal(rows[0][3].trim(), "—");
	assert.equal(rows[0][4].trim(), "—");
	assert.equal(rows[0][5].trim(), "—");
});
test("formatClassTable: long class names truncate with ellipsis under the 42 cap", () => {
	const { rows } = formatClassTable([{ class: "x".repeat(60), asks: 1, distinctSessions: 1, overrideRate: null, approvalLatencyMs: null, costUsd: null }]);
	assert.equal(rows[0][0].length, 40); // truncated to 39 chars + ellipsis, then padded to its own width
	assert.ok(rows[0][0].endsWith("…"));
});

// -- narrow-pane layout ----------------------------------------------------------------

test("pickClassLayout: three tiers — table 96+, narrow-table 70-95, compact below", () => {
	assert.equal(pickClassLayout(120), "table");
	assert.equal(pickClassLayout(96), "table");
	assert.equal(pickClassLayout(95), "narrow-table");
	assert.equal(pickClassLayout(70), "narrow-table");
	assert.equal(pickClassLayout(69), "compact");
	assert.equal(pickClassLayout(undefined), "compact");
	assert.equal(pickClassLayout(0), "compact");
});
test("formatClassCompact: one padded line per class, plurals correct", () => {
	const out = formatClassCompact(tableRows);
	assert.equal(out.length, 2);
	assert.equal(out[0].line, "model:typesafe".padEnd(26) + "  337 asks, 30 sessions, 99% overridden, 5/7ms, $0.0123");
	assert.equal(out[1].line.includes("58 asks, 14 sessions"), true);
	assert.equal(out[1].line.includes("DISABLED"), true);
});
test("formatClassCompact: singular forms for single counts", () => {
	const out = formatClassCompact([{ class: "x", asks: 1, distinctSessions: 1, overrideRate: null, approvalLatencyMs: null, costUsd: null }]);
	assert.equal(out[0].line.includes("1 ask,"), true);
	assert.equal(out[0].line.includes("1 session,"), true);
	assert.equal(out[0].line.includes("1 asks"), false);
});
test("formatClassCompact: long class names truncate at 24 and never collide with metrics", () => {
	const out = formatClassCompact([{ class: "x".repeat(40), asks: 9, distinctSessions: 4, overrideRate: 1, approvalLatencyMs: null, costUsd: null }]);
	const line = out[0].line;
	const name = line.slice(0, 26).trimEnd();
	assert.equal(name.length <= 26, true);
	assert.ok(name.endsWith("…"));
	assert.match(line.slice(26), /^  9 asks/);
});
test("formatClassCompact: long class names truncate at 24 and never collide with metrics", () => {
	const out = formatClassCompact([{ class: "x".repeat(40), asks: 9, distinctSessions: 4, overrideRate: null, approvalLatencyMs: null, costUsd: null }]);
	const name = out[0].line.slice(0, 26).trimEnd();
	assert.ok(name.endsWith("…"));
	assert.match(out[0].line.slice(26), /^  9 asks/);
});

// -- narrow aligned table (0.4.11) ---------------------------------------------

test("formatClassTable: narrow mode drops latency/state, keeps cost, cls absorbs the budget", () => {
	const { head, rows } = formatClassTable(tableRows, 76);
	assert.equal(head.some((h) => h.includes("latency")), false, "latency column dropped in narrow mode");
	assert.equal(head.some((h) => h.includes("cost")), true);
	assert.equal(head.some((h) => h.includes("state")), false, "state folds into the ○ glyph, not a column");
	const clsW = head[0].length;
	assert.ok(clsW >= 16 && clsW <= 34, `class column absorbs the budget (got ${clsW})`);
});
test("formatClassTable: narrow rows fit the requested width", () => {
	const { head, rows } = formatClassTable(tableRows, 76);
	const width = head.join("  ").length + 4; // +4 = the two columnGap gaps between 5 cells
	for (const r of rows) {
		assert.ok(r.join("  ").length + 4 <= Math.max(width, 78), `row too wide: ${r.join("  ").length}`);
	}
});
test("formatClassTable: too-tight width still returns usable columns", () => {
	const { head, rows } = formatClassTable(tableRows, 40);
	assert.ok(head.length >= 4, "core columns survive even a 40-column budget");
	assert.ok(rows.every((r) => r[0].length >= 16), "class column floors at 16");
});
