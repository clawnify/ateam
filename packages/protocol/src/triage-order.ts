// "What's next" ordering for the task list.
//
// The board's columns say where work sits and the triage verdict says whether
// it is really finished, but neither alone answers the question you actually
// have after a day away: what do I pick up first? This layers the two.
//
// Triage on its own gets one case badly wrong: an agent blocked on a question
// is `active` (a live agent is never "done"), yet it is the single most urgent
// card on the board. So blocked-on-you wins outright, then anything that
// happened while you were away, then the triage buckets in the order a human
// cares about, and finally oldest-first so stale work rises instead of sinking.
//
// A task parked on an outside party (a wait — see waits.ts in the server) is
// layered on top the same way `isUnread` is, not as a bucket: an older client
// reading a newer engine would rank an unknown bucket as NaN, while a nullable
// field it never heard of is simply ignored. Live, the wait sinks the card to
// just above finished work; due, it is blocked on you.
//
// Pure + unit-tested (see triage-order.test.ts).
import type { TaskDTO, TriageBucket } from "./index";
import { relativeAge } from "./recency";

/** How much each triage bucket wants a human, lower first. */
const BUCKET_RANK: Record<TriageBucket, number> = {
	stalled: 0, // an agent that stopped advancing; only you can restart it
	open_pr: 1, // a PR sitting there waiting on you
	uncommitted: 2, // real work not yet saved
	unmerged_no_pr: 3, // commits with nowhere to go yet
	merged_unfinished: 4, // merged, but the conversation kept going
	orphan: 5, // a worktree git no longer tracks
	not_started: 6, // hasn't begun — backlog, not urgency
	active: 7, // an agent has it; nothing for you to do
	merged_done: 9, // finished
};
/** A live wait sits between "an agent has it" and "finished": nothing to do yet. */
const WAITING_RANK = 8;

/** Longest a single wait may be. A year is "someday", not a date to chase. The
 *  engine refuses longer (waits.ts), and the clients' dialogs say so first. */
export const MAX_WAIT_MS = 365 * 24 * 3600_000;

/**
 * The next moment a wait in `tasks` comes due by the clock, or null. A client
 * looks again then: the engine's push may never come (a box asleep that cannot
 * be woken), and the row must still turn due and rise on time.
 */
export function nextWaitDue(
	tasks: readonly (Pick<TaskDTO, "waitingUntil"> & { waitingFiredAt?: number | null })[],
	now: number,
): number | null {
	let next: number | null = null;
	for (const t of tasks) {
		if (waitState(t, now) !== "live" || t.waitingUntil == null) continue;
		if (next == null || t.waitingUntil < next) next = t.waitingUntil;
	}
	return next;
}

/** Longest a client's wait timer runs before looking again: well under
 *  setTimeout's ~24.8-day overflow, so a far wait is re-armed once a day. */
const WAIT_RECHECK_MAX_MS = 24 * 3_600_000;

/**
 * How long a client waits before looking at the clock again, for the next due
 * moment `nextDue` (from nextWaitDue at `tick`). A little past the moment, so a
 * timer that fires on the dot already finds the wait due; at most a day, each
 * tick arming the next.
 */
export function waitRecheckDelay(nextDue: number, tick: number, now: number): number {
	return Math.min(Math.max(0, nextDue - Math.max(now, tick)) + 50, WAIT_RECHECK_MAX_MS);
}

/**
 * Is the task parked, and has its date passed? Due by this client's clock, or
 * because the engine says it fired: the clock covers a box asleep that cannot
 * fire, and the engine's stamp covers a clock a little behind the box's, so the
 * card turns due the moment the notification arrives.
 */
export function waitState(
	t: Pick<TaskDTO, "waitingUntil"> & { waitingFiredAt?: number | null },
	now: number,
): "none" | "live" | "due" {
	if (t.waitingUntil == null) return "none";
	return t.waitingUntil > now && t.waitingFiredAt == null ? "live" : "due";
}

/**
 * Blocked waiting on the user — the agent literally cannot continue. A stalled
 * agent belongs here too: it is dead work masquerading as running, and only a
 * restart from you revives it.
 */
function isBlockedOnYou(t: TaskDTO, now: number): boolean {
	return (
		t.agentStatus === "awaiting_input" ||
		t.column === "needs_attention" ||
		t.triage.bucket === "stalled" ||
		waitState(t, now) === "due"
	);
}

/** Priority band for one task. Lower sorts first. */
export function nextRank(t: TaskDTO, now = Date.now()): number {
	if (isBlockedOnYou(t, now)) return 0;
	if (t.isUnread) return 100;
	// A live wait sinks the card, unless an agent is working in it right now: a
	// pending reminder does not make the task you are in the middle of less live.
	if (waitState(t, now) === "live" && t.triage.bucket !== "active") return 200 + WAITING_RANK;
	return 200 + BUCKET_RANK[t.triage.bucket];
}

/**
 * Comparator for the "what's next" order: band first, then oldest activity
 * first, so the thing you have been ignoring longest surfaces within its band.
 */
export function byWhatsNext(a: TaskDTO, b: TaskDTO): number {
	const now = Date.now();
	const d = nextRank(a, now) - nextRank(b, now);
	if (d !== 0) return d;
	return (a.lastEventAt ?? 0) - (b.lastEventAt ?? 0);
}

/**
 * The card's one-line account of a wait, replacing the triage reason while it
 * is parked: what it waits for and how far off (or overdue) the date is.
 */
export function taskWaitingLabel(
	t: Pick<TaskDTO, "waitingUntil" | "waitingReason">,
	now: number,
): string | null {
	if (t.waitingUntil == null) return null;
	const what = t.waitingReason ?? "an outside party";
	if (t.waitingUntil > now) return `waiting for ${what} · ${relativeAge(now, t.waitingUntil)}`;
	const ago = relativeAge(t.waitingUntil, now);
	return `check on ${what} · due ${ago === "just now" ? "now" : `${ago} ago`}`;
}

/** A wait's date in the user's own locale and zone: "Thu 10 Dec, 09:00". */
export function waitDateText(until: number): string {
	return new Date(until).toLocaleString(undefined, {
		weekday: "short",
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

/**
 * The longer account a hover gives: the card line plus the date itself, since a
 * relative "13h" alone does not say whether that is tonight or tomorrow morning.
 */
export function taskWaitingTitle(
	t: Pick<TaskDTO, "waitingUntil" | "waitingReason">,
	now: number,
): string | null {
	const line = taskWaitingLabel(t, now);
	if (line == null || t.waitingUntil == null) return null;
	return `${line.charAt(0).toUpperCase()}${line.slice(1)} (${waitDateText(t.waitingUntil)})`;
}

// The card's age label lives in shared/ now, so the Lead's get_board words an
// age exactly the way the card does.
export { relativeAge };
