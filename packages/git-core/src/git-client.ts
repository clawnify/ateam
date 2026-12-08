import { dirname, resolve } from "node:path";
import simpleGit, {
	type SimpleGit,
	type SimpleGitOptions,
} from "simple-git";
import { USER_GIT_ENV_SIMPLE_GIT_OPTIONS } from "./simple-git-options";

const BASE_OPTIONS = {
	...USER_GIT_ENV_SIMPLE_GIT_OPTIONS,
	// Inactivity kill (timer resets on any stdout/stderr data), NOT wall-clock:
	// a slow-but-alive fetch keeps running; only a truly stalled process dies.
	// Without this, one git call hung on a dead connection or stray prompt never
	// settles and wedges the merge queue's serializer for its repo forever.
	timeout: { block: 5 * 60_000 },
} satisfies Partial<SimpleGitOptions>;

/**
 * A simple-git instance scoped to a single working directory.
 *
 * `GIT_OPTIONAL_LOCKS=0` is the load-bearing detail for a multi-worktree tool:
 * the kanban/diff views poll `git status` across many worktrees while agents
 * are mid-write. Without it, a status read can take or wait on `index.lock`
 * and stall. Every git invocation in git-core goes through here so no worktree
 * can contend on another's locks.
 *
 * `GIT_TERMINAL_PROMPT=0` makes credential-less HTTPS remotes fail fast instead
 * of blocking on a prompt no one can answer (the app has no terminal attached).
 *
 * `abort` swaps that inactivity budget for a WALL-CLOCK cap, for the callers
 * where finishing is optional rather than required (a best-effort refresh on an
 * interactive path). simple-git's abort plugin kills the spawned process when
 * the signal fires, so a stalled network costs the caller's budget, not five
 * minutes. Callers that MUST complete (the merge queue) pass nothing and keep
 * the inactivity semantics.
 *
 * `env` adds variables on top of those, for a caller that points git at
 * somewhere other than the worktree's own index or object store.
 */
export function gitFor(
	worktreePath: string,
	options?: { abort?: AbortSignal; env?: Record<string, string> },
): SimpleGit {
	return simpleGit(worktreePath, {
		...BASE_OPTIONS,
		...(options?.abort && { abort: options.abort }),
	}).env({
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		...options?.env,
	});
}

/**
 * `gitFor` for a task's worktree, which is always the top of its own checkout
 * (`git worktree add` made it). Git is stopped from climbing above it: a task
 * folder that is no longer a worktree (removed by hand or another tool, then
 * recreated by something writing into it) sits inside the project's main
 * checkout, and plain git would walk up into that checkout, reporting its
 * changes as the task's and committing onto whatever branch it has out. With
 * the parent as a ceiling, git there fails as "not a git repository", which
 * every reader already treats as "can't read this worktree".
 *
 * Only for task worktrees: a project may be registered at a subfolder of its
 * repository, where climbing is how git finds the repo.
 */
export function worktreeGit(
	worktreePath: string,
	options?: { abort?: AbortSignal; env?: Record<string, string> },
): SimpleGit {
	return gitFor(worktreePath, {
		...options,
		env: { GIT_CEILING_DIRECTORIES: dirname(resolve(worktreePath)), ...options?.env },
	});
}

/** Run a git command, returning "" instead of throwing (for best-effort reads). */
export async function safeRaw(git: SimpleGit, args: string[]): Promise<string> {
	try {
		return await git.raw(args);
	} catch {
		return "";
	}
}

/** Returns true if a ref exists, false otherwise (never throws). */
export async function refExists(git: SimpleGit, ref: string): Promise<boolean> {
	try {
		// `--quiet` exits 1 with NO stderr on a missing ref, which simple-git
		// reports as success — so the answer must come from stdout (the sha).
		const out = await git.raw(["rev-parse", "--verify", "--quiet", ref]);
		return out.trim().length > 0;
	} catch {
		return false;
	}
}

/**
 * The ref a task's base branch stands for: the pushed `origin/<base>`, or the
 * local branch in a repository without one (a plain folder made a repo has no
 * remote), or null when neither exists. Tasks branch off it, and their changes
 * count against it.
 */
export async function baseRef(git: SimpleGit, baseBranch: string): Promise<string | null> {
	if (await refExists(git, `refs/remotes/origin/${baseBranch}`)) return `origin/${baseBranch}`;
	if (await refExists(git, `refs/heads/${baseBranch}`)) return baseBranch;
	return null;
}
