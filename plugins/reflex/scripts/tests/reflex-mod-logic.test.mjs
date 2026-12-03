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
	diffTrips,
	diffCandidates,
	shouldRecompute,
	shouldNudge,
	pickPreArm,
	isGateActive,
	modeFromLabels,
	classDisablePlan,
	mergeDisableConfig,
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

// -- narrow-pane layout ----------------------------------------------------------------


// -- narrow aligned table (0.4.11) ---------------------------------------------
// -- Ask-classes rows (option-B) --------------------------------------------------

test("formatClassCompact: option-B tuple lines, glyphs and truncation", () => {
	const out = formatClassCompact(tableRows);
	assert.equal(out.length, 2);
	assert.equal(out[0].name, "model:typesafe");
	assert.match(out[0].line, /^model:typesafe \(337,30,99%,7ms,\$0\.01,—\)$/);
	assert.match(out[1].line, /^fastpath:secrets:\.env file \(58,14,—,—,—,DISABLED\)$/); // glyph prefixes come from upstream, not the formatter
});
test("formatClassCompact: singular counts and unlabeled dashes", () => {
	const out = formatClassCompact([{ class: "x", asks: 1, distinctSessions: 1, overrideRate: null, approvalLatencyMs: null, costUsd: null }]);
	assert.equal(out[0].line, "x (1,1,—,—,—,—)"); // unlabeled → dashes, per option-B
});
test("formatClassCompact: long names truncate at 34 with the glyph kept", () => {
	const out = formatClassCompact([{ class: "▲ fastpath:secrets:inline credential (Authorization/Bearer header)", asks: 62, distinctSessions: 5, overrideRate: 1, approvalLatencyMs: { p95: 53 }, costUsd: null }]);
	assert.equal(out[0].name.length, 34);
	assert.ok(out[0].name.startsWith("▲ "));
	assert.ok(out[0].name.endsWith("…"));
	assert.equal(out[0].raw.length, 66); // 66 = '▲ ' + the 64-char class
});

// -- shouldNudge (opt-in checkpoint cadence) --------------------------------------

const nudge = (over = {}) => shouldNudge({
	intervalMs: 24 * 3600_000,
	nowMs: 1_000_000,
	lastNudgeAtMs: null,
	nudgedFor: [],
	lastPaneOpenAtMs: null,
	labels: ["a", "b"],
	...over,
});

test("shouldNudge: off (0, negative, NaN) never nudges", () => {
	assert.equal(nudge({ intervalMs: 0 }), false);
	assert.equal(nudge({ intervalMs: -1 }), false);
	assert.equal(nudge({ intervalMs: NaN }), false);
});
test("shouldNudge: no pending candidates is silence", () => {
	assert.equal(nudge({ labels: [] }), false);
});
test("shouldNudge: first nudge after enabling fires even with an old pane open", () => {
	assert.equal(nudge(), true);
	assert.equal(nudge({ lastPaneOpenAtMs: 999_999 }), true);
});
test("shouldNudge: same candidate set (order/dupes ignored) is not news", () => {
	assert.equal(nudge({ lastNudgeAtMs: 0, nudgedFor: ["b", "a"] }), false);
	assert.equal(nudge({ lastNudgeAtMs: 0, nudgedFor: ["a", "b", "a"] }), false);
});
test("shouldNudge: material change re-arms the content, cadence still gates the timing", () => {
	// within the window: quiet — a fresh candidate is announced by its own
	// rising-edge toast; the nudge is the periodic checkpoint, not a rebroadcast
	assert.equal(nudge({ lastNudgeAtMs: 999_000, nudgedFor: ["a"] }), false);
	assert.equal(nudge({ lastNudgeAtMs: 999_000, nudgedFor: ["a", "b", "c"] }), false);
	// window elapsed: the changed set fires
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 25 * 3600_000, nudgedFor: ["a"] }), true);
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 25 * 3600_000, nudgedFor: ["a", "b", "c"] }), true);
});
test("shouldNudge: pane opened after the last nudge means responded — silence", () => {
	assert.equal(nudge({ lastNudgeAtMs: 0, nudgedFor: ["x"], lastPaneOpenAtMs: 500_000 }), false);
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 25 * 3600_000, nudgedFor: ["x"], lastPaneOpenAtMs: 1_000_000 - 3600_000 }), false);
});
test("shouldNudge: pane open BEFORE the last nudge does not suppress", () => {
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 25 * 3600_000, nudgedFor: ["x"], lastPaneOpenAtMs: 1_000_000 - 26 * 3600_000 }), true);
});
test("shouldNudge: cadence not elapsed → quiet; elapsed → fire", () => {
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 23 * 3600_000, nudgedFor: ["x"] }), false);
	assert.equal(nudge({ lastNudgeAtMs: 1_000_000 - 25 * 3600_000, nudgedFor: ["x"] }), true);
});

// -- pickPreArm (pre-armed confirm from the command argument) ----------------------

const cands = [{ class: "model:typesafe" }, { class: "fastpath:ask:git-push" }];
const user = { disabledClasses: [".env file"], disabledProviders: ["liquid"] };

test("pickPreArm: live candidate arms the confirm", () => {
	assert.deepEqual(pickPreArm("model:typesafe", cands, {}), { cls: "model:typesafe" });
	assert.deepEqual(pickPreArm("  fastpath:ask:git-push  ", cands, user), { cls: "fastpath:ask:git-push" }); // trimmed paste
});
test("pickPreArm: unknown or empty class is a miss, never an arm", () => {
	assert.deepEqual(pickPreArm("model:liquid", cands, user), { reason: "not-a-candidate" });
	assert.deepEqual(pickPreArm("", cands, user), { reason: "not-a-candidate" });
	assert.deepEqual(pickPreArm(undefined, cands, user), { reason: "not-a-candidate" });
});
test("pickPreArm: already-disabled classes are told apart from unexpressable ones", () => {
	assert.deepEqual(pickPreArm("model:liquid", [{ class: "model:liquid" }], user), { reason: "already-disabled" });
	assert.deepEqual(pickPreArm("fastpath:secrets:.env file", [{ class: "fastpath:secrets:.env file" }], user), { reason: "already-disabled" });
	assert.deepEqual(pickPreArm("other", [{ class: "other" }], user), { reason: "not-disableable" });
	assert.deepEqual(pickPreArm("fastpath:allow:read-only", [{ class: "fastpath:allow:read-only" }], user), { reason: "not-disableable" });
});

// -- isGateActive (mode-aware display gate) -----------------------------------------

test("isGateActive: auto is active, every other mode is not", () => {
	assert.equal(isGateActive("auto"), true);
	assert.equal(isGateActive("default"), false);
	assert.equal(isGateActive("plan"), false);
	assert.equal(isGateActive("acceptEdits"), false);
	assert.equal(isGateActive("dontAsk"), false);
	assert.equal(isGateActive("bypassPermissions"), false);
	assert.equal(isGateActive(undefined), false);
	assert.equal(isGateActive(null), false);
});
test("isGateActive: allModes extends to everything except bypass, mirroring the gate", () => {
	assert.equal(isGateActive("plan", true), true);
	assert.equal(isGateActive("default", true), true);
	assert.equal(isGateActive("bypassPermissions", true), false);
	// parity with the gate's `gated` line: an absent mode under allModes falls
	// through as it does there — undefined !== "bypassPermissions"
	assert.equal(isGateActive(undefined, true), true);
});

// -- modeFromLabels (footer pill → mode vocabulary) --------------------------------

test("modeFromLabels: maps the real footer pills to gate vocabulary", () => {
	assert.equal(modeFromLabels(["manual mode on"]), "default");
	assert.equal(modeFromLabels(["⏸ plan mode on"]), "plan");
	assert.equal(modeFromLabels(["⏵⏵ accept edits on"]), "acceptEdits");
	assert.equal(modeFromLabels(["bypass permissions on"]), "bypassPermissions");
	assert.equal(modeFromLabels(["dontAsk mode on"]), "dontAsk");
	assert.equal(modeFromLabels(["dont-ask mode on"]), "dontAsk");
	assert.equal(modeFromLabels(["⏵⏵ don't ask on"]), "dontAsk"); // the documented pill wording
	assert.equal(modeFromLabels(["auto mode on"]), "auto");
});
test("modeFromLabels: finds the permission pill among unrelated labels", () => {
	assert.equal(modeFromLabels(["focus", "memory paused", "manual mode on"]), "default");
	assert.equal(modeFromLabels(["PR #195", "✓ something else"]), null);
});
test("modeFromLabels: parses the real engine hint line (pill + other content)", () => {
	// the actual field line from 0.5.1's bug report: pill + a PR label in one string
	assert.equal(modeFromLabels(["⏸ manual mode on · PR #195"]), "default");
	assert.equal(modeFromLabels(["⏸ plan mode on · PR #195"]), "plan");
	assert.equal(modeFromLabels(["⏵⏵ accept edits on · task 42"]), "acceptEdits");
	assert.equal(modeFromLabels(["PR #195"]), null); // no pill → default auto state
});
test("modeFromLabels: no permission pill means the default state — auto", () => {
	assert.equal(modeFromLabels([]), null);
	assert.equal(modeFromLabels(["focus"]), null);
	assert.equal(modeFromLabels(undefined), null);
});
