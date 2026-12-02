---
description: Reflex gate health — alias of /reflex-health; a quick report when the pane can't open
---

Quick reflex gate health check. The interactive pane (stats, tune
candidates, two-press disable buttons) is `/reflex-health`; this command is
its namespaced alias — when the health widget's hook can intercept the run,
it opens that pane directly and nothing below runs.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-status.mjs" --check; echo "---"; node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-tune.mjs"
```

Present the output in this order:

1. Any `TRIP:` lines verbatim, as actionable. No TRIP lines means the gate
   is healthy — say so plainly. `INFO:` lines are deliberate accounting
   states — note them once, don't warn about them.
2. The tune report: total asks, deny-overridden count, the per-class table,
   and any candidates. Candidates are proposals only — nothing applies
   without the user; disabling lives in the `/reflex-health` pane (two
   presses) or `/reflex:tune`.

The output is paste-safe by construction: counts, generic pattern labels,
providers, timings, and `~`-abbreviated paths only — never command text,
reasons, or snippets. Keep your summary that way: do not open the verdict
log yourself to add examples, and do not quote `command` or `reason` fields
from it.
