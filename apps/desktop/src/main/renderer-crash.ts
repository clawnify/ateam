// What a window does when the process drawing its page dies.
//
// The window itself survives a renderer crash, so it is left showing only its
// background colour: a blank dark window with nothing to click, until someone
// knows to press Cmd+R. Electron does not bring the page back on its own. So
// reload it, and write down why it died: a packaged app's stdout and stderr go
// to /dev/null, and macOS stops saving crash reports once its daily limit is
// hit, so without this line nothing records the crash at all.
//
// A page that dies while loading would reload forever, so after MAX_RELOADS in
// WINDOW_MS the window is left alone; View > Reload still tries again.
// Kept free of Electron so the policy is testable; index.ts wires each window in.

/** Electron's RenderProcessGoneDetails, as far as this needs it. */
export interface RendererGone {
	reason: string;
	exitCode: number;
}

export interface RendererCrashDeps {
	reload: () => void;
	/** One line about the crash, for the crash log. */
	record: (line: string) => void;
	now?: () => number;
}

export const MAX_RELOADS = 3;
export const WINDOW_MS = 60_000;

export function createRendererCrashHandler(d: RendererCrashDeps): (gone: RendererGone) => void {
	const now = d.now ?? Date.now;
	let reloads: number[] = [];
	return (gone) => {
		const at = now();
		const what = `${new Date(at).toISOString()} renderer gone: ${gone.reason} (exit code ${gone.exitCode})`;
		// A clean exit is a shutdown, not a crash: nothing to bring back.
		if (gone.reason === "clean-exit") return d.record(`${what}, not reloading`);
		reloads = reloads.filter((t) => at - t < WINDOW_MS);
		if (reloads.length >= MAX_RELOADS) {
			return d.record(
				`${what}, not reloading: ${reloads.length} reloads in the last ${WINDOW_MS / 1000} s`,
			);
		}
		reloads.push(at);
		d.record(`${what}, reloading`);
		d.reload();
	};
}
