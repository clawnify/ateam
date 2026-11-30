import { expect, test } from "bun:test";
import {
	holdMcTile,
	orderMcTiles,
	pinMcArrival,
	pinMcSwap,
	readMcPins,
	undoMcPins,
} from "./mc-order";

function tile(id: string) {
	return { task: { id } };
}
const ids = (tiles: ReturnType<typeof tile>[]) => tiles.map((t) => t.task.id);

test("Auto fills unpinned slots in sidebar order and skips tasks with no live tile", () => {
	const tiles = ["a", "b", "c", "d"].map(tile);
	const order = ["d", "sleeping", "b", "a", "c"];
	expect(ids(orderMcTiles(tiles, {}, order))).toEqual(["d", "b", "a", "c"]);
	expect(ids(orderMcTiles(tiles, { c: 1 }, order))).toEqual(["d", "c", "b", "a"]);
	expect(ids(tiles)).toEqual(["a", "b", "c", "d"]);
});

test("multiple pins stay put across pages and a new terminal fills a free slot", () => {
	const tiles = Array.from({ length: 12 }, (_, i) => tile(String(i)));
	const pins = { "0": 1, "1": 7, "2": 10 };
	const ordered = orderMcTiles([...tiles, tile("new")], pins, ["new", ...ids(tiles)]);
	expect(ordered[1]?.task.id).toBe("0");
	expect(ordered[7]?.task.id).toBe("1");
	expect(ordered[10]?.task.id).toBe("2");
	expect(ordered[0]?.task.id).toBe("new");
});

test("a pinned destination trades slots, while every other pin is retained", () => {
	const pins = { a: 0, b: 1, c: 2 };
	expect(pinMcSwap(pins, ["a", "b", "c", "d"], "d", "b")).toEqual({ a: 0, b: 3, c: 2, d: 1 });
	expect(pinMcSwap(pins, ["a", "b", "c"], "a", "b")).toEqual({ a: 1, b: 0, c: 2 });
	expect(pinMcSwap(pins, ["a", "b"], "a", "a")).toBe(pins);
	expect(pinMcSwap(pins, ["a", "b"], "gone", "a")).toBe(pins);
});

test("shrinking and regrowing a grid keeps every tile once and restores saved pin slots", () => {
	const pins = { b: 2, c: 5 };
	const small = [tile("a"), tile("b"), tile("c")];
	expect(ids(orderMcTiles(small, pins, ids(small)))).toEqual(["a", "b", "c"]);
	const large = [...small, tile("d"), tile("e"), tile("f")];
	const ordered = ids(orderMcTiles(large, pins, ids(large)));
	expect(ordered[2]).toBe("b");
	expect(ordered[5]).toBe("c");
	expect(new Set(ordered).size).toBe(6);
	expect(ids(orderMcTiles([tile("a")], pins, ["a"]))).toEqual(["a"]);
});

test("dropping onto a compressed pin uses the target's visible slot", () => {
	const small = ["a", "b", "c"];
	const pins = pinMcSwap({ b: 3, c: 5 }, small, "a", "c");
	expect(ids(orderMcTiles(small.map(tile), pins, small))).toEqual(["c", "b", "a"]);
});

test("a waking task reserves a drop slot, displacing only a pinned target", () => {
	const pins = { b: 1, c: 2 };
	const next = pinMcArrival(pins, ["a", "b", "c"], "new", "b");
	expect(next).toEqual({ b: 3, c: 2, new: 1 });
	expect(
		ids(orderMcTiles([tile("a"), tile("b"), tile("c"), tile("new")], next, ["a", "b", "c", "new"])),
	).toEqual(["a", "new", "c", "b"]);
	expect(pinMcArrival({}, ["a", "b"], "new", null)).toEqual({ new: 2 });
	expect(pinMcArrival({}, ["a", "b"], "new", "gone")).toEqual({ new: 2 });
});

test("pin storage rejects malformed values and separates grids", () => {
	const stored = new Map<string, string>([
		["project:tasks", JSON.stringify({ a: 2, bad: -1, fraction: 1.5, text: "2" })],
		["project:loops", JSON.stringify({ loop: 0 })],
		["broken", "{"],
		["array", "[1,2]"],
	]);
	const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: { getItem: (key: string) => stored.get(key) ?? null },
	});
	try {
		expect(readMcPins("project:tasks")).toEqual({ a: 2 });
		expect(readMcPins("project:loops")).toEqual({ loop: 0 });
		expect(readMcPins("broken")).toEqual({});
		expect(readMcPins("array")).toEqual({});
		expect(readMcPins("absent")).toEqual({});
	} finally {
		if (previous) Object.defineProperty(globalThis, "localStorage", previous);
		else Reflect.deleteProperty(globalThis, "localStorage");
	}
});

test("a failed wake restores displaced pins without undoing later drags", () => {
	const before = { b: 1, c: 2 };
	const after = pinMcArrival(before, ["a", "b", "c"], "new", "b");
	expect(undoMcPins(after, before, after)).toEqual(before);
	expect(undoMcPins({ ...after, b: 0, other: 4 }, before, after)).toEqual({ b: 0, c: 2, other: 4 });
	const again = pinMcArrival(after, ["a", "b", "c"], "new", "c");
	expect(undoMcPins(undoMcPins(again, after, again), before, after)).toEqual(before);
});

test("hold the selected tile on page two while other tiles follow the sidebar", () => {
	const current = ["a", "b", "c", "d", "e", "f"];
	const tiles = current.map(tile);
	const order = ["f", "d", "c", "b", "e", "a"];
	const held = holdMcTile({}, current, "f", 1, 3);
	expect(ids(orderMcTiles(tiles, held, order))).toEqual(["d", "c", "b", "e", "a", "f"]);
	expect(ids(orderMcTiles(tiles, {}, order))).toEqual(order);
});

test("a selected tile off the page in view, already pinned, or gone is not held", () => {
	const current = ["a", "b", "c", "d"];
	// On page 2 while page 1 is in view: free to come to page 1.
	expect(holdMcTile({}, current, "d", 0, 2)).toEqual({});
	expect(holdMcTile({ b: 1 }, current, "b", 0, 2)).toEqual({ b: 1 });
	// A pin already claims that slot: the pin wins.
	expect(holdMcTile({ c: 0 }, current, "a", 0, 2)).toEqual({ c: 0 });
	expect(holdMcTile({}, current, "z", 0, 2)).toEqual({});
	expect(holdMcTile({}, current, null, 0, 2)).toEqual({});
});
