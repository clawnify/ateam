import { describe, expect, it } from "bun:test";
import type { LeadRole } from "@ateam/protocol";
import { resolveLeadRole } from "./lead-role";

describe("the phone's shared Lead", () => {
	const pair = { id: "pair", main: "Laptop", fallback: "Sprite", mac: true };
	const observerKey = "first:8787";
	const fallbackKey = "second:8787";
	const keys = [observerKey, fallbackKey];
	const binding = { key: fallbackKey, pair };
	const row = (key: string, self: string, active: LeadRole["active"]) => ({
		key,
		role: { pair, self, active },
	});

	it("shows the Mac, then opens the fallback's own connection even with different phone names", () => {
		const report = row(fallbackKey, "Sprite", "main");
		const other = row(observerKey, "Observer", "fallback");
		expect(resolveLeadRole([other, report], keys, null).target).toMatchObject({
			key: null,
			label: "Main Lead on Laptop",
		});
		expect(
			resolveLeadRole([other, row(fallbackKey, "Sprite", "fallback")], keys, binding).target,
		).toEqual({
			key: fallbackKey,
			label: "Fallback Lead on Sprite",
		});
	});
	it("keeps the authority through an outage and returns to local selection when it removes the pair", () => {
		expect(resolveLeadRole([{ key: observerKey, role: null }], keys, binding)).toMatchObject({
			binding,
			target: { key: null, label: "Active Lead unknown" },
		});
		expect(resolveLeadRole([{ key: fallbackKey, role: null }], keys, binding)).toEqual({
			binding: null,
			target: null,
		});
	});
	it("can open a box serving as main and leaves ambiguous reports unresolved", () => {
		const main = {
			key: observerKey,
			role: { pair: { ...pair, mac: false }, self: "Laptop", active: "main" as const },
		};
		expect(resolveLeadRole([main], keys, null).target?.key).toBe(keys[0]);
		expect(
			resolveLeadRole([main, row("observer", "Observer", "fallback")], keys, null).target?.label,
		).toBe("Active Lead unknown");
	});
});
