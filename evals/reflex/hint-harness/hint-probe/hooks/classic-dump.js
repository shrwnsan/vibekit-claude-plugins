// Local diagnostic: append the classic hook envelope's mode-related fields.
// Never ships. Records event name, source, permission_mode, whether a tool is
// named, and the key list — never hook payload text.
const fs = require('node:fs');
let raw = '';
try {
	process.stdin.on('data', (d) => {
		raw += d;
	});
	process.stdin.on('end', () => {
		try {
			const j = JSON.parse(raw);
			const out = process.env.HINT_PROBE_OUT2;
			if (!out) return;
			const rec = {
				t: Date.now(),
				ev: j.hook_event_name,
				source: j.source,
				permission_mode: j.permission_mode,
				sid: typeof j.session_id === 'string' ? j.session_id : null,
				tool: j.tool_name,
				keys: Object.keys(j).sort(),
			};
			fs.appendFileSync(out, JSON.stringify(rec) + '\n', { mode: 0o600 });
		} catch {
			/* ignore */
		}
	});
} catch {
	/* ignore */
}
