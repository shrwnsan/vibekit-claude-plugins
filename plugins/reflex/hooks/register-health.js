// reflex health-widget mod — band row, rising-edge toasts, /reflex-health pane.
//
// The widget READS the verdict log's stats and DRAWS. It never changes gate
// behavior except the explicit "disable" press, which writes the user config
// file (the same file a hand edit or /reflex:tune writes) and appends the
// tune audit line. Everything is fail-safe: any poll/render/press error is
// logged once via $.ui.log and swallowed — a broken widget must never spam
// or break a session.
//
// API notes (from the mods docs + this build's generated types): timers run
// between turns and never start one; a ui.render hook may read but never
// write $.state, and `read($, atom)` subscribes — a poll write redraws the
// band and pane without any invalidate; $.process.run rejects on timeout or
// unstartable program; $.fs.stat rejects ENOENT; $.fs.read caps at 4 MiB, so
// the 3+ MB verdict JSONL is stat-gated here and only parsed by the tune
// child (which streams it itself); AbovePrompt band rows stack per-mod on
// v2.1.323+; session.start re-fires after every module reload but not after
// /clear or /resume — $.state resets then and the next poll (≤60 s) rewrites
// the band.
import { atom, read, update } from 'claude-code';
import { computeBandLine, diffTrips, mergeDisableConfig, classDisablePlan } from '../scripts/reflex-mod-logic.mjs';

const PANE = 'reflex-health';
const POLL_MS = 60_000;
const RECOMPUTE_MIN_MS = 10 * 60 * 1000; // quiet-box re-check floor for trips

const INITIAL = { ready: false, stats: null, trips: [], infos: [], candidates: [], atMs: 0 };
// One reactive snapshot, written ONLY by poll() and press handlers — the band
// and pane hooks read it, which subscribes them: a write redraws both. The
// atom ref must be inline string literals (the validator's static scan reads
// them); they must match the manifest name and the types/index.d.ts contract.
const health = atom({ plugin: 'reflex', key: 'health' }, INITIAL);

// Module vars reset on reload — harmless: session.start re-arms the poller
// and the first poll is a first-run by design.
let lastStamp = null;
let lastComputeMs = 0;
let polling = false;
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

// --- the poll: stat-gate, then recompute stats + trips ----------------------

async function poll($) {
	if (polling) return;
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

		await update($, health, () => ({ ready: true, stats, trips, infos, candidates, atMs: nowMs }));
	} catch (err) {
		logOnce($, 'poll failed: ' + (err?.message ?? String(err)));
	} finally {
		polling = false;
	}
}

// Module-level forward references to the pure helpers (imported above) — the
// runtime gate keeps poll() honest about when to spawn children.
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

// --- drawing helpers ------------------------------------------------------------

function fmtClassRow(r) {
	const g = (k, fallback) => (r?.[k] === undefined || r?.[k] === null ? fallback : String(r[k]));
	const rate = typeof r?.overrideRate === 'number' ? Math.round(r.overrideRate * 100) + '%' : '—';
	const lat = r?.approvalLatencyMs ? `${r.approvalLatencyMs.p50}/${r.approvalLatencyMs.p95}ms` : 'unavailable';
	const cost = typeof r?.costUsd === 'number' ? '$' + r.costUsd : '—';
	return [g('class', '?'), g('asks', '-'), g('distinctSessions', '-'), rate, lat, cost, r?.disabled ? 'DISABLED' : ''].join('   ').trimEnd();
}

// --- registration ------------------------------------------------------------------

export function register(on) {
	// session.start: ONE hook total (a second matcher-less one refuses to
	// load). Fires before the first prompt and again after every reload.
	on('session.start', async ($, e, next) => {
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

	on('command.run', { command: 'reflex-health' }, async ($) => {
		try {
			const opened = await $.ui.open({
				id: PANE,
				title: 'reflex health',
				focus: true,
				closeOnEscape: true,
				rows: 24,
			});
			return opened.isPlaced ? {} : { text: 'reflex health: ' + (opened.reason ?? 'pane not placed on this surface') };
		} catch (err) {
			logOnce($, 'ui.open: ' + (err?.message ?? String(err)));
			return { text: 'reflex health: could not open the pane here' };
		}
	});

	// Band row: silent (next(e)) until the first successful poll. computeBandLine
	// carries the trip text (truncated); red when anything is tripping.
	on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
		try {
			const snap = await read($, health);
			if (!snap.ready) return next(e);
			const line = computeBandLine({ stats: snap.stats, trips: snap.trips });
			if (!line) return next(e);
			const { Text } = $.ui.resolve(e);
			return Text({
				children: [line],
				color: snap.trips.length > 0 ? 'red' : undefined,
				dimColor: snap.trips.length === 0,
			});
		} catch (err) {
			logOnce($, 'band render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});

	// Pane body: per-class table, candidate rows with disable/dismiss, trips.
	on('ui.render', { component: 'Pane' }, async ($, e, next) => {
		if (e.requestId !== PANE) return next(e);
		try {
			const snap = await read($, health);
			const { Box, Text, Button } = $.ui.resolve(e);
			const rows = [Text({ children: ['reflex gate health' + (snap.ready ? '' : ' — no data yet (first poll within a minute)')] })];
			if (snap.ready) {
				const perClass = Array.isArray(snap.stats?.perClass) ? snap.stats.perClass : [];
				if (perClass.length > 0) {
					rows.push(Text({ dimColor: true, children: ['class   asks   sessions   rate   latency   cost   state'] }));
					for (const r of perClass) rows.push(Text({ children: [fmtClassRow(r)] }));
				}
				const candidates = Array.isArray(snap.candidates) ? snap.candidates : [];
				if (candidates.length > 0) {
					rows.push(Text({ dimColor: true, children: ['candidates — proposals only, nothing changes without a press:'] }));
					for (const c of candidates) {
						const cls = String(c?.class ?? '');
						const why = Array.isArray(c?.reasons) ? c.reasons.join(' · ') : '';
						rows.push(Box({
							flexDirection: 'column',
							children: [
								Text({ children: [cls] }),
								Box({
									flexDirection: 'row',
									columnGap: 2,
									children: [
										Button({ key: 'disable-' + cls, label: 'disable', onPress: () => disableClass($, cls) }),
										Button({ key: 'dismiss-' + cls, label: 'dismiss', dimColor: true, onPress: () => markCandidatesSeen($, [cls]) }),
										Text({ dimColor: true, children: [why] }),
									],
								}),
							],
						}));
					}
				} else {
					rows.push(Text({ dimColor: true, children: ['no tune candidates — nothing meets the prune evidence bar'] }));
				}
				for (const t of snap.trips) rows.push(Text({ color: 'red', children: ['TRIP: ' + t] }));
				for (const i of snap.infos) rows.push(Text({ dimColor: true, children: ['INFO: ' + i] }));
				rows.push(Text({ dimColor: true, children: ['refresh: automatic (60 s poll when the log changes)'] }));
			}
			return Box({ flexDirection: 'column', children: rows });
		} catch (err) {
			logOnce($, 'pane render: ' + (err?.message ?? String(err)));
			return next(e);
		}
	});
}
