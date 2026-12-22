import type { AteamDb, MergeStatus, Task } from "@ateam/db";
import { repo } from "@ateam/db";
import {
	findPr,
	type MergeStrategy,
	mergeViaPR,
	normalizeWorktreePath,
	type PrStatus,
	prStatus,
	SerialQueue,
	updateFromBase,
} from "@ateam/git-core";

export interface MergeJobInput {
	task: Task;
	repoPath: string;
	strategy: MergeStrategy;
	/** How to absorb the (possibly just-merged) base before merging. */
	updateStrategy: "merge" | "rebase";
	deleteRemoteBranch: boolean;
	/**
	 * The pull request that was asked for by a terminal's `gh pr merge`. The job
	 * merges whatever the worktree's branch has when it leaves the queue, so it
	 * stops if that is no longer this one. The Merge button names none.
	 */
	prNumber?: number;
	/**
	 * Re-verify checks are still green when the job leaves the queue. Set by the
	 * auto-merge-when-green loop: its gate samples CI at ENQUEUE time, and the PR
	 * can turn red (or gain commits) while queued behind other merges. Manual
	 * merges (button / gh shim) leave this off — a human saying "merge" is an
	 * explicit override, same as today.
	 */
	verifyChecksGreen?: boolean;
}

export type MergeJobResult =
	| { ok: true; prNumber: number | null; prUrl: string | null }
	| { ok: false; reason: "conflict"; conflicts: string[] }
	| { ok: false; reason: "busy" }
	| { ok: false; reason: "not-mergeable"; message: string }
	| { ok: false; reason: "error"; message: string };

/**
 * Decide whether a queued merge job may proceed, from the PR's state as read
 * the moment the job leaves the queue (the enqueue-time verdict may be stale).
 *
 * Always blocked: CLOSED (merging is pointless) and draft (GitHub rejects the
 * merge, and letting it fail re-enqueues the job in an endless retry loop).
 * MERGED proceeds — mergeViaPR detects it and just syncs the board. NONE
 * proceeds — the button flow may be creating the branch's first PR.
 *
 * With `verifyChecksGreen` (loop-originated jobs), an OPEN PR must also still
 * have passing checks and not be definitively CONFLICTING. UNKNOWN mergeability
 * is transient (GitHub recomputing) and does not block.
 */
export function preMergeGate(
	pr: PrStatus,
	verifyChecksGreen: boolean,
): { proceed: true } | { proceed: false; message: string } {
	if (pr.state === "CLOSED") return { proceed: false, message: "PR is closed" };
	if (pr.isDraft) return { proceed: false, message: "PR is a draft" };
	if (verifyChecksGreen && pr.state === "OPEN") {
		if (pr.checks !== "passing" || pr.mergeable === "CONFLICTING") {
			return {
				proceed: false,
				message: `checks ${pr.checks}, mergeable ${pr.mergeable}`,
			};
		}
	}
	return { proceed: true };
}

/**
 * The task's own pull request, when that is what a terminal's `gh pr merge` asked
 * for, else null. "Own" is the one of the branch checked out in the task's
 * worktree, since that worktree is what the queue updates, pushes and merges. A
 * command typed in another checkout (a second worktree, another repository), or
 * naming another pull request, is not. gh itself resolves what was named (a
 * number, URL or branch), and the URLs are compared: numbers repeat across
 * repositories.
 */
export async function ownPullRequest(
	worktreePath: string,
	asked: { pr?: string; worktree?: string },
): Promise<number | null> {
	if (!asked.worktree) return null;
	if (normalizeWorktreePath(asked.worktree) !== normalizeWorktreePath(worktreePath)) return null;
	const [own, named] = await Promise.all([
		findPr(worktreePath),
		asked.pr ? findPr(worktreePath, asked.pr) : undefined,
	]);
	if (!own || (asked.pr && named?.url !== own.url)) return null;
	return own.number;
}

export interface MergeQueueDeps {
	db: AteamDb;
	/** Notify the renderer a task row changed (column/mergeStatus/pr fields). */
	onTaskUpdated: (taskId: string) => void;
}

/**
 * Serializes merges so two task branches targeting the SAME base never race.
 * Without this, both `gh pr merge` at once — whoever wins moves the base, and
 * the loser hits a diverged base or hands the agent a conflict. Here they queue
 * by `${repoPath}::${baseBranch}`: each job absorbs the freshly-merged base
 * (auto-update-then-retry) before merging, so the second branch only ever stops
 * on a *genuine* code conflict. Branches targeting different bases stay parallel.
 *
 * Intake is unified: the in-app Merge button (IPC) and an agent's terminal
 * `gh pr merge` (routed in via the gh shim → hook server) both call `enqueue`.
 */
export class MergeQueue {
	private readonly queue = new SerialQueue();
	/**
	 * Tasks with a job queued or running in THIS process. The source of truth for
	 * "busy", not the row's `mergeStatus`: that column outlives the process (a
	 * restart mid-merge would leave `merging` forever) and also holds the parked
	 * `conflict`, and either used to refuse every later merge of the task.
	 */
	private readonly inFlight = new Set<string>();

	constructor(private readonly deps: MergeQueueDeps) {
		// Nothing is in flight in a fresh process; a stale badge would lie.
		repo.clearStaleMergeStatuses(deps.db);
	}

	private key(repoPath: string, baseBranch: string): string {
		return `${repoPath}::${baseBranch}`;
	}

	/** Tasks queued or merging against this base (0 when idle). */
	depth(repoPath: string, baseBranch: string): number {
		return this.queue.depth(this.key(repoPath, baseBranch));
	}

	/** Any merge queued or running, against any base. */
	busy(): boolean {
		return this.inFlight.size > 0;
	}

	/**
	 * Enqueue a merge. Returns once this task's merge settles. The task is marked
	 * `queued` synchronously (visible on the board immediately), then flips to
	 * `updating`/`merging` as it leaves the queue. A task already in flight is
	 * not re-enqueued; one parked on `conflict` is, so the retry after resolving
	 * it goes through.
	 */
	enqueue(input: MergeJobInput): Promise<MergeJobResult> {
		const { task } = input;
		if (this.inFlight.has(task.id)) {
			// Already queued/updating/merging — double-click or shim+UI overlap.
			return Promise.resolve({ ok: false, reason: "busy" });
		}
		this.inFlight.add(task.id);
		this.setStatus(task.id, "queued");
		return this.queue
			.enqueue(this.key(input.repoPath, task.baseBranch), () => this.runJob(input))
			.finally(() => this.inFlight.delete(task.id));
	}

	private async runJob(input: MergeJobInput): Promise<MergeJobResult> {
		const { task, db } = { task: input.task, db: this.deps.db };
		try {
			// The PR may have changed while this job sat in the queue — re-read it
			// before touching anything. Skipping here (instead of letting GitHub
			// reject the merge later) keeps a drafted/closed PR from being endlessly
			// re-enqueued with a base-update push on every pass.
			const pr = await prStatus(task.worktreePath);
			if (input.prNumber != null && pr.prNumber !== input.prNumber) {
				this.setStatus(task.id, null);
				const found = pr.prNumber == null ? "no pull request" : `PR #${pr.prNumber}`;
				return {
					ok: false,
					reason: "not-mergeable",
					message: `asked for PR #${input.prNumber}, but this worktree's branch now has ${found}`,
				};
			}
			const gate = preMergeGate(pr, input.verifyChecksGreen === true);
			if (!gate.proceed) {
				this.setStatus(task.id, null);
				return { ok: false, reason: "not-mergeable", message: gate.message };
			}

			// Absorb the base first. If an earlier queued merge just advanced it,
			// this is where that lands; if the base is unchanged it's a clean no-op.
			this.setStatus(task.id, "updating");
			const upd = await updateFromBase({
				worktreePath: task.worktreePath,
				baseBranch: task.baseBranch,
				strategy: input.updateStrategy,
			});
			if (upd.status === "conflicts") {
				// A real code conflict — leave the in-progress merge/rebase in the
				// worktree for resolution and surface it on the board.
				repo.updateTask(db, task.id, {
					mergeStatus: "conflict",
					column: "needs_attention",
					isUnread: true,
				});
				this.deps.onTaskUpdated(task.id);
				return { ok: false, reason: "conflict", conflicts: upd.conflicts };
			}

			this.setStatus(task.id, "merging");
			const res = await mergeViaPR({
				repoPath: input.repoPath,
				worktreePath: task.worktreePath,
				branch: task.branch,
				baseBranch: task.baseBranch,
				strategy: input.strategy,
				deleteRemoteBranch: input.deleteRemoteBranch,
			});
			repo.updateTask(db, task.id, {
				column: "merged",
				prNumber: res.prNumber ?? null,
				prUrl: res.prUrl ?? null,
				prState: "merged",
				mergeStatus: null,
			});
			this.deps.onTaskUpdated(task.id);
			return { ok: true, prNumber: res.prNumber, prUrl: res.prUrl };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// Clear the badge; the task stays where it was so it can be retried.
			repo.updateTask(db, task.id, { mergeStatus: null });
			this.deps.onTaskUpdated(task.id);
			return { ok: false, reason: "error", message };
		}
	}

	private setStatus(taskId: string, mergeStatus: MergeStatus | null): void {
		repo.updateTask(this.deps.db, taskId, { mergeStatus });
		this.deps.onTaskUpdated(taskId);
	}
}
