/**
 * Keep every task's git + PR facts fresh, not just the one you're looking at.
 *
 * Until this existed, `gitStatus` and external-merge detection both hung off a
 * single RPC (`CH.gitStatus`), which the renderer fires from exactly one place:
 * the open task's panel. Every other row on the board and in the sidebar was
 * therefore showing a snapshot from whenever you last opened it — or nothing at
 * all, for a task you never opened in this install. That is fine for a diff
 * view (you're looking at it) and useless for a list (you're not).
 *
 * Two triggers, ONE path. `refresh()` is what the RPC calls and what the timer
 * calls, so they share the per-task throttle below and can never double-probe
 * the same worktree. Everything is best-effort: a failed probe leaves the last
 * known values in place and is retried on the next pass.
 */

import { type AteamDb, repo, type Task } from "@ateam/db";
import {
	detectMerged,
	diff,
	fetchBase,
	hasBranchCommits,
	trackingStatus,
	uncommittedWorkCount,
} from "@ateam/git-core";
import type { GitStatusSnapshot, PrState } from "@ateam/protocol";

/** How often the background pass runs. */
export const SWEEP_MS = 90_000;
/**
 * Floor between two background-sweep probes of the SAME task, and between two
 * asks about its PR (`gh`, plus the merge-commit fetch when there is no PR).
 * Those reach the network, so no trigger bypasses this floor, forced or not:
 * a forced refresh only skips the cooldown on the local git facts.
 */
export const PROBE_THROTTLE_MS = 60_000;
/**
 * Floor between two interactive `refresh()` calls (e.g. clicking a task or
 * tile, or regaining window focus) so rapid re-renders or double-clicks share
 * one probe while deliberate re-clicks still feel immediate.
 */
export const REFRESH_THROTTLE_MS = 5_000;
/** Worktrees probed per pass. Each costs git calls plus at most one `gh`. */
export const SWEEP_BATCH = 12;
/**
 * Floor between two fetches of the same repo's base. Every worktree of a repo
 * shares its `origin/<base>` ref, so this is per repo, not per task.
 */
export const FETCH_THROTTLE_MS = 5 * 60_000;

export async function computeGitStatus(
	worktreePath: string,
	baseBranch: string,
): Promise<GitStatusSnapshot> {
	const [tracking, d, uncommitted, branchCommits] = await Promise.all([
		trackingStatus(worktreePath),
		diff({ worktreePath, baseBranch }),
		uncommittedWorkCount(worktreePath),
		hasBranchCommits(worktreePath, baseBranch),
	]);
	return {
		hasBranchCommits: branchCommits,
		ahead: tracking?.ahead ?? 0,
		behind: tracking?.behind ?? 0,
		dirty: d.files.length,
		// What "uncommitted" means everywhere it's said: `dirty` is the diff
		// against base, which keeps counting a squash-merged file that base
		// edited again (#482). Untracked leftovers (tool folders, screenshots,
		// scratch) are not work, so they don't count.
		...(uncommitted !== null && { uncommitted }),
		// Same diff the task panel's +N -M button reads, so the card agrees with it.
		additions: d.files.reduce((n, f) => n + f.additions, 0),
		deletions: d.files.reduce((n, f) => n + f.deletions, 0),
		updatedAt: Date.now(),
	};
}

/** git-core speaks GitHub's uppercase; the DB column is lowercase. */
function toPrState(s: "OPEN" | "MERGED" | "CLOSED" | null): PrState | null {
	if (s === "OPEN") return "open";
	if (s === "MERGED") return "merged";
	if (s === "CLOSED") return "closed";
	return null;
}

export interface WorktreeSweep {
	/**
	 * Probe one task now and persist what changed. Returns the fresh git
	 * snapshot, or the stored one when the throttle skipped the probe (so the
	 * RPC always has something to answer with). Pass `{ force: true }` on
	 * state-changing events (turn end, git mutations) to recompute the local git
	 * facts regardless of the cooldown. The PR lookup keeps its own floor.
	 */
	refresh(taskId: string, opts?: { force?: boolean }): Promise<GitStatusSnapshot | null>;
	/**
	 * Bring the task's `origin/<base>` up to date before anything is counted
	 * against it. A merge done outside Ateam (an agent's `gh pr merge`, the
	 * GitHub UI) never fetches here, and a stale base makes every merged line
	 * look unmerged. Best-effort and throttled per repo; never throws.
	 */
	freshenBase(task: Task): Promise<void>;
	start(): void;
	stop(): void;
}

export interface SweepDeps {
	db: AteamDb;
	onTaskUpdated: (taskId: string) => void;
	/** True while a PTY is live for this task. Actively running tasks are
	 *  skipped by the background sweep and refreshed when their turn ends. */
	isLive: (taskId: string) => boolean;
	sweepMs?: number;
	/** Injected for tests; defaults to the real git + gh probe. */
	computeGitStatus?: typeof computeGitStatus;
	detectMerged?: typeof detectMerged;
	fetchBase?: typeof fetchBase;
}

export function createWorktreeSweep(deps: SweepDeps): WorktreeSweep {
	const { db, onTaskUpdated, isLive } = deps;
	const runGitStatus = deps.computeGitStatus ?? computeGitStatus;
	const runDetectMerged = deps.detectMerged ?? detectMerged;
	const runFetchBase = deps.fetchBase ?? fetchBase;
	const probedAt = new Map<string, number>();
	const probing = new Map<string, Promise<GitStatusSnapshot | null>>();
	/** Last PR lookup per task: the network half of a probe, throttled apart from the local half. */
	const prProbedAt = new Map<string, number>();
	let timer: ReturnType<typeof setInterval> | null = null;
	/** Round-robin cursor, so a project with more tasks than SWEEP_BATCH still
	 *  gets every one of them refreshed, just over several passes. */
	let cursor = 0;
	/** Last fetch per repo + base, and the one in flight so callers share it. */
	const fetchedAt = new Map<string, number>();
	const fetching = new Map<string, Promise<void>>();

	function freshenBase(task: Task): Promise<void> {
		const key = `${task.projectId}\0${task.baseBranch}`;
		const inFlight = fetching.get(key);
		if (inFlight) return inFlight;
		if (Date.now() - (fetchedAt.get(key) ?? 0) < FETCH_THROTTLE_MS) return Promise.resolve();
		fetchedAt.set(key, Date.now());
		const run = runFetchBase(task.worktreePath, task.baseBranch).finally(() =>
			fetching.delete(key),
		);
		fetching.set(key, run);
		return run;
	}

	/**
	 * Persist the PR facts we just learned. Deliberately split from the column
	 * move below: recording that a PR is open costs nothing and is always safe,
	 * whereas moving a task to Done is consequential and keeps its old guards.
	 */
	function applyPrFacts(task: Task, res: Awaited<ReturnType<typeof detectMerged>>): boolean {
		const state = toPrState(res.state);
		const patch: Parameters<typeof repo.updateTask>[2] = {};
		let changed = false;
		if (state !== null && state !== task.prState) {
			patch.prState = state;
			changed = true;
		}
		// Never clear a known PR: `gh` being unavailable must not look like the
		// PR was withdrawn.
		if (res.prNumber != null && res.prNumber !== task.prNumber) {
			patch.prNumber = res.prNumber;
			changed = true;
		}
		if (res.prUrl != null && res.prUrl !== task.prUrl) {
			patch.prUrl = res.prUrl;
			changed = true;
		}
		// A merge found outside Ateam moves the card to Done — but only under the
		// same conditions the old inline check used: the conversation wrapped up
		// (agent idle/stopped, not parked on a question) and nothing is flagged
		// for the user. Otherwise the task keeps its column and just wears the
		// merged PR state.
		const finished =
			task.agentStatus == null || task.agentStatus === "idle" || task.agentStatus === "stopped";
		if (res.merged && finished && task.column !== "merged" && task.column !== "needs_attention") {
			patch.column = "merged";
			patch.prState = "merged";
			changed = true;
		}
		if (!changed) return false;
		repo.updateTask(db, task.id, patch);
		return true;
	}

	function prLookupDue(taskId: string): boolean {
		if (Date.now() - (prProbedAt.get(taskId) ?? 0) < PROBE_THROTTLE_MS) return false;
		prProbedAt.set(taskId, Date.now());
		return true;
	}

	async function probe(task: Task): Promise<GitStatusSnapshot | null> {
		const inFlight = probing.get(task.id);
		if (inFlight) return inFlight;
		const run = (async (): Promise<GitStatusSnapshot | null> => {
			let changed = false;
			let snapshot: GitStatusSnapshot | null = null;
			try {
				await freshenBase(task);
				snapshot = await runGitStatus(task.worktreePath, task.baseBranch);
				repo.updateTask(db, task.id, { gitStatus: snapshot });
				changed = true;
			} catch {
				/* worktree gone or git unavailable — keep the last known snapshot */
			}
			// A merged task is terminal: no PR fact can change what it says. The
			// lookup reaches GitHub (and fetches when there is no PR), so it keeps its
			// own floor: a turn ending every few seconds must not ask every time.
			if (task.column !== "merged" && prLookupDue(task.id)) {
				try {
					const res = await runDetectMerged({
						worktreePath: task.worktreePath,
						branch: task.branch,
						baseBranch: task.baseBranch,
					});
					// Re-read: computeGitStatus above already wrote, and the merge probe
					// is slow enough that the row may have moved under us.
					const fresh = repo.getTask(db, task.id);
					if (fresh && applyPrFacts(fresh, res)) changed = true;
				} catch {
					/* offline or gh unavailable — retried on a later pass */
				}
			}
			if (changed) onTaskUpdated(task.id);
			return snapshot;
		})().finally(() => {
			probing.delete(task.id);
		});
		probing.set(task.id, run);
		return run;
	}

	async function refresh(
		taskId: string,
		opts?: { force?: boolean },
	): Promise<GitStatusSnapshot | null> {
		const task = repo.getTask(db, taskId);
		if (!task) return null;
		const inFlight = probing.get(taskId);
		if (inFlight) {
			if (!opts?.force) return inFlight;
			// A state change landed while a probe was already reading git, so that
			// probe may predate it. Probe once more when it ends; several forced
			// calls in the window share that one trailing probe (probe() dedupes).
			return inFlight.then(() => probe(repo.getTask(db, taskId) ?? task));
		}
		if (!opts?.force && Date.now() - (probedAt.get(taskId) ?? 0) < REFRESH_THROTTLE_MS) {
			return task.gitStatus ?? null;
		}
		probedAt.set(taskId, Date.now());
		return probe(task);
	}

	/** One pass: the next few stale, not-actively-running tasks across every project. */
	async function sweep(): Promise<void> {
		const all: Task[] = [];
		for (const project of repo.listProjects(db)) all.push(...repo.listTasks(db, project.id));
		if (all.length === 0) return;
		const now = Date.now();
		const due = all.filter(
			(t) =>
				!(isLive(t.id) && t.agentStatus === "running") &&
				now - (probedAt.get(t.id) ?? 0) >= PROBE_THROTTLE_MS,
		);
		if (due.length === 0) return;
		if (cursor >= due.length) cursor = 0;
		const batch = due.slice(cursor, cursor + SWEEP_BATCH);
		cursor += batch.length;
		for (const task of batch) {
			probedAt.set(task.id, Date.now());
			await probe(task);
		}
	}

	let running = false;
	return {
		refresh,
		freshenBase,
		start() {
			timer ??= setInterval(() => {
				// Overlap guard: a slow pass (many worktrees, a hung `gh`) must not
				// stack passes on top of each other.
				if (running) return;
				running = true;
				void sweep().finally(() => {
					running = false;
				});
			}, deps.sweepMs ?? SWEEP_MS);
		},
		stop() {
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
		},
	};
}
