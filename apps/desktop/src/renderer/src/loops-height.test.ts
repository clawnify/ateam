import { describe, expect, test } from "bun:test";
import {
	clampLoopsMaxHeight,
	MIN_LOOPS_MAX_H,
	MIN_TASKS_H,
	maxLoopsMaxHeight,
	parseLoopsMaxHeight,
} from "./loops-height";

describe("loops-height", () => {
	test("parseLoopsMaxHeight accepts valid heights and rejects junk or sub-floor values", () => {
		expect(parseLoopsMaxHeight(null)).toBeNull();
		expect(parseLoopsMaxHeight("")).toBeNull();
		expect(parseLoopsMaxHeight("   ")).toBeNull();
		expect(parseLoopsMaxHeight("abc")).toBeNull();
		expect(parseLoopsMaxHeight("NaN")).toBeNull();
		expect(parseLoopsMaxHeight("Infinity")).toBeNull();
		expect(parseLoopsMaxHeight(String(MIN_LOOPS_MAX_H - 1))).toBeNull();
		expect(parseLoopsMaxHeight("0")).toBeNull();
		expect(parseLoopsMaxHeight("-20")).toBeNull();
		expect(parseLoopsMaxHeight(String(MIN_LOOPS_MAX_H))).toBe(MIN_LOOPS_MAX_H);
		expect(parseLoopsMaxHeight("240")).toBe(240);
		expect(parseLoopsMaxHeight("185.6")).toBe(186);
	});

	test("maxLoopsMaxHeight reserves MIN_TASKS_H and never drops below MIN_LOOPS_MAX_H", () => {
		expect(maxLoopsMaxHeight(700)).toBe(700 - MIN_TASKS_H);
		expect(maxLoopsMaxHeight(120)).toBe(MIN_LOOPS_MAX_H);
		expect(maxLoopsMaxHeight(0)).toBe(MIN_LOOPS_MAX_H);
		expect(maxLoopsMaxHeight(-50)).toBe(MIN_LOOPS_MAX_H);
		expect(maxLoopsMaxHeight(Number.NaN)).toBe(MIN_LOOPS_MAX_H);
	});

	test("clampLoopsMaxHeight bounds proposed values cleanly", () => {
		expect(clampLoopsMaxHeight(200, 700)).toBe(200);
		expect(clampLoopsMaxHeight(20, 700)).toBe(MIN_LOOPS_MAX_H);
		expect(clampLoopsMaxHeight(680, 700)).toBe(700 - MIN_TASKS_H);
		expect(clampLoopsMaxHeight(199.6, 700)).toBe(200);
		expect(clampLoopsMaxHeight(Number.NaN, 700)).toBe(MIN_LOOPS_MAX_H);
	});
});
