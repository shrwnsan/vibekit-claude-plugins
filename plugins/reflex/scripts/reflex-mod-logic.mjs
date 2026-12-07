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
 *   parseHintPill(hint) → { toggle, mode, text } (toggle render → mode just left)
 *   initialModeTracker() / reduceModeTracker(state, event, allModes)
 *                                      → { verdict, mode, toggledAtMs, lastPill }
 *                                        (stamp / tombstone / toggle / render
 *                                         → show / hide / unknown)
 *   ledgerDirFor / sessionModePath / parseSessionMode
 *                                      → where the per-session ledger lives, what
 *                                        an entry reads as (shared with the gate)
 *   hintProps(props, { show, candidateCount }, surface) → props
 *                                        (the hint hook's one answer: suffix in
 *                                        `tail` on the terminal, none when hidden)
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

// -- Toggle render → the mode the session just LEFT --------------------------------
// Field-captured on the engine (a pass-through probe on PromptHint, real
// toggles): a mode toggle renders the hook twice within ~10 ms. The first
// render's `hint` carries the PREVIOUS mode's pill text; the second, and
// every later render, is pill-less — in every mode, including a session that
// starts in a non-auto one. The current mode is therefore never in the prop
// when the decision is made (0.5.1–0.6.1 differed only in how they were
// wrong). A leading pill does carry one certain fact: the mode changed AWAY
// from the one it names.

// A pill as the engine hands it: no glyph, the mode's words, then "on". A
// screen paste keeps the glyph (⏸, ⏵⏵), so leading non-letter symbols are
// tolerated — but not punctuation, which the line's own text starts with.
const LEAD_SYMBOLS = /^[^\p{L}\p{N}\s\p{P}]+/u;
const PILLS = [
	[/^bypass\s+permissions\s+on\b/i, "bypassPermissions"],
	[/^don.?t[\s-]*ask(?:\s+on)?\b/i, "dontAsk"],
	[/^plan\s+mode\s+on\b/i, "plan"],
	[/^accept\s+edits\s+on\b/i, "acceptEdits"],
	[/^manual\s+mode\s+on\b/i, "default"],
	[/^auto\s+mode\s+on\b/i, "auto"],
];
// A wording this build does not know is still a toggle — with the previous
// mode unknown, which the tracker treats as "not certain": the safe side.
const ANY_MODE_PILL = /^\p{L}[\p{L}\s]{0,31}\s+mode\s+on\b/iu;

/**
 * Does this `hint` start with a mode pill — i.e. is this a toggle render?
 * `text` is the pill's own wording, normalized (whitespace collapsed, lower
 * case), so the tracker can tell one toggle from the same pill standing.
 */
export function parseHintPill(hint) {
	const s = String(hint ?? "").replace(LEAD_SYMBOLS, "").trimStart();
	const found = (m) => ({ toggle: true, text: m[0].replace(/\s+/g, " ").trim().toLowerCase() });
	for (const [re, mode] of PILLS) {
		const m = re.exec(s);
		if (m) return { ...found(m), mode };
	}
	const m = ANY_MODE_PILL.exec(s);
	if (m) return { ...found(m), mode: null };
	return { toggle: false, mode: null, text: null };
}

// -- Per-session mode ledger: where it lives and what an entry looks like ----------
// Shared with the gate side (reflex-mode-ledger.mjs does the I/O under plain
// node). Pure string/JSON work on purpose: the hooks module has no Node, so
// it computes the same path and parses the same entry through `$` instead of
// importing the ledger module. POSIX separators throughout — the default
// state location is already POSIX-style on every platform.

export function ledgerDirFor(stateFile, home) {
	const base = stateFile || `${String(home ?? "").replace(/\/+$/, "")}/.local/share/reflex/failstate.json`;
	const cut = base.lastIndexOf("/");
	// no separator → beside the cwd; a bare "/name" → the root itself
	const dir = cut > 0 ? base.slice(0, cut) : cut === 0 ? "" : ".";
	return dir + "/session-modes";
}

/** A session id may only become a file name: no separators, no dots, bounded length. */
export function validSessionId(sessionId) {
	return typeof sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(sessionId);
}

/** The entry's path for a session, or null when the id is not a safe file name. */
export function sessionModePath(dir, sessionId) {
	return validSessionId(sessionId) ? `${dir}/${sessionId}.json` : null;
}

/**
 * `{ mode, ts }` from an entry's text. A `mode` of null is a TOMBSTONE: a new
 * process took over this session (a resume keeps the session id but starts
 * in its launch mode), so whatever an earlier process stamped no longer
 * describes it. null when there is no usable entry: corrupt, not an object,
 * no mode.
 */
export function parseSessionMode(text) {
	try {
		const entry = JSON.parse(text);
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
		const ts = Number.isFinite(entry.ts) ? entry.ts : 0;
		if (entry.mode === null) return { mode: null, ts };
		if (typeof entry.mode !== "string" || !entry.mode) return null;
		return { mode: entry.mode, ts };
	} catch {
		return null;
	}
}

// -- The hint suffix: one builder, one answer shape ---------------------------------
// Field-captured, on the terminal surface:
//   • A REWRITTEN `hint` cannot reliably be taken back. The engine keeps the
//     last drawn text on the row "until a new answer lands", and an empty
//     string is no answer — so after a toggle into a mode whose own text is
//     empty (manual), a rewrite of "" or a pass-through both leave the old
//     text, suffix included, on screen.
//   • The `tail` slot is drawn fresh from every hook answer. An answer without
//     one clears it on the very next paint (~12 ms after the keypress), and
//     the engine's own line — live pills included — is never touched.
// So on the terminal the suffix rides `tail`, and hiding is simply an answer
// without one. Surfaces that draw no tail yet get the line rewritten instead.
// The slot is shared — another hook, or the engine itself, may set a tail — so
// this widget only ever removes segments it wrote and leaves the rest alone.

const SUFFIX_BASE = "✓ reflex ok";
const SUFFIX_SOURCE = `${SUFFIX_BASE}(?:, \\d+ tune candidates)?`;
const SUFFIX_TAIL = new RegExp(`\\s+·\\s+${SUFFIX_SOURCE}$`); // tolerant: the engine may normalize whitespace
const SUFFIX_SEGMENT = new RegExp(`^${SUFFIX_SOURCE}$`);
const TAIL_SEP = " · ";

/** What the healthy line appends: `✓ reflex ok`, plus the pending-candidate count. */
export function healthySuffix(candidateCount) {
	const n = Number(candidateCount);
	return SUFFIX_BASE + (Number.isFinite(n) && n > 0 ? `, ${n} tune candidates` : "");
}

/** True for a `tail` segment this widget wrote. */
export function isOwnSuffix(segment) {
	return SUFFIX_SEGMENT.test(String(segment ?? "").trim());
}

/** The engine's own text: a rewritten hint handed back has its suffix taken off first. */
export function stripHintSuffix(hint) {
	return String(hint ?? "").replace(SUFFIX_TAIL, "");
}

/** The engine's own text with the suffix appended — or alone when `show` is false. */
export function hintLine(hint, { show, candidateCount = 0 }) {
	const base = stripHintSuffix(hint);
	return show ? `${base}  ·  ${healthySuffix(candidateCount)}` : base;
}

/**
 * The PromptHint props the hook answers with. Terminal → the `tail` slot:
 * this widget's own segments are taken out, everyone else's stay in place,
 * and `show` appends its own after them (no tail left → none is set). Any
 * other surface → the line itself (`hintLine`); no tail is carried over.
 */
export function hintProps(props, { show, candidateCount = 0 } = {}, surface = "terminal") {
	const base = props && typeof props === "object" ? { ...props } : {};
	if (surface === "terminal") {
		const incoming = typeof base.tail === "string" ? base.tail : "";
		const segments = incoming.split(TAIL_SEP).map((s) => s.trim()).filter((s) => s && !isOwnSuffix(s));
		if (show) segments.push(healthySuffix(candidateCount));
		if (segments.length > 0) base.tail = segments.join(TAIL_SEP);
		else delete base.tail;
		return base;
	}
	delete base.tail; // never carried over to a surface that draws none
	return { ...base, hint: hintLine(base.hint, { show, candidateCount }) };
}

// -- Display mode tracker (two per-session sources) --------------------------------
// Permission mode is per-session, and a mod has no `$` read for it (only the
// `agent.spawn` event input names it, when a subagent is spawned). Two
// sources, each with a failure the other covers:
//   stamp  — the gate and the prompt hook write this session's ledger entry
//            { mode, ts } (reflex-mode-ledger.mjs); a SessionStart hook
//            writes a TOMBSTONE (mode null) when a new process takes the
//            session over. Authoritative, but only as fresh as the session's
//            last prompt or Bash call.
//   toggle — the render above. Instant, but names the mode BEFORE it.
// The verdict is 'show' only when this session's mode is positively known to
// be a gating one. 'unknown' displays as hidden: a health display for a gate
// that is not gating is the bug; a missing one until the next prompt is not.
// (Known gaps, accepted: toggling INTO a gating mode at idle stays hidden
// until the next prompt or Bash call confirms it; a mode changed by some
// other path than the toggle is learned the same way.)

export function initialModeTracker() {
	return { verdict: "unknown", mode: null, toggledAtMs: null, lastPill: null };
}

// The verdict right after the mode changed AWAY from `prev` at `atMs`.
// Leaving the only gating mode → certainly off; under REFLEX_ALL_MODES
// leaving the only non-gating one → certainly on. Everything else (into
// auto, or between non-gating modes) waits for a stamp.
function afterToggle(base, prev, atMs, allModes) {
	const at = Number(atMs);
	const toggledAtMs = Number.isFinite(at) ? at : base.toggledAtMs;
	if (!allModes && prev === "auto") return { verdict: "hide", mode: null, toggledAtMs, lastPill: base.lastPill };
	if (allModes && prev === "bypassPermissions") return { verdict: "show", mode: null, toggledAtMs, lastPill: base.lastPill };
	return { verdict: "unknown", mode: null, toggledAtMs, lastPill: base.lastPill };
}

export function reduceModeTracker(state, event, allModes = false) {
	const base = state && typeof state === "object" ? state : initialModeTracker();
	if (!event || typeof event !== "object") return base;
	if (event.type === "stamp") {
		// A tombstone: a new process took the session over — unseen until it reports.
		const tombstone = event.mode === null;
		if (!tombstone && (typeof event.mode !== "string" || !event.mode)) return base;
		const ts = Number(event.ts);
		// A stamp written before (or in the same millisecond as) the last
		// toggle names the mode BEFORE it — never trust it for after.
		if (base.toggledAtMs != null && !(Number.isFinite(ts) && ts > base.toggledAtMs)) return base;
		if (tombstone) return { ...base, verdict: "unknown", mode: null };
		return { ...base, verdict: isGateActive(event.mode, allModes) ? "show" : "hide", mode: event.mode };
	}
	if (event.type === "toggle") {
		return afterToggle(base, typeof event.mode === "string" ? event.mode : null, event.atMs, allModes);
	}
	if (event.type === "render") {
		// `text`: the pill this render started with, or null. A toggle is an
		// EDGE. This build hands the pill on one render per toggle, but a pill
		// standing across renders must count once — repeating it would push
		// toggledAtMs past every later stamp.
		const text = typeof event.text === "string" && event.text ? event.text : null;
		const seen = { ...base, lastPill: text };
		if (text === null || text === base.lastPill) return seen;
		return afterToggle(seen, typeof event.mode === "string" ? event.mode : null, event.atMs, allModes);
	}
	return base;
}

// What the health pane shows, from the tracker's verdict and whether a computed
// snapshot is on hand. The pane is EXPLICIT inspection, so it follows a looser
// rule than the ambient surfaces (those show on 'show' only — see the hint
// hook): a mode known to be non-gating gets the banner ('inactive'), an
// UNCONFIRMED one still gets the shared log's stats, under a note
// ('unconfirmed'). Without this, the first pane opened after an update showed
// nothing until some prompt or Bash call happened to run — and opening the
// pane is neither (the engine answers the command in-process).
//   'inactive'    banner: this session's gate is off
//   'nodata'      one line: no snapshot yet
//   'unconfirmed' stats + note
//   'live'        stats
export function paneView(view) {
	const v = view && typeof view === "object" ? view : {};
	if (v.verdict === "hide") return "inactive";
	if (v.ready !== true) return "nodata";
	return v.verdict === "show" ? "live" : "unconfirmed";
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
