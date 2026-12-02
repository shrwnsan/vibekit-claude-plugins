# retro-001: tempo↔reflex pipeline soak (2026-11-25 → 2026-12-02)

One-week soak retro of the tempo→reflex evidence pipeline, read-only over
`~/.local/share/tempo/verdicts.jsonl`, `~/.local/share/reflex/verdicts.jsonl`,
and `~/.claude/security/log.txt`. Sanitization: timestamps, tildified cwds,
counts, and durations only — no command text, evidence content, or reason
snippets from either log made it into this document. Aggregations were run
from a throwaway script; the logs were never modified.

Back: [docs README](README.md) · Related: research-001 (ask-economy
findings), tasks-008 (tempo promotion detector), PR #205 (reflex 0.5.0).

## 1. TEMPO side (`~/.local/share/tempo/verdicts.jsonl`, 5 lines all-time)

| metric | soak window (≥11-25) | all-time |
|---|---|---|
| promote checks | **1** | 5 |
| status: escalate / hold / error | 1 / 0 / 0 | 3 / 2 / 0 |
| evidence contains `reflex-gate` | 1 of 1 | 2 of 5 |
| command-fragment leakage (`rm -rf`, `: "` patterns) | **0** | **0** |
| ms p50 / p95 | 300 (n=1 — percentile meaningless) | 282 / 300 (n=5) |

The single window line (2026-11-25T09:21:48.573Z, escalate, p=0.61) is the
same check research-001 records as the first field validation (p=0.61, thin
by design). The log has been **frozen since that moment** — mtime
2026-11-25 09:21, nothing since.

**Volume is the finding, not a failure**: one week of solo traffic produced
one promote check. The escalate/hold split (3/2 all-time) and the model's
p spread (0.04–0.83, five observations) are consistent with a router doing
real work, but none of this is statistically meaningful yet.

## 2. REFLEX side (`~/.local/share/reflex/verdicts.jsonl`, window ≥ 2026-11-25)

| metric | window | all-time | baseline / note |
|---|---|---|---|
| allow | 1322 | 4020 | — |
| ask | 237 | 628 | window ask rate 15.1% (237/1569) |
| deny | **10** | 36 | pre-0.2.1 baseline was 16 all-time; +20 since |
| provider errors | **0** | 3 (all pre-window) | — |
| log file mode | 0600 | 0600 | privacy invariant held |
| log size | **4,296,138 B — crossed the 4 MiB mods `$.fs.read` cap on Dec 2** | — | readers are plain-node so nothing breaks; the rotation fix is sitting in open PR #205 |
| outcome-label lines | **0** | 2291 | correlator not run in window → override rate unmeasurable this week |

**Repeat-score variance** (the #169.1 noise-floor question, now at default
deny 0.85): 3,275 model-scored commands tracked, 50 repeat groups (≥2
observations of an identical command). Max riskP spread **0.11**; **zero
groups straddle the 0.85 deny or 0.55 ask thresholds** — no identical
command ever flipped its score across a decision boundary. The soak window
itself contributed only 2 repeat groups (spreads 0.04) — thin, but the
all-time view supports the same conclusion.

## 3. Cross-plugin chain (deny → merge → escalate)

| occurrence | chain |
|---|---|
| 1 | reflex deny 2026-11-25T09:21:42.303Z (`~/code/vibekit-claude-plugins`) → tempo promote check at 2026-11-25T09:21:48.573Z with `reflex-gate` evidence merged, status escalate (**+6.3 s**) |

Exactly one full chain, and it happened inside the soak window: a refused
command's context reached the tempo promote check six seconds later and the
check escalated on it. The other reflex-evidence tempo line
(2026-11-21T19:31:33.603Z, `.worktrees/tempo-reflex-evidence`) predates
go-live and was the dev-session validation. The merge machinery works
end-to-end; the sample is n=1.

## 4. Reviewer health (`~/.claude/security/log.txt`)

| metric | value |
|---|---|
| file coverage | **starts 2026-11-30T11:44:01Z** — pre-Nov-30 history absent, so the ~69 historical baseline is unverifiable from this file |
| "reply could not be read" | **28** (25 on Nov 30, 3 on Dec 1, 0 on Dec 2) |
| retry burst | 17 failures in ~38 min (2026-11-30 20:04 → 20:42 by consecutive timestamps) |
| hit this repo's work | ≥2 of the Nov-30 failures were PR #205's own commit and push reviews (first-person observed) |

The pinned-model fix did **not** fully stop the unreadable-reply failures —
and the one failure whose log line names its model reports a non-pinned
model, suggesting the commit/push review path may not inherit the pin at
all. Zero failures on Dec 2 (two quiet days at window's end), but the burst
shape looks like a harness-side retry storm, not a model issue. This is a
reviewer-harness finding, not a reflex or tempo one.

## Honest misses

- Tempo verdict volume ≈ 0/week solo (1 check). The soak window cannot
  validate escalation quality; research-001's "thin by design" stands.
- Override-rate measurement went dark: the correlator has not been run
  since go-live (0 outcome lines in window). The ask layer's 98.6% figure
  is pre-soak; it may be drifting unmeasured.
- Repeat-score evidence in-window is 2 groups; the noise-floor conclusion
  leans on all-time data.
- The security-log coverage gap makes before/after comparison of the
  pinned-model fix impossible from disk alone.

## Anomalies (timestamps only, sanitized)

- 2026-11-30 20:04–20:42 — seventeen consecutive unreadable-reply failures,
  evenly spaced (~2–6 min): consistent with an automatic retry loop, not
  independent events.
- Deny clusters suggest post-denial retry loops in single sessions:
  2026-11-20T15:14→15:28 (6 denies, one cwd, ~14 min) and
  2026-11-24T10:13→10:48 (8 denies, one cwd, ~34 min). The gate held every
  time; the sessions kept proposing. Candidate interaction study for
  tempo's promote evidence, not a defect.
- 2026-12-02 10:37 — reflex log size first observed above the 4 MiB mods
  read cap (rotation fix unmerged at that date).

## Verdict: KEEP, with two tunes and nothing to kill

- **KEEP** the pipeline. Hard edges held as far as labels reach (zero
  deny-overrides in all-time outcome labels; the soak window itself is
  unlabeled — see misses above), privacy invariant held (zero leakage
  patterns in 5 tempo evidence fields + 4,684 verdict lines), perms held,
  the cross-plugin chain demonstrably works, and the score noise floor
  (max spread 0.11) sits far below the threshold gaps at the new defaults.
- **TUNE 1 — tempo volume**: one promote check/week means the evidence
  merge is nearly unexercised in solo flow. Either accept thinness
  (research-001's position) or widen the promote-check trigger; decide
  with tasks-008's promotion detector rather than by feel.
- **TUNE 2 — reviewer harness**: the unreadable-reply failures (28 in the
  file's window, retry-storm shaped) predate and bypass reflex; investigate
  the security-guidance review path's reply handling and whether the model
  pin covers the commit/push review lane. Re-run the correlator to restore
  override-rate visibility.

## Follow-ups (findings first — no plugin code changed in this retro)

1. Merge PR #205 (rotation + trip-memory fix) before the log grows further
   past the 4 MiB mods cap; the window metrics here re-baseline cleanly
   after rotation since the trip scan now spans the kept generation.
2. Re-run `evals/reflex/correlate-outcomes.mjs` over the soak window to
   restore override-rate visibility (and stamp resultTs latencies).
3. Tempo trigger-width decision (tasks-008) — needs a volume threshold
   definition before the next soak can say anything about escalate quality.
4. Reviewer-harness reply-failure investigation (separate from reflex; the
   burst timestamps above are the evidence pack).
