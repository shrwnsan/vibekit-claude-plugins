// Loader hooks for reflex-mod-glue.test.mjs — two reroutes, nothing else:
//   • the hooks module's bare `claude-code` import → the test stub;
//   • hooks/register-health.js itself → read as an ES module (the repo has no
//     package.json, so plain Node would take a `.js` file for CommonJS).
// Registered by the test with `module.register` before it imports the module.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB = new URL("./mod-claude-code-stub.mjs", import.meta.url).href;
// The test imports the module once per test with a `?instance=N` query, so
// each test gets its own module state (tracker, poll gates, timers).
const GLUE = /\/plugins\/reflex\/hooks\/register-health\.js(\?.*)?$/;

export async function resolve(specifier, context, next) {
	if (specifier === "claude-code") return { url: STUB, shortCircuit: true };
	return next(specifier, context);
}

export async function load(url, context, next) {
	if (GLUE.test(url)) {
		return { format: "module", source: readFileSync(fileURLToPath(url), "utf8"), shortCircuit: true };
	}
	return next(url, context);
}
