// reflex health-widget mod — status line, rising-edge toasts, /reflex-health
// pane (alias /reflex:health via commands/health.md).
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
// API notes (mods docs + this build's generated types): timers run between
// turns and never start one; a ui.render hook may read but never write
// $.state, and `read($, atom)` subscribes — a poll write redraws without any
// invalidate; $.process.run rejects on timeout or unstartable program;
// $.fs.stat rejects ENOENT; $.fs.read caps at 4 MiB, so the multi-MB verdict
// JSONL is stat-gated here and parsed only by the tune child; session.start
// re-fires after every module reload but not after /clear or /resume — the
// next poll (≤60 s) rewrites the status line.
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
// This session's permission mode, parsed per render from the engine's hint
// line (the mode pill's text is part of it — "⏸ manual mode on · …"; the
// hint re-renders the instant the mode toggles). A drawn line with no
// recognized pill IS the default auto state on this build — cycling to auto
// renders a pill-less line, so absence parses as 'auto' rather than
// keeping a stale mode (0.5.2 stranded a bypass cache that way). null until
// the first hint is seen; then the box-global failstate stamp is the
// fallback for surfaces that never render the hint line.
let renderMode = null;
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

// Per-session mode resolution: the hint line's mode pill wins outright (this
// session's live mode); the box-global failstate stamp is the fallback for
// surfaces without a hint line — and a stale one there by construction: mode
// is per-session, the stamp is shared, and this box runs many sessions at
// once (0.5.0 showed "✓ reflex ok" in a manual session because an auto
// session's Bash call kept refreshing the shared stamp).
function resolveDisplayMode(stampMode) {
	return renderMode ?? stampMode ?? null;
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
	return {
		log: logOver || home + '/.local/share/reflex/verdicts.jsonl',
		cfg: cfgOver || home + '/.claude/reflex-config.json',
		state: (await $.env.get('REFLEX_STATE_FILE')) || home + '/.local/share/reflex/failstate.json',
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

// --- the poll: stat-gate, then recompute stats + trips ----------------------

async function poll($) {
	if (polling || !displayOn) return;
	polling = true;
	try {
		const p = await paths($);
		// Mode, per-session first: the footer pill (renderMode) is this
		// session's live permission mode; the failstate stamp is the fallback
		// for footer-less surfaces. Read the stamp on EVERY tick — it can
		// change while the log stands still. The ambient surfaces follow the
		// gate's own invariant: no gating in this mode, no health display.
		let stampMode = null;
		try {
			const st = JSON.parse(await $.fs.read(p.state));
			stampMode = typeof st?.mode === 'string' && st.mode ? st.mode : null;
		} catch { /* absent/unreadable: pre-stamp install — fail toward visible */ }
		try {
			allModesCache = (await $.env.get('REFLEX_ALL_MODES')) === '1';
		} catch { /* env read failed: default scope */ }
		const mode = resolveDisplayMode(stampMode);
		const gateOn = isGateActive(mode, allModesCache);
		if (!gateOn) {
			// Inactive: clear the warn line, park the atom (the hint hook reads
			// gateOn off the snapshot and stays silent), and reset the
			// recompute gate so flipping back to a gating mode recomputes at
			// once instead of waiting out the quiet-box floor.
			await update($, health, (s) => ({ ...s, ready: false, gateOn: false, mode, pendingDisable: s.pendingDisable ?? null }));
			try { $.ui.status(undefined); } catch { /* best-effort */ }
			lastStamp = null;
			lastComputeMs = 0;
			return;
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
			await update($, health, () => ({ ...INITIAL, gateOn: true, mode }));
			$.ui.status('no verdicts yet');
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
				$.ui.toast('reflex: ' + labels.length + ' tune candidates pending — /reflex-health');
				await $.store.set('nudge', { atMs: nowMs, forLabels: labelsSorted });
			}
		} catch (err) {
			logOnce($, 'nudge: ' + (err?.message ?? String(err)));
		}

		// pendingDisable is preserved, not reset: an in-flight two-step
		// confirm is the operator's action — a background recompute must not
		// cancel it. Stale armed confirms are cleared on the next pane open
		// (openHealthPane), not on a timer.
		await update($, health, (s) => ({ ...s, ready: true, stats, trips, infos, candidates, pendingDisable: s.pendingDisable ?? null, atMs: nowMs, gateOn: true, mode }));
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
	}
}

// Module-level gate for the poll's recompute decision (pure, from logic's
// rule): size/mtime change, first run, or aged past the quiet-box floor.
import { parseTuneJson, parseCheckOutput, shouldNudge, pickPreArm, isGateActive, modeFromLabels } from '../scripts/reflex-mod-logic.mjs';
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

// Pane opener, shared by both names: the registered /reflex-health and the
// markdown alias /reflex:health (commands/health.md — its body is the
// no-pane fallback and only runs when no hook answers the run). Top-level
// function declaration: the validator's static scan refuses $ on anything
// nested.
//
// args: the first token may name a tune candidate class — "/reflex-health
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
		try {
			await $.command.register({
				name: 'reflex-health',
				description: 'Open the reflex gate health pane (stats, tune candidates, disable buttons)',
				immediate: true,
			});
		} catch (err) {
			logOnce($, 'command.register: ' + (err?.message ?? String(err)));
		}
		$.clock.after(2_000, () => poll($));
		$.clock.every(POLL_MS, () => poll($));
		return next(e);
	});

	// Healthy ambient: appended to Claude Code's own hint line — the same dim
	// gray family as the turn-duration text, not the warning-styled status
	// surface. Warn-states are NOT echoed here (the status line owns them).
	//
	// THE PERMISSION MODE LIVES IN THIS LINE: the engine's hint includes the
	// mode pill's text ("⏸ manual mode on · …"), so this render is both the
	// suffix's carrier and this session's live mode source. 0.5.1 parsed the
	// wrong component (SessionMode.modes — other footer labels like "focus",
	// never the pill) and defaulted to 'auto', so the suffix showed in every
	// mode. Parse the hint per render: per-session, instant on toggle, and
	// append via `tail` — the engine keeps its own line (pills stay live) and
	// draws the suffix dim at the end, instead of a hint rewrite replacing
	// the line. renderMode parks in a module var (a ui.render hook may not
	// write $.state) for poll and the pane; no hint seen yet → stamp fallback.
	on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
		try {
			if (!displayOn) return next(e);
			const base = typeof e.props?.hint === 'string' ? e.props.hint : '';
			if (!base) return next(e); // no line drawn: nothing to parse or append to
			// Absence of a recognized pill in the DRAWN line IS the default
			// auto state on this build — cycling from manual through bypass to
			// auto renders a pill-less line in auto ("manual mode on" and
			// "bypass permissions on" both draw pills; auto draws none), and
			// 0.5.2's keep-last-known stranded a stale bypass cache there
			// forever (field report: suffix never returned after cycling).
			// The guide's "absence is unknown" concern doesn't apply: a kept
			// row keeps its TEXT, so a drawn line with an active non-auto pill
			// still carries it and parses; only a pill-less line is truly
			// pill-less. Known non-auto pills all parse (manual/plan/accept/
			// don't ask/bypass); an unknown future pill would misread as auto —
			// accepted, matched against the field evidence.
			renderMode = modeFromLabels([base]) ?? 'auto';
			// Instant per-session suppression: this render IS the mode state.
			if (!isGateActive(renderMode, allModesCache)) return next(e);
			const snap = await read($, health);
			if (!snap.ready || snap.gateOn === false || snap.stats?.status !== 'ok' || snap.trips.length > 0) return next(e);
			const candidates = Array.isArray(snap.candidates) ? snap.candidates.length : 0;
			const suffix = GLYPH.ok + ' reflex ok' + (candidates > 0 ? `, ${candidates} tune candidates` : '');
			return next({ ...e, props: { ...e.props, tail: suffix } });
		} catch (err) {
			logOnce($, 'hint render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});

	on('command.run', { command: 'reflex-health' }, ($, e) => openHealthPane($, e?.args));
	// The markdown alias fires with the namespaced name (how the typeahead
	// lists plugin commands — verified live headlessly). If a build ever
	// presents the bare name, the fallback body in health.md serves instead —
	// never a matcher-less hook: that would see every built-in command's run.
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
			// Banner choice uses the same instant source as the hint: a seen
			// footer pill decides, the atom's stamp-derived state is fallback.
			const gateOff = renderMode !== null
				? !isGateActive(renderMode, allModesCache)
				: snap.gateOn === false;
			if (!snap.ready) {
				if (gateOff) {
					rows.push(Text({ dimColor: true, children: ['Gate inactive in ' + (renderMode || snap.mode || 'this mode') + ' mode — reflex is not gating, so stats are frozen and the ambient display is suppressed.'] }));
					rows.push(Text({ dimColor: true, children: ['This pane still shows the last known state; the log resumes when the gate acts again.'] }));
				} else {
					rows.push(Text({ dimColor: true, children: ['No data yet — the first poll lands within a minute.'] }));
				}
				return Box({ flexDirection: 'column', padding: 1, children: rows });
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
