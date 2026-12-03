/**
 * reflex-mod-logic — pure logic for the reflex health-widget mod.
 *
 * Everything here is plain functions over plain data: no `claude-code`
 * imports, no $ API, no I/O. hooks/register.js stays thin glue over the
 * mods runtime; this module carries every decision the widget makes, and
 * is fully unit-testable under plain `node --test` without a session.
 *
 * Surfaces:
 *   parseTuneJson(stdout)        → { ok, data? , error? }   (defensive --json parse)
 *   parseCheckOutput(stdout, code) → { trips[], infos[] }    (--check line parser)
 *   computeBandLine({stats, trips}) → string|null            (null = render nothing)
 *   diffTrips(prev, next)        → { newTrips[] }            (rising edges only)
 *   diffCandidates(prevSeen, next) → { newCandidates[] }     (rising edges only)
 *   shouldRecompute(prev, next, ageMs, minIntervalMs) → bool (stat-gating)
 *   shouldNudge({intervalMs, nowMs, lastNudgeAtMs, nudgedFor,
 *                lastPaneOpenAtMs, labels}) → bool   (nudge cadence gate)
 *   pickPreArm(cls, candidates, user) → { cls } | { reason } (pre-armed confirm)
 *   isGateActive(mode, allModes) → bool            (mode-aware display gate)
 *   modeFromLabels(labels) → string | null         (footer pill → mode vocabulary)
 *   mergeDisabledClass(rawText, label) → { text?, added?, error? } (config write)
 *
 * Privacy mirrors the rest of reflex: labels, counts, rates — never
 * command text or reason snippets.
 */

// -- Defensive parsers ---------------------------------------------------------

export function parseTuneJson(stdout) {
	try {
		const data = JSON.parse(stdout);
		if (!data || typeof data !== "object" || typeof data.status !== "string") {
			return { ok: false, error: "tune output missing status" };
		}
		return { ok: true, data };
	} catch (err) {
		return { ok: false, error: `tune output not JSON: ${String(err?.message ?? err).slice(0, 80)}` };
	}
}

// --check prints `TRIP: …` / `INFO: …` lines and exits 1 when trips exist.
// Exit 1 with no parseable trip lines means schema drift, not health —
// surface an unparsed-trip placeholder rather than a false all-clear.
export function parseCheckOutput(stdout, code) {
	const trips = [], infos = [];
	for (const line of String(stdout ?? "").split("\n")) {
		if (line.startsWith("TRIP: ")) trips.push(line.slice(6).trim());
		else if (line.startsWith("INFO: ")) infos.push(line.slice(6).trim());
	}
	if (code === 1 && trips.length === 0) trips.push("reflex-status reported a trip (output not parsed)");
	return { trips, infos };
}

// -- Band line -------------------------------------------------------------------
// One line, no trailing whitespace, ≤100 chars of content after "reflex:".
// null = the band should render nothing (never computed / disabled).

export function computeBandLine({ stats, trips = [] }) {
	// The status line auto-prefixes the plugin name ("reflex:"), so these
	// strings never repeat it. Healthy returns null: the widget CLEARS the
	// line instead of occupying it — silence is the healthy look, and the
	// warning-styled status line only appears when it has something to warn
	// about (its ⚠ styling is the engine's, and it is correct there).
	if (!stats || typeof stats !== "object") return null;
	if (stats.status === "log-off") return "log off (accounting dark)";
	if (stats.status === "no-log") return "no verdicts yet";
	if (stats.status !== "ok") return null;
	if (trips.length > 0) {
		const first = trips[0].length > 60 ? trips[0].slice(0, 57) + "…" : trips[0];
		const more = trips.length > 1 ? ` (+${trips.length - 1} more)` : "";
		return `trip — ${first}${more}`;
	}
	const asks = Number.isFinite(stats.asks) ? String(stats.asks) : "?";
	const denies = Number.isFinite(stats.denyOverridden) && stats.denyOverridden > 0
		? `${stats.denyOverridden} denies overridden`
		: "no denies overridden";
	const candidates = Array.isArray(stats.candidates) ? stats.candidates.length : 0;
	const cand = candidates > 0 ? `, ${candidates} tune candidate${candidates === 1 ? "" : "s"}` : "";
	const line = `✓ ok (asks ${asks}, ${denies}${cand})`;
	return line.length > 120 ? line.slice(0, 117) + "…" : line;
}

// -- Class table -----------------------------------------------------------------
// Fixed-width monospace alignment for the pane's per-class table. Columns are
// computed from the data (capped), numbers right-aligned, class left-aligned
// and truncated — the terminal sets the typeface, the logic sets the grid.

// -- Rising-edge diffs -------------------------------------------------------------

export function diffTrips(prevTrips = [], nextTrips = []) {
	const prev = new Set(prevTrips);
	return { newTrips: nextTrips.filter((t) => !prev.has(t)) };
}

export function diffCandidates(prevSeen = [], nextCandidates = []) {
	const prev = new Set(prevSeen);
	const next = nextCandidates.map((c) => c.class);
	return { newCandidates: nextCandidates.filter((c) => !prev.has(c.class)), nextClasses: next };
}

// -- Stat-gating ---------------------------------------------------------------------
// Recompute when the log visibly changed, or when the cache is older than the
// refresh floor (so a quiet box still gets periodic trip re-checks).

export function shouldRecompute(prev, next, ageMs, minIntervalMs = 10 * 60 * 1000) {
	const changed = next == null || next.size !== prev?.size || next.mtimeMs !== prev?.mtimeMs;
	return Boolean(changed) || (Number.isFinite(ageMs) && ageMs >= minIntervalMs);
}

// -- Nudge cadence (opt-in checkpoint) ------------------------------------------
// research-001 decision 6: signal-bound, time-bound checkpoint — one toast
// per interval when un-actioned candidates are pending. Re-arm only on
// material change (the candidate SET, not the count: same size, different
// names is news). An open of the pane after the last nudge means "responded"
// — stop nudging until something changes. The first nudge after enabling
// always fires (never-nudged skips the pane and cadence guards) so the
// opt-in confirms itself; presence-bound repetition stays out (wallpaper).

export function shouldNudge({ intervalMs, nowMs, lastNudgeAtMs = null, nudgedFor = [], lastPaneOpenAtMs = null, labels = [] }) {
	if (!(Number.isFinite(intervalMs) && intervalMs > 0)) return false; // off by config/env
	if (!Array.isArray(labels) || labels.length === 0) return false; // nothing pending
	const key = (xs) => [...new Set(xs)].sort().join("\n");
	if (lastNudgeAtMs != null && key(nudgedFor) === key(labels)) return false; // already nudged for exactly this
	if (lastNudgeAtMs != null && Number.isFinite(lastPaneOpenAtMs) && lastPaneOpenAtMs > lastNudgeAtMs) return false; // responded since
	if (Number.isFinite(lastNudgeAtMs) && Number.isFinite(nowMs) && nowMs - lastNudgeAtMs < intervalMs) return false; // cadence not elapsed
	return true;
}

// -- Pre-armed confirm (command argument) -----------------------------------------
// "/reflex-health <class>" opens the pane with that class's two-step disable
// already armed — one press on "Yes, disable" applies it. The confirm itself
// stays: proposals never self-apply (research-001). Arming requires a LIVE
// candidate whose disable the config can express; anything else returns a
// reason string for the caller to toast — never a silent no-op.

export function pickPreArm(cls, candidates, user = {}) {
	const name = String(cls ?? "").trim();
	if (!name) return { reason: "not-a-candidate" };
	const match = (Array.isArray(candidates) ? candidates : [])
		.map((c) => String(c?.class ?? ""))
		.find((c) => c === name);
	if (!match) return { reason: "not-a-candidate" };
	if (classDisablePlan(match, user) === null) {
		// Distinguish "already disabled" from "a disable entry can't express
		// this class" so the toast tells the operator which world they're in.
		let already = false;
		if (match.startsWith("model:")) {
			already = Array.isArray(user.disabledProviders) && user.disabledProviders.includes(match.slice(6));
		} else if (match.startsWith("fastpath:")) {
			const rest = match.slice("fastpath:".length);
			const kindEnd = rest.indexOf(":");
			const label = kindEnd > 0 ? rest.slice(kindEnd + 1) : "";
			already = Array.isArray(user.disabledClasses) && user.disabledClasses.includes(label);
		}
		return { reason: already ? "already-disabled" : "not-disableable" };
	}
	return { cls: match };
}

// -- Gate-active check (mode awareness) -------------------------------------------
// The gate acts only in auto mode — or, with REFLEX_ALL_MODES=1, ask/deny in
// every mode except bypassPermissions. The widget's ambient surfaces (status
// line, hint suffix, toasts, nudges) must follow the same invariant: a health
// display for a gate that isn't gating is a lie in the other direction.
// Mirrors reflex-gate.mjs's `gated` line exactly — including the undefined-
// mode fall-through under allModes; parity over prettiness. Keep in sync.

export function isGateActive(mode, allModes = false) {
	const m = String(mode ?? "");
	return m === "auto" || (allModes === true && m !== "bypassPermissions");
}

// -- Permission-mode label parser (SessionMode render) -----------------------------
// The footer's dim mode labels mix the permission pill with unrelated modes
// ("focus", "memory paused"). Scan only for permission-flavored labels and map
// to the gate's mode vocabulary; no permission pill at all means the default
// state — auto — which is how the footer behaves when nothing is toggled.
// 0.5.0's global failstate stamp could not work on a multi-session box (mode
// is per-session; any auto session's Bash call masked a manual session's);
// the footer render is per-session and updates the moment the mode toggles.

export function modeFromLabels(labels) {
	const list = Array.isArray(labels) ? labels.map((l) => String(l ?? "")) : [];
	for (const l of list) {
		if (/bypass/i.test(l)) return "bypassPermissions";
		// the documented pill is "don't ask" — apostrophe-tolerant on purpose
		if (/don.?t[\s-]*ask/i.test(l)) return "dontAsk";
		if (/plan/i.test(l)) return "plan";
		if (/accept/i.test(l)) return "acceptEdits";
		if (/manual/i.test(l)) return "default";
		if (/auto mode/i.test(l)) return "auto";
	}
	return null;
}

// -- Config mutation -------------------------------------------------------------------

// Which config field disables this tune class, and with what value:
//   "model:<provider>"        → disabledProviders  (that provider stops gating)
//   "fastpath:<kind>:<label>" → disabledClasses    (exact pattern-label match)
//   anything else             → null (cannot be expressed — caller must not
//   offer a disable button that would silently no-op)
export function classDisablePlan(cls, user = {}) {
	if (typeof cls !== "string" || !cls) return null;
	if (cls.startsWith("model:")) {
		const provider = cls.slice(6);
		const disabled = Array.isArray(user.disabledProviders) && user.disabledProviders.includes(provider);
		return disabled ? null : { field: "disabledProviders", value: provider };
	}
	if (cls.startsWith("fastpath:")) {
		// Only the ask/deny/secrets kinds carry a pattern label the gate can
		// disable — "fastpath:allow" is the read-only allow class, and a
		// disable entry for it would silently match nothing.
		const rest = cls.slice("fastpath:".length);
		const kindEnd = rest.indexOf(":");
		const kind = kindEnd > 0 ? rest.slice(0, kindEnd) : "";
		if (kind !== "secrets" && kind !== "ask" && kind !== "deny") return null;
		const label = rest.slice(kindEnd + 1);
		if (!label) return null;
		const disabled = Array.isArray(user.disabledClasses) && user.disabledClasses.includes(label);
		return disabled ? null : { field: "disabledClasses", value: label };
	}
	return null;
}

// mergeDisableConfig parses the existing config TEXT and returns the next TEXT —
// the caller (mod button handler) reads and writes via the runtime fs API.
// An unparseable existing file is REFUSED, not overwritten: the config may be
// hand-maintained; silently replacing it would destroy choices we can't see.
export function mergeDisableConfig(rawText, field, value) {
	if (field !== "disabledClasses" && field !== "disabledProviders") return { error: "unknown disable field" };
	if (typeof value !== "string" || !value.trim()) return { error: "empty disable value" };
	let config;
	if (rawText == null || String(rawText).trim() === "") {
		config = { version: 1 };
	} else {
		try {
			config = JSON.parse(rawText);
		} catch {
			return { error: "existing config is not valid JSON — refusing to overwrite; fix it by hand first" };
		}
		if (!config || typeof config !== "object" || Array.isArray(config)) {
			return { error: "existing config is not a JSON object — refusing to overwrite" };
		}
	}
	if (!Array.isArray(config[field])) config[field] = [];
	if (config[field].includes(value)) return { text: null, added: false };
	config[field].push(value);
	return { text: JSON.stringify(config, null, 2) + "\n", added: true };
}

// -- Ask-classes rows (operator-approved option-B) ---------------------------------
// ONE comma-tuple line per class, glyph + name first, values bare, legend in
// the section header. No column alignment machinery at all — nothing to
// collide, no width tiers, one view at every pane width.

export function formatClassCompact(perClass) {
	// ONE comma-tuple line per class (operator-approved option-B):
	//   ▲ name (asks,sess,rate,latency,cost,state)
	// No column alignment machinery at all — nothing to collide. The legend
	// lives in the section header; state is — or DISABLED; rate/latency/cost
	// are — when unlabeled. The name (glyph included) truncates at 34.
	const rowsIn = Array.isArray(perClass) ? perClass : [];
	const rate = (r) => (typeof r?.overrideRate === "number" ? Math.round(r.overrideRate * 100) + "%" : "—");
	const p95 = (r) => (r?.approvalLatencyMs ? `${r.approvalLatencyMs.p95}ms` : "—");
	const cost = (r) => (typeof r?.costUsd === "number" ? "$" + r.costUsd.toFixed(2) : "—");
	return rowsIn.map((r) => {
		const name = String(r?.class ?? "?");
		const shown = name.length > 34 ? name.slice(0, 33) + "…" : name;
		const state = r?.disabled ? "DISABLED" : "—";
		const tuple = [
			`${Number(r?.asks) || 0}`,
			`${Number(r?.distinctSessions) || 0}`,
			rate(r),
			p95(r),
			cost(r),
			state,
		].join(",");
		return { name: shown, raw: name, line: `${shown} (${tuple})` };
	});
}
