// Where a new task starts. A box is the default and the only thing remembered:
// picking Local is for that one task, so the next one is back on the box last
// picked. "Local" is `alias: null`, as in the composer's environment list.

export const RUN_ON_KEY = "ateam.runOn";

type Place = { alias: string | null; disabled: boolean };

/** The box a new task starts on: the one last picked while it is usable, else
 *  the first usable box, else Local. `saved` is the stored pick; a value from
 *  before Local stopped being remembered ("__local__") names no box, so it
 *  falls through to the first one. */
export function defaultRunOn(environments: Place[], saved: string | null): string | null {
	const boxes = environments.filter((e) => e.alias !== null && !e.disabled);
	const remembered = boxes.find((e) => e.alias === saved);
	if (remembered) return remembered.alias;
	return (boxes[0] ?? environments.find((e) => !e.disabled))?.alias ?? null;
}

/** Remember a pick, if it is a box. Local is never stored, and does not clear
 *  the box before it. */
export function rememberRunOn(alias: string | null): void {
	if (alias !== null) localStorage.setItem(RUN_ON_KEY, alias);
}
