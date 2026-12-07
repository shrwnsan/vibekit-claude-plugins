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
	parseHintPill,
	initialModeTracker,
	reduceModeTracker,
	ledgerDirFor,
	sessionModePath,
	parseSessionMode,
	hintLine,
	stripHintSuffix,
	healthySuffix,
	isOwnSuffix,
	hintProps,
	classDisablePlan,
	mergeDisableConfig,
	formatClassCompact,
	paneView,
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

// -- parseHintPill (toggle render → the mode the session just LEFT) ----------------
//
// Field-captured from the engine (a pass-through probe on PromptHint, real
// Shift+Tab toggles): a mode toggle renders the hook twice. The first render's
// `hint` is the PREVIOUS mode's pill text; the second, and every render after
// it, is pill-less in every mode — including on a toggle OUT of manual, whose
// own row text is empty (the toggle render still says "manual mode on"). So a
// leading pill marks a toggle and names the mode before it — never the mode
// after.

// toggle + mode only; `text` has its own test
const PILL = (hint) => {
	const { toggle, mode } = parseHintPill(hint);
	return { toggle, mode };
};

test("parseHintPill: the toggle render's pill names the mode just left", () => {
	assert.deepEqual(PILL("manual mode on"), { toggle: true, mode: "default" });
	assert.deepEqual(PILL("manual mode on · ← for agents"), { toggle: true, mode: "default" });
	assert.deepEqual(PILL("plan mode on (shift+tab to cycle)"), { toggle: true, mode: "plan" });
	assert.deepEqual(PILL("plan mode on (shift+tab to cycle) · ← for agents"), { toggle: true, mode: "plan" });
	assert.deepEqual(PILL("accept edits on (shift+tab to cycle)"), { toggle: true, mode: "acceptEdits" });
	assert.deepEqual(PILL("auto mode on (shift+tab to cycle)"), { toggle: true, mode: "auto" });
	assert.deepEqual(PILL("auto mode on (shift+tab to cycle) · ← for agents"), { toggle: true, mode: "auto" });
	assert.deepEqual(PILL("bypass permissions on (shift+tab to cycle) · ← for agents"), { toggle: true, mode: "bypassPermissions" });
	assert.deepEqual(PILL("don't ask on (shift+tab to cycle) · ← for agents"), { toggle: true, mode: "dontAsk" });
	// wording variants; a screen paste carries the pill glyph, the prop does not
	assert.deepEqual(PILL("⏸ manual mode on"), { toggle: true, mode: "default" });
	assert.deepEqual(PILL("⏵⏵ accept edits on"), { toggle: true, mode: "acceptEdits" });
	assert.deepEqual(PILL("⏵⏵ don't ask on"), { toggle: true, mode: "dontAsk" });
	assert.deepEqual(PILL("dont-ask mode on"), { toggle: true, mode: "dontAsk" });
	assert.deepEqual(PILL("dont ask mode on"), { toggle: true, mode: "dontAsk" });
});

test("parseHintPill: pill-less strings — every steady-state row, in every mode — are not toggles", () => {
	for (const hint of [
		"",
		"(shift+tab to cycle)",
		"(shift+tab to cycle) · ← for agents",
		"← for agents",
		"esc to interrupt",
		"? for shortcuts",
		"context low (12% until auto-compact)",
		"enter joins the running turn",
		"focus",
	]) {
		assert.deepEqual(PILL(hint), { toggle: false, mode: null }, "read as a toggle: " + JSON.stringify(hint));
	}
	assert.deepEqual(PILL(undefined), { toggle: false, mode: null });
	assert.deepEqual(PILL(null), { toggle: false, mode: null });
	assert.deepEqual(PILL(42), { toggle: false, mode: null });
});

test("parseHintPill: a pill is only a pill at the start of the line", () => {
	// mode words inside ordinary hint text must never read as a toggle
	assert.deepEqual(PILL("tip: plan mode on a branch first"), { toggle: false, mode: null });
	assert.deepEqual(PILL("(shift+tab to cycle) · manual mode on"), { toggle: false, mode: null });
});

test("parseHintPill: an unknown '<x> mode on' pill is still a toggle — previous mode unknown", () => {
	assert.deepEqual(PILL("delegate mode on (shift+tab to cycle)"), { toggle: true, mode: null });
	assert.deepEqual(PILL("Supervised mode on"), { toggle: true, mode: null });
});

test("parseHintPill: `text` is the pill's own wording, normalized — what the tracker tells toggles apart by", () => {
	assert.equal(parseHintPill("auto mode on (shift+tab to cycle) · ← for agents").text, "auto mode on");
	assert.equal(parseHintPill("manual mode on").text, "manual mode on");
	assert.equal(parseHintPill("bypass permissions on (shift+tab to cycle) · ← for agents").text, "bypass permissions on");
	assert.equal(parseHintPill("don't ask on (shift+tab to cycle)").text, "don't ask on");
	assert.equal(parseHintPill("⏵⏵ ACCEPT   edits on (shift+tab to cycle)").text, "accept edits on");
	assert.equal(parseHintPill("Delegate   Mode On (shift+tab to cycle)").text, "delegate mode on");
	assert.equal(parseHintPill("(shift+tab to cycle)").text, null);
	assert.equal(parseHintPill("").text, null);
});

// -- the hint line: an explicit answer on every render ------------------------------
//
// Field-captured: a pass-through does not erase what the hook drew before — on a
// toggle into a mode whose own text is empty, the engine keeps the last drawn
// text on the row, suffix included. So on the rewrite path "hidden" is the
// engine's own text written back, and a rewritten hint handed back has its
// suffix taken off first.

test("hintLine: show appends the suffix; hide returns the engine's own text", () => {
	assert.equal(hintLine("(shift+tab to cycle)", { show: true }), "(shift+tab to cycle)  ·  ✓ reflex ok");
	assert.equal(hintLine("(shift+tab to cycle)", { show: true, candidateCount: 3 }), "(shift+tab to cycle)  ·  ✓ reflex ok, 3 tune candidates");
	assert.equal(hintLine("(shift+tab to cycle)", { show: true, candidateCount: 0 }), "(shift+tab to cycle)  ·  ✓ reflex ok");
	assert.equal(hintLine("(shift+tab to cycle)", { show: false }), "(shift+tab to cycle)");
	assert.equal(hintLine("", { show: false }), "");
	assert.equal(hintLine("", { show: true }), "  ·  ✓ reflex ok", "an empty line has nothing to append to — callers do not show on it");
});

test("hintLine: a rewritten hint handed back is cleaned, never doubled", () => {
	const once = hintLine("(shift+tab to cycle)", { show: true });
	assert.equal(stripHintSuffix(once), "(shift+tab to cycle)");
	assert.equal(hintLine(once, { show: false }), "(shift+tab to cycle)", "hide must take the suffix off");
	assert.equal(hintLine(once, { show: true }), once, "show must not append twice");
	assert.equal(hintLine(hintLine("esc to interrupt", { show: true, candidateCount: 2 }), { show: true }), "esc to interrupt  ·  ✓ reflex ok", "the candidate count is replaced, not stacked");
});

test("stripHintSuffix: only this widget's suffix goes — a middot separator, whatever the whitespace", () => {
	assert.equal(stripHintSuffix("plan mode on · (shift+tab to cycle)"), "plan mode on · (shift+tab to cycle)");
	assert.equal(stripHintSuffix("· (shift+tab to cycle)"), "· (shift+tab to cycle)");
	assert.equal(stripHintSuffix("a  ·  ✓ reflex okay"), "a  ·  ✓ reflex okay");
	assert.equal(stripHintSuffix("✓ reflex ok"), "✓ reflex ok", "no separator, not ours");
	assert.equal(stripHintSuffix("a  ·  ✓ reflex ok  ·  later text"), "a  ·  ✓ reflex ok  ·  later text", "not at the end, not ours");
	// whitespace normalized on the way back (a hand-off between surfaces)
	assert.equal(stripHintSuffix("a · ✓ reflex ok"), "a");
	assert.equal(stripHintSuffix("a ·\t✓ reflex ok, 3 tune candidates"), "a");
	assert.equal(stripHintSuffix(undefined), "");
	assert.equal(stripHintSuffix(null), "");
});

test("healthySuffix: glyph + label, candidate count only when positive", () => {
	assert.equal(healthySuffix(0), "✓ reflex ok");
	assert.equal(healthySuffix(1), "✓ reflex ok, 1 tune candidates");
	assert.equal(healthySuffix(undefined), "✓ reflex ok");
	assert.equal(healthySuffix(-2), "✓ reflex ok");
	assert.equal(healthySuffix("x"), "✓ reflex ok");
});

test("isOwnSuffix: a tail segment this widget wrote, and nothing else", () => {
	assert.equal(isOwnSuffix("✓ reflex ok"), true);
	assert.equal(isOwnSuffix(" ✓ reflex ok, 3 tune candidates "), true);
	assert.equal(isOwnSuffix("✓ reflex okay"), false);
	assert.equal(isOwnSuffix("enter joins the running turn"), false);
	assert.equal(isOwnSuffix("✓ reflex ok · enter joins the running turn"), false, "a whole tail is not a segment");
	assert.equal(isOwnSuffix(""), false);
	assert.equal(isOwnSuffix(null), false);
});

// -- hintProps: the one answer shape -------------------------------------------------
//
// The `tail` slot is shared: another hook, or the engine itself, may set one.
// This widget removes only segments it wrote and leaves the rest in place.

const ROW = { isDraft: false, isWorking: false, hint: "(shift+tab to cycle)" };
const FOREIGN = "enter joins the running turn";

test("hintProps: terminal — the suffix rides the tail slot; the engine's line is never touched", () => {
	assert.deepEqual(hintProps(ROW, { show: true }, "terminal"), { ...ROW, tail: "✓ reflex ok" });
	assert.deepEqual(hintProps(ROW, { show: true, candidateCount: 2 }, "terminal"), { ...ROW, tail: "✓ reflex ok, 2 tune candidates" });
	// hide: no tail — the one from an earlier answer is taken off, the line kept as is
	assert.deepEqual(hintProps({ ...ROW, tail: "✓ reflex ok" }, { show: false }, "terminal"), ROW);
	assert.deepEqual(hintProps({ ...ROW, tail: " ✓ reflex ok, 4 tune candidates " }, { show: false }, "terminal"), ROW);
	assert.deepEqual(hintProps(ROW, { show: false }, "terminal"), ROW);
	assert.equal("tail" in hintProps(ROW, { show: false }, "terminal"), false, "a hidden answer must carry no tail key");
	// the empty toggle render: still an answer, so the previous tail goes
	assert.deepEqual(hintProps({ isDraft: false, isWorking: false, hint: "", tail: "✓ reflex ok" }, { show: false }, "terminal"), { isDraft: false, isWorking: false, hint: "" });
	// never mutates what the engine handed over
	const frozen = Object.freeze({ ...ROW, tail: "✓ reflex ok" });
	assert.deepEqual(hintProps(frozen, { show: false }, "terminal"), ROW);
	assert.deepEqual(hintProps(null, { show: true }, "terminal"), { tail: "✓ reflex ok" });
});

test("hintProps: terminal — a tail this widget did not write is left alone", () => {
	// hidden: someone else's tail stays, exactly as handed
	assert.deepEqual(hintProps({ ...ROW, tail: FOREIGN }, { show: false }, "terminal"), { ...ROW, tail: FOREIGN });
	// shown: ours goes after theirs
	assert.deepEqual(hintProps({ ...ROW, tail: FOREIGN }, { show: true }, "terminal"), { ...ROW, tail: `${FOREIGN} · ✓ reflex ok` });
	// mixed: ours is replaced, theirs kept — never doubled, never dropped
	const mixed = `${FOREIGN} · ✓ reflex ok, 2 tune candidates`;
	assert.deepEqual(hintProps({ ...ROW, tail: mixed }, { show: true }, "terminal"), { ...ROW, tail: `${FOREIGN} · ✓ reflex ok` });
	assert.deepEqual(hintProps({ ...ROW, tail: mixed }, { show: false }, "terminal"), { ...ROW, tail: FOREIGN });
	// own tail written by an earlier count is not stacked
	assert.deepEqual(hintProps({ ...ROW, tail: "✓ reflex ok" }, { show: true, candidateCount: 3 }, "terminal"), { ...ROW, tail: "✓ reflex ok, 3 tune candidates" });
});

test("hintProps: a surface that draws no tail gets the line rewritten instead", () => {
	assert.deepEqual(hintProps(ROW, { show: true }, "desktop"), { ...ROW, hint: "(shift+tab to cycle)  ·  ✓ reflex ok" });
	assert.deepEqual(hintProps(ROW, { show: false }, "desktop"), ROW);
	// no tail is carried over to it — not even someone else's (that surface draws none)
	assert.deepEqual(hintProps({ ...ROW, tail: FOREIGN }, { show: true }, "mobile"), { ...ROW, hint: "(shift+tab to cycle)  ·  ✓ reflex ok" });
	assert.equal("tail" in hintProps({ ...ROW, tail: "✓ reflex ok" }, { show: false }, "desktop"), false);
});

// -- ledger halves (pure: the hooks module has no Node to import the ledger) ------

test("ledgerDirFor: beside the failstate file, else the default state location", () => {
	assert.equal(ledgerDirFor("/x/y/failstate.json", "/home"), "/x/y/session-modes");
	assert.equal(ledgerDirFor(null, "/home"), "/home/.local/share/reflex/session-modes");
	assert.equal(ledgerDirFor(undefined, "/home/"), "/home/.local/share/reflex/session-modes");
	assert.equal(ledgerDirFor("", ""), "/.local/share/reflex/session-modes");
	assert.equal(ledgerDirFor("failstate.json", "/home"), "./session-modes");
	assert.equal(ledgerDirFor("/failstate.json", "/home"), "/session-modes");
});

test("sessionModePath: only a safe session id becomes a file name", () => {
	assert.equal(sessionModePath("/d/session-modes", "8f2c1d0e-1"), "/d/session-modes/8f2c1d0e-1.json");
	assert.equal(sessionModePath("/d/session-modes", "../escape"), null);
	assert.equal(sessionModePath("/d/session-modes", "a/b"), null);
	assert.equal(sessionModePath("/d/session-modes", ""), null);
	assert.equal(sessionModePath("/d/session-modes", undefined), null);
});

test("parseSessionMode: entry text → { mode, ts }; a null mode is a tombstone; anything else is no entry", () => {
	assert.deepEqual(parseSessionMode('{"mode":"auto","ts":5}\n'), { mode: "auto", ts: 5 });
	assert.deepEqual(parseSessionMode('{"mode":"plan"}'), { mode: "plan", ts: 0 });
	assert.deepEqual(parseSessionMode('{"mode":"plan","ts":"5"}'), { mode: "plan", ts: 0 });
	// tombstone: a new process has the session, its mode is unseen
	assert.deepEqual(parseSessionMode('{"mode":null,"ts":5}'), { mode: null, ts: 5 });
	assert.deepEqual(parseSessionMode('{"mode":null}'), { mode: null, ts: 0 });
	for (const bad of ["", "{", "null", "[1,2]", '{"ts":5}', '{"mode":""}', '{"mode":7}']) {
		assert.equal(parseSessionMode(bad), null, "parsed " + JSON.stringify(bad));
	}
	assert.deepEqual(parseSessionMode('{"mode":"auto","ts":"x"}'), { mode: "auto", ts: 0 }, "a bad ts reads as 0, the mode still counts");
});

// -- reduceModeTracker (two per-session sources: ledger stamp + toggle render) ------
//
// verdict: 'show' | 'hide' | 'unknown'. The widget draws the suffix only on
// 'show' — unknown displays as hidden, because showing a gate's health where
// it is not gating is the bug this tracker exists to prevent.

const T = (verdict, { mode = null, toggledAtMs = null, lastPill = null } = {}) => ({ verdict, mode, toggledAtMs, lastPill });
// a toggle render, the way the glue feeds it
const render = (pillText, mode, atMs) => ({ type: "render", text: pillText, mode, atMs });

test("reduceModeTracker: a fresh session is unknown — hidden until its mode is seen", () => {
	const s = initialModeTracker();
	assert.deepEqual(s, T("unknown"));
	// pill-less renders (every steady-state row) carry no information
	assert.equal(reduceModeTracker(s, { type: "render" }).verdict, "unknown");
	assert.deepEqual(reduceModeTracker(s, { type: "render" }), T("unknown"));
});

test("reduceModeTracker: a stamp names this session's mode — show only when the gate gates", () => {
	const auto = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 });
	assert.deepEqual(auto, T("show", { mode: "auto" }));
	for (const mode of ["default", "plan", "acceptEdits", "dontAsk", "bypassPermissions", "somethingNew"]) {
		const s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode, ts: 100 });
		assert.equal(s.verdict, "hide", "mode " + mode);
		assert.equal(s.mode, mode);
	}
});

test("reduceModeTracker: leaving auto hides at once — certain, the one instant rule", () => {
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 });
	s = reduceModeTracker(s, { type: "toggle", mode: "auto", atMs: 200 });
	assert.deepEqual(s, T("hide", { toggledAtMs: 200 }));
});

test("reduceModeTracker: any other toggle is unknown — hidden until the next stamp", () => {
	// the mode after the toggle could be auto (gating) or any other mode
	for (const prev of ["default", "plan", "acceptEdits", "dontAsk", "bypassPermissions", null]) {
		const from = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: prev ?? "plan", ts: 100 });
		const s = reduceModeTracker(from, { type: "toggle", mode: prev, atMs: 200 });
		assert.equal(s.verdict, "unknown", "prev " + String(prev));
		assert.equal(s.toggledAtMs, 200);
	}
	// under REFLEX_ALL_MODES the same holds for leaving auto (auto is not the only gating mode)
	let all = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 }, true);
	all = reduceModeTracker(all, { type: "toggle", mode: "auto", atMs: 200 }, true);
	assert.equal(all.verdict, "unknown");
});

test("reduceModeTracker: a stamp written before the last toggle describes the mode before it", () => {
	// 0.5.2's failure, pinned: auto → (toggle) → a late-arriving auto stamp must not re-show
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 });
	s = reduceModeTracker(s, { type: "toggle", mode: "auto", atMs: 200 });
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "auto", ts: 150 }).verdict, "hide", "pre-toggle stamp was trusted");
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "auto", ts: 200 }).verdict, "hide", "same-millisecond stamp was trusted");
	// 0.5.3's failure, pinned: toggling into auto stays hidden only until a fresh stamp
	assert.deepEqual(reduceModeTracker(s, { type: "stamp", mode: "auto", ts: 201 }), T("show", { mode: "auto", toggledAtMs: 200 }));
});

test("reduceModeTracker: a tombstone returns the tracker to unknown — a new process has the session", () => {
	// a resumed session keeps its id but starts in its launch mode: what an
	// earlier process stamped must not show a gate that may not be gating
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 });
	s = reduceModeTracker(s, { type: "stamp", mode: null, ts: 1000 });
	assert.deepEqual(s, T("unknown"));
	// a tombstone older than the last toggle describes nothing new: ignored
	const toggled = reduceModeTracker(initialModeTracker(), { type: "toggle", mode: "auto", atMs: 2000 });
	assert.equal(reduceModeTracker(toggled, { type: "stamp", mode: null, ts: 1500 }).verdict, "hide");
	// the next real stamp is accepted again
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "plan", ts: 1001 }).verdict, "hide");
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "auto", ts: 1002 }).verdict, "show");
	// a missing mode is NOT a tombstone (no information either way)
	assert.equal(reduceModeTracker(initialModeTracker(), { type: "stamp", mode: undefined, ts: 1000 }).verdict, "unknown");
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: undefined, ts: 5 }).verdict, "unknown");
});

test("reduceModeTracker: a toggle is an edge — the same pill standing across renders counts once", () => {
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 100 });
	s = reduceModeTracker(s, render("auto mode on", "auto", 200));
	assert.equal(s.verdict, "hide");
	assert.equal(s.toggledAtMs, 200);
	assert.equal(s.lastPill, "auto mode on");
	// the same pill on the next render (not this build's behavior): no second toggle
	const standing = reduceModeTracker(s, render("auto mode on", "auto", 300));
	assert.equal(standing.toggledAtMs, 200, "a standing pill moved toggledAtMs");
	assert.equal(standing.verdict, "hide");
	// so it cannot fence out a stamp newer than the real toggle
	assert.equal(reduceModeTracker(standing, { type: "stamp", mode: "auto", ts: 250 }).verdict, "show", "the standing pill fenced out a fresh stamp");
	// a pill-less render resets the edge; the same pill again is a new toggle
	const cleared = reduceModeTracker(standing, render(null, null, 400));
	assert.equal(cleared.lastPill, null);
	const again = reduceModeTracker(cleared, render("auto mode on", "auto", 500));
	assert.equal(again.verdict, "hide");
	assert.equal(again.toggledAtMs, 500);
});

test("reduceModeTracker: a standing pill cannot hold a verdict under REFLEX_ALL_MODES either", () => {
	// leaving bypass is the one toggle that means "show" under allModes
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "bypassPermissions", ts: 1 }, true);
	assert.equal(s.verdict, "hide");
	s = reduceModeTracker(s, render("bypass permissions on", "bypassPermissions", 10), true);
	assert.equal(s.verdict, "show");
	// the pill standing, then a stamp that says the mode is bypass again
	s = reduceModeTracker(s, render("bypass permissions on", "bypassPermissions", 20), true);
	assert.equal(s.toggledAtMs, 10);
	s = reduceModeTracker(s, { type: "stamp", mode: "bypassPermissions", ts: 15 }, true);
	assert.equal(s.verdict, "hide", "a standing pill kept the suffix on in bypass");
});

test("reduceModeTracker: full cycle from an auto start — hidden in every non-auto mode", () => {
	// the captured sequence of an auto-started session cycling
	//   auto → manual → acceptEdits → plan → auto → manual
	const hints = [
		"(shift+tab to cycle) · ← for agents", // auto, steady
		"auto mode on (shift+tab to cycle) · ← for agents", // toggle render (left auto)
		"← for agents", // manual, steady
		"manual mode on", // toggle render (left manual)
		"(shift+tab to cycle)", // acceptEdits, steady
		"accept edits on (shift+tab to cycle)", // toggle render (left acceptEdits)
		"(shift+tab to cycle)", // plan, steady
		"plan mode on (shift+tab to cycle)", // toggle render (left plan)
		"(shift+tab to cycle)", // auto, steady (mode not yet confirmed)
		"auto mode on (shift+tab to cycle)", // toggle render (left auto)
		"", // manual, steady
	];
	const expect = ["show", "hide", "hide", "hide", "hide", "hide", "hide", "hide", "hide", "hide", "hide"];
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 1 });
	hints.forEach((hint, i) => {
		// fed the way the glue feeds it
		const pill = parseHintPill(hint);
		s = reduceModeTracker(s, render(pill.text, pill.mode, 10 + i));
		assert.equal(s.verdict === "show" ? "show" : "hide", expect[i], "render " + i + ": " + JSON.stringify(hint));
	});
});

test("reduceModeTracker: session started in manual — hidden from the first render, through a cycle into auto", () => {
	const stampsThenToggles = [
		{ type: "stamp", mode: "default", ts: 1 }, // first prompt/tool call
		{ type: "toggle", mode: "default", atMs: 10 }, // → acceptEdits
		{ type: "toggle", mode: "acceptEdits", atMs: 20 }, // → plan
		{ type: "toggle", mode: "plan", atMs: 30 }, // → auto (not yet confirmed)
		{ type: "stamp", mode: "auto", ts: 40 }, // next prompt: confirmed
	];
	let s = initialModeTracker();
	const verdicts = stampsThenToggles.map((ev) => (s = reduceModeTracker(s, ev)).verdict);
	assert.deepEqual(verdicts, ["hide", "unknown", "unknown", "unknown", "show"]);
});

test("reduceModeTracker: REFLEX_ALL_MODES — only leaving bypass is certain (and it means show)", () => {
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "bypassPermissions", ts: 1 }, true);
	assert.equal(s.verdict, "hide", "bypass never gates");
	s = reduceModeTracker(s, { type: "toggle", mode: "bypassPermissions", atMs: 10 }, true);
	assert.deepEqual(s, T("show", { toggledAtMs: 10 }));
	s = reduceModeTracker(s, { type: "stamp", mode: "plan", ts: 20 }, true);
	assert.deepEqual(s, T("show", { mode: "plan", toggledAtMs: 10 }), "plan gates under allModes");
	s = reduceModeTracker(s, { type: "toggle", mode: "plan", atMs: 30 }, true);
	assert.equal(s.verdict, "unknown", "plan → another gating mode or bypass: not certain");
	// without the flag the same stamps hide
	assert.equal(reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "plan", ts: 1 }, false).verdict, "hide");
});

test("reduceModeTracker: manual → bypass under REFLEX_ALL_MODES hides — the toggle render does carry manual's pill", () => {
	// manual's own row text is empty, but the toggle render out of it is "manual mode on"
	let s = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "default", ts: 1 }, true);
	assert.equal(s.verdict, "show", "manual gates under allModes");
	s = reduceModeTracker(s, render(parseHintPill("manual mode on").text, "default", 10), true);
	assert.equal(s.verdict, "unknown", "into bypass (or any other mode) is not certain → hidden");
	assert.equal(s.verdict === "show", false);
	// only a stamp can bring it back — and a stamp saying bypass keeps it hidden
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "bypassPermissions", ts: 20 }, true).verdict, "hide");
});

test("reduceModeTracker: malformed events and state change nothing", () => {
	const s0 = reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto", ts: 1 });
	for (const ev of [null, undefined, "stamp", {}, { type: "nonsense" }, { type: "stamp" }, { type: "stamp", mode: "", ts: 5 }, { type: "stamp", mode: 7, ts: 5 }, { type: "stamp", mode: false, ts: 5 }]) {
		assert.equal(reduceModeTracker(s0, ev), s0, "changed on " + JSON.stringify(ev));
	}
	// a render with no pill only notes "no pill seen"
	assert.deepEqual(reduceModeTracker(s0, { type: "render" }), s0);
	assert.equal(reduceModeTracker(s0, { type: "render" }).verdict, "show");
	assert.deepEqual(reduceModeTracker(null, { type: "stamp", mode: "auto", ts: 1 }), T("show", { mode: "auto" }));
	// a toggle without a usable time keeps the last known ordering point
	const toggled = reduceModeTracker(s0, { type: "toggle", mode: "auto", atMs: NaN });
	assert.equal(toggled.toggledAtMs, null);
	assert.equal(toggled.verdict, "hide");
});

test("reduceModeTracker: a stamp without a ts is still a stamp (pre-ledger shape tolerance)", () => {
	// ts 0 can only predate a toggle if one was seen after epoch — accept it when no toggle is on record
	assert.equal(reduceModeTracker(initialModeTracker(), { type: "stamp", mode: "auto" }).verdict, "show");
	// but never after a toggle: it cannot be shown to post-date it
	const s = reduceModeTracker(initialModeTracker(), { type: "toggle", mode: "plan", atMs: 500 });
	assert.equal(reduceModeTracker(s, { type: "stamp", mode: "auto" }).verdict, "unknown");
});

test("paneView: only a mode known to be non-gating hides the pane's stats", () => {
	// The pane is explicit inspection; the ambient surfaces have their own rule ('show' only).
	assert.equal(paneView({ ready: true, verdict: "hide" }), "inactive");
	assert.equal(paneView({ ready: false, verdict: "hide" }), "inactive");
	// No snapshot yet: one line, whichever of the other two it is
	assert.equal(paneView({ ready: false, verdict: "unknown" }), "nodata");
	assert.equal(paneView({ ready: false, verdict: "show" }), "nodata");
	// An unconfirmed mode shows the shared log's stats, marked as not this session's
	assert.equal(paneView({ ready: true, verdict: "unknown" }), "unconfirmed");
	assert.equal(paneView({ ready: true, verdict: "show" }), "live");
	// A verdict that is not one of the three is not trusted to gate: it reads as unconfirmed
	assert.equal(paneView({ ready: true, verdict: "SHOW" }), "unconfirmed");
	assert.equal(paneView({ ready: true }), "unconfirmed");
	// Malformed input claims nothing
	assert.equal(paneView({ ready: "yes", verdict: "show" }), "nodata");
	assert.equal(paneView(null), "nodata");
	assert.equal(paneView(), "nodata");
});
