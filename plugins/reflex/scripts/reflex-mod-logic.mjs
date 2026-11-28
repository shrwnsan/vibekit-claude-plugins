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
	if (!stats || typeof stats !== "object") return null;
	if (stats.status === "log-off") return "reflex: log off — accounting dark";
	if (stats.status === "no-log") return "reflex: no verdicts yet";
	if (stats.status !== "ok") return null;
	if (trips.length > 0) {
		const first = trips[0].length > 60 ? trips[0].slice(0, 57) + "…" : trips[0];
		const more = trips.length > 1 ? ` (+${trips.length - 1})` : "";
		return `reflex: ⚠ ${first}${more}`;
	}
	const candidates = Array.isArray(stats.candidates) ? stats.candidates.length : 0;
	const cand = candidates > 0 ? ` · ${candidates} tune candidate${candidates === 1 ? "" : "s"}` : "";
	const asks = Number.isFinite(stats.asks) ? ` · asks ${stats.asks}` : "";
	const denyOverridden = Number.isFinite(stats.denyOverridden)
		? ` · denies overridden ${stats.denyOverridden}`
		: "";
	const line = `reflex: ok${denyOverridden}${asks}${cand}`;
	return line.length > 120 ? line.slice(0, 117) + "…" : line;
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
