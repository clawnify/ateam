import { describe, expect, it } from "bun:test";
import { DEFAULT_QUOTA_PREFS, parseQuotaPrefs, toggleHiddenAgent } from "./quota-prefs";

describe("quota display prefs", () => {
	it("returns defaults for null or malformed JSON", () => {
		expect(parseQuotaPrefs(null)).toEqual(DEFAULT_QUOTA_PREFS);
		expect(parseQuotaPrefs("{broken")).toEqual(DEFAULT_QUOTA_PREFS);
		expect(parseQuotaPrefs("42")).toEqual(DEFAULT_QUOTA_PREFS);
	});

	it("validates enum fields and deduplicates hiddenAgents", () => {
		expect(
			parseQuotaPrefs(
				JSON.stringify({
					toolbarStyle: "bar",
					percentMode: "remaining",
					hiddenAgents: ["codex", "codex", 123, "antigravity"],
				}),
			),
		).toEqual({
			toolbarStyle: "bar",
			percentMode: "remaining",
			hiddenAgents: ["codex", "antigravity"],
		});

		expect(
			parseQuotaPrefs(JSON.stringify({ toolbarStyle: "unknown", percentMode: "other" })),
		).toEqual(DEFAULT_QUOTA_PREFS);
	});

	it("toggles hidden agents immutably", () => {
		const a = toggleHiddenAgent(DEFAULT_QUOTA_PREFS, "codex");
		expect(a.hiddenAgents).toEqual(["codex"]);
		expect(DEFAULT_QUOTA_PREFS.hiddenAgents).toEqual([]);
		const b = toggleHiddenAgent(a, "codex");
		expect(b.hiddenAgents).toEqual([]);
	});
});
