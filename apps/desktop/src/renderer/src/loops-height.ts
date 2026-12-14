// User-resizable max height for the sidebar's LOOPS accordion. Saved in
// localStorage as a pixel count; null means auto (the default 50/50 split
// with Tasks). CSS enforces the same floor and Tasks headroom on window
// resizes (see .side-section.loops-capped in index.css).

export const LOOPS_MAX_HEIGHT_KEY = "ateam.loopsMaxHeight";

/** Header (~38px) plus one loop row (~28px), so Loops never squishes into a sliver. */
export const MIN_LOOPS_MAX_H = 68;

/** Floor kept for Tasks (header + ~2 rows) while Tasks is expanded. */
export const MIN_TASKS_H = 96;

/** Upper bound for the Loops cap inside a `.side-sections` box of `containerHeight` px. */
export function maxLoopsMaxHeight(containerHeight: number): number {
	if (!Number.isFinite(containerHeight) || containerHeight <= 0) return MIN_LOOPS_MAX_H;
	return Math.max(MIN_LOOPS_MAX_H, Math.floor(containerHeight) - MIN_TASKS_H);
}

/** Clamp a dragged Loops max height into [MIN_LOOPS_MAX_H, containerHeight - MIN_TASKS_H]. */
export function clampLoopsMaxHeight(proposed: number, containerHeight: number): number {
	const rounded = Math.round(proposed);
	if (!Number.isFinite(rounded)) return MIN_LOOPS_MAX_H;
	return Math.min(maxLoopsMaxHeight(containerHeight), Math.max(MIN_LOOPS_MAX_H, rounded));
}

/** Parse a stored pixel count; rejects missing, non-numeric, or below-floor values. */
export function parseLoopsMaxHeight(raw: string | null): number | null {
	if (raw === null || raw.trim() === "") return null;
	const n = Number(raw);
	return Number.isFinite(n) && n >= MIN_LOOPS_MAX_H ? Math.round(n) : null;
}

export function readLoopsMaxHeight(): number | null {
	try {
		return parseLoopsMaxHeight(localStorage.getItem(LOOPS_MAX_HEIGHT_KEY));
	} catch {
		return null;
	}
}

export function saveLoopsMaxHeight(height: number | null): void {
	try {
		if (height === null) localStorage.removeItem(LOOPS_MAX_HEIGHT_KEY);
		else localStorage.setItem(LOOPS_MAX_HEIGHT_KEY, String(Math.round(height)));
	} catch {
		// Without storage the cap still applies for this session.
	}
}
