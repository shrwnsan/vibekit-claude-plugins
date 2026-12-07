# Changelog

## 0.6.4 (2026-12-07)

- **Renamed: `/reflex:tune`** — it was `/reflex:reflex-tune`, because the
  command file carried the plugin's own prefix (`commands/reflex-tune.md`).
  Every doc and message already said `/reflex:tune`; the command does now
  too. The file is `commands/tune.md`; the script keeps its name
  (`scripts/reflex-tune.mjs`). Typing `/reflex-tune` still finds it in the
  typeahead (measured); the full old name, `/reflex:reflex-tune`, matches
  nothing.
- `/reflex:health` no longer describes itself as its own alias — wording
  left over from 0.5.0, when the command aliased the registered
  `/reflex-health` that 0.6.0 removed.

## 0.6.3 (2026-12-07)

- **Fixed: `/reflex:health` showed only "Mode not yet confirmed for this
  session" in an auto-mode session** until some prompt or Bash call
  happened to run — which, right after updating to 0.6.2 and reloading the
  plugins, was every session. The pane could not confirm the mode itself:
  the engine answers the command in-process, so a typed `/reflex:health`
  fires no classic hook and is neither a prompt nor a Bash call (measured
  in a live session).
- **The pane now fills while the mode is unconfirmed.** It is explicit
  inspection, so it reads looser than the ambient surfaces: a mode known
  to be non-gating still gets the "Gate inactive" banner, but an
  unconfirmed one gets the shared log's stats under a note. The hint
  suffix, status line, toasts and nudges keep the old rule — nothing is
  shown for a session that may not be gating. A trip seen while
  unconfirmed is not announced or marked seen by that session; it is
  announced the moment the session's mode is confirmed to be a gating one.
- **Opening the pane re-syncs at once** instead of waiting for the next
  60 s tick: it reads the session's stamp and queues the poll when the
  verdict moved or the pane has no snapshot yet. A pane left open across a
  plugin reload asks for its stats again, once.
- No extra cost where the pane is never opened: an unconfirmed session
  computes the stats only after it has opened the pane.
- The "Gate inactive" banner's second line no longer claims the pane still
  shows the last known state — it has shown none since 0.5.0.
- Verified end to end, read from the raw terminal bytes, in disposable
  sessions: a fresh auto session whose first action is `/reflex:health`
  (stats under the note within a second), a default-mode session's first
  open (the same, unconfirmed), a session toggled out of auto (the banner),
  and after one turn, then again after `/reload-plugins` (live, no note).

## 0.6.2 (2026-12-07)

- **Fixed: the "✓ reflex ok" hint no longer shows in non-gating modes** —
  in a session that starts in manual or plan, after a toggle out of auto,
  and in accept-edits, don't-ask, or bypass. Root cause, measured this
  time: a pass-through probe on the hint row, driven through real mode
  toggles, shows that every toggle renders the hook twice — the first
  `hint` carries the PREVIOUS mode's pill text, the second is pill-less —
  and that outside toggles `hint` is pill-less in every mode. The current
  mode is never in the prop when the decision is made, so 0.5.1–0.6.1
  (five parse rules over that text) differed only in how they were wrong.
- **New mode source: a per-session ledger.** Permission mode is
  per-session and a mod has no `$` read for it (the one event input that
  carries it, `agent.spawn`, fires only when a subagent is spawned), but
  classic hook stdin does (`UserPromptSubmit`, `Stop`, `PreToolUse`). The
  gate now stamps this session's mode on every Bash call it reads — any
  mode — and a new
  `UserPromptSubmit` hook stamps it at every prompt, into
  `<state dir>/session-modes/<session id>.json` (0600, one file per
  session, pruned past 64 entries). A stamp is dated when its hook
  *started*, so a call already running across a toggle reports the mode
  before it. The widget reads its own session's entry. This replaces the
  0.5.0 box-global `failstate.json` stamp, which any concurrent session
  overwrote. (0.5.1 removed the prompt hook because it "wrote nothing": the
  input does carry `permission_mode` — the hook's `--observe-mode` flag had
  never been implemented.)
- **A resumed session does not inherit its earlier process's mode.** A
  session id outlives a process and a resume starts in its launch mode, so
  the new `SessionStart` hook marks the entry unseen (`mode: null`) when a
  new process takes a session over; compaction keeps it.
- **Display rule: show the suffix only when this session's mode is
  positively known to be a gating one.** Leaving a gating mode by toggle is
  instant and certain — the toggle render names the mode just left.
  Everything else waits for a stamp. Known consequences, by design: a fresh
  or resumed session shows nothing until its first prompt or Bash call; a
  session just toggled INTO a gating mode stays quiet until its next prompt
  or Bash call; a mode changed by some other path is learned the same way.
- **The suffix rides the hint line's `tail` slot on the terminal.** The
  engine keeps its own line (the mode pill stays live) and draws the tail
  from every hook answer, so hiding is simply an answer without one. A
  rewritten `hint` could not be taken back: the engine keeps the last drawn
  text when its own is empty, so after a toggle into manual the old suffix
  stayed on screen. The slot is shared — the widget removes only tails it
  wrote. (The old suffix still shows for the one frame the engine paints
  before the hook's answer lands, about 12 ms.) Surfaces that draw no tail
  yet get the line rewritten, as before.
- Poll, toasts, nudges and the pane banner follow the same tracker, so on
  a multi-session host they no longer fire in a non-gating session because
  a different session's stamp said "auto". A re-sync requested while a
  poll is running runs once more when it ends, and a verdict that moves
  during a poll asks for its own redraw (a reload's first poll).
- Cost: one short node process per prompt and one per session start
  (about 43 ms each where measured, nearly all of it Node starting and
  loading three small modules; they never print and always exit 0).
  The gate's Bash spawn is unchanged.
- Suite: a new glue suite loads the real hooks module under plain node
  through a stubbed `claude-code` and drives the registered hooks — the
  file where 0.4.3, 0.4.4 and 0.5.1–0.6.1 shipped their bugs had no test
  that loaded it; `mode-ledger` (ledger I/O, permissions, pruning,
  gate-side and widget-side agreement); `gate-mode-stamp` rewritten for the
  ledger — its old pin, "prompt-shaped input stamps nothing", encoded the
  misdiagnosis; tracker, pill parser and answer-shape tests seeded with the
  captured render sequences. Verified end to end, from the raw terminal
  bytes, in disposable interactive sessions: started in auto, manual and
  bypass, under `REFLEX_ALL_MODES=1` through the whole mode ring, across a
  plugin reload, and across a resume into a different mode.

## 0.6.1 (2026-12-04)

- **Fixed: the hint suffix is back to a per-session, instant mode
  source.** 0.6.0's stamp fallback for the hint re-introduced the
  box-global problem on multi-session boxes — the stamp reads 'auto'
  from whichever concurrent auto session last ran Bash, so the suffix
  showed in every mode again. The hint append went back to REWRITING
  the line (0.5.1's mechanism), which is field-proven to flatten the
  drawn row — mode pill included — into the prop the widget parses:
  recognized non-auto pill → suppressed instantly; no pill or an auto
  pill → shown (this build draws no pill in auto). The box-global stamp
  is out of the hint path entirely; it remains the poll/pane fallback.
  Cost, accepted since 0.4.x: the engine's live pills flatten to text
  on that row.
- Suite unchanged; the fix is in the render hook, which no offline test
  executes — verified by the operator cycling modes (the only harness
  that runs `ui.render`).

## 0.6.0 (2026-12-03)

- **Fixed: the hint suffix survived every non-auto mode in 0.5.2/0.5.3.**
  In `tail` mode the live pill elements sit OUTSIDE the `hint` prop (0.5.1
  only ever saw the pill inside the prop because its hint REWRITE
  flattened the row into text) — so the hint parse always saw a pill-less
  line and the suffix showed everywhere, while the pane (stamp-driven)
  was already correct. The hint hook now suppresses from the pill when
  the line carries one (instant, per-session) and falls back to the
  failstate stamp when it doesn't — fresh within one gated-or-not Bash
  call; a session that has not run any Bash yet fails toward visible.
  Poll/pane resolution order flipped to stamp-first for the same reason.
- **Breaking: `/reflex-health` removed — one command now:
  `/reflex:health`.** The registered name existed only because
  `$.command.register` names cannot hold colons; the markdown command
  fires `command.run` under the namespaced name (verified headlessly)
  and needs no registered twin. One typeahead entry; `/reflex:health
  <class>` keeps the pre-armed confirm; all user-facing references
  updated.

## 0.5.3 (2026-12-03)

- **Fixed: stale mode cache stranded the suffix.** 0.5.2 kept the
  last-known mode when a render carried no pill — but on this build,
  cycling from manual through bypass to auto renders a **pill-less line
  in auto** (only non-auto modes draw pills), so the cached
  `bypassPermissions` never cleared: the "✓ reflex ok" suffix never came
  back and the pane froze on a stale "Gate inactive in bypassPermissions
  mode" banner. A drawn line with no recognized pill now parses as auto
  (the keep-last-known behavior was wrong for this build; a kept row
  keeps its text, so an active non-auto pill still parses — only a
  truly pill-less line is pill-less). Field-verified cycling.

## 0.5.2 (2026-12-03)

- **Fixed: mode read from the wrong surface.** 0.5.1 parsed the footer's
  `SessionMode.modes` for the permission pill — but that array holds other
  footer labels ("focus", "memory paused"), never the pill. The parse
  found nothing, defaulted to 'auto', and the "✓ reflex ok" suffix showed
  in every mode. The permission pill's text lives in the engine's hint
  line itself ("⏸ manual mode on · …"): the widget now parses that line
  per render — still per-session and instant on toggle.
- **Absence is unknown, never auto**: auto has its own documented pill
  ("⏵⏵ auto mode on"), and pill-less renders happen (the engine keeps its
  last drawn row; rows trim). A recognized pill caches as the session's
  last-known mode; a pill-less render keeps it; no pill ever → the
  failstate stamp fallback → fail toward visible. The dontAsk branch now
  matches the documented "don't ask" wording (apostrophe-tolerant).
- The suffix now rides the hint line's `tail` slot instead of rewriting
  `hint`: the engine keeps its own line (live pills intact) and draws the
  suffix dim at the end.
- Suite **49 mod-logic tests** (+2 real hint-line and don't-ask parse
  cases) — and the eval spawn helpers now strip inherited `REFLEX_*`
  env vars, which had silently rewired threshold tests on boxes that
  export them (found live: `REFLEX_THRESHOLD_DENY=0.90`).

## 0.5.1 (2026-12-03)

- **Fixed: mode-aware display on a multi-session box.** 0.5.0 read the
  permission mode from a box-global failstate stamp — but mode is
  per-session, and with several sessions open, any auto-mode session's
  Bash call kept refreshing the shared stamp, so a manual-mode session
  kept showing "✓ reflex ok". The widget now reads its own session's mode
  live from the footer's mode pill (`SessionMode` render — instant on
  toggle, no poll lag, never crosses sessions); the stamp remains only as
  the fallback for surfaces without a footer (mobile, headless), written
  by the gate on every gated-or-not Bash call as before.
- Removed the 0.5.0 `UserPromptSubmit` `--observe-mode` hook: this build's
  prompt input carries no `permission_mode`, so the hook wrote nothing and
  cost a process spawn per prompt. The gate ignores unknown argv flags, so
  stale registrations stay silent under version drift.
- Suite **48 mod-logic tests** (+3 footer-pill parser) and 4 mode-stamp
  tests; README mode-aware section updated.

## 0.5.0 (2026-11-30)

- **Verdict log rotation** (gate-side): the log rotates at 3 MiB — the live
  file restarts, one prior generation is kept as `verdicts.jsonl.1`
  (overwritten each rotation), and a `kind:"rotation"` marker line opens
  the fresh log. tune/status read the log whole on every widget recompute
  and the mods runtime caps `$.fs.read` at 4 MiB; growth is now bounded.
  `reflex-status` report mode names the kept generation when present, and
  `--check`'s deny-override trip scans the kept generation too — a crossed
  hard boundary outlives one rotation instead of going quiet at it.
  Rotation resets the live stats corpus (history stays in the .1); tune
  `--record` and the repo-side correlator stay append-only.
- **`/reflex:health` alias** of the health pane: `commands/health.md`
  registers the namespaced name; its markdown body (status `--check` + tune
  report) is the no-pane fallback. Verified headlessly that a markdown
  command's run fires `command.run` under the namespaced name — the mod
  intercepts both names through a shared opener.
- **Pre-armed confirm**: `/reflex-health <class>` (alias works too) opens
  the pane with that class's two-step disable already armed — one press on
  `Yes, disable` applies it. The confirm itself stays (proposals never
  self-apply); a stale or non-disableable name toasts the miss instead of
  arming. In-flight confirms now survive background recomputes (cleared on
  answer or the next pane open, not by the poll).
- **Mode-aware display**: the widget never learned the gate is auto-mode-
  only — it showed "✓ reflex ok" in default/plan/accept/bypass modes where
  nothing was being gated. The gate now stamps `permission_mode` into
  failstate.json (new `UserPromptSubmit` hook running `--observe-mode`, plus
  every gated-or-not Bash call — on change only), and the widget's ambient
  surfaces follow the gate's own invariant (`isGateActive`, mirroring the
  gate's `gated` line): no gating in this mode → no hint suffix, no warn
  line, no toasts, no nudges; the pane shows a frozen-state banner and
  stays openable for explicit inspection. A session with no stamp yet fails
  toward visible; `REFLEX_ALL_MODES` widens the display scope exactly as it
  widens the gate's.
- **Opt-in nudge checkpoint** (`nudgeHours` config key,
  `REFLEX_NUDGE_HOURS` session override, off by default): every N hours,
  one toast names pending candidates while they stay un-actioned.
  Same-set nudges never repeat (re-arm on material change only); opening
  the pane answers the nudge. Toasts still carry no actions on this build —
  the pre-armed confirm is the one-press apply.
- Suite **45 mod-logic tests** (+8 nudge, +3 pre-arm, +2 mode gate), 3
  rotation + 6 mode-stamp tests (async-spawned gate); README, config docs,
  and the stale 0.4.13 pane-layout paragraph updated.

## 0.4.13 (2026-11-30)

- **One view for ask classes at every pane width** (operator-approved
  option-B): glyph + class name, then a comma-tuple of bare values —
  `(407,31,99%,12ms,$0.0012,DISABLED)` — with the legend in the section
  header. Replaces the three-tier layout machinery (aligned table /
  narrow table / compact blocks) whose per-cell padding the renderer
  trimmed into collisions; there is nothing left to collide.
- Rate/latency/cost render `—` when unlabeled; DISABLED rides in the
  tuple (the ○ glyph marks it in the name); the ▸/▾ names toggle keeps
  revealing full truncated names as dim lines.
- Removed `formatClassTable` and `pickClassLayout` (their width-tier
  logic has no caller left); logic tests consolidated to the option-B
  contract; suite **104/104**.

## 0.4.12 (2026-11-30)

- Fixed: the pane's aligned table rendered each row as two stacked Text
  elements (class, then numbers) — the renderer trims each element's edge
  whitespace, so rows collided with their headers and each other in the
  live pane. `formatClassTable` now returns single-string head/rows (all
  alignment padding inside the string), class names truncate to the column
  width with an ellipsis (padEnd alone pads but never truncates), and the
  line-end cell carries no padding.
- `namesExpanded` (the ▸/▾ names toggle) now reveals the full, untruncated
  class name as a dim line under truncated rows — the aligned row itself
  no longer changes shape when expanded (operator feedback: "just show
  the class name, don't change the display").
- Static guards: GLYPH map defined + keys verified; pane summary passes
  real trips. Logic tests 40 (adaptive table); suite **107/107**.

## 0.4.11 (2026-11-29)

- **Three-tier pane layout** for the ask-classes list: full aligned table at
  ≥96 columns; **narrow aligned table** at 70–95 (latency column dropped,
  class cell absorbs the remaining budget — the aligned table survives
  laptop widths); compact single-string blocks below 70. `pickClassLayout`
  picks by the pane's measured `bodyColumns`.
- **`▸ names / ▾ names` toggle** in the Ask-classes header: truncated
  one-liners by default; expanded shows full class names wrapped to the
  pane with metrics stacked dim beneath (operator request: long names like
  `fastpath:secrets:inline credential (Bearer…)` readable without giving
  every row a control). Chevron glyphs ▸/▾ are interaction markers,
  distinct from the state glyphs ✓/▲/⚠/○. Toggle state lives in `$.state`
  (`namesExpanded`, declared in the types contract) and survives polls.
- Logic tests 40 (tier thresholds); suite total **102/102**.

## 0.4.10 (2026-11-28)

- Fixed: compact class rows collided with their metrics in the live pane
  (`fastpath:secrets:.env69 asks…`) — the name column's trailing padding
  spaces lived in a separate Text element and were trimmed at draw time.
  Each compact row is now ONE string (alignment padding inside the string,
  immune to trimming), class names truncate at 24 chars, and counts use
  proper plurals (`1 ask`, `1 session`).

## 0.4.9 (2026-11-28)

- Pane matches the approved mockup: glyph prefixes (▲ candidate, ○
  disabled) ride on the class cell in both layouts; the narrow layout puts
  the class name and its dim metrics on one line (fixed-column name, not
  stacked); a dim divider rule sits under the header; the Trips section is
  always present ("none" when clean, ⚠ lines when tripping); the hint
  suffix gains its ✓ glyph (`✓ reflex ok[, N tune candidates]`).
- 3 new logic tests for formatClassCompact/pickClassLayout; suite 102/102.

## 0.4.8 (2026-11-28)

- Fixed: 0.4.7 shipped the glyph-vocabulary comment without the `GLYPH` map
  it documented — every pane with a candidate or trip hit
  `GLYPH.candidate is not defined` at render time, and the fail-safe turned
  the pane blank in exactly the states that matter (caught by the automated
  security review after ship). Map defined at module scope; dead
  `candidateClasses` set removed.
- Fixed the false all-clear beside it: the pane's ✓ summary line passed
  `trips: []`, rendering a healthy ✓ even with active trips. The summary
  now passes the real trips — ✓ healthy form with none, ⚠ red trip form
  with active trips (replacing the duplicated Trips section).
- Static guards extended (reflex-mod-imports.test.mjs): the GLYPH map must
  be defined with every used key present, and the pane summary must pass
  the real trips — both failure modes now fail CI.

## 0.4.7 (2026-11-28)

- **Glyph vocabulary** in the pane (shape + label, never color alone):
  ✓ healthy summary line at the top, ▲ on each tune candidate,
  ⚠ on trip lines, ○ for disabled/inert. Status-line text unchanged
  (the engine's ⚠ prefix is the glyph there); hint suffix unchanged
  (✓ reflex ok).
- Mockup approved by the operator before implementation; glyph set
  deliberately limited to four (restraint), roles never encoded by
  color.

## 0.4.6 (2026-11-28)

- Healthy state moved off the warning-styled status line (⚠ + yellow, engine
  fixed — it cannot be recolored) and onto Claude Code's own hint line under
  the prompt: when healthy, the widget appends `reflex ok[, N tune
  candidates]` to the existing hint text, rendered in the same dim gray as
  the turn-duration line. The yellow ⚠ status line now appears only for
  warn-states — trips, `REFLEX_LOG=off`, or a missing log — where warning
  styling is correct. Healthy clears any stale warning line. The hint
  suffix never invents a hint line where none shows (empty prompt hints
  stay empty).
- Suite 100/100 unchanged; `claude plugin validate` passes.

## 0.4.5 (2026-11-28)

- Fixed: same failure class as 0.4.3, next instance — the 0.4.4 narrow-pane
  layout called `pickClassLayout`/`formatClassCompact` without importing them
  (live report: `pane render: pickClassLayout is not defined`). Imports added.
- **Regression guard**: `reflex-mod-imports.test.mjs` parses the hooks module
  and asserts every reflex-mod-logic export it calls is imported (and every
  import is still exported) — the 0.4.3/0.4.4 failure class can no longer
  ship, since `node --check`, `claude plugin validate`, and the logic unit
  tests all miss it. Proven both ways in-tree (fails on the reverted import,
  passes with it).
- Logic tests 35; suite total 98.

## 0.4.4 (2026-11-28)

- Fixed: the pane's per-class table stacked each class name and its numbers
  on separate lines — the row cells were pushed as two column children
  instead of one row container, so the columns could never align with their
  headers. Each row is now a horizontal Box.
- Narrow-pane layout: the aligned table needs ~100 columns; on a laptop pane
  (inline above the prompt, measured via the site's bodyColumns) the widget
  switches to a compact block per class — semibold name, one dim comma-
  separated metrics line (`457 asks, 30 sessions, 99% overridden, 5/7ms,
  $0.0123`), state folded in. `pickClassLayout` picks the form (table at
  ≥96 columns, compact below, compact when unknown).
- Candidate reasons render as their own dim lines instead of a joined
  middle-dot string.
- 3 new logic tests (35); suite 95/95.

## 0.4.3 (2026-11-28)

- Fixed: the 0.4.2 pane rendered blank — `formatClassTable` was called but
  never imported into the hooks module (a runtime ReferenceError the pane's
  fail-safe turned into an empty pane, reported live as `pane render:
  formatClassTable is not defined`). Import added; a sibling sweep checked
  every other call resolves. Tests 95/95 unchanged; `claude plugin validate`
  passes. (Lesson noted: static validation traces $-API calls, not local
  identifiers — a render-path ReferenceError only shows up live.)

## 0.4.2 (2026-11-28)

- Pane visual pass: the pane opens on a **dark-charcoal surface** (its default
  background was theme-accent — light blue in dark terminals); a **Close**
  button (`role: dismiss`) sits in the header beside the Esc hint; the
  per-class table renders from a fixed-column formatter
  (`formatClassTable`, widths computed from data + headers, numbers
  right-aligned, long class names truncated) instead of space-joined walls
  of text; section headers use `weight: semibold`.
- Status line: healthy now **clears** the line (silence is the healthy
  look — `$.ui.status` is engine-styled as a warning, ⚠ prefix and all, and
  the widget no longer repeats the plugin name the prefix already carries).
  The line appears only for trips, `LOG=off`, or no-log states.
- 32 logic tests green (band-line format reworded, table formatter added).

## 0.4.1 (2026-11-28)

- Widget display: the ambient line moved from the band strip (engine-styled
  background — light blue in dark terminals) to `$.ui.status`, a plain line
  under the prompt on the terminal's own background. The band render site is
  gone from the widget.
- Pane typography: real column rows with gaps instead of space-joined walls
  of text, bold section headers, dim column captions, padding and blank
  spacer lines, Esc hint.
- Disable is now a two-step press (Disable… → "Yes, disable" / "Keep") — an
  accidental single click can no longer silence a pattern class. The confirm
  state lives in `$.state` (`pendingDisable` in the types contract).
- Kill switch for the display: `REFLEX_HEALTH=off` (env, per session) or
  `{ "health": false }` in the config file (persistent) turns the widget's
  display off — the gate is unaffected either way. Read once per
  session.start/module reload; env wins over config.
- 24 logic tests unchanged and green; `claude plugin validate` passes with
  the mod's hooks/calls/env-reads/state-writes traced.

## 0.4.0 (2026-11-28)

- **Health-widget mod** (hooks/register-health.js): a band row above the prompt
  (`reflex: ok · denies overridden 0 · asks N · N tune candidates`, silent until
  the first poll), toast alarms on rising edges only (new trip — deny overridden
  is the headline — or a new tune candidate; never re-announced; seen-state
  shared across sessions via the plugin store), and a `/reflex-health` pane:
  per-class stats table, candidates with their reasons and **disable/dismiss
  buttons** (disable writes the config file after the press — same file, same
  audit trail as /reflex:tune). Observability only: the gate is untouched and
  stays an out-of-process settings hook; the widget reads stats and draws.
  60 s stat-gated poll (re-reads only when the log changed, 10 min floor);
  everything fail-safe (poll/render/press errors logged once, swallowed).
  Requires Claude Code v2.1.287+ (mods); per-mod band rows 2.1.323+.
- Config file gains **`disabledProviders`** — remove a decision-model provider
  from the cycle whole (same loosening semantics as disabledClasses; with
  every provider disabled, commands fall through to Claude Code's own
  classifier as usual). Exists so the pane's disable button works for
  `model:<provider>` classes, not just pattern classes.
- `/reflex:tune` marks already-disabled classes `disabled: true` and excludes
  them from candidates — history, not a proposal.
- Logic for the widget lives in `scripts/reflex-mod-logic.mjs` (pure, 28
  unit tests); total suite 91 tests.

## 0.3.0 (2026-11-25)

- `/reflex:tune` + `scripts/reflex-tune.mjs`: per-class ask-layer stats from the
  verdict log — asks, distinct sessions, override rate conditional on outcome
  labels, approval latency (when outcome lines carry resultTs), and per-class
  token cost (sums the 0.2.2 usage fields at `REFLEX_COST_PER_MTOK`, default
  $0.042/M input-only). Prune candidates are flagged by evidence bar (override
  ≥90% across ≥5 sessions and ≥10 asks, or sub-second approval p95) and are
  proposals only: the command applies a change only after an explicit choice,
  writing `~/.claude/reflex-config.json` and appending a `kind:"tuning"` audit
  line (`--record`; refused under `REFLEX_LOG=off` — audit needs accounting).
- Config file: `~/.claude/reflex-config.json` (relocatable via `REFLEX_CONFIG`)
  holds persistent user choices the env can't express — `disabledClasses`
  (exact pattern-label match, removes the class from its list whole) and
  default thresholds. Precedence env > config > defaults, so settings.json and
  tests stay authoritative; a malformed file is ignored whole and surfaced by
  `reflex-status --check`. Disabling is a deliberate loosening — a disabled
  secrets class can let its commands fall through to the read-only allow.
- `reflex-status --check`: the scriptable trip-detector — silent, exit 0 when
  healthy; one line per finding, exit 1 on trips (deny overridden = headline,
  kill switch on, PERMS WIDE, provider in active failstate, gate drift,
  unusable config). `REFLEX_LOG=off` is INFO, not a trip (accounting dark by
  choice — noted once, because it also blinds the deny-override watch).
- Status report: says so when the log is off (instead of "not found"), shows
  the config's disabled classes, and the outcomes footer now points at
  `/reflex:tune` instead of a repo-side file a plugin install doesn't have.
- Tests: reflex suite grows 48 → 60 (config precedence + class disabling via
  the gate, --check trips, tune stats/candidates/log-off/record).

## 0.2.2 (2026-11-25)

- Usage accounting: model-verdict lines now carry `input_tokens`/`output_tokens`
  from the provider's own per-call metering (OTel gen-ai observables; absent on
  endpoints that don't report it). Cost = input_tokens x $0.042/M (input-only
  metering; output free) — exact plugin spend without trusting any console.
- `REFLEX_LOG=off` disables logging; the gate still decides (decisions and
  accounting are independent by construction — now tested).
- 2 new tests (47 total).

## 0.2.1 (2026-11-21)

- Fixed: verdict log and failstate files created by pre-0.1.1 reflex kept their birth
  permissions forever (`appendFileSync`/`writeFileSync` mode only applies at creation) —
  a live 664 verdicts.jsonl holding verbatim commands (including credential-bearing
  denial commands) was world-readable, flagged by `/reflex:status` as PERMS WIDE.
  Both write paths now tighten existing files to 0600 on every write; fresh files are
  created 0600 as before. Existing wide files self-heal on the next gate write — no
  manual action needed (this box's were tightened out-of-band).
- 3 new tests (44 total; the outcomes date-bomb fixed separately in #174).

## 0.2.0 (2026-11-13)

- Added: `/reflex:status` — a paste-safe health and metrics report backed by
  `scripts/reflex-status.mjs` (read-only sidecar, always exits 0). Health:
  kill switch, provider failstate with cooldowns, log existence, size, and
  permissions (wider than 0600/0700 is flagged). Metrics over a window
  (`--since DAYS|all`, default 7): decision counts, ask rate, fast-path vs
  model split, hook `ms` and provider `callMs` percentiles, top pattern
  labels. Outcome labels (`kind:"outcome"` lines written by the repo-side
  correlator) tallied with the ask override rate — the habituation signal.
  Version drift: the running gate's vintage is inferred from the newest
  verdict line's field shape (`mode` since 0.1.3, `~`-cwd since 0.1.6) and
  compared against the installed manifest — hooks pin at session start, so
  a lagging gate is visible instead of guessed at. The report carries
  counts and generic labels only, never command text, reasons, or
  snippets, and paths are `~`-abbreviated.
- Changed: `transcript_path` joins `cwd` in being home-abbreviated
  (`$HOME` → `~`) in the verdict log — the last logged field that carried
  `/Users/<name>` or `/home/<name>`. The outcome correlator expands `~`
  before exact matching and keeps the basename fallback, so pre-0.2.0
  absolute lines and 0.2.0 `~` lines both route. `command` remains
  verbatim by design: eval replay needs the exact text the gate decided
  on. Completes the 0.1.6 goal of a username-free log (up to verbatim
  command text the model itself typed).

## 0.1.6 (2026-11-12)

- Changed: paths reflex itself authors — the verdict log's `cwd` field and
  the working directory in the decision-model prompt — abbreviate `$HOME`
  to `~`, consistent with how reflex names its own paths
  (`~/.local/share/reflex/…`). The username no longer appears in log lines
  shared for debugging or in provider payloads. Both spellings of home are
  matched (`$HOME` and its realpath) because `process.cwd()` returns the
  symlink-resolved path while `$HOME` may contain a symlink component
  (macOS: `/var` → `/private/var`). Verbatim fields are untouched:
  `command` replays and the correlator's `transcript_path` join need them
  byte-for-byte.

## 0.1.5 (2026-11-12)

- Added: verdict lines carry the hook-correlation ids Claude Code provides on
  every PreToolUse call (documented input fields) — `tool_use_id`,
  `session_id`, `transcript_path`. Purely additive: absent fields stay
  absent, and the ids let verdicts be joined to the exact transcript record
  of what happened next instead of guessed from command text (ambiguous with
  repeated commands).
- Added: `evals/reflex/correlate-outcomes.mjs` — a post-hoc sidecar that
  joins the verdict log against session transcripts on `tool_use_id` and
  appends one `kind:"outcome"` line per correlated verdict:
  `agreed` (ask/deny blocked, or allow ran), `overridden` (ask/deny ran, or
  allow was refused downstream), `no-match` (no transcript answer, ESC
  interrupt, or ambiguous duplicate id). Idempotent (rerun-safe), `--dry-run`
  supported, read-only over transcripts, and writes only to the verdict log
  itself (same 0600/0700 privacy as the gate). Deliberately outside the gate
  process: zero hot-path latency, no new failure mode in the hook. Its
  summary reports the override rate per decision and per pattern class — the
  ground truth for threshold tuning (if humans approve most asks, ask
  patterns are over-fitted and train habituation). Outcome labels start
  accumulating once 0.1.5 is running; pre-0.1.5 verdict lines have no ids
  and are skipped.
- Fixed: the eval matrix (`evals/reflex/run.mjs`) was silently red since
  0.1.3 — the harness sent no `permission_mode`, so the mode gate silently
  exited every case. It now sends `permission_mode: "auto"` like the real
  hook input; also fixed a stale 0.1.1-era failstate assertion (0.1.2 moved
  entries to `{count, since}`) and a case whose `echo` command was
  fast-path-allowed before ever reaching the provider chain it tests. Full
  matrix: 23 checks green.

## 0.1.4 (2026-11-12)

- Fixed: the verdict log and failstate files were world-readable (0644)
  while the log stores verbatim command text — anything typed, including
  inline credentials. Fresh files are now 0600 and directories 0700;
  existing files need a one-time `chmod 600` (done on the reference
  install).
- Fixed: a command carrying an inline credential literal (Authorization/
  Bearer headers, OpenAI-style `sk-` keys, GitHub tokens, AWS access key
  ids, Slack tokens, PEM private key blocks) went to the decision-model
  provider chain — egressing the secret to a third-party API before any
  verdict. Inline literals now fire the same step-0 secrets ask as
  secrets-file names, BEFORE the chain: a command carrying a literal
  credential reaches a human, never a provider. Raises the bar, not a
  guarantee — providers only ever receive commands these regexes miss.

## 0.1.3 (2026-11-12)

- Fixed: the gate was blind to the session's permission mode and ran on
  every Bash call. In manual modes a reflex `allow` bypassed the human
  prompt and a reflex `deny` took the decision from the human — both
  violations of "can only sharpen, never loosen". The gate now reads
  `permission_mode` from the hook input and silently exits unless it is
  `auto`, restoring the untouched default flow everywhere else.
- Fixed: the read-only fast path could auto-allow reads of secrets files
  (`cat .env`, `head ~/.aws/credentials`) ahead of the auto-mode
  classifier's own secrets review — read-only is not safe. A new local
  fast path asks a human whenever a command names secrets/key material
  (`.env`, `.pem`, `.key`, `.p12`, `.pfx`, `id_rsa`, `id_ed25519`,
  `id_ecdsa`, `credentials.json`, `.aws/credentials`, `.netrc`).
- Improved: fast-path hook reasons now name what fired — the matched
  pattern's label and the matched snippet (≤60 chars), e.g.
  `risky pattern — force push: "git push --force" (human decides)`
  instead of `risky pattern needs human eyes (local regex)`. Deny/ask/
  secrets regexes became labeled pattern lists; the verdict log gains a
  `pattern` field.

- Added: `REFLEX_ALL_MODES=1` extends gating to non-auto modes, ask/deny
  only — reflex never allows outside auto mode in any configuration, and
  `bypassPermissions` is always excluded (with no prompts beneath the
  gate, a deny there would make reflex the sole authority). Default
  scope is unchanged: auto mode only.
- Improved: verdict log carries the same 2,000-char command the gate
  decided on (the old 200-char prefix silently mislabeled eval-harness
  replays of long compound commands), plus `mode`, `ms` (end-to-end hook
  latency) and `callMs` (provider round-trip) on verdicts, and
  command/cwd on `provider-error` lines so an outage can be correlated
  with the calls it affected. All additive keys; the existing harness
  keeps working.

## 0.1.2 (2026-11-10)

- Changed: default provider cycle order is now `typesafe,liquid` — Jev
  answers first, Liquid is the failover.

- Fixed: a provider that hit `REFLEX_MAX_FAILURES` consecutive failures was
  disabled until the failstate file was deleted by hand — the documented
  "for the day" recovery was never implemented, so a dead provider stayed
  dead forever. Failstate entries now record `{count, since}` and expire
  after `REFLEX_RECOVERY_MS` (default 30 min); a past-cooldown retry either
  clears the entry or re-opens the breaker. Legacy bare-number entries
  (e.g. the stuck `{"liquid":3}`) load as expired, self-healing existing
  installs.
- Fixed: the liquid preset used model `d1:free`, which does not exist on
  the hosted Decisions API — every call 404'd. Preset is now `d1.1`
  (endpoint path unchanged and verified against docs.liquid.ai).
- Improved: read-only fast path now covers `cd`, `grep`, `sort` (without
  `-o`/`--output`), `find` (without `-delete/-exec*`/`-ok`/`-fls`/
  `-fprint*`), `sed -n` with pure line-print scripts, parse-only
  interpreters (`bash -n`, `node --check`), `echo`/`printf`/`true`/`sleep`,
  `command -v`, `git check-ignore`/`ls-files`/`cat-file`/`rev-list`, and
  read-only `gh pr|issue|repo view/list/checks/diff`. Plain `curl` GETs
  deliberately stay on the model chain: a literal secret in a URL must
  never be silently allowed.
- Fixed: fd duplication (`2>&1`) was treated as a file-write redirection,
  killing the fast path for most read-only pipelines; fd-dup redirects are
  now stripped like `/dev/null`. Bundled curl short flags (`curl -sI`)
  fast-path when no token anywhere carries a body/method/upload/output
  flag.
- Fixed (review): four write-mode escapes in the new fast-path patterns,
  found by behavioral probing and verified on disk — `sed -ni` (in-place
  edit) and unchecked `sed` tails (`-e`/`-f` after the script, `w`/`e`
  script commands), `sort -oFILE`/`--output=`, `find -fls`/`--delete`, and
  curl body/method/output flags positioned after the first flag bundle
  (`curl -sI -T f`, `-X POST`, `-o file`). Also closed: `git diff
  --output=FILE`, and the curl check is now token-based so flag position
  can't dodge it.
- Fixed (review): the `/dev/null` strip only matched `&>`-forms, so plain
  `>/dev/null` and `2>/dev/null` killed the fast path for every command
  carrying them (mid-command forms were already broken in 0.1.1; the
  trailing form regressed here). All redirect-to-/dev/null shapes now
  strip. Escaped pipes (`grep 'a\|b'`) no longer split compounds.
- Fixed (review): non-numeric `REFLEX_RECOVERY_MS`/`REFLEX_MAX_FAILURES`/
  `REFLEX_TIMEOUT_MS` values silently disabled the failure breaker (NaN
  comparisons are always false); invalid values now fall back to defaults.
- Measured by replaying real verdict logs through the gate: 9 of 29
  model-chain commands (31%) on the author's session; on a second
  machine's log 11 of 58 with the PR as pushed, 17 of 58 (29%) after the
  review fixes, with zero previously-allowed commands lost. Remaining
  fall-throughs are write-mode or execution-mode commands, correctly.

## 0.1.1 (2026-11-10)

- Fixed: the PreToolUse hook invoked `reflex-gate.mjs` directly without an
  executable bit (git mode 644), so every Bash call failed with
  `permission denied` (exit 126) and the gate never ran — reflex was inert
  in real sessions. The hook now invokes the script via `node` and quotes
  `${CLAUDE_PLUGIN_ROOT}` (same convention as the base/search-plus hook fix
  in #129), and the script carries the exec bit. Verified: allow / deny /
  ask fast paths all emit verdicts and append to the JSONL log.

## 0.1.0 (2026-11-10)

- Initial release: PreToolUse permission gate for auto mode — local regex
  fast paths (allow read-only, deny unambiguous destruction, ask
  risky-but-contextual), System One decision-model chain (TypeSafe Jev,
  Liquid d1, compatible endpoints) for everything else. Fails silent on
  any gate error (classifier hand-off); every verdict logged as JSONL.
