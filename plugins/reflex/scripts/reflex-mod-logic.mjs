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

export function formatClassTable(perClass) {
	const rowsIn = Array.isArray(perClass) ? perClass : [];
	const cls = (r) => {
		const c = String(r?.class ?? "?");
		return c.length > 40 ? c.slice(0, 39) + "…" : c;
	};
	const rate = (r) => (typeof r?.overrideRate === "number" ? Math.round(r.overrideRate * 100) + "%" : "—");
	const lat = (r) => (r?.approvalLatencyMs ? `${r.approvalLatencyMs.p50}/${r.approvalLatencyMs.p95}ms` : "—");
	const cost = (r) => (typeof r?.costUsd === "number" ? "$" + r.costUsd : "—");
	const cells = rowsIn.map((r) => ({
		cls: cls(r),
		asks: String(r?.asks ?? "—"),
		sessions: String(r?.distinctSessions ?? "—"),
		rate: rate(r),
		latency: lat(r),
		cost: cost(r),
		state: r?.disabled ? "DISABLED" : "",
	}));
	const cap = (vals, max) => Math.min(max, Math.max(...vals.map((v) => v.length), 1));
	// Column width includes its header — a header wider than its data would
	// misalign the column below it.
	const widths = {
		cls: cap([...cells.map((c) => c.cls), "class"], 44),
		asks: cap([...cells.map((c) => c.asks), "asks"], 6),
		sessions: cap([...cells.map((c) => c.sessions), "sess"], 7),
		rate: cap([...cells.map((c) => c.rate), "rate"], 6),
		latency: cap([...cells.map((c) => c.latency), "latency"], 14),
		cost: cap([...cells.map((c) => c.cost), "cost"], 8),
		state: cap([...cells.map((c) => c.state), "state"], 8),
	};
	const head = [
		"class".padEnd(widths.cls),
		"asks".padStart(widths.asks),
		"sess".padStart(widths.sessions),
		"rate".padStart(widths.rate),
		"latency".padEnd(widths.latency),
		"cost".padStart(widths.cost),
		"state".padEnd(widths.state),
	];
	return {
		head,
		rows: cells.map((c) => [
			c.cls.padEnd(widths.cls),
			c.asks.padStart(widths.asks),
			c.sessions.padStart(widths.sessions),
			c.rate.padStart(widths.rate),
			c.latency.padEnd(widths.latency),
			c.cost.padStart(widths.cost),
			c.state,
		]),
	};
}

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

// -- Narrow-pane layout -----------------------------------------------------------
// The aligned table needs ~100 columns; on a laptop pane (inline above the
// prompt, often ~60-90) it overflows into a wrapped wall. pickClassLayout
// chooses the form from the pane's measured width; formatClassCompact renders
// the narrow form: one semibold line per class, one dim metrics line under it
// (comma-separated, no middot chains), state folded into the metrics.

export function pickClassLayout(bodyColumns) {
	const cols = Number(bodyColumns);
	if (!Number.isFinite(cols) || cols <= 0) return "compact";
	return cols >= 96 ? "table" : "compact";
}

export function formatClassCompact(perClass) {
	// ONE string per class: the pane renders each line as a single Text, so
	// the column padding lives INSIDE the string (edge-whitespace of a Text
	// element is trimmed at draw time — per-cell padEnd spaces would collapse
	// and the metrics would collide with the name, as seen live in 0.4.9).
	const rowsIn = Array.isArray(perClass) ? perClass : [];
	const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
	const cls = (r) => {
		const c = String(r?.class ?? "?");
		return c.length > 24 ? c.slice(0, 23) + "…" : c;
	};
	const rate = (r) => (typeof r?.overrideRate === "number" ? Math.round(r.overrideRate * 100) + "% overridden" : "rate unlabeled");
	const lat = (r) => (r?.approvalLatencyMs ? `${r.approvalLatencyMs.p50}/${r.approvalLatencyMs.p95}ms` : "latency unlabeled");
	const cost = (r) => (typeof r?.costUsd === "number" ? "$" + r.costUsd : "no token cost");
	return rowsIn.map((r) => ({
		line:
			cls(r).padEnd(26) +
			"  " +
			[
				plural(Number(r?.asks) || 0, "ask"),
				plural(Number(r?.distinctSessions) || 0, "session"),
				rate(r),
				lat(r),
				cost(r),
				...(r?.disabled ? ["DISABLED"] : []),
			].join(", "),
	}));
}
