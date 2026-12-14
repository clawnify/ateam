import { expect, test } from "bun:test";
import { defaultWaitAt, fromFields, toFields, waitPresets } from "./wait-time";

const local = (y: number, mo: number, d: number, h = 0, mi = 0) =>
	new Date(y, mo - 1, d, h, mi).getTime();

test("presets: three hours on the next quarter, tomorrow and next Monday at nine", () => {
	// Wednesday 9 Dec 2026, 19:40.
	const now = local(2026, 12, 9, 19, 40);
	expect(waitPresets(now)).toEqual([
		{ label: "In 3 hours", at: local(2026, 12, 9, 22, 45) },
		{ label: "Tomorrow", at: local(2026, 12, 10, 9) },
		{ label: "Next Monday", at: local(2026, 12, 14, 9) },
	]);
});

test("on a Monday, next Monday is a week away", () => {
	const monday = local(2026, 12, 14, 8);
	expect(waitPresets(monday).at(-1)).toEqual({ label: "Next Monday", at: local(2026, 12, 21, 9) });
});

test("on a Sunday, tomorrow and next Monday are one choice", () => {
	const sunday = local(2026, 12, 13, 10);
	expect(waitPresets(sunday).map((p) => p.label)).toEqual(["In 3 hours", "Tomorrow"]);
});

test("a new wait starts tomorrow at nine, across a month end", () => {
	expect(defaultWaitAt(local(2026, 12, 31, 23, 50))).toBe(local(2027, 1, 1, 9));
});

test("the fields round-trip a moment and refuse an incomplete one", () => {
	const at = local(2026, 3, 5, 7, 5);
	expect(toFields(at)).toEqual({ date: "2026-03-05", time: "07:05" });
	expect(fromFields("2026-03-05", "07:05")).toBe(at);
	expect(fromFields("", "07:05")).toBeNull();
	expect(fromFields("2026-03-05", "")).toBeNull();
});
