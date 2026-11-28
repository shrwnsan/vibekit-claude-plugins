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
	classDisablePlan,
	mergeDisableConfig,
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
	assert.match(computeBandLine({ stats: { status: "log-off" } }), /log off/);
	assert.match(computeBandLine({ stats: { status: "no-log" } }), /no verdicts yet/);
});
test("computeBandLine: healthy line carries denies-overridden, asks, candidates", () => {
	const line = computeBandLine({ stats: okStats({ asks: 457, candidates: [{ class: "x", reasons: [] }] }) });
	assert.match(line, /^reflex: ok/);
	assert.match(line, /denies overridden 0/);
	assert.match(line, /asks 457/);
	assert.match(line, /1 tune candidate$/);
});
test("computeBandLine: trips dominate the line, first trip truncated", () => {
	const line = computeBandLine({
		stats: okStats(),
		trips: ["a very long trip message that goes on well past sixty characters and keeps going and going", "second trip"],
	});
	assert.match(line, /^reflex: ⚠ a very long trip message that goes on well past sixty/);
	assert.match(line, /\(\+1\)$/);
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
