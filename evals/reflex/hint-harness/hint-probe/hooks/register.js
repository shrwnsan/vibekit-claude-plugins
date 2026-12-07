// hint-probe — a pass-through recorder for the footer's render rows.
//
// Records what the engine hands a ui.render hook for PromptHint (and
// SessionMode): every render's raw props, with a wall-clock timestamp,
// appended to the file named by HINT_PROBE_OUT. Everything passes through
// untouched — so the screen shows what the engine, and any plugin loaded
// BEFORE this one, draw on their own.
//
// Static-analysis shape for the mods loader: `$` only reaches top-level
// `function` declarations, every API call spelled $.ns.method in full.
let rows = [];
let dirty = false;
let writing = false;

async function flush($) {
	if (writing) return;
	writing = true;
	try {
		while (dirty) {
			dirty = false;
			const snapshot = rows;
			rows = [];
			const text = snapshot.map((r) => JSON.stringify(r)).join("\n") + (snapshot.length ? "\n" : "");
			const out = await $.env.get("HINT_PROBE_OUT");
			if (!out) return;
			let prev = "";
			try {
				prev = await $.fs.read(out);
			} catch {
				/* first write */
			}
			await $.fs.write(out, prev + text);
		}
	} catch {
		/* diagnostic only: never break the row */
	} finally {
		writing = false;
	}
}

async function note($, kind, data) {
	rows.push({ t: Date.now(), kind, data });
	dirty = true;
	await flush($);
}

export function register(on) {
	on("session.start", async ($, e, next) => {
		let sid = null;
		try {
			sid = String(await $.session.id());
		} catch {
			sid = "ERR";
		}
		await note($, "session.start", { source: e?.source, sid });
		return next(e);
	});

	// Turn boundaries: where a mode stamp lands relative to what is drawn.
	on("turn.start", async ($, e, next) => {
		await note($, "turn.start", {});
		return next(e);
	});
	on("turn.complete", async ($, e, next) => {
		const result = await next(e);
		await note($, "turn.complete", {});
		return result;
	});

	on("ui.render", { component: "PromptHint" }, async ($, e, next) => {
		const tree = await next(e);
		await note($, "PromptHint", {
			surface: e.surface,
			requestId: e.requestId,
			isDraft: e.props?.isDraft,
			isWorking: e.props?.isWorking,
			hint: e.props?.hint,
			tail: e.props?.tail,
		});
		return tree;
	});

	on("ui.render", { component: "SessionMode" }, async ($, e, next) => {
		const tree = await next(e);
		await note($, "SessionMode", { modes: e.props?.modes });
		return tree;
	});
}
