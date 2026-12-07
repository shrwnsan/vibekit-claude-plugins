#!/usr/bin/env node
/**
 * reflex-mod-glue tests — the real hooks module, under plain node.
 *
 *   node --test plugins/reflex/scripts/tests/reflex-mod-glue.test.mjs
 *
 * hooks/register-health.js is where 0.4.3, 0.4.4 and 0.5.1–0.6.1 shipped
 * their bugs, and no test loaded it: the logic tests exercise
 * reflex-mod-logic.mjs, the imports test reads the source as text, and
 * `ui.render` only runs in a live session. These tests load the real module
 * through a loader hook that swaps its `claude-code` import for a stub, then
 * drive the registered hooks with a fake `$` — timers the test fires, files
 * the test holds, children the test answers. They pin the glue itself: which
 * hook answers what, when the ledger is read, what a queued re-sync does,
 * what the pane says, and that a failure inside any of it is swallowed.
 *
 * Each test loads its own instance of the module (imported with a `?instance=N`
 * query), so tracker and poll state never leak between them. What they assert
 * about the ENGINE (the toggle render carrying the previous
 * mode's pill, the `tail` slot clearing on the next paint) was captured from
 * a live session; see docs/2026-12-04-reflex-mode-ledger-plan.md.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ledgerDirFor, sessionModePath } from "../reflex-mod-logic.mjs";

await register("./mod-loader-hooks.mjs", import.meta.url);

// -- one fresh instance of the hooks module per test ---------------------------------

let instances = 0;

async function loadHooks() {
	const { register: registerMod } = await import(`../../hooks/register-health.js?instance=${++instances}`);
	const registered = [];
	registerMod((event, matcher, maybeHook) => {
		registered.push({
			event,
			matcher: typeof matcher === "object" && matcher !== null ? matcher : null,
			hook: typeof matcher === "function" ? matcher : maybeHook,
		});
	});
	const hookFor = (event, matcher) => {
		const found = registered.filter((r) => r.event === event && (matcher === undefined || JSON.stringify(r.matcher) === JSON.stringify(matcher)));
		assert.equal(found.length, 1, `expected exactly one ${event} hook for ${JSON.stringify(matcher)}, found ${found.length}`);
		return found[0].hook;
	};
	const surface = () =>
		registered
			.map((r) => r.event + (r.matcher ? `{${Object.entries(r.matcher).map(([k, v]) => `${k}=${v}`).join(",")}}` : ""))
			.sort();
	return { hookFor, surface };
}

// -- a fake engine --------------------------------------------------------------------

const SESSION_ID = "sess-glue";

function makeRuntime({ env = {}, log = true } = {}) {
	const envMap = { HOME: "/home/tester", REFLEX_STATE_FILE: "/state/failstate.json", ...env };
	const files = new Map();
	const stats = new Map();
	if (log) stats.set("/home/tester/.local/share/reflex/verdicts.jsonl", { kind: "file", size: 400, mtimeMs: 1 }); // see rt.bumpLog
	const calls = [];
	const timers = [];
	const intervals = [];
	const logPath = "/home/tester/.local/share/reflex/verdicts.jsonl";
	const ledgerPath = sessionModePath(ledgerDirFor(envMap.REFLEX_STATE_FILE, envMap.HOME), SESSION_ID);
	const rt = {
		calls, timers, intervals, files, stats, ledgerPath,
		// make the verdict log look changed, so the next poll recomputes
		bumpLog: () => { const st = stats.get(logPath); st.mtimeMs += 1; st.size += 1; },
		now: 1_700_000_000_000,
		ledger: null, // { mode, ts } — what the ledger read answers; null = no entry
		ledgerText: null, // raw override, for a corrupt entry
		tune: { status: "ok", asks: 3, perClass: [], candidates: [] },
		check: { stdout: "", exitCode: 0 },
		hold: null, // a deferred ({ promise, resolve }) the stats children wait on
		refuseRedraw: false,
	};
	const $ = {
		__test: { atoms: new Map(), readers: new Set(), writes: [] },
		env: { get: async (k) => { calls.push(["env.get", k]); return envMap[k] ?? null; } },
		fs: {
			read: async (path) => {
				calls.push(["fs.read", path]);
				if (path === ledgerPath) {
					if (rt.ledgerText !== null) return rt.ledgerText;
					if (rt.ledger) return JSON.stringify(rt.ledger) + "\n";
				}
				if (files.has(path)) return files.get(path);
				throw new Error("ENOENT " + path);
			},
			stat: async (path) => {
				calls.push(["fs.stat", path]);
				if (stats.has(path)) return stats.get(path);
				throw new Error("ENOENT " + path);
			},
			write: async (path, text) => {
				calls.push(["fs.write", path]);
				files.set(path, text);
			},
		},
		session: { id: async () => SESSION_ID },
		clock: {
			after: (ms, fn) => {
				const t = { ms, fn, fired: 0, cancelled: false };
				timers.push(t);
				return { cancel: () => { t.cancelled = true; } };
			},
			every: (ms, fn) => {
				intervals.push({ ms, fn });
				return () => {};
			},
			now: async () => rt.now,
		},
		process: {
			run: async (argv) => {
				calls.push(["process.run", argv[1]]);
				if (rt.hold) await rt.hold.promise;
				return argv[1].endsWith("reflex-tune.mjs")
					? { stdout: JSON.stringify(rt.tune), exitCode: 0 }
					: { stdout: rt.check.stdout, exitCode: rt.check.exitCode };
			},
		},
		store: {
			get: async (k) => {
				calls.push(["store.get", k]);
				return rt.store?.[k] ?? null;
			},
			set: async (k, v) => {
				calls.push(["store.set", k]);
				(rt.store ??= {})[k] = v;
			},
		},
		state: { get: async () => ({}), set: async () => ({}) },
		plugin: { root: "/plugin" },
		ui: {
			status: (line) => calls.push(["status", line === undefined ? null : line]),
			toast: (text) => calls.push(["toast", text]),
			log: (text) => calls.push(["log", text]),
			invalidate: (event) => {
				if (rt.refuseRedraw) throw new Error("invalidate refused");
				calls.push(["invalidate", event]);
			},
			open: async () => ({ isPlaced: false, reason: "no surface" }),
			close: () => {},
			resolve: () => ({
				Box: (props) => ({ type: "Box", props }),
				Text: (props) => ({ type: "Text", props }),
				Button: (props) => ({ type: "Button", props }),
			}),
		},
	};
	return { $, rt };
}

// `next`: a stand-in for the engine's own drawing
const engine = async (e) => ({ ...e, drawn: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => {
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	return { promise, resolve };
};

const count = (rt, name) => rt.calls.filter((c) => c[0] === name).length;
const resyncs = (rt) => rt.timers.filter((t) => t.ms === 100 && !t.cancelled && t.fired === 0).length; // queued, not yet run
async function fireTimers(rt) {
	const due = rt.timers.filter((t) => !t.cancelled && t.fired === 0);
	for (const t of due) {
		t.fired += 1;
		await t.fn();
	}
	return due.length;
}
const tick = (rt) => rt.intervals[0].fn(); // one poll tick
const ledgerReads = (rt) => rt.calls.filter((c) => c[0] === "fs.read" && c[1] === rt.ledgerPath).length;

const sessionStart = (h, $) => h.hookFor("session.start")($, { source: "startup" }, async (e) => ({ cwd: e.cwd }));
const turnStart = (h, $, extra = {}) => h.hookFor("turn.start")($, { text: "hi", turnId: "t", ...extra }, engine);
const turnComplete = (h, $, extra = {}) => h.hookFor("turn.complete")($, { turnId: "t", ...extra }, async () => ({ text: "ok" }));

async function render(h, $, { hint = "(shift+tab to cycle)", surface = "terminal", tail, isDraft = false, isWorking = false } = {}) {
	const props = { isDraft, isWorking, hint };
	if (tail !== undefined) props.tail = tail;
	const out = await h.hookFor("ui.render", { component: "PromptHint" })($, { surface, component: "PromptHint", requestId: "prompt-hint", props }, engine);
	return out.props;
}
const tailOf = (props) => props.tail ?? null;

// the widget's one atom, as the stub holds it
const health = ($) => {
	const atom = [...$.__test.atoms.keys()][0];
	return atom ? $.__test.atoms.get(atom) : null;
};

async function paneRows(h, $) {
	const tree = await h.hookFor("ui.render", { component: "Pane" })($, { surface: "terminal", component: "Pane", requestId: "reflex-health", props: { bodyColumns: 60 } }, engine);
	const rows = [];
	const walk = (node) => {
		if (!node || typeof node !== "object") return;
		if (node.type === "Text") rows.push([].concat(node.props?.children ?? []).map(String).join(""));
		const kids = node.props?.children;
		[].concat(kids ?? []).forEach(walk);
	};
	walk(tree);
	return rows;
}

// the health command, as the engine runs it for a typed /reflex:health
const openPane = (h, $, args = "") => h.hookFor("command.run", { command: "reflex:health" })($, { args }, engine);

// bring a runtime up with its hooks and put the tracker in a stamped state
async function bootWith(mode, { env = {}, log = true, dt = 0 } = {}) {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime({ env, log });
	await sessionStart(hooks, $);
	rt.ledger = { mode, ts: Date.now() + dt };
	await turnStart(hooks, $);
	await fireTimers(rt);
	return { hooks, $, rt };
}

// -- the hooks ------------------------------------------------------------------------

test("registers the surface hooks", async () => {
	const { surface } = await loadHooks();
	assert.deepEqual(surface(), [
		"command.run{command=reflex:health}",
		"session.start",
		"turn.complete",
		"turn.start",
		"ui.render{component=Pane}",
		"ui.render{component=PromptHint}",
	]);
});

test("a fresh session is hidden: nothing is read or drawn until a stamp says the gate gates", async () => {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime();
	await sessionStart(hooks, $);
	assert.deepEqual(rt.timers.map((t) => t.ms), [2000], "one first-poll timer");
	assert.deepEqual(rt.intervals.map((t) => t.ms), [60000], "one poll interval");
	assert.equal(tailOf(await render(hooks, $)), null, "unknown mode → no suffix");
	assert.equal($.__test.readers.size, 0, "a hidden render reads nothing — it is not subscribed to the snapshot");
	assert.equal(count(rt, "process.run"), 0, "no children before a poll");
});

test("a stamp read at turn.start shows the suffix once the queued poll has made it earnable", async () => {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime();
	await sessionStart(hooks, $);
	rt.ledger = { mode: "auto", ts: Date.now() };
	await turnStart(hooks, $);
	assert.equal(resyncs(rt), 1, "a verdict move queues one re-sync");
	assert.equal(tailOf(await render(hooks, $)), null, "not earnable yet — the snapshot is not ready");
	await fireTimers(rt);
	assert.ok(count(rt, "process.run") >= 2, "the poll ran the stats children");
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	assert.ok(rt.calls.some((c) => c[0] === "invalidate" && c[1] === "ui.render"), "a redraw was requested");
	// a subagent's turn carries no fact about this session: nothing is read
	rt.calls.length = 0;
	await turnStart(hooks, $, { agentId: "sub-1" });
	await turnComplete(hooks, $, { agentId: "sub-1" });
	assert.equal(count(rt, "fs.read"), 0, "a subagent turn read the ledger");
	// the end of a main turn does read it (a mid-turn mode change has no other witness)
	await turnComplete(hooks, $);
	assert.equal(count(rt, "fs.read"), 1, "turn.complete reads the ledger once");
});

test("a toggle render hides at once — on that very render, without reading anything", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	$.__test.readers.clear();
	rt.calls.length = 0;

	const props = await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" });
	assert.equal(tailOf(props), null, "the toggle render itself carries no suffix");
	assert.equal(props.hint, "auto mode on (shift+tab to cycle)", "the engine's line is not touched");
	assert.equal(count(rt, "fs.read"), 0, "a render never reads the ledger");
	assert.equal($.__test.readers.size, 0, "a hidden render does not read the snapshot");
	// the steady rows of the mode just entered stay hidden
	assert.equal(tailOf(await render(hooks, $, { hint: "" })), null);
	assert.equal(tailOf(await render(hooks, $, { hint: "← for agents" })), null);

	// the queued re-sync parks the snapshot and clears the status line
	assert.equal(resyncs(rt), 1);
	await fireTimers(rt);
	assert.equal(health($).ready, false);
	assert.equal(health($).gateOn, false);
	assert.ok(rt.calls.some((c) => c[0] === "status" && c[1] === null), "status line cleared");
});

test("a toggle is an edge: the same pill standing is not a second toggle and cannot fence out a fresh stamp", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	const pill = "auto mode on (shift+tab to cycle)";
	assert.equal(tailOf(await render(hooks, $, { hint: pill })), null, "left auto → hidden");
	await sleep(5);
	rt.ledger = { mode: "auto", ts: Date.now() };
	await turnStart(hooks, $);
	await fireTimers(rt);
	// the same pill again, AFTER a stamp newer than the real toggle: the stamp stands
	assert.equal(tailOf(await render(hooks, $, { hint: pill })), "✓ reflex ok", "a standing pill hid the suffix again");
	// a pill-less render resets the edge; the same pill after it IS a new toggle
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	assert.equal(tailOf(await render(hooks, $, { hint: pill })), null, "a real second toggle hides");
});

test("REFLEX_ALL_MODES: leaving bypass shows at once, manual at idle carries the suffix, a toggle out of manual hides", async () => {
	const { hooks, $, rt } = await bootWith("bypassPermissions", { env: { REFLEX_ALL_MODES: "1" } });
	assert.equal(tailOf(await render(hooks, $)), null, "bypass never gates");
	assert.equal(tailOf(await render(hooks, $, { hint: "bypass permissions on (shift+tab to cycle)" })), null, "not earnable before the poll");
	assert.equal(resyncs(rt), 1, "leaving bypass is a verdict move");
	await fireTimers(rt);
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok", "leaving the only non-gating mode is certain: shown");
	// a stamp says manual: it gates under allModes, and its idle row has no text of its own
	rt.ledger = { mode: "default", ts: Date.now() + 1000 };
	await turnStart(hooks, $);
	assert.equal(tailOf(await render(hooks, $, { hint: "" })), "✓ reflex ok", "manual's idle row — the tail is still drawn");
	assert.equal(tailOf(await render(hooks, $, { hint: "manual mode on" })), null, "a toggle out of manual → unknown → hidden");
	assert.equal(tailOf(await render(hooks, $, { hint: "accept edits on (shift+tab to cycle)" })), null, "…and on into bypass: still hidden");
});

test("a tombstone — a new process has the session — returns the tracker to unknown", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	rt.ledger = { mode: null, ts: Date.now() + 1000 };
	await turnStart(hooks, $);
	assert.equal(tailOf(await render(hooks, $)), null, "a resumed session's earlier stamp no longer shows");
	await fireTimers(rt);
	assert.equal(health($).ready, false, "unconfirmed, and nobody has asked for the pane: parked");
	// and no entry at all keeps the last verdict (a pruned entry must not flicker)
	rt.ledger = null;
	await tick(rt);
	assert.equal(tailOf(await render(hooks, $)), null);
});

test("a poll asked for while one runs is not dropped: the stale publish is undone at once", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");

	rt.hold = deferred();
	rt.bumpLog();
	const childrenBefore = count(rt, "process.run");
	const inflight = tick(rt); // a tick's poll is inside its child spawns…
	await new Promise((r) => setImmediate(r));
	assert.equal(count(rt, "process.run"), childrenBefore + 2, "the first poll is waiting on its children");
	assert.equal(health($).ready, true, "and has not published anything yet");

	// …when the user toggles out of auto
	assert.equal(tailOf(await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" })), null);
	assert.equal(resyncs(rt), 1);
	const readsBefore = ledgerReads(rt);
	await fireTimers(rt); // the queued re-sync bounces off the running poll
	assert.equal(ledgerReads(rt), readsBefore, "it bounced without reading anything");
	assert.equal(health($).ready, true, "the first poll has not published yet");

	rt.hold.resolve();
	await inflight;
	assert.equal(ledgerReads(rt), readsBefore + 1, "the poll ran a second time once the first ended");
	assert.equal(count(rt, "process.run"), childrenBefore + 2, "the second run parks — nothing to recompute");
	assert.equal(health($).ready, false, "the stale ready-state was not re-parked");
	assert.equal(health($).gateOn, false);
	const statuses = rt.calls.filter((c) => c[0] === "status").map((c) => c[1]);
	assert.equal(statuses.at(-1), null, "the status line ends cleared, not on the stale state");
});

test("a verdict move made inside a poll asks for the redraw itself (a reload's first poll)", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	rt.ledger = { mode: null, ts: Date.now() + 1000 };
	await turnStart(hooks, $);
	await fireTimers(rt);
	// parked and unknown; a stamp lands with no turn boundary, and a tick finds it
	rt.ledger = { mode: "auto", ts: Date.now() + 2000 };
	rt.calls.length = 0;
	await tick(rt);
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok", "the tick made the suffix earnable");
	assert.ok(rt.calls.some((c) => c[0] === "invalidate" && c[1] === "ui.render"), "the poll asked for the row to be redrawn");
});

test("the pane names the state: unseen, inactive after a toggle, inactive by stamp", async () => {
	// unseen, under REFLEX_ALL_MODES (for the scope wording): one line before the
	// pane's first poll, then the shared log's stats under the note
	{
		const hooks = await loadHooks();
		const { $, rt } = makeRuntime({ env: { REFLEX_ALL_MODES: "1" } });
		await sessionStart(hooks, $);
		await openPane(hooks, $);
		const before = await paneRows(hooks, $);
		assert.ok(before.includes("No data yet — the first poll lands within a minute."), before.join(" | "));
		assert.ok(!before.some((r) => /not yet confirmed|Gate inactive/.test(r)), "before the first poll no verdict is claimed: " + before.join(" | "));
		await fireTimers(rt);
		const rows = await paneRows(hooks, $);
		assert.ok(
			rows.includes("Mode not yet confirmed for this session — reflex gates in every mode except bypass, so the ambient display stays hidden until a prompt or Bash call reports the mode."),
			rows.join(" | "),
		);
		assert.ok(rows.some((r) => r.startsWith("Trips")), "the stats are there under the note: " + rows.join(" | "));
	}
	// unseen, default scope
	{
		const hooks = await loadHooks();
		const { $, rt } = makeRuntime();
		await sessionStart(hooks, $);
		await openPane(hooks, $);
		await fireTimers(rt);
		const rows = await paneRows(hooks, $);
		assert.ok(rows.some((r) => /not yet confirmed .* reflex gates in auto mode only/.test(r)), rows.join(" | "));
	}
	// inactive by toggle: the mode's NAME is not known yet — say so, without doubling the word
	{
		const { hooks, $, rt } = await bootWith("auto");
		await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" });
		await fireTimers(rt);
		const rows = await paneRows(hooks, $);
		assert.ok(rows.includes("Gate inactive in the current mode — reflex is not gating, so stats are frozen and the ambient display is suppressed."), rows.join(" | "));
		assert.ok(!rows.some((r) => /mode mode/.test(r)), rows.join(" | "));
	}
	// inactive by stamp: the mode is named
	{
		const { hooks, $ } = await bootWith("plan");
		const rows = await paneRows(hooks, $);
		assert.ok(rows.includes("Gate inactive in plan mode — reflex is not gating, so stats are frozen and the ambient display is suppressed."), rows.join(" | "));
	}
	// earnable: live content, no banner
	{
		const { hooks, $ } = await bootWith("auto");
		const rows = await paneRows(hooks, $);
		assert.ok(rows.some((r) => r.startsWith("No tune candidates")), rows.join(" | "));
		assert.ok(!rows.some((r) => /Gate inactive|not yet confirmed/.test(r)), rows.join(" | "));
	}
});

test("a surface that draws no tail gets the line rewritten; no tail is carried over to it", async () => {
	const { hooks, $ } = await bootWith("auto");
	const shown = await render(hooks, $, { surface: "desktop" });
	assert.equal(shown.hint, "(shift+tab to cycle)  ·  ✓ reflex ok");
	assert.equal("tail" in shown, false);
	await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" });
	const hidden = await render(hooks, $, { surface: "desktop", tail: "✓ reflex ok" });
	assert.equal(hidden.hint, "(shift+tab to cycle)");
	assert.equal("tail" in hidden, false);
});

test("a tail this widget did not write is left alone — hidden keeps it, shown joins after it", async () => {
	const foreign = "enter joins the running turn";
	const { hooks, $ } = await bootWith("auto");
	assert.equal(tailOf(await render(hooks, $, { tail: foreign })), `${foreign} · ✓ reflex ok`);
	assert.equal(tailOf(await render(hooks, $, { tail: `${foreign} · ✓ reflex ok` })), `${foreign} · ✓ reflex ok`, "never doubled");
	await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)", tail: `${foreign} · ✓ reflex ok` });
	assert.equal(tailOf(await render(hooks, $, { tail: `${foreign} · ✓ reflex ok` })), foreign, "hidden: only our own segment goes");
});

test("a corrupt ledger entry or a refused redraw never breaks a hook", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	rt.refuseRedraw = true;
	rt.ledgerText = "{not json";
	await turnStart(hooks, $); // unreadable entry: keep the last verdict
	assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok", "an unreadable entry changed the verdict");
	await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" });
	await fireTimers(rt); // the re-sync's redraw is refused: swallowed
	assert.equal(tailOf(await render(hooks, $)), null);
	assert.equal(health($).ready, false, "the poll itself still ran");
	// a stats child that answers garbage is logged once and swallowed
	rt.ledgerText = null;
	rt.tune = null;
	rt.ledger = { mode: "auto", ts: Date.now() + 5000 };
	rt.calls.length = 0;
	await turnStart(hooks, $);
	await fireTimers(rt);
	assert.equal(rt.calls.filter((c) => c[0] === "log" && /tune stats/.test(c[1])).length, 1, "the failure was logged exactly once");
	assert.equal(tailOf(await render(hooks, $)), null, "and nothing was drawn from it");
});

test("the display kill switch passes every row through untouched and starts no poller", async () => {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime({ env: { REFLEX_HEALTH: "off" } });
	await sessionStart(hooks, $);
	assert.deepEqual(rt.timers, [], "no first-poll timer");
	assert.deepEqual(rt.intervals, [], "no poll interval");
	const props = await render(hooks, $, { tail: "someone else's tail" });
	assert.deepEqual(props, { isDraft: false, isWorking: false, hint: "(shift+tab to cycle)", tail: "someone else's tail" });
	// the gate is unaffected: the pane command says the display is off
	const out = await hooks.hookFor("command.run", { command: "reflex:health" })($, { args: "" }, engine);
	assert.match(JSON.stringify(out), /display is off/);
});

// -- an unconfirmed mode: the pane fills, the ambient surfaces wait ------------------

test("an unconfirmed mode still fills the pane once it is opened: the shared log's stats, and none of the ambient surfaces", async () => {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime();
	rt.check.stdout = "TRIP: providers unreachable\n";
	await sessionStart(hooks, $);
	await fireTimers(rt); // the first poll: nothing is stamped and nobody has asked for the pane
	assert.equal(count(rt, "process.run"), 0, "unconfirmed and unasked: nothing is computed");
	await openPane(hooks, $);
	assert.equal(resyncs(rt), 1, "the open queues the poll that fills the pane");
	await fireTimers(rt);
	assert.ok(count(rt, "process.run") >= 2, "the stats children ran");
	assert.equal(health($).ready, true, "the pane has a snapshot");
	assert.equal(health($).gateOn, false, "flagged: not this session's gate");
	assert.deepEqual(health($).trips, ["providers unreachable"]);
	// the ambient surfaces keep their own rule — nothing is shown for a session that may not be gating
	assert.equal(tailOf(await render(hooks, $)), null, "the suffix follows the tracker, not the snapshot");
	assert.equal(count(rt, "toast"), 0, "no trip toast from a session that may not be gating");
	assert.equal(rt.store?.seen, undefined, "and nothing marked seen — a gating session still announces it");
	assert.equal(rt.calls.filter((c) => c[0] === "status" && c[1] !== null).length, 0, "no status line");
	// the pane: the note, then the stats
	const rows = await paneRows(hooks, $);
	assert.ok(rows.some((r) => /not yet confirmed .* reflex gates in auto mode only/.test(r)), rows.join(" | "));
	assert.ok(rows.some((r) => /providers unreachable/.test(r)), rows.join(" | "));
	// an open pane stays fresh: a changed log is recomputed on the next tick, still unannounced
	rt.calls.length = 0;
	rt.bumpLog();
	await tick(rt);
	assert.ok(count(rt, "process.run") >= 2, "the tick recomputed");
	assert.equal(count(rt, "toast"), 0, "and still announced nothing");
});

test("confirmed into a gating mode: the pane drops its note and the surfaces it held back announce at once", async () => {
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime();
	rt.check.stdout = "TRIP: providers unreachable\n";
	await sessionStart(hooks, $);
	await openPane(hooks, $);
	await fireTimers(rt); // unconfirmed: computed for the pane, nothing announced
	rt.ledger = { mode: "auto", ts: Date.now() };
	rt.calls.length = 0;
	await turnStart(hooks, $); // reads the stamp: unknown → show
	assert.equal(resyncs(rt), 1);
	await fireTimers(rt);
	assert.ok(count(rt, "process.run") >= 2, "a move into a gating mode recomputes at once — the quiet-box floor does not apply");
	assert.ok(rt.calls.some((c) => c[0] === "toast" && /trip — providers unreachable/.test(c[1])), "the trip is announced now: " + JSON.stringify(rt.calls.filter((c) => c[0] === "toast")));
	assert.deepEqual(rt.store?.seen?.trips, ["providers unreachable"], "and marked seen by the session that announced it");
	assert.ok(rt.calls.some((c) => c[0] === "status" && c[1] !== null), "the warn line is up");
	assert.equal(tailOf(await render(hooks, $)), null, "a trip keeps the healthy suffix off");
	const rows = await paneRows(hooks, $);
	assert.ok(!rows.some((r) => /not yet confirmed/.test(r)), rows.join(" | "));
	assert.ok(rows.some((r) => /providers unreachable/.test(r)), rows.join(" | "));
});

test("a known non-gating mode still parks the snapshot: the pane shows the banner, whatever it held before", async () => {
	const { hooks, $, rt } = await bootWith("auto");
	assert.ok((await paneRows(hooks, $)).some((r) => r.startsWith("Trips")), "live first");
	// toggled out of auto: the tracker hides on that very render; the pane follows it
	// before the queued poll has parked the snapshot
	await render(hooks, $, { hint: "auto mode on (shift+tab to cycle)" });
	const rows = await paneRows(hooks, $);
	assert.ok(rows.includes("Gate inactive in the current mode — reflex is not gating, so stats are frozen and the ambient display is suppressed."), rows.join(" | "));
	assert.ok(!rows.some((r) => r.startsWith("Trips")), "no stats under the banner: " + rows.join(" | "));
	await fireTimers(rt);
	assert.equal(health($).ready, false);
});

test("opening the pane re-syncs at once instead of waiting for the next tick", async () => {
	// Nothing stamped yet — the state of every session right after an update and
	// a plugin reload: the command is answered in-process, so it is itself
	// neither a prompt nor a Bash call (measured in a live session).
	{
		const hooks = await loadHooks();
		const { $, rt } = makeRuntime();
		await sessionStart(hooks, $);
		await openPane(hooks, $);
		assert.equal(resyncs(rt), 1, "a poll is queued for the pane");
		await fireTimers(rt);
		assert.equal(health($).ready, true, "the pane has stats");
		assert.ok(rt.calls.some((c) => c[0] === "invalidate" && c[1] === "ui.render"), "and asked for a redraw");
		const rows = await paneRows(hooks, $);
		assert.ok(rows.some((r) => /not yet confirmed/.test(r)) && rows.some((r) => r.startsWith("Trips")), rows.join(" | "));
		assert.equal(tailOf(await render(hooks, $)), null, "the ambient rule is unchanged");
	}
	// A stamp exists but this module instance has not read it yet (right after a
	// reload): the open reads it, so the pane opens on the confirmed state
	{
		const hooks = await loadHooks();
		const { $, rt } = makeRuntime();
		await sessionStart(hooks, $);
		rt.ledger = { mode: "auto", ts: Date.now() };
		await openPane(hooks, $);
		assert.equal(ledgerReads(rt), 1, "the open read the ledger");
		assert.equal(resyncs(rt), 1);
		await fireTimers(rt);
		const rows = await paneRows(hooks, $);
		assert.ok(!rows.some((r) => /not yet confirmed|No data yet/.test(r)), rows.join(" | "));
		assert.equal(tailOf(await render(hooks, $)), "✓ reflex ok");
	}
	// Nothing new to learn and a snapshot on hand: the open queues nothing
	{
		const { hooks, $, rt } = await bootWith("auto");
		await openPane(hooks, $);
		assert.equal(resyncs(rt), 0, "no poll queued");
	}
	// A failed read never keeps the pane from opening
	{
		const hooks = await loadHooks();
		const { $, rt } = makeRuntime();
		await sessionStart(hooks, $);
		$.session.id = async () => { throw new Error("session id unavailable"); };
		const out = await openPane(hooks, $);
		assert.equal(JSON.stringify(out), JSON.stringify({ text: "reflex health: no surface" }), "the open went ahead");
	}
});

test("a pane that outlived its module (a reload with the pane open) asks for its stats again — once", async () => {
	// A reload re-instantiates the module: its variables start over, so nobody
	// in the new instance has asked for the pane, and a tick parks the
	// snapshot the pane still shows.
	const hooks = await loadHooks();
	const { $, rt } = makeRuntime(); // nothing stamped for this session yet — the state right after an update
	await sessionStart(hooks, $);
	await tick(rt);
	assert.equal(health($).ready, false, "parked: unconfirmed and unasked");
	let rows = await paneRows(hooks, $);
	assert.ok(rows.includes("No data yet — the first poll lands within a minute."), rows.join(" | "));
	assert.equal(resyncs(rt), 1, "the pane's render queued one poll — a render never waits on one");
	await fireTimers(rt);
	assert.equal(health($).ready, true, "refilled");
	assert.equal(health($).gateOn, false, "unconfirmed: for the pane only");
	rows = await paneRows(hooks, $);
	assert.ok(rows.some((r) => /not yet confirmed/.test(r)) && rows.some((r) => r.startsWith("Trips")), "the stats are back, under the note: " + rows.join(" | "));
	assert.equal(resyncs(rt), 0, "asked already: the next render queues nothing (no render/poll loop)");
	assert.equal(tailOf(await render(hooks, $)), null, "the ambient rule is unchanged");
});
