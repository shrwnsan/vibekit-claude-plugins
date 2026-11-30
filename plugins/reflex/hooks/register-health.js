// reflex health-widget mod — status line, rising-edge toasts, /reflex-health pane.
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
import { computeBandLine, diffTrips, mergeDisableConfig, classDisablePlan, formatClassTable, formatClassCompact, pickClassLayout } from '../scripts/reflex-mod-logic.mjs';

const PANE = 'reflex-health';
const POLL_MS = 60_000;
const RECOMPUTE_MIN_MS = 10 * 60 * 1000; // quiet-box re-check floor for trips

const INITIAL = { ready: false, stats: null, trips: [], infos: [], candidates: [], pendingDisable: null, namesExpanded: false, atMs: 0 };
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

async function paths($) {
	const home = (await $.env.get('HOME')) ?? '';
	const logOver = await $.env.get('REFLEX_LOG');
	const cfgOver = await $.env.get('REFLEX_CONFIG');
	return {
		log: logOver || home + '/.local/share/reflex/verdicts.jsonl',
		cfg: cfgOver || home + '/.claude/reflex-config.json',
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
			await update($, health, () => ({ ...INITIAL }));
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

		await update($, health, (s) => ({ ...s, ready: true, stats, trips, infos, candidates, pendingDisable: null, atMs: nowMs }));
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
import { parseTuneJson, parseCheckOutput } from '../scripts/reflex-mod-logic.mjs';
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
//   ✓ healthy   ▲ tune candidate (actionable proposal)
//   ⚠ trip      ○ disabled / inert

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
	on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
		try {
			if (!displayOn) return next(e);
			const snap = await read($, health);
			if (!snap.ready || snap.stats?.status !== 'ok' || snap.trips.length > 0) return next(e);
			const candidates = Array.isArray(snap.candidates) ? snap.candidates.length : 0;
			const suffix = GLYPH.ok + ' reflex ok' + (candidates > 0 ? `, ${candidates} tune candidates` : '');
			const base = typeof e.props?.hint === 'string' ? e.props.hint : '';
			if (!base) return next(e); // never invent a hint line where none shows
			return next({ ...e, props: { ...e.props, hint: `${base}  ·  ${suffix}` } });
		} catch (err) {
			logOnce($, 'hint render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});

	on('command.run', { command: 'reflex-health' }, async ($) => {
		if (!displayOn) return { text: 'reflex health: display is off (REFLEX_HEALTH=off or config health:false) — the gate is unaffected' };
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
	});

	// Pane body: charcoal surface (set at open), breathing room (padding +
	// spacer lines), a fixed-column table from formatClassTable (numbers
	// right-aligned), dim metadata, and a two-step confirm for the disable
	// press — one accidental click can no longer silence a pattern class.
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
			if (!snap.ready) {
				rows.push(Text({ dimColor: true, children: ['No data yet — the first poll lands within a minute.'] }));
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
				const layout = pickClassLayout(e.props.bodyColumns);
				const namesExpanded = snap.namesExpanded === true;
				rows.push(Box({
					flexDirection: 'row',
					columnGap: 2,
					children: [
						Text({ weight: 'semibold', children: ['Ask classes'] }),
						// Chevron toggle (interaction glyph, distinct from the
						// state glyphs): truncated one-liners by default, full
						// wrapped names on demand.
						Button({
							key: 'toggle-names',
							label: (namesExpanded ? '▾' : '▸') + ' names',
							plain: true,
							dimColor: true,
							onPress: () => update($, health, (s) => ({ ...s, namesExpanded: !(s.namesExpanded === true) })),
						}),
					],
				}));
				if (namesExpanded) {
					// Expanded: full class names (glyph included), wrapped to
					// the pane, metrics stacked dim beneath each.
					for (const r of perClass) {
						rows.push(Text({ weight: 'semibold', wrap: 'wrap', children: [r.class] }));
						rows.push(Text({ dimColor: true, wrap: 'wrap', children: [formatClassCompact([r])[0].line.trim()] }));
					}
				} else if (layout === 'compact') {
					// Very narrow pane (<70 columns): the aligned table can't
					// fit — one dim single-string line per class instead.
					const compact = formatClassCompact(perClass);
					for (const c of compact) {
						rows.push(Text({ dimColor: true, children: [c.line] }));
					}
				} else {
					// table (≥96 cols) / narrow-table (70-95): one row per
					// class, each row a horizontal Box. The narrow variant
					// drops the latency column and gives the class cell the
					// remaining budget, so the aligned table survives laptop
					// widths (13" inline panes) instead of collapsing.
					const budget = layout === 'narrow-table'
						? Math.max(0, Number(e.props.bodyColumns) - 6)
						: undefined;
					const table = formatClassTable(perClass, budget);
					rows.push(Text({ dimColor: true, children: [table.head] }));
					for (const [i, line] of table.rows.entries()) {
						// Single Text per row: alignment padding lives inside the
						// string (per-cell padEnd in separate Text elements is
						// trimmed at draw time — the 0.4.9 collision bug).
						rows.push(Text({ children: [line] }));
						if (namesExpanded && table.nameTruncated[i]) {
							rows.push(Text({ dimColor: true, wrap: 'wrap', children: ['    ' + perClass[i].class] }));
						}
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
