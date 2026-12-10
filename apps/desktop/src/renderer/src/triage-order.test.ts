import { expect, test } from "bun:test";
import type { TaskDTO, TriageBucket } from "@ateam/protocol";
import {
	byWhatsNext,
	nextRank,
	nextWaitDue,
	relativeAge,
	waitingLabel,
	waitingTitle,
	waitRecheckDelay,
	waitState,
} from "./triage-order";

const NOW = 1_700_000_000_000;

function task(
	id: string,
	over: Partial<TaskDTO> = {},
	bucket: TriageBucket = "not_started",
): TaskDTO {
	return {
		id,
		projectId: "p1",
		name: id,
		description: null,
		slug: id,
		branch: id,
		baseBranch: "main",
		worktreePath: `/wt/${id}`,
		column: "todo",
		agentStatus: null,
		agentId: null,
		mergeStatus: null,
		prNumber: null,
		prUrl: null,
		gitStatus: null,
		lastEventAt: NOW,
		isUnread: false,
		tags: null,
		waitingReason: null,
		waitingUntil: null,
		triage: { bucket, done: false, reason: "test" },
		...over,
	};
}

test("an agent blocked on you outranks everything, including an open PR", () => {
	const blocked = task("blocked", { agentStatus: "awaiting_input" }, "active");
	const pr = task("pr", {}, "open_pr");
	expect(nextRank(blocked)).toBeLessThan(nextRank(pr));
});

test("a card in needs_attention counts as blocked even with no agent status", () => {
	expect(nextRank(task("x", { column: "needs_attention" }))).toBe(0);
});

test("news you have not seen outranks any triage bucket", () => {
	const unread = task("unread", { isUnread: true }, "merged_done");
	const pr = task("pr", {}, "open_pr");
	expect(nextRank(unread)).toBeLessThan(nextRank(pr));
});

test("a running agent sinks below work that wants a human", () => {
	const running = task("running", { agentStatus: "running" }, "active");
	expect(nextRank(task("pr", {}, "open_pr"))).toBeLessThan(nextRank(running));
	expect(nextRank(task("dirty", {}, "uncommitted"))).toBeLessThan(nextRank(running));
});

test("finished work sorts last", () => {
	const done = task("done", {}, "merged_done");
	for (const b of ["open_pr", "uncommitted", "unmerged_no_pr", "active"] as TriageBucket[]) {
		expect(nextRank(task("x", {}, b))).toBeLessThan(nextRank(done));
	}
});

test("within a band the longest-ignored card surfaces first", () => {
	const fresh = task("fresh", { lastEventAt: NOW }, "open_pr");
	const stale = task("stale", { lastEventAt: NOW - 5 * 86_400_000 }, "open_pr");
	expect([fresh, stale].sort(byWhatsNext).map((t) => t.id)).toEqual(["stale", "fresh"]);
});

test("full ordering: blocked, then unread, then urgency, then age", () => {
	const list = [
		task("done", {}, "merged_done"),
		task("openPr", {}, "open_pr"),
		task("blocked", { agentStatus: "awaiting_input" }, "active"),
		task("unread", { isUnread: true }, "not_started"),
	];
	expect(list.sort(byWhatsNext).map((t) => t.id)).toEqual(["blocked", "unread", "openPr", "done"]);
});

test("a stalled agent rides in the top band — only a restart from you revives it", () => {
	const stalled = task("stalled", { agentStatus: "running" }, "stalled");
	expect(nextRank(stalled)).toBe(0);
	expect(nextRank(stalled)).toBeLessThan(nextRank(task("unread", { isUnread: true })));
	expect(nextRank(stalled)).toBeLessThan(nextRank(task("pr", {}, "open_pr")));
});

test("a healthy running agent still sinks below a stalled one", () => {
	const running = task("running", { agentStatus: "running" }, "active");
	const stalled = task("stalled", { agentStatus: "running" }, "stalled");
	expect([running, stalled].sort(byWhatsNext).map((t) => t.id)).toEqual(["stalled", "running"]);
});

test("relativeAge is compact and handles a missing timestamp", () => {
	expect(relativeAge(null, NOW)).toBeNull();
	expect(relativeAge(NOW - 5_000, NOW)).toBe("just now");
	expect(relativeAge(NOW - 5 * 60_000, NOW)).toBe("5m");
	expect(relativeAge(NOW - 3 * 3_600_000, NOW)).toBe("3h");
	expect(relativeAge(NOW - 6 * 86_400_000, NOW)).toBe("6d");
});

test("a live wait sinks below active work but stays above finished work", () => {
	const parked = task(
		"parked",
		{ waitingReason: "Twilio", waitingUntil: NOW + 86_400_000 },
		"unmerged_no_pr",
	);
	const active = task("active", {}, "active");
	const done = task("done", {}, "merged_done");
	expect(nextRank(parked, NOW)).toBeGreaterThan(nextRank(active, NOW));
	expect(nextRank(parked, NOW)).toBeLessThan(nextRank(done, NOW));
});

test("a wait that has come due is blocked on you, ahead of an open PR", () => {
	const due = task("due", { waitingReason: "Twilio", waitingUntil: NOW - 1 }, "unmerged_no_pr");
	const pr = task("pr", {}, "open_pr");
	expect(nextRank(due, NOW)).toBe(0);
	expect(nextRank(due, NOW)).toBeLessThan(nextRank(pr, NOW));
});

test("waitState and the card's line follow the date", () => {
	const soon = { waitingReason: "Twilio", waitingUntil: NOW + 4 * 86_400_000 };
	expect(waitState(soon, NOW)).toBe("live");
	expect(waitingLabel(soon, NOW)).toBe("waiting for Twilio · 4d");
	const late = { waitingReason: "Twilio", waitingUntil: NOW - 2 * 86_400_000 };
	expect(waitState(late, NOW)).toBe("due");
	expect(waitingLabel(late, NOW)).toBe("check on Twilio · due 2d ago");
	expect(waitState({ waitingUntil: null }, NOW)).toBe("none");
	expect(waitingLabel({ waitingReason: null, waitingUntil: null }, NOW)).toBeNull();
});

test("a wait the engine already fired is due even if this clock has not reached it", () => {
	expect(waitState({ waitingUntil: NOW + 5_000, waitingFiredAt: NOW + 5_000 }, NOW)).toBe("due");
	expect(waitState({ waitingUntil: NOW + 5_000, waitingFiredAt: null }, NOW)).toBe("live");
});

test("the hover names the date as well as how far off it is", () => {
	const until = new Date(2026, 11, 10, 9, 0).getTime();
	const title = waitingTitle(
		{ waitingReason: "pass rate", waitingUntil: until },
		until - 13 * 3_600_000,
	);
	expect(title?.startsWith("Waiting for pass rate · 13h (")).toBe(true);
	expect(title).toContain("10");
	expect(title).toMatch(/09[:.]00|9[:.]00/);
	expect(waitingTitle({ waitingReason: null, waitingUntil: null }, NOW)).toBeNull();
});

test("the next due moment is the soonest wait still ahead, ignoring fired and past ones", () => {
	const ahead = (ms: number) => ({ waitingUntil: NOW + ms, waitingFiredAt: null });
	expect(
		nextWaitDue(
			[
				ahead(3_600_000),
				ahead(60_000),
				{ waitingUntil: NOW + 30_000, waitingFiredAt: NOW },
				ahead(-60_000),
				{ waitingUntil: null },
			],
			NOW,
		),
	).toBe(NOW + 60_000);
	expect(nextWaitDue([ahead(-1), { waitingUntil: null }], NOW)).toBeNull();
});

test("the recheck lands just past the due moment, never in the past, at most a day out", () => {
	expect(waitRecheckDelay(NOW + 60_000, NOW, NOW)).toBe(60_050);
	// A tick that ran late (the Mac slept) counts from now, not from the tick.
	expect(waitRecheckDelay(NOW + 60_000, NOW - 3_600_000, NOW)).toBe(60_050);
	expect(waitRecheckDelay(NOW - 5_000, NOW, NOW)).toBe(50);
	expect(waitRecheckDelay(NOW + 30 * 86_400_000, NOW, NOW)).toBe(86_400_000);
});
