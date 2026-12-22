import { describe, expect, test } from "bun:test";
import {
	DEFAULT_LOOPS_VIEW,
	loopFiltersSet,
	loopUpdatedAt,
	parseLoopsView,
	passesLoopFilters,
	sortLoops,
} from "./loops-view";

type L = { id: string; enabled: boolean; lastRunAt: number | null; movedUpdatedAt?: number | null };
type T = {
	column: "todo" | "running" | "needs_attention" | "review" | "merged";
	lastEventAt: number | null;
};

const loop = (id: string, lastRunAt: number | null, enabled = true): L => ({
	id,
	enabled,
	lastRunAt,
});

describe("loopUpdatedAt", () => {
	test("is the later of the last run and the task's last activity", () => {
		expect(loopUpdatedAt({ lastRunAt: 100 }, { column: "review", lastEventAt: 300 })).toBe(300);
		// A failed run stamps lastRunAt but leaves the task alone.
		expect(loopUpdatedAt({ lastRunAt: 500 }, { column: "review", lastEventAt: 300 })).toBe(500);
	});
	test("a moved loop keeps its time from before the move until it runs again", () => {
		expect(loopUpdatedAt({ lastRunAt: null, movedUpdatedAt: 300 }, null)).toBe(300);
		expect(loopUpdatedAt({ lastRunAt: 500, movedUpdatedAt: 300 }, null)).toBe(500);
	});
	test("a loop that never ran is 0", () => {
		expect(loopUpdatedAt({ lastRunAt: null }, null)).toBe(0);
	});
});

describe("sortLoops", () => {
	const tasks: Record<string, T> = {
		a: { column: "review", lastEventAt: 100 },
		b: { column: "needs_attention", lastEventAt: 50 },
		c: { column: "review", lastEventAt: 900 },
	};
	const loops = [loop("a", 100), loop("b", 50), loop("c", 900), loop("never", null)];
	const taskOf = (l: L) => tasks[l.id] ?? null;

	test("updated: latest first, never-run last", () => {
		expect(sortLoops(loops, taskOf, "updated").map((l) => l.id)).toEqual(["c", "a", "b", "never"]);
	});
	test("a loop moved to another environment keeps its place", () => {
		const moved = { ...loop("moved", null), movedUpdatedAt: 500 };
		expect(sortLoops([...loops, moved], taskOf, "updated").map((l) => l.id)).toEqual([
			"c",
			"moved",
			"a",
			"b",
			"never",
		]);
	});
	test("paused loops come after every active one, each group in the chosen order", () => {
		const mixed = [
			loop("off-old", 10, false),
			loop("never", null),
			loop("off-fresh", 999, false),
			loop("on", 20),
		];
		expect(sortLoops(mixed, () => null, "updated").map((l) => l.id)).toEqual([
			"on",
			"never",
			"off-fresh",
			"off-old",
		]);
		// By status too: a paused loop that needs you is still below the active ones.
		const byStatus = [loop("b", 50, false), loop("a", 100)];
		expect(sortLoops(byStatus, taskOf, "status").map((l) => l.id)).toEqual(["a", "b"]);
	});
	test("status: Needs You first, then latest within a status; never-run is Backlog", () => {
		expect(sortLoops(loops, taskOf, "status").map((l) => l.id)).toEqual(["b", "c", "a", "never"]);
	});
	test("does not mutate its input", () => {
		const copy = [...loops];
		sortLoops(loops, taskOf, "updated");
		expect(loops).toEqual(copy);
	});
});

describe("passesLoopFilters", () => {
	const t: T = { column: "review", lastEventAt: 1 };
	test("default view lets everything through", () => {
		expect(passesLoopFilters(loop("a", 1), t, DEFAULT_LOOPS_VIEW, null)).toBe(true);
		expect(passesLoopFilters(loop("a", null, false), null, DEFAULT_LOOPS_VIEW, "box")).toBe(true);
	});
	test("hidePaused drops switched-off loops only", () => {
		const v = { ...DEFAULT_LOOPS_VIEW, hidePaused: true };
		expect(passesLoopFilters(loop("a", 1, false), t, v, null)).toBe(false);
		expect(passesLoopFilters(loop("a", 1, true), t, v, null)).toBe(true);
	});
	test("a loop with no task counts as Backlog", () => {
		const v = { ...DEFAULT_LOOPS_VIEW, hiddenStatus: ["todo" as const] };
		expect(passesLoopFilters(loop("a", null), null, v, null)).toBe(false);
		expect(passesLoopFilters(loop("a", 1), t, v, null)).toBe(true);
	});
	test("machine filter", () => {
		const v = { ...DEFAULT_LOOPS_VIEW, hiddenMachines: ["box"] };
		expect(passesLoopFilters(loop("a", 1), t, v, "box")).toBe(false);
		expect(passesLoopFilters(loop("a", 1), t, v, null)).toBe(true);
	});
});

describe("loopFiltersSet", () => {
	test("a hidden box this scope is not on does not light the icon", () => {
		const v = { ...DEFAULT_LOOPS_VIEW, hiddenMachines: ["gone"] };
		expect(loopFiltersSet(v, [null])).toBe(false);
		expect(loopFiltersSet(v, [null, "gone"])).toBe(true);
	});
});

describe("parseLoopsView", () => {
	test("malformed storage falls back to the default", () => {
		expect(parseLoopsView(null)).toEqual(DEFAULT_LOOPS_VIEW);
		expect(parseLoopsView("{nope")).toEqual(DEFAULT_LOOPS_VIEW);
		expect(
			parseLoopsView(
				'{"hiddenStatus":["x","review"],"hiddenMachines":[1,null,"b"],"hidePaused":1}',
			),
		).toEqual({
			hiddenStatus: ["review"],
			hiddenMachines: [null, "b"],
			hidePaused: false,
		});
	});
});
