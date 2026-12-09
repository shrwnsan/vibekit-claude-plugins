#!/usr/bin/env node
// What one pane.sh run recorded: keys, classic hook envelopes (their mode
// fields only), the probe's events, this session's ledger entry, and the
// engine's own verdict on the plugin under test (its debug log). Never a
// hook's payload text.
//
//   node pane-report.mjs <events.jsonl> <state dir>
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [eventsPath, stateDir] = process.argv.slice(2);
if (!eventsPath || !stateDir) {
	console.error("usage: pane-report.mjs <events.jsonl> <state dir>");
	process.exit(2);
}
const rows = readFileSync(eventsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const t0 = rows[0].t;
const at = (t) => `+${(t - t0).toFixed(2)}s`; // event times: seconds
const atMs = (t) => `+${(t / 1000 - t0).toFixed(2)}s`; // probe records: milliseconds
const readLines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

const classic = readLines(join(stateDir, "classic.jsonl"));
const sid = classic.find((r) => r.ev === "SessionStart")?.sid ?? null;
console.log("--- keys ---");
for (const r of rows.filter((r) => r.ev === "key")) console.log(`  ${at(r.t)} ${JSON.stringify(r.key.length > 12 ? r.key.slice(0, 12) + "…" : r.key)}`);
console.log("--- classic envelopes (ev, permission_mode, source) ---");
for (const r of classic) console.log(`  ${atMs(r.t)} ${r.ev} mode=${r.permission_mode} source=${r.source ?? "-"}${r.sid === sid ? "" : " (other session)"}`);
console.log("--- mod probe (loaded above the plugin under test) ---");
for (const r of readLines(join(stateDir, "mod.jsonl"))) console.log(`  ${atMs(r.t)} ${r.ev}${r.ms !== undefined ? ` (${r.ms} ms)` : ""}${r.args !== undefined ? ` args=${r.args}` : ""}`);

const ledger = join(stateDir, "session-modes");
const names = existsSync(ledger) ? readdirSync(ledger).filter((n) => n.endsWith(".json")) : [];
const mine = sid && names.includes(sid + ".json") ? JSON.parse(readFileSync(join(ledger, sid + ".json"), "utf8")) : null;
const ledgerLine = mine ? `${JSON.stringify(mine)} written ${atMs(statSync(join(ledger, sid + ".json")).mtimeMs)}` : "none";
console.log(`--- ledger: entry for this session: ${ledgerLine} ---`);

const debugLog = join(stateDir, "debug.log");
if (existsSync(debugLog)) {
	const skipped = readFileSync(debugLog, "utf8").split("\n").filter((l) => /hook skipped|refused|does not load|failed to load/.test(l) && /hooks module/.test(l)).length;
	const paneRenders = readFileSync(debugLog, "utf8").split("\n").filter((l) => l.includes("key=reflex-health")).length;
	console.log(`--- engine: ${skipped} skipped or refused line(s) for a hooks module; pane renders: ${paneRenders} (debug log: ${debugLog}) ---`);
}
