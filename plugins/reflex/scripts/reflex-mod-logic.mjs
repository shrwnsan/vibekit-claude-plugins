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

export function formatClassTable(perClass, maxWidth) {
	// maxWidth (pane body columns, minus padding) selects the column set:
	//   full  (default, ~111 cols incl. gaps): latency + cost + state
	//   narrow (maxWidth given): latency dropped, state folded into the ○
	//   glyph in the class cell, class column absorbs whatever is left —
	//   the aligned table survives laptop widths instead of collapsing to
	//   stacked blocks. Returns null when even the narrow set can't fit.
	const rowsIn = Array.isArray(perClass) ? perClass : [];
	const narrow = Number.isFinite(maxWidth) && maxWidth > 0;
	const cls = (r) => {
		const c = String(r?.class ?? "?");
		return c.length > 40 ? c.slice(0, 39) + "…" : c;
	};
	const rate = (r) => (typeof r?.overrideRate === "number" ? Math.round(r.overrideRate * 100) + "%" : "—");
	const lat = (r) => (r?.approvalLatencyMs ? `${r.approvalLatencyMs.p50}/${r.approvalLatencyMs.p95}ms` : "—");
	const cost = (r) => (typeof r?.costUsd === "number" ? "$" + r.costUsd : "—");
	const cells = rowsIn.map((r) => {
		const base = {
			cls: cls(r),
			asks: String(r?.asks ?? "—"),
			sessions: String(r?.distinctSessions ?? "—"),
			rate: rate(r),
			cost: cost(r),
			state: r?.disabled ? "DISABLED" : "",
		};
		return narrow ? base : { ...base, latency: lat(r) };
	});
	const cap = (vals, max) => Math.min(max, Math.max(...vals.map((v) => v.length), 1));
	// Column width includes its header — a header wider than its data would
	// misalign the column below it.
	const cols = narrow
		? [
				{ key: "cls", head: "class", align: "left", max: 34 },
				{ key: "asks", head: "asks", align: "right", max: 6 },
				{ key: "sessions", head: "sess", align: "right", max: 7 },
				{ key: "rate", head: "rate", align: "right", max: 6 },
				{ key: "cost", head: "cost", align: "right", max: 8 },
			]
		: [
				{ key: "cls", head: "class", align: "left", max: 44 },
				{ key: "asks", head: "asks", align: "right", max: 6 },
				{ key: "sessions", head: "sess", align: "right", max: 7 },
				{ key: "rate", head: "rate", align: "right", max: 6 },
				{ key: "latency", head: "latency", align: "left", max: 14 },
				{ key: "cost", head: "cost", align: "right", max: 8 },
				{ key: "state", head: "state", align: "left", max: 8 },
			];
	const GAP = 2;
	// Fixed columns get their natural (header-inclusive) width; the class
	// column absorbs the remaining budget, floored at 16 so names stay useful.
	const fixed = cols.filter((c) => c.key !== "cls");
	// header counts toward the column width, same as the data
	const fixedWidths = Object.fromEntries(fixed.map((c) => [c.key, cap([...cells.map((r) => r[c.key]), c.head], c.max)]));
	const clsBudget = narrow
		? Math.max(16, Math.min(34, (maxWidth ?? 0) - GAP * cols.length - fixed.reduce((sum, c) => sum + fixedWidths[c.key], 0)))
		: cap([...cells.map((r) => r.cls), "class"], 44);
	const widths = Object.fromEntries(
		cols.map((c) => [c.key, c.key === "cls" ? clsBudget : fixedWidths[c.key]])
	);
	const render = (c) => (c.align === "right" ? (v) => v.padStart(widths[c.key]) : (v) => v.padEnd(widths[c.key]));
	// The line-end cell is not padded: trailing whitespace would be trimmed
	// at draw time anyway, and the pane's rows compare cleanly without it.
	const head = cols.map((c) => render(c)(c.head));
	head[head.length - 1] = head[head.length - 1].trimEnd();
	const nameTruncated = cells.map((r) => r.cls.length > widths.cls);
	return {
		head,
		rows: cells.map((r) => {
			const out = cols.map((c) => render(c)(r[c.key]));
			out[out.length - 1] = out[out.length - 1].trimEnd();
			return out;
		}),
		nameTruncated,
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
	if (cols >= 96) return "table";
	if (cols >= 70) return "narrow-table"; // aligned table, latency column dropped
	return "compact";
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
