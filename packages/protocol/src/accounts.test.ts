import { describe, expect, it } from "bun:test";
import {
	type AccountQuotaDTO,
	accountKey,
	activeQuotaWindows,
	defaultWindowDurationMs,
	headlineQuotaWindow,
	tightestQuotaWindow,
	windowElapsedFraction,
} from "./accounts";

describe("accounts protocol helpers", () => {
	it("builds stable account keys", () => {
		expect(accountKey("claude")).toBe("claude:default");
		expect(accountKey("claude", null)).toBe("claude:default");
		expect(accountKey("claude", "claude:work")).toBe("claude:claude:work");
	});

	it("computes window elapsed fractions safely", () => {
		const now = 1_700_000_000_000;
		const fiveHours = defaultWindowDurationMs("5h")!;
		expect(fiveHours).toBe(5 * 60 * 60 * 1000);
		expect(
			windowElapsedFraction(
				{
					id: "5h",
					label: "5-hour",
					window: "5h",
					usedPercent: 40,
					resetsAt: now + fiveHours / 2,
				},
				now,
			),
		).toBeCloseTo(0.5, 5);
		expect(
			windowElapsedFraction(
				{ id: "expired", label: "5-hour", window: "5h", usedPercent: 100, resetsAt: now - 1000 },
				now,
			),
		).toBe(1);
		expect(
			windowElapsedFraction(
				{ id: "no-reset", label: "5-hour", window: "5h", usedPercent: 10, resetsAt: null },
				now,
			),
		).toBeNull();
	});

	it("filters disabled and expired windows and selects tightest window", () => {
		const now = 1_700_000_000_000;
		const quota: AccountQuotaDTO = {
			accountKey: "claude:default",
			agentId: "claude",
			accountId: "default",
			source: "statusline",
			updatedAt: now,
			windows: [
				{ id: "expired", label: "5-hour", window: "5h", usedPercent: 100, resetsAt: now - 1 },
				{
					id: "disabled",
					label: "disabled",
					window: "5h",
					usedPercent: 99,
					resetsAt: now + 60_000,
					disabled: true,
				},
				{ id: "5h", label: "5-hour", window: "5h", usedPercent: 62, resetsAt: now + 60_000 },
				{ id: "week", label: "week", window: "weekly", usedPercent: 18, resetsAt: now + 600_000 },
			],
		};
		expect(activeQuotaWindows(quota, now).map((w) => w.id)).toEqual(["5h", "week"]);
		expect(tightestQuotaWindow(quota, now)?.id).toBe("5h");
	});

	it("prioritizes primary Gemini group in headlineQuotaWindow for Antigravity", () => {
		const now = 1_700_000_000_000;
		const agyQuota: AccountQuotaDTO = {
			accountKey: "antigravity:default",
			agentId: "antigravity",
			accountId: "default",
			source: "cli",
			updatedAt: now,
			windows: [
				{
					id: "gemini-weekly",
					label: "Gemini week",
					window: "weekly",
					usedPercent: 29,
					resetsAt: now + 86_400_000,
					group: "Gemini Models",
				},
				{
					id: "gemini-5h",
					label: "Gemini 5-hour",
					window: "5h",
					usedPercent: 2,
					resetsAt: now + 3_600_000,
					group: "Gemini Models",
				},
				{
					id: "3p-weekly",
					label: "Claude / GPT week",
					window: "weekly",
					usedPercent: 100,
					resetsAt: now + 86_400_000,
					group: "Claude and GPT models",
				},
			],
		};
		// Overall tightest sees the exhausted 3p bucket; headline ring stays on Gemini.
		expect(tightestQuotaWindow(agyQuota, now)?.id).toBe("3p-weekly");
		expect(headlineQuotaWindow(agyQuota, now)?.id).toBe("gemini-weekly");
		expect(headlineQuotaWindow(agyQuota, now)?.usedPercent).toBe(29);
	});
});
