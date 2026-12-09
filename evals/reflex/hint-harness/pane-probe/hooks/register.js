// Probe mod: when the health command runs and when its pane renders.
// Records event names and times only. Passes everything through — a failed
// record must never keep the command or the pane from the plugin beneath.
// Load this plugin BEFORE the one under test: a hook that answers an event
// without next() hides it from every plugin beneath it.
export const register = (on) => {
	on('session.start', async ($, e, next) => {
		await note($, 'session.start', { source: e?.source ?? null });
		return next(e);
	});
	on('command.run', { command: 'reflex:health' }, async ($, e, next) => {
		await note($, 'command.run', { command: e?.command ?? null, args: JSON.stringify(e?.args ?? null) });
		return next(e);
	}).catch(($, e, next) => next(e));
	on('ui.render', { component: 'Pane' }, async ($, e, next) => {
		const t = Date.now();
		const result = await next(e);
		if (e?.requestId === 'reflex-health') await note($, 'pane.render', { ms: Date.now() - t });
		return result;
	});
};

async function note($, ev, data) {
	try {
		const out = await $.env.get('PANE_PROBE_OUT');
		let prev = '';
		try { prev = await $.fs.read(out); } catch { /* first record */ }
		await $.fs.write(out, prev + JSON.stringify({ t: Date.now(), ev, ...data }) + '\n');
	} catch { /* a record that did not land is not worth a hook */ }
}
