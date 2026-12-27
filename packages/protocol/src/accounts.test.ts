import { describe, expect, it } from "bun:test";
import {
	type AccountQuotaDTO,
	type AccountsSnapshotDTO,
	accountKey,
	accountsForAgent,
	activeQuotaWindows,
	agentDisplayName,
	clampQuotaPercent,
	defaultAccountForAgent,
	defaultWindowDurationMs,
	formatQuotaPercent,
	formatResetCountdown,
	formatUpdatedAge,
	headlineQuotaWindow,
	primaryQuotaWindows,
	quotaForAccount,
	quotaSeverity,
	shortQuotaWindowLabel,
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
		expect(primaryQuotaWindows(agyQuota, now).map((w) => w.id)).toEqual([
			"gemini-5h",
			"gemini-weekly",
		]);
	});

	it("formats severity, percentages, countdowns, and snapshot lookups", () => {
		expect(quotaSeverity(0)).toBe("ok");
		expect(quotaSeverity(59.9)).toBe("ok");
		expect(quotaSeverity(60)).toBe("warn");
		expect(quotaSeverity(84.9)).toBe("warn");
		expect(quotaSeverity(85)).toBe("danger");

		expect(clampQuotaPercent(-5)).toBe(0);
		expect(clampQuotaPercent(140)).toBe(100);
		expect(clampQuotaPercent(Number.NaN)).toBe(0);

		expect(formatQuotaPercent(34.4, "used")).toBe("34%");
		expect(formatQuotaPercent(34.4, "remaining")).toBe("66%");
		expect(formatQuotaPercent(115, "remaining")).toBe("0%");

		const now = 1_700_000_000_000;
		expect(formatResetCountdown(null, now)).toBeNull();
		expect(formatResetCountdown(now - 5000, now)).toBe("now");
		expect(formatResetCountdown(now + 20_000, now)).toBe("<1m");
		expect(formatResetCountdown(now + 14 * 60_000, now)).toBe("14m");
		expect(formatResetCountdown(now + (2 * 60 + 14) * 60_000, now)).toBe("2h 14m");
		expect(formatResetCountdown(now + 3 * 60 * 60_000, now)).toBe("3h");
		expect(formatResetCountdown(now + (3 * 24 + 4) * 60 * 60_000, now)).toBe("3d 4h");

		expect(formatUpdatedAge(now - 10_000, now)).toBe("just now");
		expect(formatUpdatedAge(now - 4 * 60_000, now)).toBe("4m ago");
		expect(formatUpdatedAge(now - 2 * 3_600_000, now)).toBe("2h ago");
		expect(formatUpdatedAge(now - 3 * 86_400_000, now)).toBe("3d ago");

		expect(
			shortQuotaWindowLabel({
				id: "a",
				label: "5-hour",
				window: "5h",
				usedPercent: 10,
				resetsAt: null,
			}),
		).toBe("5h");
		expect(
			shortQuotaWindowLabel({
				id: "b",
				label: "Weekly",
				window: "weekly",
				usedPercent: 10,
				resetsAt: null,
			}),
		).toBe("7d");
		expect(agentDisplayName("claude")).toBe("Claude Code");
		expect(agentDisplayName("antigravity")).toBe("Antigravity");

		const snapshot: AccountsSnapshotDTO = {
			accounts: [
				{
					id: "default",
					agentId: "claude",
					label: "Personal",
					isSystemDefault: true,
					isDefault: false,
					loggedIn: true,
				},
				{
					id: "claude:work",
					agentId: "claude",
					label: "Work",
					isSystemDefault: false,
					isDefault: true,
					loggedIn: true,
				},
			],
			quotas: [
				{
					accountKey: "claude:claude:work",
					agentId: "claude",
					accountId: "claude:work",
					source: "statusline",
					windows: [],
					updatedAt: now,
				},
			],
		};
		expect(accountsForAgent(snapshot, "claude")).toHaveLength(2);
		expect(defaultAccountForAgent(snapshot, "claude")?.id).toBe("claude:work");
		expect(quotaForAccount(snapshot, "claude", "claude:work")?.accountKey).toBe(
			"claude:claude:work",
		);
	});
});
