// reflex health-widget mod — status line, rising-edge toasts, /reflex:health
// pane.
//
// The widget READS the verdict log's stats and DRAWS. It never changes gate
// behavior except the explicit "disable" press, which requires a second
// confirming press and writes the user config file (the same file a hand
// edit or /reflex:tune writes) plus the tune audit line. Everything is
// fail-safe: any poll/render/press error is logged once via $.ui.log and
// swallowed — a broken widget must never spam or break a session.
//
// Surfaces: the ambient health line lives under the prompt via $.ui.status —
// plain text on the terminal's own background (the AbovePrompt band strip is
// engine-styled and ignores the terminal theme in dark setups, so the widget
// stopped drawing there). Toasts unchanged. The pane is for interaction.
//
// Kill switch: REFLEX_HEALTH=off (env) or { "health": false } in the config
// file turns the DISPLAY off — the gate is unaffected. Env wins over config;
// read once per session.start (a change takes effect on the next session or
// module reload).
//
// API notes (mods docs + this build's generated types, plus what the field
// said where they disagreed): timers never start a turn, but they DO fire
// during one (measured — see syncAfterModeMove); a ui.render hook may read
// but never write $.state, and `read($, atom)` subscribes — a poll write redraws without any
// invalidate; $.process.run rejects on timeout or unstartable program;
// $.fs.stat rejects ENOENT; $.fs.read caps at 4 MiB, so the multi-MB verdict
// JSONL is stat-gated here and parsed only by the tune child; session.start
// re-fires after every module reload but not after /clear or /resume — the
// next poll (≤60 s) rewrites the status line.
//
// Mode source — two per-session sources, reduced by `reduceModeTracker`
// (logic module). Permission mode is per-session, and no `$` read carries
// it — the one event input that does (`agent.spawn`'s `permissionMode`)
// fires only when a subagent is spawned:
//   STAMP  the gate and the prompt hook write this session's ledger entry
//          { mode, ts } (scripts/reflex-mode-ledger.mjs); read here through
//          `$` by $.session.id() — on turn.start, after every turn, and on
//          every poll tick. Authoritative, but only as fresh as the
//          session's last prompt or Bash call.
//   TOGGLE a mode toggle renders PromptHint twice: the first render's `hint`
//          is the PREVIOUS mode's pill text, the second is pill-less — in
//          every mode (field-captured). A leading pill therefore means "just
//          left that mode": leaving auto hides at once, certain.
// Everything else waits for a stamp; UNKNOWN DISPLAYS AS HIDDEN on the
// AMBIENT surfaces — a health display for a gate that is not gating is the
// bug, a missing one until the next prompt is not.
// The PANE is explicit inspection and reads looser (`paneView`, logic
// module): only a mode known to be non-gating shows the banner; an
// unconfirmed one still gets the shared log's stats, under a note — and
// opening the pane is what asks for them (openHealthPane). The health
// command is answered in-process: a typed /reflex:health is neither a prompt
// nor a Bash call (measured), so it can never confirm the mode itself.
import { atom, read, update } from 'claude-code';
import { computeBandLine, diffTrips, mergeDisableConfig, classDisablePlan, formatClassCompact } from '../scripts/reflex-mod-logic.mjs';

const PANE = 'reflex-health';
const POLL_MS = 60_000;
const RECOMPUTE_MIN_MS = 10 * 60 * 1000; // quiet-box re-check floor for trips

const INITIAL = { ready: false, stats: null, trips: [], infos: [], candidates: [], pendingDisable: null, namesExpanded: false, atMs: 0, gateOn: true, mode: null };
// One reactive snapshot, written ONLY by poll() and press handlers — the pane
// hook reads it, which subscribes it: a write redraws. The atom ref must be
// inline string literals (the validator's static scan reads them); they must
// match the manifest name and the types/index.d.ts contract.
const health = atom({ plugin: 'reflex', key: 'health' }, INITIAL);

// Module vars reset on reload — harmless: session.start re-arms the poller
// and the first poll is a first-run by design.
let lastStamp = null;
let lastComputeMs = 0;
let polling = false;
let displayOn = true; // kill-switch verdict, decided once per session.start
// This session's display verdict: { verdict: 'show' | 'hide' | 'unknown',
// mode, toggledAtMs }. Starts unknown (hidden); the first poll reads the
// ledger, so a reload costs one poll tick and nothing else.
let tracker = initialModeTracker();
let pollQueued = false; // one queued re-sync per verdict move (see syncAfterModeMove)
let pollAgain = false; // a poll was asked for while one ran: run once more when it ends
// The pane asked for its stats in this module instance. While the mode is
// unconfirmed, only that makes the poll compute (see poll): a session that
// never opens the pane costs nothing extra.
let paneAsked = false;
// Whether the snapshot on hand was published under a gating verdict. False
// after a park or an unconfirmed compute: the next poll under 'show'
// recomputes at once, so the surfaces held back until then speak now.
let lastPublishGated = true;
let allModesCache = false; // REFLEX_ALL_MODES verdict, refreshed by session.start + poll
const logged = new Set();

// Static analysis: `$` passes only to top-level `function` declarations, and
// every API call is spelled $.ns.method in full — never aliased.
function logOnce($, msg) {
	if (logged.has(msg)) return;
	logged.add(msg);
	try {
		$.ui.log('reflex-health: ' + msg);
	} catch { /* last resort: swallow */ }
}

async function seen($) {
	const s = await $.store.get('seen');
	const base = typeof s === 'object' && s !== null ? s : {};
	return { trips: Array.isArray(base.trips) ? base.trips : [], candidates: Array.isArray(base.candidates) ? base.candidates : [] };
}

// Read this session's ledger entry into the tracker. One small file. No entry
// yet (a fresh session before its first prompt or Bash call), an unreadable
// one, or a session id that is not a safe file name all mean "keep the last
// verdict". A TOMBSTONE — a new process took this session over — means the
// mode is unseen: the reducer returns it to unknown. Returns whether the
// verdict moved.
async function loadModeStamp($) {
	const p = await paths($);
	const path = sessionModePath(p.modes, String((await $.session.id()) ?? ''));
	if (!path) return false;
	let text;
	try {
		text = await $.fs.read(path);
	} catch {
		return false; // absent: nothing stamped for this session yet
	}
	const entry = parseSessionMode(text);
	if (!entry) return false;
	const before = tracker.verdict;
	tracker = reduceModeTracker(tracker, { type: 'stamp', mode: entry.mode, ts: entry.ts }, allModesCache);
	return tracker.verdict !== before;
}

// A verdict move re-syncs the ambient surfaces on a timer tick — never
// inline: a hook on a render's or a turn's path must not wait on a poll that
// spawns children. (Timers fire during a turn too — measured: an `after(100)`
// queued at turn.start fires 100 ms later, mid-turn.) The hint hook itself
// follows the tracker instantly; the poll refreshes what it reads. Its own
// redraw covers a move made inside a poll; the one here covers a move made
// BEFORE it (a stamp read at turn.start): the hint hook reads the snapshot
// only once the verdict says 'show', so a poll that made it ready after a
// hidden stretch had no reader to redraw.
function syncAfterModeMove($) {
	if (pollQueued) return;
	pollQueued = true;
	try {
		$.clock.after(100, async () => {
			pollQueued = false;
			try {
				await poll($);
				requestRedraw($);
			} catch (err) {
				logOnce($, 'mode re-sync: ' + (err?.message ?? String(err)));
			}
		});
	} catch {
		pollQueued = false;
	}
}

// How the gate scopes itself in this session, in the pane banner's words.
function gatingScope() {
	return allModesCache ? 'reflex gates in every mode except bypass' : 'reflex gates in auto mode only';
}

async function nudgeState($) {
	const s = await $.store.get('nudge');
	const base = typeof s === 'object' && s !== null ? s : {};
	return { atMs: Number.isFinite(base.atMs) ? base.atMs : null, forLabels: Array.isArray(base.forLabels) ? base.forLabels : [] };
}

async function paneOpenAtMs($) {
	const s = await $.store.get('pane');
	const at = typeof s === 'object' && s !== null ? Number(s.atMs) : NaN;
	return Number.isFinite(at) ? at : null;
}

// Nudge cadence: env REFLEX_NUDGE_HOURS wins (present-but-garbage → off —
// env is explicit), then config key "nudgeHours" (hours > 0), else off.
// Default stays off: the rising-edge toasts already cover the news; this is
// the opt-in checkpoint for pending candidates (research-001 decision 6).
async function nudgeIntervalMs($) {
	const envV = await $.env.get('REFLEX_NUDGE_HOURS');
	if (envV != null && String(envV).trim() !== '') {
		const n = Number(envV);
		return Number.isFinite(n) && n > 0 ? n * 3_600_000 : 0;
	}
	const p = await paths($);
	try {
		const cfg = JSON.parse(await $.fs.read(p.cfg));
		const n = Number(cfg?.nudgeHours);
		return Number.isFinite(n) && n > 0 ? n * 3_600_000 : 0;
	} catch {
		return 0; // missing/unreadable config: no nudge schedule known
	}
}

async function paths($) {
	const home = (await $.env.get('HOME')) ?? '';
	const logOver = await $.env.get('REFLEX_LOG');
	const cfgOver = await $.env.get('REFLEX_CONFIG');
	const state = (await $.env.get('REFLEX_STATE_FILE')) || home + '/.local/share/reflex/failstate.json';
	return {
		log: logOver || home + '/.local/share/reflex/verdicts.jsonl',
		cfg: cfgOver || home + '/.claude/reflex-config.json',
		state,
		modes: ledgerDirFor(state, home), // the per-session mode ledger, beside the failstate file
	};
}

// Kill switch: env REFLEX_HEALTH=off wins; config key "health": false | "off"
// is the persistent form. Missing config or key → on. Anything unreadable →
// on (fail toward visible, since the gate itself is unaffected either way).
async function displayEnabled($) {
	if ((await $.env.get('REFLEX_HEALTH')) === 'off') return false;
	const p = await paths($);
	try {
		const cfg = JSON.parse(await $.fs.read(p.cfg));
		return !(cfg?.health === false || cfg?.health === 'off');
	} catch {
		return true;
	}
}

// The AMBIENT announcements of one poll — for a session whose gate is gating
// only. poll decides that; an unconfirmed session gets the snapshot and no
// word (see the pane rule at the top of this file).
async function announce($, trips, labels, nowMs) {
	// Rising edges only, against what we have already announced. The seen
	// set lives in $.store: shared across sessions, survives reloads —
	// a state another session announced is not new to this one.
	const prev = await seen($);
	const { newTrips } = diffTrips(prev.trips, trips);
	for (const t of newTrips) $.ui.toast('reflex: trip — ' + t);
	for (const l of labels) {
		if (!prev.candidates.includes(l)) $.ui.toast('reflex: new tune candidate — ' + l);
	}
	await $.store.set('seen', { trips, candidates: labels });

	// Opt-in nudge checkpoint: one toast per cadence interval while
	// un-actioned candidates stay pending — suppressed by a pane open
	// since the last nudge, re-armed only by a material change in the
	// candidate set. State lives in $.store: cross-session, so a nudge
	// in one session arms the cadence everywhere (research-001 decision 6).
	try {
		const intervalMs = await nudgeIntervalMs($);
		const nudged = await nudgeState($);
		const paneAt = await paneOpenAtMs($);
		const labelsSorted = [...labels].sort();
		if (shouldNudge({ intervalMs, nowMs, lastNudgeAtMs: nudged.atMs, nudgedFor: nudged.forLabels, lastPaneOpenAtMs: paneAt, labels: labelsSorted })) {
			$.ui.toast('reflex: ' + labels.length + ' tune candidates pending — /reflex:health');
			await $.store.set('nudge', { atMs: nowMs, forLabels: labelsSorted });
		}
	} catch (err) {
		logOnce($, 'nudge: ' + (err?.message ?? String(err)));
	}
}

// --- the poll: stat-gate, then recompute stats + trips ----------------------

async function poll($) {
	if (!displayOn) return;
	// A poll asked for while one runs is not dropped: the running one took
	// its verdict when it started, so it can end by publishing a state that
	// is already stale (the user toggled mid-poll). Run once more when it ends.
	if (polling) {
		pollAgain = true;
		return;
	}
	polling = true;
	const verdictBefore = tracker.verdict;
	try {
		const p = await paths($);
		try {
			allModesCache = (await $.env.get('REFLEX_ALL_MODES')) === '1';
		} catch { /* env read failed: default scope */ }
		// This session's mode: the per-session ledger (read on every tick —
		// it can change while the log stands still), with any toggle the hint
		// hook has seen since layered on by the tracker.
		try {
			await loadModeStamp($);
		} catch { /* ledger unreadable: keep the last verdict */ }
		// The AMBIENT surfaces (status line, toasts, nudges; the hint suffix
		// follows the tracker on its own) keep the gate's own invariant: no
		// gating in this mode, no health display — and an unconfirmed mode
		// counts as not gating. The pane is explicit inspection and reads
		// looser (`paneView`): once opened, an unconfirmed mode still gets the
		// shared log's stats, flagged for the pane only.
		const gateOn = tracker.verdict === 'show';
		const mode = tracker.mode;
		if (!gateOn) {
			try { $.ui.status(undefined); } catch { /* best-effort */ }
			// Known non-gating, or unconfirmed with nobody asking for the pane:
			// park the atom (no stats, toasts or nudges for a gate that is not
			// gating) and reset the recompute gate, so a confirmed gating mode
			// recomputes at once instead of waiting out the quiet-box floor.
			if (tracker.verdict !== 'unknown' || !paneAsked) {
				await update($, health, (s) => ({ ...s, ready: false, gateOn: false, mode, pendingDisable: s.pendingDisable ?? null }));
				lastStamp = null;
				lastComputeMs = 0;
				lastPublishGated = false;
				return;
			}
		} else if (!lastPublishGated) {
			// Out of 'nothing announced' (parked, or computed for the pane
			// only): recompute at once, so what was held back speaks now — an
			// unchanged log and the quiet-box floor do not apply.
			lastStamp = null;
			lastComputeMs = 0;
		}
		// Stat only — never $.fs.read the JSONL (4 MiB cap; the log outgrows it).
		let stamp = null;
		try {
			const st = await $.fs.stat(p.log);
			if (st.kind === 'file') stamp = { size: st.size, mtimeMs: st.mtimeMs };
		} catch { /* missing log: fresh install or LOG=off — silent */ }
		const nowMs = await $.clock.now();
		const age = lastComputeMs > 0 ? nowMs - lastComputeMs : Infinity;
		if (!shouldRecomputeNow(lastStamp, stamp, age)) return;
		lastStamp = stamp;
		lastComputeMs = nowMs;

		if (stamp === null) {
			await update($, health, () => ({ ...INITIAL, gateOn, mode }));
			lastPublishGated = gateOn;
			if (gateOn) $.ui.status('no verdicts yet');
			return;
		}

		// allSettled: a check failure must not lose the stats, and vice versa.
		const root = $.plugin.root;
		const [tuneR, checkR] = await Promise.allSettled([
			$.process.run(['node', root + '/scripts/reflex-tune.mjs', '--json']),
			$.process.run(['node', root + '/scripts/reflex-status.mjs', '--check']),
		]);
		let stats = null;
		if (tuneR.status === 'fulfilled') {
			const parsed = parseTuneJson(tuneR.value.stdout);
			if (parsed.ok) stats = parsed.data;
			else logOnce($, 'tune stats: ' + parsed.error);
		} else {
			logOnce($, 'tune spawn: ' + (tuneR.reason?.message ?? String(tuneR.reason)));
		}
		let trips = [], infos = [];
		if (checkR.status === 'fulfilled') {
			const parsed = parseCheckOutput(checkR.value.stdout, checkR.value.exitCode);
			trips = parsed.trips;
			infos = parsed.infos;
		} else {
			logOnce($, 'check spawn: ' + (checkR.reason?.message ?? String(checkR.reason)));
		}

		const candidates = Array.isArray(stats?.candidates) ? stats.candidates : [];
		const labels = candidates.map((c) => String(c?.class ?? '')).filter(Boolean);

		// AMBIENT: announcements belong to a session whose gate is gating. An
		// unconfirmed one gets the snapshot (the pane asked for it) and nothing
		// else — a trip it can see is still a gating session's to announce.
		if (gateOn) await announce($, trips, labels, nowMs);

		// pendingDisable is preserved, not reset: an in-flight two-step
		// confirm is the operator's action — a background recompute must not
		// cancel it. Stale armed confirms are cleared on the next pane open
		// (openHealthPane), not on a timer.
		await update($, health, (s) => ({ ...s, ready: true, stats, trips, infos, candidates, pendingDisable: s.pendingDisable ?? null, atMs: nowMs, gateOn, mode }));
		lastPublishGated = gateOn;
		if (!gateOn) return; // computed for the pane only: no status line
		// Surface routing: the warning-styled status line (⚠ + yellow, engine
		// fixed) carries ONLY warn-states — trips, LOG=off, no log. Healthy
		// clears it and lives in the dim PromptHint suffix instead (see the
		// PromptHint hook): the gray metadata layer, not the warning layer.
		const warn = stats?.status !== "ok" || trips.length > 0;
		const line = warn ? computeBandLine({ stats, trips }) : null;
		try {
			$.ui.status(line ?? undefined); // undefined clears
		} catch { /* status is best-effort */ }
	} catch (err) {
		logOnce($, 'poll failed: ' + (err?.message ?? String(err)));
	} finally {
		polling = false;
		if (pollAgain) {
			pollAgain = false;
			await poll($);
		}
		// A verdict that moved DURING this poll has no render of its own to
		// redraw the row — a reload's first poll, or a stamp a tick found. Ask
		// for one. Moves made elsewhere are redrawn by syncAfterModeMove, or
		// by the render that saw the toggle.
		if (tracker.verdict !== verdictBefore) requestRedraw($);
	}
}

// Ask the engine to run the hooked render sites once more. Best-effort: the
// next incidental render would get there too.
function requestRedraw($) {
	try {
		$.ui.invalidate('ui.render');
	} catch { /* best-effort */ }
}

// Module-level gate for the poll's recompute decision (pure, from logic's
// rule): size/mtime change, first run, or aged past the quiet-box floor.
import { parseTuneJson, parseCheckOutput, shouldNudge, pickPreArm, parseHintPill, initialModeTracker, reduceModeTracker, ledgerDirFor, sessionModePath, parseSessionMode, hintProps, paneView } from '../scripts/reflex-mod-logic.mjs';
function shouldRecomputeNow(prevStamp, stamp, ageMs) {
	return Boolean(stamp == null || prevStamp == null || stamp.size !== prevStamp.size || stamp.mtimeMs !== prevStamp.mtimeMs) ||
		(Number.isFinite(ageMs) && ageMs >= RECOMPUTE_MIN_MS);
}

// --- actions ------------------------------------------------------------------

async function disableClass($, cls) {
	try {
		const p = await paths($);
		const plan = classDisablePlan(cls, await readUserConfig($, p));
		if (!plan) {
			$.ui.toast('reflex: ' + cls + ' is already disabled');
			return;
		}
		let raw = null;
		try {
			raw = await $.fs.read(p.cfg);
		} catch { /* missing config: fresh file */ }
		const merged = mergeDisableConfig(raw, plan.field, plan.value);
		if (merged.error) {
			$.ui.toast('reflex: ' + merged.error);
			return;
		}
		if (merged.added === false) {
			$.ui.toast('reflex: ' + cls + ' is already disabled');
			return;
		}
		await $.fs.write(p.cfg, merged.text);
		try {
			const rec = await $.process.run(['node', $.plugin.root + '/scripts/reflex-tune.mjs',
				'--record', JSON.stringify({ action: 'disable-' + plan.field, class: cls })]);
			if (rec.exitCode !== 0) logOnce($, 'audit --record exited ' + rec.exitCode);
		} catch (err) {
			logOnce($, 'audit --record: ' + (err?.message ?? String(err)));
		}
		$.ui.toast('reflex: disabled ' + cls + ' — takes effect on the next gated command');
		await poll($);
	} catch (err) {
		logOnce($, 'disable(' + cls + '): ' + (err?.message ?? String(err)));
	}
}

async function readUserConfig($, p) {
	try {
		return JSON.parse(await $.fs.read(p.cfg));
	} catch {
		return {};
	}
}

async function markCandidatesSeen($, labels) {
	try {
		const prev = await seen($);
		await $.store.set('seen', {
			trips: prev.trips,
			candidates: [...new Set([...prev.candidates, ...labels])],
		});
		$.ui.toast('reflex: dismissed ' + labels.length + ' candidate' + (labels.length === 1 ? '' : 's'));
	} catch (err) {
		logOnce($, 'dismiss: ' + (err?.message ?? String(err)));
	}
}

// Glyph vocabulary (shape + label, never color alone):
const GLYPH = { ok: '✓', candidate: '▲', trip: '⚠', disabled: '○' };
//   ✓ healthy   ▲ tune candidate (actionable proposal)
//   ⚠ trip      ○ disabled / inert

// Pane opener for /reflex:health (commands/health.md — its body is the
// no-pane fallback and only runs when no hook answers the run). Top-level
// function declaration: the validator's static scan refuses $ on anything
// nested.
//
// args: the first token may name a tune candidate class — "/reflex:health
// fastpath:ask:git-push" opens the pane with that class's two-step disable
// already armed (one press applies it; the confirm itself stays: proposals
// never self-apply). Toasts can't carry actions on this build ($.ui.toast is
// text + timeout only), so the pre-armed confirm IS the one-press apply.
// A plain open starts clean: no stale armed confirm from an earlier session.
async function openHealthPane($, args = '') {
	if (!displayOn) return { text: 'reflex health: display is off (REFLEX_HEALTH=off or config health:false) — the gate is unaffected' };
	try {
		await $.store.set('pane', { atMs: await $.clock.now() }); // a nudge answered here stays answered
	} catch { /* best-effort: nudge suppression is not worth breaking the open */ }
	const cls = String(args ?? '').trim().split(/\s+/)[0] ?? '';
	if (cls) {
		try {
			const snap = await read($, health);
			const candidates = Array.isArray(snap.candidates) ? snap.candidates : [];
			const user = await readUserConfig($, await paths($));
			const pick = pickPreArm(cls, candidates, user);
			if (pick.cls) {
				await update($, health, (s) => ({ ...s, pendingDisable: pick.cls }));
				$.ui.toast('reflex: confirm in the pane — disabling ' + pick.cls);
			} else if (pick.reason === 'already-disabled') {
				$.ui.toast('reflex: ' + cls + ' is already disabled');
			} else {
				$.ui.toast('reflex: ' + cls + ' is not a current tune candidate');
			}
		} catch (err) {
			logOnce($, 'pre-arm: ' + (err?.message ?? String(err)));
		}
	} else {
		try {
			await update($, health, (s) => ({ ...s, pendingDisable: null }));
		} catch { /* atom not written yet: nothing to clear */ }
	}
	// The pane asked: from here on an unconfirmed mode computes the shared
	// log's stats for it (see poll). And explicit inspection re-syncs at once
	// instead of waiting for the next tick, up to 60 s away: read this
	// session's stamp (the one small file — never a poll on this path) and
	// queue the poll when the verdict moved or the pane has no snapshot yet.
	// Without this the first pane opened in a session sat on "not yet
	// confirmed" until some prompt or Bash call happened to run — and this
	// command is neither: the engine answers it in-process, so it fires no
	// classic hook (measured in a live session).
	paneAsked = true;
	try {
		const before = tracker.verdict;
		await loadModeStamp($);
		const snap = await read($, health);
		if (tracker.verdict !== before || !snap.ready) syncAfterModeMove($);
	} catch { /* the open still happens; the next tick fills the pane */ }
	try {
		const opened = await $.ui.open({
			id: PANE,
			title: 'reflex health',
			focus: true,
			closeOnEscape: true,
			rows: 24,
			// Dark charcoal, not black — the pane's own default background is
			// theme-accent (light blue in dark terminals); the operator asked
			// for a deliberate dark surface instead. The tree draws on it.
			backgroundColor: '#26282c',
		});
		return opened.isPlaced ? {} : { text: 'reflex health: ' + (opened.reason ?? 'pane not placed on this surface') };
	} catch (err) {
		logOnce($, 'ui.open: ' + (err?.message ?? String(err)));
		return { text: 'reflex health: could not open the pane here' };
	}
}

// --- registration ------------------------------------------------------------------

export function register(on) {
	// session.start: ONE hook total (a second matcher-less one refuses to
	// load). Fires before the first prompt and again after every reload.
	on('session.start', async ($, e, next) => {
		try {
			displayOn = await displayEnabled($);
		} catch (err) {
			displayOn = true; // fail toward visible; the gate is unaffected anyway
			logOnce($, 'kill-switch read: ' + (err?.message ?? String(err)));
		}
		try {
			allModesCache = (await $.env.get('REFLEX_ALL_MODES')) === '1';
		} catch { /* env read failed: default scope */ }
		if (!displayOn) {
			try { $.ui.status(undefined); } catch { /* nothing to clear */ }
			logOnce($, 'display off (REFLEX_HEALTH=off or config health:false) — gate unaffected');
			return next(e);
		}
		$.clock.after(2_000, () => poll($));
		$.clock.every(POLL_MS, () => poll($));
		return next(e);
	});

	// Healthy ambient: appended to Claude Code's own hint line — the same dim
	// gray family as the turn-duration text, not the warning-styled status
	// surface. Warn-states are NOT echoed here (the status line owns them).
	//
	// Every render gets an answer (hintProps): the suffix in the line's `tail`
	// slot when the verdict is 'show', no tail otherwise. Field-captured: the
	// tail is drawn fresh from each answer — an answer without one clears it
	// on the next paint — while a REWRITTEN line cannot be taken back (the
	// engine keeps the last drawn text when its own is empty). When to show
	// (see "Mode source" at the top of this file): only when the tracker's
	// verdict is 'show' — this session's mode positively known to be a gating
	// one. The line's own text contributes one fact: a leading pill is a
	// toggle render, and the mode just changed away from the one it names.
	on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
		try {
			if (!displayOn) return next(e);
			const base = typeof e.props?.hint === 'string' ? e.props.hint : '';
			// Every render goes through the reducer — pill-less ones too: they
			// are what ends a pill, so the next toggle out of the same mode is
			// an edge again. (The reducer counts a toggle once per pill.)
			const pill = parseHintPill(base);
			const before = tracker.verdict;
			tracker = reduceModeTracker(tracker, { type: 'render', text: pill.text, mode: pill.mode, atMs: Date.now() }, allModesCache);
			if (tracker.verdict !== before) syncAfterModeMove($);
			// No "nothing to append to" rule: the tail is its own slot, so an
			// empty engine line (manual at idle) still carries the suffix when
			// the verdict says show.
			if (tracker.verdict !== 'show') return next({ ...e, props: hintProps(e.props, { show: false }, e.surface) });
			const snap = await read($, health);
			if (!snap.ready || snap.stats?.status !== 'ok' || snap.trips.length > 0) return next({ ...e, props: hintProps(e.props, { show: false }, e.surface) });
			const candidates = Array.isArray(snap.candidates) ? snap.candidates.length : 0;
			return next({ ...e, props: hintProps(e.props, { show: true, candidateCount: candidates }, e.surface) });
		} catch (err) {
			logOnce($, 'hint render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});

	// Mode refresh around each turn. The UserPromptSubmit hook has stamped
	// this session's mode before turn.start fires (classic hooks run first),
	// so the verdict is current for the whole turn; the end-of-turn pass
	// picks up a mid-turn change. Only the small ledger read is awaited — a
	// poll (it spawns children) is queued for the timer tick, never run on a
	// turn's path. Subagent turns carry no new fact about this session.
	on('turn.start', async ($, e, next) => {
		if (displayOn && e?.agentId === undefined) {
			try {
				if (await loadModeStamp($)) syncAfterModeMove($);
			} catch { /* keep the last verdict */ }
		}
		return next(e);
	});
	on('turn.complete', async ($, e, next) => {
		const result = await next(e);
		if (displayOn && e?.agentId === undefined) {
			try {
				if (await loadModeStamp($)) syncAfterModeMove($);
			} catch { /* keep the last verdict */ }
		}
		return result;
	});

	// The one health command: /reflex:health (commands/health.md). It fires
	// command.run under the namespaced name — verified live headlessly — and
	// its markdown body is the no-pane fallback. The older registered
	// /reflex-health is gone (0.6.0 consolidation: one entry in the
	// typeahead); never a matcher-less hook: that would see every built-in
	// command's run.
	on('command.run', { command: 'reflex:health' }, ($, e) => openHealthPane($, e?.args));

	// Pane body: charcoal surface (set at open), breathing room (padding +
	// spacer lines), option-B ask-classes lines (glyph + name + comma tuple),
	// dim metadata, and a two-step confirm for the disable press — one
	// accidental click can no longer silence a pattern class.
	on('ui.render', { component: 'Pane' }, async ($, e, next) => {
		if (e.requestId !== PANE) return next(e);
		try {
			const snap = await read($, health);
			const { Box, Text, Button } = $.ui.resolve(e);
			const gap = () => Text({ children: [' '] });
			const rows = [
				Box({
					flexDirection: 'row',
					columnGap: 2,
					children: [
						Text({ weight: 'semibold', children: ['Reflex gate health'] }),
						Text({ dimColor: true, children: ['Esc closes'] }),
						Button({ key: 'close-pane', label: 'Close', plain: true, dimColor: true, role: 'dismiss', onPress: () => $.ui.close({ id: PANE }) }),
					],
				}),
				gap(),
			];
			const ruleWidth = Math.max(20, Math.min(60, Number(e.props.bodyColumns) || 60));
			rows.push(Text({ dimColor: true, children: ['─'.repeat(ruleWidth)] }));
			// What the pane shows comes from the same tracker the hint uses —
			// read live, not off the snapshot's flag: a toggle hides on its
			// very render, before the queued poll has parked the snapshot.
			// Under the pane's own, looser rule: see paneView (logic module).
			const view = paneView({ ready: snap.ready, verdict: tracker.verdict });
			if (view === 'nodata' && !paneAsked) {
				// A pane that outlived its module (a reload with the pane open)
				// asks for its stats again — once: a render never waits on a
				// poll, it queues one (syncAfterModeMove).
				paneAsked = true;
				syncAfterModeMove($);
			}
			if (view === 'inactive') {
				// After a toggle the mode's NAME is not known yet (only that
				// the gate is off) — say so instead of naming one.
				const where = tracker.mode ? `in ${tracker.mode} mode` : 'in the current mode';
				rows.push(Text({ dimColor: true, children: [`Gate inactive ${where} — reflex is not gating, so stats are frozen and the ambient display is suppressed.`] }));
				rows.push(Text({ dimColor: true, children: ['Stats return once a prompt or Bash call confirms a gating mode.'] }));
				return Box({ flexDirection: 'column', padding: 1, children: rows });
			}
			if (view === 'nodata') {
				rows.push(Text({ dimColor: true, children: ['No data yet — the first poll lands within a minute.'] }));
				return Box({ flexDirection: 'column', padding: 1, children: rows });
			}
			if (view === 'unconfirmed') {
				rows.push(Text({ dimColor: true, children: ['Mode not yet confirmed for this session — ' + gatingScope() + ', so the ambient display stays hidden until a prompt or Bash call reports the mode.'] }));
				rows.push(Text({ dimColor: true, children: ["What follows is the shared log's, not this session's: the gate has not reported from here yet."] }));
			}
			// Summary line: ✓ healthy form with zero trips, ⚠ trip form with
			// active trips (trips: real list, never an empty stand-in — a ✓
			// beside active trips would be a false all-clear).
			const summaryLine = computeBandLine({ stats: snap.stats, trips: snap.trips });
			if (summaryLine) rows.push(Text({ color: snap.trips.length > 0 ? 'red' : undefined, children: [summaryLine] }));
			const candidates = Array.isArray(snap.candidates) ? snap.candidates : [];
			const candidateClasses = new Set(candidates.map((c) => String(c?.class ?? '')));
			// Glyph prefixes ride on the class cell itself (▲ candidate, ○
			// disabled) so both layouts get them and the table widths account
			// for the two extra cells automatically.
			const perClass = (Array.isArray(snap.stats?.perClass) ? snap.stats.perClass : []).map((r) => {
				const cls = String(r?.class ?? '');
				const glyph = candidateClasses.has(cls) ? '▲ ' : (r?.disabled ? '○ ' : '');
				return { ...r, class: glyph + cls };
			});
			if (perClass.length > 0) {
				rows.push(Text({ weight: 'semibold', children: ['Ask classes'] }));
				const namesExpanded = snap.namesExpanded === true;
				// ONE view at every pane width (operator-approved option-B):
				// glyph + name, then a comma-tuple of bare values — legend in
				// the header. No column alignment machinery, no width tiers,
				// nothing to collide. The names toggle reveals the full,
				// untruncated class name as a dim line under truncated rows.
				rows.push(Text({ weight: 'semibold', children: ['Ask classes (asks, sess, rate, latency, cost, state)'] }));
				rows.push(Text({ dimColor: true, children: ['Proposals only — disabling takes two presses and lands in the config file.'] }));
				const compact = formatClassCompact(perClass);
				for (const c of compact) {
					rows.push(Text({ children: [c.line] }));
					if (namesExpanded && c.name.endsWith('…')) {
						rows.push(Text({ dimColor: true, wrap: 'wrap', children: ['    full name: ' + c.raw] }));
					}
				}
				rows.push(gap());
			}
			if (candidates.length > 0) {
				rows.push(Text({ weight: 'semibold', children: ['Tune candidates'] }));
				rows.push(Text({ dimColor: true, children: ['Proposals only — disabling takes two presses and lands in the config file.'] }));
				for (const c of candidates) {
					const cls = String(c?.class ?? '');
					const why = Array.isArray(c?.reasons) ? c.reasons : [];
					const confirming = snap.pendingDisable === cls;
					rows.push(Box({
						flexDirection: 'column',
						children: [
							Text({ weight: 'semibold', children: [GLYPH.candidate + ' ' + cls] }),
							...why.map((r) => Text({ dimColor: true, children: ['- ' + r] })),
							confirming
								? Box({
									flexDirection: 'row',
									columnGap: 2,
									children: [
										Text({ children: ['Disable this class?'] }),
										Button({ key: 'confirm-disable-' + cls, label: 'Yes, disable', onPress: async () => { await update($, health, (s) => ({ ...s, pendingDisable: null })); await disableClass($, cls); } }),
										Button({ key: 'cancel-disable-' + cls, label: 'Keep', plain: true, dimColor: true, onPress: () => update($, health, (s) => ({ ...s, pendingDisable: null })) }),
									],
								})
								: Box({
									flexDirection: 'row',
									columnGap: 2,
									children: [
										Button({ key: 'disable-' + cls, label: 'Disable…', onPress: () => update($, health, (s) => ({ ...s, pendingDisable: cls })) }),
										Button({ key: 'dismiss-' + cls, label: 'Dismiss', plain: true, dimColor: true, onPress: () => markCandidatesSeen($, [cls]) }),
									],
								}),
							gap(),
						],
					}));
				}
			} else {
				rows.push(Text({ dimColor: true, children: ['No tune candidates — nothing meets the prune evidence bar.'] }));
			}
			rows.push(Text({ weight: 'semibold', children: ['Trips'] }));
			if (snap.trips.length === 0) {
				rows.push(Text({ dimColor: true, children: ['none'] }));
			} else {
				for (const t of snap.trips) rows.push(Text({ color: 'red', children: [GLYPH.trip + ' ' + t] }));
			}
			rows.push(gap());
			if (snap.infos.length > 0) {
				for (const i of snap.infos) rows.push(Text({ dimColor: true, children: ['INFO: ' + i] }));
				rows.push(gap());
			}
			rows.push(Text({ dimColor: true, children: ['Refreshes every 60 s when the log changes. Esc closes this pane.'] }));
			return Box({ flexDirection: 'column', padding: 1, children: rows });
		} catch (err) {
			logOnce($, 'pane render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});
}
