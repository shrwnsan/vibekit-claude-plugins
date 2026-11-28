#!/usr/bin/env node
/**
 * mod-imports test — the glue must import every logic export it calls.
 *
 *   node --test plugins/reflex/scripts/tests/reflex-mod-imports.test.mjs
 *
 * Guards the exact failure that shipped twice (0.4.3 blank pane, 0.4.4
 * undefined pickClassLayout): hooks/register-health.js calls a function
 * exported from reflex-mod-logic.mjs without importing it — a runtime
 * ReferenceError that only surfaces when the pane renders, invisible to
 * `node --check`, `claude plugin validate`, and the logic unit tests (which
 * exercise logic.mjs directly, not the glue). This test parses the source:
 * every logic export used as a call in register-health.js must appear in an
 * import binding from reflex-mod-logic.mjs, and every imported binding must
 * actually be exported (catches renamed/removed exports too).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as logic from "../reflex-mod-logic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const gluePath = join(HERE, "..", "..", "hooks", "register-health.js");
const glue = readFileSync(gluePath, "utf8");

const logicPath = join(HERE, "..", "reflex-mod-logic.mjs");
const logicExports = Object.keys(logic);

// The import bindings from reflex-mod-logic.mjs: two import statements exist
// (the poll parses tune/check output separately), so collect across all of them.
const importBindings = new Set();
for (const m of glue.matchAll(/import\s*\{([^}]+)\}\s*from\s*'\.\.\/scripts\/reflex-mod-logic\.mjs'/g)) {
	for (const name of m[1].split(",").map((s) => s.trim()).filter(Boolean)) {
		importBindings.add(name);
	}
}

test("every logic export called in register-health.js is imported from it", () => {
	const missing = [];
	for (const name of logicExports) {
		// Called in the glue? A bare identifier followed by "(" — matching the
		// same shape the runtime would resolve as a ReferenceError.
		const callPattern = new RegExp(`(?<![\\w.$])${name}\\s*\\(`);
		if (callPattern.test(glue) && !importBindings.has(name)) {
			missing.push(name);
		}
	}
	assert.deepEqual(missing, [], `called but not imported — ReferenceError at render time: ${missing.join(", ")}`);
});

test("every imported binding is actually exported by reflex-mod-logic.mjs", () => {
	const stale = [...importBindings].filter((name) => !logicExports.includes(name));
	assert.deepEqual(stale, [], `imported from reflex-mod-logic.mjs but not exported (renamed or removed?): ${stale.join(", ")}`);
});

// -- glyph-map + summary static checks (0.4.8) ---------------------------------
// The 0.4.7 bug class: a comment documenting the GLYPH map shipped without
// the map itself — every GLYPH.<key> use then threw at render time, and the
// fail-safe turned the pane blank exactly in candidate/trip states. Static
// checks: the map must be defined, every used key must exist, and the pane
// summary must pass the real trips (a ✓ beside active trips = false
// all-clear).

test("GLYPH map is defined at module scope and every used key exists", () => {
	const defMatch = glue.match(/const GLYPH = \{([^}]+)\}/);
	assert.ok(defMatch, "const GLYPH = {...} must be defined in register-health.js");
	const keys = [...defMatch[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
	const uses = [...glue.matchAll(/GLYPH\.(\w+)/g)].map((m) => m[1]);
	const unknown = [...new Set(uses)].filter((k) => !keys.includes(k));
	assert.deepEqual(unknown, [], `GLYPH.<key> used but not defined: ${unknown.join(", ")}`);
});

test("pane summary passes the real trips to computeBandLine (no false all-clear)", () => {
	assert.match(glue, /computeBandLine\(\{ stats: snap\.stats, trips: snap\.trips \}\)/);
	assert.doesNotMatch(glue, /trips: \[\] \}\)/);
});
