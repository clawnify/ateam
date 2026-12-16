// Where a new task starts. A box is the default and the only thing remembered:
// picking Local is for that one task, so the next one is back on the box last
// picked. "Local" is `alias: null`, as in the composer's environment list.

export const RUN_ON_KEY = "ateam.runOn";

type Place = {
	alias: string | null;
	disabled: boolean;
	/** In ~/.ssh/config but never connected: almost certainly has no engine yet. */
	needsSetup?: boolean;
	/** Why the app's own last connect to it failed. */
	error?: string;
};

/** The box a new task starts on: the one last picked while it is usable, else
 *  the first box that can take a task, else Local. `saved` is the stored pick;
 *  a value from before Local stopped being remembered ("__local__") names no
 *  box, so it falls through to the first one.
 *
 *  A box never connected to (every ~/.ssh/config host is listed) or whose last
 *  connect failed is not offered as the default: it is still one pick away, but
 *  a new task should not land on a machine that can't start it. Only when
 *  nothing else can run the project is such a box chosen. */
export function defaultRunOn(environments: Place[], saved: string | null): string | null {
	const boxes = environments.filter((e) => e.alias !== null && !e.disabled);
	const remembered = boxes.find((e) => e.alias === saved);
	if (remembered) return remembered.alias;
	const ready = boxes.find((e) => !e.needsSetup && !e.error);
	if (ready) return ready.alias;
	const local = environments.find((e) => e.alias === null && !e.disabled);
	return (local ?? boxes[0])?.alias ?? null;
}

/** Remember a pick, if it is a box. Local is never stored, and does not clear
 *  the box before it. */
export function rememberRunOn(alias: string | null): void {
	if (alias !== null) localStorage.setItem(RUN_ON_KEY, alias);
}
