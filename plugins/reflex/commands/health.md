---
description: Reflex gate health — opens the health pane (stats, tune candidates, two-press disable); a quick report when the pane can't open
---

Quick reflex gate health check. The interactive pane (stats, tune
candidates, two-press disable buttons) opens when the health widget's hook
intercepts this command — then nothing below runs. The rest is the report
for a surface that can't place the pane:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-status.mjs" --check; echo "---"; node "${CLAUDE_PLUGIN_ROOT}/scripts/reflex-tune.mjs"
```

Present the output in this order:

1. Any `TRIP:` lines verbatim, as actionable. No TRIP lines means the gate
   is healthy — say so plainly. `INFO:` lines are deliberate accounting
   states — note them once, don't warn about them.
2. The tune report: total asks, deny-overridden count, the per-class table,
   and any candidates. Candidates are proposals only — nothing applies
   without the user; disabling lives in the `/reflex:health` pane (two
   presses) or `/reflex:tune`.

The output is paste-safe by construction: counts, generic pattern labels,
providers, timings, and `~`-abbreviated paths only — never command text,
reasons, or snippets. Keep your summary that way: do not open the verdict
log yourself to add examples, and do not quote `command` or `reason` fields
from it.
