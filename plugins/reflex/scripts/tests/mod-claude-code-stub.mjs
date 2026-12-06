// Test double for the engine's `claude-code` module: only what the hooks
// module imports (atom, read, update), backed by the fake `$` the test hands
// to each hook:
//   $.__test.atoms    Map  atom → current value
//   $.__test.readers  Set  atoms read() was called on (a render hook is
//                      "subscribed" to what it reads)
//   $.__test.writes   array of state keys update() wrote
export function atom(ref, initial) {
	return { ref, initial };
}

export async function read($, source) {
	$.__test.readers.add(source);
	return $.__test.atoms.has(source) ? $.__test.atoms.get(source) : source.initial;
}

export async function update($, source, fn) {
	const prev = $.__test.atoms.has(source) ? $.__test.atoms.get(source) : source.initial;
	const value = fn(prev);
	$.__test.atoms.set(source, value);
	$.__test.writes.push(source.ref.key);
	return value;
}
