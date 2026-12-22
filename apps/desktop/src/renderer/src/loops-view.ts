// The sidebar LOOPS list's order and filters, set from the view menu on the
// LOOPS header (components/LoopsViewMenu.tsx). Its own stored keys, apart from
// the TASKS view: a loop's task sits in Review between runs, so the two lists
// are filtered by different things.
//
// Ordering applies everywhere loops are listed (sidebar, rail, Loops tab,
// Mission Control's Loops mode). Filters apply to the sidebar and rail only,
// like the TASKS filters: the Loops tab always lists every loop.
//
// Pure + unit-tested (see loops-view.test.ts).
import type { Alias, KanbanColumn, LoopDTO, TaskDTO } from "@ateam/protocol";

export type LoopSortMode = "updated" | "status";

export interface LoopsView {
	/** Unticked statuses, by the loop's task column. A loop that has not run yet
	 *  has no task and counts as Backlog (todo). Stored as what is hidden, so a
	 *  value that appears later shows. */
	hiddenStatus: KanbanColumn[];
	hiddenMachines: Alias[];
	/** Loops that are switched off leave the list. */
	hidePaused: boolean;
}

export const DEFAULT_LOOPS_VIEW: LoopsView = {
	hiddenStatus: [],
	hiddenMachines: [],
	hidePaused: false,
};

/** Status order for loops: a blocked loop first, then one running now. Review is
 *  where a loop's task rests between runs, so it sits below those (the shared
 *  TASKS rank puts Review first, which would bury a loop that needs you). */
const LOOP_STATUS_RANK: Record<KanbanColumn, number> = {
	needs_attention: 0,
	running: 1,
	review: 2,
	todo: 3,
	merged: 4,
};

export const DEFAULT_LOOP_SORT: LoopSortMode = "updated";

export function parseLoopSort(raw: string | null): LoopSortMode {
	return raw === "status" || raw === "updated" ? raw : DEFAULT_LOOP_SORT;
}

/** The stored view, or the default for anything missing or malformed (it comes
 *  from localStorage, which another build may have written). */
export function parseLoopsView(raw: string | null): LoopsView {
	let v: unknown = null;
	try {
		v = raw ? JSON.parse(raw) : null;
	} catch {
		v = null;
	}
	if (!v || typeof v !== "object") return DEFAULT_LOOPS_VIEW;
	const o = v as Record<string, unknown>;
	const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
	return {
		hiddenStatus: list(o.hiddenStatus).filter(
			(s): s is KanbanColumn => typeof s === "string" && s in LOOP_STATUS_RANK,
		),
		hiddenMachines: list(o.hiddenMachines).filter(
			(m): m is Alias => m === null || typeof m === "string",
		),
		hidePaused: o.hidePaused === true,
	};
}

type LoopTask = Pick<TaskDTO, "column" | "lastEventAt"> | null | undefined;

/** The loop's status for the filters and the Status order: its task's column. */
export function loopColumn(task: LoopTask): KanbanColumn {
	return task?.column ?? "todo";
}

/**
 * When the loop last did something: its last run or its task's last activity,
 * whichever is later. A run that fails records `lastRunAt` without touching the
 * task, and a task moves on its own when the agent asks a question, so neither
 * alone says "latest". A loop moved to another environment is a new row with no
 * run and no task there, so it counts from its last update before the move. 0
 * when it has never run.
 */
export function loopUpdatedAt(
	loop: Pick<LoopDTO, "lastRunAt" | "movedUpdatedAt">,
	task: LoopTask,
): number {
	return Math.max(loop.lastRunAt ?? 0, loop.movedUpdatedAt ?? 0, task?.lastEventAt ?? 0);
}

/** The loops in the chosen order, the switched-off ones after all the active
 *  ones. Ties keep the incoming order. */
export function sortLoops<L extends Pick<LoopDTO, "enabled" | "lastRunAt" | "movedUpdatedAt">>(
	loops: L[],
	taskOf: (l: L) => LoopTask,
	mode: LoopSortMode,
): L[] {
	const at = (l: L) => loopUpdatedAt(l, taskOf(l));
	const rank = (l: L) => LOOP_STATUS_RANK[loopColumn(taskOf(l))];
	return [...loops].sort(
		(a, b) =>
			Number(b.enabled) - Number(a.enabled) ||
			(mode === "status" ? rank(a) - rank(b) : 0) ||
			at(b) - at(a),
	);
}

/** Whether a loop passes the view's filters. */
export function passesLoopFilters(
	loop: Pick<LoopDTO, "enabled">,
	task: LoopTask,
	view: LoopsView,
	machine: Alias,
): boolean {
	return (
		!(view.hidePaused && !loop.enabled) &&
		!view.hiddenStatus.includes(loopColumn(task)) &&
		!view.hiddenMachines.includes(machine)
	);
}

/** Whether any filter is set, which lights the menu's icon. A hidden box this
 *  scope isn't on doesn't count: it can't hide anything here. */
export function loopFiltersSet(view: LoopsView, machines: Alias[]): boolean {
	return (
		view.hidePaused ||
		view.hiddenStatus.length > 0 ||
		machines.some((m) => view.hiddenMachines.includes(m))
	);
}
