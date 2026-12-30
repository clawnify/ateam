import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import simpleGit from "simple-git";
import { GitCoreError } from "../src/errors";
import {
	branchState,
	cloneRepo,
	commit,
	createTask,
	detectDefaultBranch,
	detectMerged,
	diff,
	fileDiff,
	hasBranchCommits,
	initRepository,
	isBranchForName,
	parseGithubRepo,
	parseWorktreeList,
	patches,
	push,
	registerProject,
	removeTask,
	restoreWorktree,
	safeResolveWorktreePath,
	seedWorktree,
	slugify,
	trackingStatus,
	uncommittedCount,
	uncommittedWorkCount,
	updateFromBase,
	updateLocalMain,
} from "../src/index";
import {
	advanceOrigin,
	commitFile,
	makeTempRepoPair,
	squashMergeOnOrigin,
	type TempRepo,
} from "./helpers/temp-repo";

// Real clones and pushes: a test that moves origin several times outlives
// bun's 5s default.
setDefaultTimeout(20_000);

let repo: TempRepo;

beforeEach(async () => {
	repo = await makeTempRepoPair();
});
afterEach(async () => {
	await repo.cleanup();
});

async function porcelainStatus(dir: string): Promise<string> {
	return (await simpleGit(dir).raw(["status", "--porcelain"])).trim();
}
async function headSha(dir: string): Promise<string> {
	return (await simpleGit(dir).revparse(["HEAD"])).trim();
}
async function branchSha(dir: string, branch: string): Promise<string> {
	return (await simpleGit(dir).revparse([branch])).trim();
}

describe("project", () => {
	it("registers a repo and detects the default branch", async () => {
		const info = await registerProject(repo.work);
		expect(info.defaultBranch).toBe("main");
		expect(info.mainWorktreePath).toBe(info.repoPath);
	});

	it("detectDefaultBranch returns main", async () => {
		expect(await detectDefaultBranch(repo.work)).toBe("main");
	});

	it("adds /.ateam/ to .git/info/exclude", async () => {
		await registerProject(repo.work);
		const exclude = await Bun.file(join(repo.work, ".git", "info", "exclude")).text();
		expect(exclude).toContain("/.ateam/");
	});

	it("throws NOT_A_REPO for a non-repo path", async () => {
		await expect(registerProject(repo.dir)).rejects.toMatchObject({
			code: "NOT_A_REPO",
		});
	});
});

// This parse IS the cross-engine identity: the same repo cloned on a Mac and on a
// box is reconciled into one board card by the owner/name read out of each clone's
// origin URL. Two clones of one repo routinely disagree on scheme AND on casing, so
// every shape below has to land on the same pair.
describe("parseGithubRepo", () => {
	const cases: [string, { owner: string; name: string } | null][] = [
		["https://github.com/clawnify/ateam.git", { owner: "clawnify", name: "ateam" }],
		["https://github.com/clawnify/ateam", { owner: "clawnify", name: "ateam" }],
		["https://github.com/clawnify/ateam/", { owner: "clawnify", name: "ateam" }],
		["git@github.com:clawnify/ateam.git", { owner: "clawnify", name: "ateam" }],
		["ssh://git@github.com/clawnify/ateam.git", { owner: "clawnify", name: "ateam" }],
		// Casing is preserved here and folded by the consumer, so BOTH real spellings
		// of this repo survive the parse rather than one of them being lost.
		["https://github.com/clawnify/TaskWindow.git", { owner: "clawnify", name: "TaskWindow" }],
		["https://github.com/clawnify/taskwindow.git", { owner: "clawnify", name: "taskwindow" }],
		// Dots and dashes are legal in both halves.
		["https://github.com/my-org/my.repo.git", { owner: "my-org", name: "my.repo" }],
		// Not GitHub: no identity rather than a wrong one, so these stay their own card.
		["https://gitlab.com/clawnify/ateam.git", null],
		["git@bitbucket.org:clawnify/ateam.git", null],
		["/srv/git/bare.git", null],
		["", null],
	];
	for (const [url, want] of cases) {
		it(`parses ${url || "(empty)"}`, () => {
			expect(parseGithubRepo(url)).toEqual(want);
		});
	}
});

describe("createTask freshness", () => {
	it("branches off the latest origin/<base>, not a stale cached ref", async () => {
		// The clone's refs/remotes/origin/main is now behind the real remote --
		// exactly the state a repo sits in between merges.
		const advanced = await advanceOrigin(repo);
		expect(await branchSha(repo.work, "refs/remotes/origin/main")).not.toBe(advanced);

		const task = await createTask({ repoPath: repo.work, name: "fresh" });

		expect(await headSha(task.worktreePath)).toBe(advanced);
	});

	it("still creates the task when the remote is unreachable", async () => {
		const advanced = await advanceOrigin(repo);
		const cached = await branchSha(repo.work, "refs/remotes/origin/main");
		await simpleGit(repo.work).raw([
			"remote",
			"set-url",
			"origin",
			join(repo.dir, "does-not-exist.git"),
		]);

		const task = await createTask({ repoPath: repo.work, name: "offline" });

		// Falls back to the cached ref instead of failing: creating a task must
		// never require the network.
		expect(await headSha(task.worktreePath)).toBe(cached);
		expect(cached).not.toBe(advanced);
	});
});

describe("createTask isolation", () => {
	/**
	 * A real "create a task" is both calls: createTask makes the worktree, and
	 * seedWorktree carries the gitignored state it needs to RUN. They are split
	 * so the task's row (and its card) can exist before the slow half finishes.
	 */
	async function createAndSeed(name: string) {
		const task = await createTask({ repoPath: repo.work, name });
		await seedWorktree({
			repoPath: repo.work,
			worktreePath: task.worktreePath,
		});
		return task;
	}

	it("creates a co-located worktree without disturbing the main worktree", async () => {
		const headBefore = await simpleGit(repo.work).raw(["symbolic-ref", "HEAD"]);
		const statusBefore = await porcelainStatus(repo.work);

		const task = await createTask({ repoPath: repo.work, name: "Add auth" });

		expect(task.slug).toBe("add-auth");
		expect(task.branch).toBe("add-auth");
		expect(task.baseBranch).toBe("main");
		expect(task.worktreePath).toBe(join(repo.work, ".ateam", "worktrees", "add-auth"));
		expect(existsSync(task.worktreePath)).toBe(true);

		// Main worktree HEAD + working tree byte-for-byte unchanged.
		expect(await simpleGit(repo.work).raw(["symbolic-ref", "HEAD"])).toBe(headBefore);
		expect(await porcelainStatus(repo.work)).toBe(statusBefore);
	});

	it("keeps two tasks mutually isolated", async () => {
		const a = await createTask({ repoPath: repo.work, name: "task a" });
		const b = await createTask({ repoPath: repo.work, name: "task b" });

		await commitFile(a.worktreePath, "a.txt", "a\n", "work in A");

		// B's working tree and branch are untouched by work in A.
		expect(await porcelainStatus(b.worktreePath)).toBe("");
		expect(existsSync(join(b.worktreePath, "a.txt"))).toBe(false);
	});

	it("copies the Supabase link state into the new worktree", async () => {
		// Simulate `supabase link`: the gitignored link cache in the main repo.
		await mkdir(join(repo.work, "supabase", ".temp"), { recursive: true });
		await writeFile(join(repo.work, "supabase", ".temp", "project-ref"), "abcdefghijklmnopqrst");

		const task = await createAndSeed("linked");

		const copied = join(task.worktreePath, "supabase", ".temp", "project-ref");
		expect(existsSync(copied)).toBe(true);
		expect(await Bun.file(copied).text()).toBe("abcdefghijklmnopqrst");
	});

	it("creates the worktree fine when there is no Supabase link", async () => {
		// No supabase/.temp in the repo — task creation must still succeed.
		const task = await createAndSeed("unlinked");
		expect(existsSync(task.worktreePath)).toBe(true);
		expect(existsSync(join(task.worktreePath, "supabase"))).toBe(false);
	});

	it("copies root and nested env files into the new worktree", async () => {
		// Gitignored local secrets that don't ride along on the branch.
		await writeFile(join(repo.work, ".env"), "ROOT=1\n");
		await writeFile(join(repo.work, ".env.local"), "LOCAL=1\n");
		await mkdir(join(repo.work, "apps", "api"), { recursive: true });
		await writeFile(join(repo.work, "apps", "api", ".dev.vars"), "API=2\n");
		// Template files are tracked already — must NOT be copied as a secret.
		await writeFile(join(repo.work, ".env.example"), "ROOT=\n");

		const task = await createAndSeed("envy");

		expect(await Bun.file(join(task.worktreePath, ".env")).text()).toBe("ROOT=1\n");
		expect(await Bun.file(join(task.worktreePath, ".env.local")).text()).toBe("LOCAL=1\n");
		expect(await Bun.file(join(task.worktreePath, "apps", "api", ".dev.vars")).text()).toBe(
			"API=2\n",
		);
		expect(existsSync(join(task.worktreePath, ".env.example"))).toBe(false);
	});

	it("seeds every node_modules into the new worktree, symlinks verbatim", async () => {
		// A monorepo keeps a tree per package, and package stores link between
		// them RELATIVELY. A copy that rewrites those links to absolute paths
		// would point the new worktree back at the source repo.
		await writeFile(join(repo.work, ".gitignore"), "node_modules/\n");
		await mkdir(join(repo.work, "node_modules", ".store", "dep"), {
			recursive: true,
		});
		await writeFile(
			join(repo.work, "node_modules", ".store", "dep", "index.js"),
			"module.exports = 1;\n",
		);
		await symlink(join(".store", "dep"), join(repo.work, "node_modules", "dep"));
		await mkdir(join(repo.work, "apps", "web", "node_modules"), {
			recursive: true,
		});
		await symlink(
			join("..", "..", "..", "node_modules", ".store", "dep"),
			join(repo.work, "apps", "web", "node_modules", "dep"),
		);

		const task = await createAndSeed("seeded");

		expect(
			await Bun.file(join(task.worktreePath, "node_modules", ".store", "dep", "index.js")).text(),
		).toBe("module.exports = 1;\n");
		// The nested tree is cloned too, not just the root one.
		expect(existsSync(join(task.worktreePath, "apps", "web", "node_modules"))).toBe(true);
		// And both links still point where they did, relatively.
		expect(await readlink(join(task.worktreePath, "node_modules", "dep"))).toBe(
			join(".store", "dep"),
		);
		expect(await readlink(join(task.worktreePath, "apps", "web", "node_modules", "dep"))).toBe(
			join("..", "..", "..", "node_modules", ".store", "dep"),
		);
	});

	// A task deleted mid-seed: the seed's writes all `mkdir -p` their parent, so
	// one landing after the delete brings the worktree directory back, holding
	// secrets and dependencies that no task owns.
	it("writes nothing into the worktree once its seed is aborted", async () => {
		await writeFile(join(repo.work, ".gitignore"), "node_modules/\n");
		await writeFile(join(repo.work, ".env"), "SECRET=1\n");
		await mkdir(join(repo.work, "node_modules", "dep"), { recursive: true });
		await writeFile(join(repo.work, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
		const task = await createTask({ repoPath: repo.work, name: "deleted mid seed" });
		await rm(task.worktreePath, { recursive: true, force: true });

		const aborted = new AbortController();
		aborted.abort();
		await seedWorktree({
			repoPath: repo.work,
			worktreePath: task.worktreePath,
			signal: aborted.signal,
		});

		expect(existsSync(task.worktreePath)).toBe(false);
	});

	it("stages dependencies outside the worktree and leaves no scrap behind", async () => {
		// The copy takes ~25s on a real monorepo and the agent no longer waits for
		// it, so a tree copied in place would be visible half-populated — worse
		// than absent, because a partial `node_modules` fails in ways that look
		// like the code's fault. Staging out of tree and renaming in makes the
		// worktree show absent or complete and nothing else.
		await writeFile(join(repo.work, ".gitignore"), "node_modules/\n");
		await mkdir(join(repo.work, "node_modules", "pkg"), { recursive: true });
		await writeFile(join(repo.work, "node_modules", "pkg", "i.js"), "dep\n");

		const task = await createAndSeed("staged");

		// Landed complete...
		expect(await Bun.file(join(task.worktreePath, "node_modules", "pkg", "i.js")).text()).toBe(
			"dep\n",
		);
		// ...and the staging directory, a sibling of the worktree, is gone.
		const worktreesRoot = join(repo.work, ".ateam", "worktrees");
		const leftovers = (await readdir(worktreesRoot)).filter((n) => n.startsWith(".seeding-"));
		expect(leftovers).toEqual([]);
	});

	it("never descends into a nested checkout when seeding", async () => {
		// Another tool's worktrees, or a vendored clone, living inside the repo.
		// Its dependencies and secrets belong to IT, not to this task, and a
		// directory walk cannot tell it has left the repo — which is how 370
		// node_modules trees and 28 unrelated .env files ended up in every new
		// worktree. `git ls-files` stops at the boundary; that is the fix.
		await writeFile(join(repo.work, ".gitignore"), "node_modules/\n");
		await mkdir(join(repo.work, "node_modules", "own"), { recursive: true });
		await writeFile(join(repo.work, "node_modules", "own", "i.js"), "mine\n");
		await writeFile(join(repo.work, ".env"), "MINE=1\n");

		const nested = join(repo.work, "vendor", "other");
		await mkdir(nested, { recursive: true });
		await simpleGit().raw(["init", "-b", "main", nested]);
		await mkdir(join(nested, "node_modules", "theirs"), { recursive: true });
		await writeFile(join(nested, "node_modules", "theirs", "i.js"), "theirs\n");
		await writeFile(join(nested, ".env"), "THEIRS=1\n");

		const task = await createAndSeed("boundary");

		// This repo's own state came across.
		expect(existsSync(join(task.worktreePath, "node_modules", "own"))).toBe(true);
		expect(await Bun.file(join(task.worktreePath, ".env")).text()).toBe("MINE=1\n");
		// The nested checkout's did not — neither its deps nor its secrets.
		expect(existsSync(join(task.worktreePath, "vendor", "other", "node_modules"))).toBe(false);
		expect(existsSync(join(task.worktreePath, "vendor", "other", ".env"))).toBe(false);
	});

	it("creates the worktree fine when nothing is installed", async () => {
		const task = await createAndSeed("no-deps");
		expect(existsSync(task.worktreePath)).toBe(true);
		expect(existsSync(join(task.worktreePath, "node_modules"))).toBe(false);
	});

	it("creates the worktree fine when there are no env files", async () => {
		const task = await createAndSeed("no-env");
		expect(existsSync(task.worktreePath)).toBe(true);
		expect(existsSync(join(task.worktreePath, ".env"))).toBe(false);
	});
	it("allows several tasks with the same name", async () => {
		const a = await createTask({ repoPath: repo.work, name: "same name" });
		const b = await createTask({ repoPath: repo.work, name: "same name" });
		const c = await createTask({ repoPath: repo.work, name: "Same Name!" });

		expect([a.branch, b.branch, c.branch]).toEqual(["same-name", "same-name-2", "same-name-3"]);
		expect([a.slug, b.slug, c.slug]).toEqual(["same-name", "same-name-2", "same-name-3"]);
		for (const t of [a, b, c]) expect(existsSync(t.worktreePath)).toBe(true);
	});

	it("skips a name whose branch survived an earlier task", async () => {
		// Task removed, branch kept (deleteBranch not requested) — the classic
		// "a branch named X already exists" failure.
		const first = await createTask({ repoPath: repo.work, name: "leftover" });
		await removeTask({
			repoPath: repo.work,
			worktreePath: first.worktreePath,
			branch: first.branch,
		});

		const second = await createTask({ repoPath: repo.work, name: "leftover" });
		expect(second.branch).toBe("leftover-2");
		expect(existsSync(second.worktreePath)).toBe(true);
	});

	it("skips a name already taken by a remote branch", async () => {
		await simpleGit(repo.work).raw(["update-ref", "refs/remotes/origin/taken", "HEAD"]);

		const task = await createTask({ repoPath: repo.work, name: "taken" });
		expect(task.branch).toBe("taken-2");
	});
});

describe("updateFromBase", () => {
	it("pulls origin/main into task A but not sibling task B", async () => {
		const a = await createTask({ repoPath: repo.work, name: "task a" });
		const b = await createTask({ repoPath: repo.work, name: "task b" });

		await advanceOrigin(repo, { file: "feature.txt", content: "feat\n" });

		const res = await updateFromBase({
			worktreePath: a.worktreePath,
			baseBranch: "main",
			strategy: "merge",
		});
		expect(res.status).toBe("clean");
		expect(existsSync(join(a.worktreePath, "feature.txt"))).toBe(true);
		expect(existsSync(join(b.worktreePath, "feature.txt"))).toBe(false);
	});

	// A conflicted `git merge` exits 1 with nothing on stderr, which simple-git
	// resolves as success: this used to come back "clean" over a worktree left
	// mid-merge, and the merge queue then merged the PR anyway.
	it.each(["merge", "rebase"] as const)("reports a %s conflict as conflicts", async (strategy) => {
		const t = await createTask({ repoPath: repo.work, name: `clash ${strategy}` });
		await commitFile(t.worktreePath, "README.md", "# task side\n", "task edit");
		await advanceOrigin(repo, { file: "README.md", content: "# main side\n" });

		const res = await updateFromBase({
			worktreePath: t.worktreePath,
			baseBranch: "main",
			strategy,
		});
		expect(res).toEqual({ status: "conflicts", conflicts: ["README.md"] });
	});
});

describe("updateLocalMain — Stage B safety (no GitHub needed)", () => {
	it("mechanism 2: fast-forwards the main worktree when main is checked out there", async () => {
		const newSha = await advanceOrigin(repo);
		// `work` has main checked out, so the direct-ref fetch is refused and we
		// route to ff inside the owning worktree.
		const res = await updateLocalMain(repo.work, "main");
		expect(res.localMainUpdated).toBe(true);
		expect(res.localMainStrategy).toBe("ff-worktree");
		expect(await branchSha(repo.work, "main")).toBe(newSha);
		// Working tree stays clean — a fast-forward, not a clobber.
		expect(await porcelainStatus(repo.work)).toBe("");
	});

	it("mechanism 1: direct ref fast-forward when main is checked out nowhere", async () => {
		// Free up main by detaching the primary checkout (simulating a repo whose
		// primary checkout sits on a feature branch / detached HEAD).
		await simpleGit(repo.work).raw(["checkout", "--detach"]);

		const newSha = await advanceOrigin(repo);
		const res = await updateLocalMain(repo.work, "main");

		expect(res.localMainUpdated).toBe(true);
		expect(res.localMainStrategy).toBe("direct-ref");
		expect(await branchSha(repo.work, "main")).toBe(newSha);
	});

	it("aborts cleanly without clobbering when local main has diverged", async () => {
		// Local divergent commit on work's main.
		const localSha = await commitFile(repo.work, "local.txt", "local\n", "divergent local commit");
		// Remote advances on a different line of history.
		await advanceOrigin(repo, { file: "remote.txt", content: "remote\n" });

		const res = await updateLocalMain(repo.work, "main");

		expect(res.localMainUpdated).toBe(false);
		expect(res.localMainStrategy).toBe("skipped");
		expect(res.reason).toBe("diverged");
		// Local main is exactly where we left it — nothing clobbered.
		expect(await branchSha(repo.work, "main")).toBe(localSha);
		expect(existsSync(join(repo.work, "local.txt"))).toBe(true);
	});
});

describe("initRepository — create a repository here instead", () => {
	it("turns a plain folder into a usable repo (init + gitignore + commit)", async () => {
		const plain = await mkdtemp(join(repo.dir, "plain-"));
		await Bun.write(join(plain, "app.ts"), "console.log('hi')\n");

		await initRepository(plain);

		const info = await registerProject(plain);
		expect(info.defaultBranch).toBe("main");
		expect(existsSync(join(plain, ".gitignore"))).toBe(true);
		// The initial commit exists, so tasks/worktrees can branch immediately.
		const task = await createTask({ repoPath: plain, name: "first" });
		expect(existsSync(join(task.worktreePath, "app.ts"))).toBe(true);
	});

	it("refuses before git init when git has no name and email, so a retry starts clean", async () => {
		const plain = await mkdtemp(join(repo.dir, "plain-"));
		const home = await mkdtemp(join(repo.dir, "home-"));
		const keys = [
			"HOME",
			"GIT_CONFIG_NOSYSTEM",
			"GIT_CONFIG_GLOBAL",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"GIT_AUTHOR_NAME",
			"GIT_AUTHOR_EMAIL",
			"GIT_COMMITTER_NAME",
			"GIT_COMMITTER_EMAIL",
			"EMAIL",
		];
		const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		for (const k of keys) delete process.env[k];
		// No global or system config, and no guessing one from the hostname: what a
		// fresh box is before an account signs in.
		Object.assign(process.env, {
			HOME: home,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "user.useConfigOnly",
			GIT_CONFIG_VALUE_0: "true",
		});
		try {
			await expect(initRepository(plain)).rejects.toMatchObject({ code: "NO_IDENTITY" });
			expect(existsSync(join(plain, ".git"))).toBe(false);
		} finally {
			for (const k of keys) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
		}
	});

	it("keeps an existing .gitignore and refuses to re-init a repo", async () => {
		const plain = await mkdtemp(join(repo.dir, "plain-"));
		await Bun.write(join(plain, ".gitignore"), "custom\n");

		await initRepository(plain);
		expect(await Bun.file(join(plain, ".gitignore")).text()).toBe("custom\n");

		await expect(initRepository(plain)).rejects.toMatchObject({
			code: "ALREADY_A_REPO",
		});
	});
});

describe("detectMerged — external merge detection (no GitHub needed)", () => {
	it("detects a branch merged into origin/main behind Ateam's back", async () => {
		const task = await createTask({ repoPath: repo.work, name: "ext merge" });
		await commitFile(task.worktreePath, "ext.txt", "x\n", "work");
		await push({ worktreePath: task.worktreePath, branch: task.branch });

		// Merge the branch into main remote-side via a throwaway clone — the
		// same end state as `gh pr merge --merge`, which always records a merge
		// commit (--no-ff). Detection keys off that merge commit's parents.
		const clone = await mkdtemp(join(repo.dir, "merge-"));
		await simpleGit().clone(repo.origin, clone);
		const g = simpleGit(clone);
		await g.addConfig("user.email", "tester@ateam.dev");
		await g.addConfig("user.name", "Ateam Tester");
		await g.raw(["fetch", "origin", task.branch]);
		await g.raw(["merge", "--no-ff", "--no-edit", `origin/${task.branch}`]);
		await g.push("origin", "main");

		const res = await detectMerged({
			worktreePath: task.worktreePath,
			branch: task.branch,
			baseBranch: "main",
		});
		expect(res.merged).toBe(true);
	});

	it("reports not-merged while the branch is still ahead of base", async () => {
		const task = await createTask({ repoPath: repo.work, name: "in flight" });
		await commitFile(task.worktreePath, "wip.txt", "w\n", "wip");

		const res = await detectMerged({
			worktreePath: task.worktreePath,
			branch: task.branch,
			baseBranch: "main",
		});
		expect(res.merged).toBe(false);
	});

	it("follows the branch the worktree is on, not the one the task was created with", async () => {
		// An agent (or a loop run) cuts a fresh branch inside its worktree and
		// that branch is the one that gets merged.
		const task = await createTask({ repoPath: repo.work, name: "switched" });
		await simpleGit(task.worktreePath).checkoutLocalBranch("catalog/today");
		await commitFile(task.worktreePath, "cat.txt", "c\n", "catalog");
		await push({ worktreePath: task.worktreePath, branch: "catalog/today" });

		const clone = await mkdtemp(join(repo.dir, "merge-"));
		await simpleGit().clone(repo.origin, clone);
		const g = simpleGit(clone);
		await g.addConfig("user.email", "tester@ateam.dev");
		await g.addConfig("user.name", "Ateam Tester");
		await g.raw(["fetch", "origin", "catalog/today"]);
		await g.raw(["merge", "--no-ff", "--no-edit", "origin/catalog/today"]);
		await g.push("origin", "main");

		const res = await detectMerged({
			worktreePath: task.worktreePath,
			branch: task.branch,
			baseBranch: "main",
		});
		expect(res.merged).toBe(true);
	});

	it("does NOT mistake a fresh branch with no own commits for a merge", async () => {
		// Regression: containment-based detection flagged brand-new branches as
		// merged (their tip is trivially contained in base).
		const task = await createTask({ repoPath: repo.work, name: "untouched" });

		const res = await detectMerged({
			worktreePath: task.worktreePath,
			branch: task.branch,
			baseBranch: "main",
		});
		expect(res.merged).toBe(false);

		// Still not merged after base advances past the stale branch.
		await advanceOrigin(repo);
		const res2 = await detectMerged({
			worktreePath: task.worktreePath,
			branch: task.branch,
			baseBranch: "main",
		});
		expect(res2.merged).toBe(false);
	});
});

describe("restoreWorktree", () => {
	/** A task with a commit of its own, so "on its branch" is distinguishable from main. */
	async function taskWithWork(name = "nightly-deps") {
		const task = await createTask({ repoPath: repo.work, name });
		await commitFile(task.worktreePath, "work.txt", "done\n", "task work");
		const restore = () =>
			restoreWorktree({
				repoPath: repo.work,
				worktreePath: task.worktreePath,
				branch: task.branch,
			});
		return { ...task, sha: await headSha(task.worktreePath), restore };
	}

	it("leaves a worktree that is there alone, uncommitted work included", async () => {
		const task = await taskWithWork();
		await writeFile(join(task.worktreePath, "work.txt"), "in progress\n");
		expect(await task.restore()).toBe(false);
		expect(await readFile(join(task.worktreePath, "work.txt"), "utf8")).toBe("in progress\n");
	});

	it("puts back a worktree removed with git, on the task's branch and commit", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		expect(existsSync(task.worktreePath)).toBe(false);

		expect(await task.restore()).toBe(true);
		expect(await headSha(task.worktreePath)).toBe(task.sha);
		expect((await simpleGit(task.worktreePath).branch()).current).toBe(task.branch);
		expect(await porcelainStatus(task.worktreePath)).toBe("");
	});

	it("puts back a folder deleted by hand, which git still has on record", async () => {
		const task = await taskWithWork();
		await rm(task.worktreePath, { recursive: true });
		expect(await task.restore()).toBe(true);
		expect(await headSha(task.worktreePath)).toBe(task.sha);
	});

	it("rebuilds around a stub, keeping what it held under the branch's own files", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		await mkdir(join(task.worktreePath, ".ateam"), { recursive: true });
		await writeFile(join(task.worktreePath, ".ateam", "loop-state.md"), "run 25 stopped here\n");
		await writeFile(join(task.worktreePath, "work.txt"), "stale\n");

		expect(await task.restore()).toBe(true);
		expect(await headSha(task.worktreePath)).toBe(task.sha);
		expect(await readFile(join(task.worktreePath, ".ateam", "loop-state.md"), "utf8")).toBe(
			"run 25 stopped here\n",
		);
		expect(await readFile(join(task.worktreePath, "work.txt"), "utf8")).toBe("done\n");
		// The stub's own work.txt may be someone's only copy: kept beside, not lost.
		const root = join(task.worktreePath, "..");
		const [kept, ...more] = (await readdir(root)).filter((f) => f.startsWith(".restoring-"));
		expect(more).toEqual([]);
		expect(await readFile(join(root, kept as string, "work.txt"), "utf8")).toBe("stale\n");
	});

	it("keeps a stub's link where the branch has a file, and still brings the rest back", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		await mkdir(task.worktreePath, { recursive: true });
		await writeFile(join(task.worktreePath, "notes.md"), "notes\n");
		await symlink("/nowhere/at-all", join(task.worktreePath, "work.txt"));

		expect(await task.restore()).toBe(true);
		expect(await readFile(join(task.worktreePath, "notes.md"), "utf8")).toBe("notes\n");
		expect(await readFile(join(task.worktreePath, "work.txt"), "utf8")).toBe("done\n");
		const root = join(task.worktreePath, "..");
		const kept = (await readdir(root)).find((f) => f.startsWith(".restoring-"));
		expect(await readlink(join(root, kept as string, "work.txt"))).toBe("/nowhere/at-all");
	});

	it("puts the stub back as it was when its files can't be copied, so a retry has them", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		await mkdir(task.worktreePath, { recursive: true });
		await writeFile(join(task.worktreePath, "notes.md"), "notes\n");
		// A loop may keep a clone of its own in there.
		await mkdir(join(task.worktreePath, "clone", ".git"), { recursive: true });
		await writeFile(join(task.worktreePath, "clone", ".git", "HEAD"), "ref: refs/heads/x\n");
		// Nothing copies a socket or a pipe: stands in for a disk that fills up.
		const pipe = join(task.worktreePath, "pipe");
		execFileSync("mkfifo", [pipe]);

		await expect(task.restore()).rejects.toThrow(/folder is gone/);
		expect((await readdir(task.worktreePath)).sort()).toEqual(["clone", "notes.md", "pipe"]);
		const beside = await readdir(join(task.worktreePath, ".."));
		expect(beside.filter((f) => f.startsWith(".restoring-"))).toEqual([]);

		await rm(pipe);
		expect(await task.restore()).toBe(true);
		expect(existsSync(join(task.worktreePath, "clone", ".git", "HEAD"))).toBe(true);
		expect(await readFile(join(task.worktreePath, "notes.md"), "utf8")).toBe("notes\n");
	});

	it("leaves nothing beside the worktree when the stub held nothing different", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		await mkdir(join(task.worktreePath, ".claude"), { recursive: true });
		await writeFile(join(task.worktreePath, ".claude", "settings.local.json"), "{}\n");
		await writeFile(join(task.worktreePath, "work.txt"), "done\n");

		expect(await task.restore()).toBe(true);
		expect(existsSync(join(task.worktreePath, ".claude", "settings.local.json"))).toBe(true);
		const beside = await readdir(join(task.worktreePath, ".."));
		expect(beside.filter((f) => f.startsWith(".restoring-"))).toEqual([]);
	});

	it("says why it can't, and leaves a stub as it was", async () => {
		const task = await taskWithWork();
		await repo.git.raw(["worktree", "remove", task.worktreePath]);
		await mkdir(task.worktreePath);
		await writeFile(join(task.worktreePath, "notes.md"), "keep me\n");
		// The branch is out somewhere else: a second checkout of it must be refused.
		await repo.git.raw(["worktree", "add", join(repo.dir, "elsewhere"), task.branch]);

		await expect(task.restore()).rejects.toThrow(/folder is gone.*"nightly-deps"/s);
		expect(await readdir(task.worktreePath)).toEqual(["notes.md"]);
		expect(await headSha(join(repo.dir, "elsewhere"))).toBe(task.sha);
	});
});

describe("removeTask", () => {
	it("refuses a dirty worktree instead of deleting it behind git's back", async () => {
		const task = await createTask({ repoPath: repo.work, name: "dirty" });
		await writeFile(join(task.worktreePath, "scratch.txt"), "unsaved\n");

		// removeTask has a rescue path that deletes the directory itself, but it
		// is armed ONLY for git being KILLED mid-removal (the inactivity timeout
		// on a huge worktree). git REFUSING is a different thing entirely, and
		// widening the rescue to cover it would turn every guarded removal into a
		// forced one and destroy uncommitted work.
		await expect(
			removeTask({
				repoPath: repo.work,
				worktreePath: task.worktreePath,
				branch: task.branch,
			}),
		).rejects.toThrow();
		expect(existsSync(join(task.worktreePath, "scratch.txt"))).toBe(true);
	});

	it("removes only the target worktree, leaving siblings intact", async () => {
		const a = await createTask({ repoPath: repo.work, name: "task a" });
		const b = await createTask({ repoPath: repo.work, name: "task b" });

		const res = await removeTask({
			repoPath: repo.work,
			worktreePath: a.worktreePath,
			branch: a.branch,
			deleteBranch: true,
		});

		expect(res.removed).toBe(true);
		expect(existsSync(a.worktreePath)).toBe(false);
		expect(existsSync(b.worktreePath)).toBe(true);

		const list = parseWorktreeList(
			await simpleGit(repo.work).raw(["worktree", "list", "--porcelain"]),
		);
		expect(list.some((w) => w.branch === a.branch)).toBe(false);
		expect(list.some((w) => w.branch === b.branch)).toBe(true);
	});

	it("succeeds when the worktree dir was already deleted from disk", async () => {
		const a = await createTask({ repoPath: repo.work, name: "task gone" });

		// Simulate the user deleting the worktree folder out from under us.
		await rm(a.worktreePath, { recursive: true, force: true });

		const res = await removeTask({
			repoPath: repo.work,
			worktreePath: a.worktreePath,
			branch: a.branch,
			deleteBranch: true,
		});

		expect(res.removed).toBe(true);
		expect(res.branchDeleted).toBe(true);

		// The stale worktree admin entry and the branch are both gone.
		const list = parseWorktreeList(
			await simpleGit(repo.work).raw(["worktree", "list", "--porcelain"]),
		);
		expect(list.some((w) => w.branch === a.branch)).toBe(false);
		const branches = await simpleGit(repo.work).raw(["branch", "--list"]);
		expect(branches.includes(a.branch)).toBe(false);
	});
});

// A task's worktree removed from git while a folder stays at its path (a tool
// writing `.claude/settings.local.json` there recreates it). That folder sits
// inside the main checkout, so plain git walks up into it: the card showed the
// checkout's numbers and a commit would have landed on whatever it had out.
describe("a task folder that is no longer a worktree", () => {
	async function strandedTask() {
		const task = await createTask({ repoPath: repo.work, name: "stranded" });
		await simpleGit(repo.work).raw(["worktree", "remove", "--force", task.worktreePath]);
		await mkdir(join(task.worktreePath, ".claude"), { recursive: true });
		await writeFile(join(task.worktreePath, ".claude", "settings.local.json"), "{}\n");
		// Work in the main checkout that must never be read as the task's.
		await writeFile(join(repo.work, "checkout-only.txt"), "not the task's\n");
		return task;
	}

	it("reads nothing from the checkout it sits in", async () => {
		const task = await strandedTask();
		expect(await uncommittedCount(task.worktreePath)).toBeNull();
		expect(await uncommittedWorkCount(task.worktreePath)).toBeNull();
		expect(await trackingStatus(task.worktreePath)).toBeNull();
		expect(await hasBranchCommits(task.worktreePath, "main")).toBeUndefined();
		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files).toEqual([]);
	});

	it("refuses to commit into the checkout it sits in", async () => {
		const task = await strandedTask();
		const before = await headSha(repo.work);
		await expect(commit({ worktreePath: task.worktreePath, message: "x" })).rejects.toThrow();
		expect(await headSha(repo.work)).toBe(before);
		expect(await porcelainStatus(repo.work)).toContain("checkout-only.txt");
	});

	it("still reads a real worktree", async () => {
		const task = await createTask({ repoPath: repo.work, name: "healthy" });
		await writeFile(join(task.worktreePath, "y.txt"), "y\n");
		expect(await uncommittedCount(task.worktreePath)).toBe(1);
		expect(await uncommittedCount(repo.work)).toBe(0);
	});
});

describe("branchState", () => {
	it("lists the branch's own commits and what is not committed", async () => {
		const task = await createTask({ repoPath: repo.work, name: "handoff state" });
		const empty = await branchState(task.worktreePath, "main");
		expect(empty).toEqual({
			commits: [],
			moreCommits: false,
			uncommitted: [],
			moreUncommitted: false,
		});

		await commitFile(task.worktreePath, "a.txt", "a\n", "add a");
		await commitFile(task.worktreePath, "b.txt", "b\n", "add b");
		await writeFile(join(task.worktreePath, "c.txt"), "c\n");
		const state = await branchState(task.worktreePath, "main");
		expect(state.commits?.map((c) => c.replace(/^[0-9a-f]+ /, ""))).toEqual(["add b", "add a"]);
		expect(state.uncommitted).toEqual(["?? c.txt"]);

		const capped = await branchState(task.worktreePath, "main", 1);
		expect(capped.commits?.length).toBe(1);
		expect(capped.moreCommits).toBe(true);
	});

	it("says null for commits when the base is unknown", async () => {
		const task = await createTask({ repoPath: repo.work, name: "no base" });
		const state = await branchState(task.worktreePath, "no-such-branch");
		expect(state.commits).toBeNull();
		expect(state.uncommitted).toEqual([]);
	});
});

describe("commit & diff", () => {
	it("commits staged changes and reports them in diff", async () => {
		const task = await createTask({ repoPath: repo.work, name: "feature x" });
		await Bun.write(join(task.worktreePath, "x.txt"), "hello\nworld\n");

		const before = await diff({
			worktreePath: task.worktreePath,
			baseBranch: "main",
		});
		expect(before.files.some((f) => f.path === "x.txt")).toBe(true);

		const { sha } = await commit({
			worktreePath: task.worktreePath,
			message: "add x",
		});
		expect(sha).toMatch(/^[0-9a-f]{40}$/);
		expect(await headSha(task.worktreePath)).toBe(sha);

		const after = await diff({
			worktreePath: task.worktreePath,
			baseBranch: "main",
		});
		const x = after.files.find((f) => f.path === "x.txt");
		expect(x?.additions).toBe(2);
	});

	// An agent's freshly created file is untracked: `git diff` is silent on it,
	// so the viewer used to show "+0 -0" and an empty patch for real content.
	it("reports an untracked file's lines and a new-file patch", async () => {
		const task = await createTask({ repoPath: repo.work, name: "new file" });
		await Bun.write(join(task.worktreePath, "notes.md"), "# notes\n\nfirst\nlast without newline");
		await Bun.write(join(task.worktreePath, "blob.bin"), new Uint8Array([0, 1, 2, 3]));

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		const notes = d.files.find((f) => f.path === "notes.md");
		expect(notes).toMatchObject({ untracked: true, additions: 4, deletions: 0, binary: false });
		const blob = d.files.find((f) => f.path === "blob.bin");
		expect(blob).toMatchObject({ untracked: true, additions: 0, binary: true });

		const patch = await fileDiff({
			worktreePath: task.worktreePath,
			file: "notes.md",
			baseBranch: "main",
		});
		expect(patch).toContain("new file mode");
		expect(patch).toContain("+++ b/notes.md");
		expect(patch).toContain("+last without newline");

		// A file git already knows about keeps the ordinary path.
		await Bun.write(join(task.worktreePath, "README.md"), "# temp repo\nmore\n");
		const tracked = await fileDiff({
			worktreePath: task.worktreePath,
			file: "README.md",
			baseBranch: "main",
		});
		expect(tracked).toContain("+more");
		expect(tracked).not.toContain("new file mode");
	});

	// The change steps read every file's patch at once: each one must be exactly
	// what the viewer shows for that file, committed, edited or untracked.
	it("patches every file as fileDiff does", async () => {
		const task = await createTask({ repoPath: repo.work, name: "all patches" });
		await commitFile(task.worktreePath, "feature.ts", "one\ntwo\n", "add feature");
		await Bun.write(join(task.worktreePath, "README.md"), "# temp repo\nedited\n");
		await Bun.write(join(task.worktreePath, "fresh.md"), "brand new\n");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		const files = d.files.map((f) => f.path);
		expect([...files].sort()).toEqual(["README.md", "feature.ts", "fresh.md"]);

		const all = await patches({ worktreePath: task.worktreePath, baseBranch: "main", files });
		expect(all.map((p) => p.path)).toEqual(files);
		for (const { path, patch } of all) {
			expect(patch).toBe(
				await fileDiff({ worktreePath: task.worktreePath, file: path, baseBranch: "main" }),
			);
		}
		const of = (path: string) => all.find((p) => p.path === path)?.patch ?? "";
		expect(of("README.md")).toContain("+edited");
		expect(of("feature.ts")).toContain("+two");
		expect(of("fresh.md")).toContain("new file mode");
	});
});

// A plain folder Ateam made a repository has no remote, so its tasks branch off
// the local base (see createTask): their changes count against that branch.
describe("diff in a repository with no remote", () => {
	it("counts the task's commits and shows each file's patch", async () => {
		const plain = await mkdtemp(join(repo.dir, "plain-"));
		await Bun.write(join(plain, "app.ts"), "console.log('hi')\n");
		await initRepository(plain);
		const task = await createTask({ repoPath: plain, name: "local only" });

		await commitFile(task.worktreePath, "feature.ts", "one\ntwo\n", "add feature");
		await Bun.write(join(task.worktreePath, "app.ts"), "console.log('hi')\nconsole.log('more')\n");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files.find((f) => f.path === "feature.ts")).toMatchObject({
			additions: 2,
			deletions: 0,
		});
		expect(d.files.find((f) => f.path === "app.ts")).toMatchObject({ additions: 1, deletions: 0 });

		const committed = await fileDiff({
			worktreePath: task.worktreePath,
			file: "feature.ts",
			baseBranch: "main",
		});
		expect(committed).toContain("+two");
		const edited = await fileDiff({
			worktreePath: task.worktreePath,
			file: "app.ts",
			baseBranch: "main",
		});
		expect(edited).toContain("+console.log('more')");
	});

	// No base to compare with at all: the counts are the uncommitted edits,
	// staged ones included, and a file's patch has to show the same edits.
	it("shows a staged edit's patch when the base branch doesn't exist", async () => {
		const task = await createTask({ repoPath: repo.work, name: "no base" });
		await Bun.write(join(task.worktreePath, "README.md"), "# temp repo\nstaged\n");
		await simpleGit(task.worktreePath).add("README.md");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "gone" });
		expect(d.files.find((f) => f.path === "README.md")).toMatchObject({ additions: 1 });
		const patch = await fileDiff({
			worktreePath: task.worktreePath,
			file: "README.md",
			baseBranch: "gone",
		});
		expect(patch).toContain("+staged");
	});
});

const lines = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => `${from + i}\n`).join("");

describe("diff after a squash merge", () => {
	it("stops counting what already landed, even after base edits the same files", async () => {
		// base has a 20-line file; the branch appends to it and adds a new file.
		await advanceOrigin(repo, { file: "big.txt", content: lines(1, 20) });
		await simpleGit(repo.work).pull("origin", "main");
		const task = await createTask({ repoPath: repo.work, name: "squashed" });
		await commitFile(task.worktreePath, "big.txt", lines(1, 30), "append");
		await commitFile(task.worktreePath, "added.txt", "a\nb\n", "add");
		await push({ worktreePath: task.worktreePath, branch: task.branch });
		await squashMergeOnOrigin(repo, task.branch);

		// Until origin/main is fetched the merge is invisible: that is what the
		// server's freshenBase is for.
		const stale = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(stale.files.map((f) => f.path)).toEqual(["added.txt", "big.txt"]);

		await simpleGit(task.worktreePath).fetch("origin", "main");
		const landed = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(landed.files).toEqual([]);

		// Base moves on: a different region of the file the branch extended,
		// and the file the branch created (an add/add conflict for merge-tree).
		await advanceOrigin(repo, { file: "big.txt", content: `ONE\n${lines(2, 30)}` });
		await advanceOrigin(repo, { file: "added.txt", content: "a\nb\nc\n" });
		await simpleGit(task.worktreePath).fetch("origin", "main");
		const later = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(later.files).toEqual([]);

		// Work done after the merge counts, and only that work.
		await Bun.write(join(task.worktreePath, "big.txt"), `${lines(1, 30)}31\n`);
		const after = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(after.files).toMatchObject([{ path: "big.txt", additions: 1, deletions: 0 }]);
		const patch = await fileDiff({
			worktreePath: task.worktreePath,
			file: "big.txt",
			baseBranch: "main",
		});
		expect(patch).toContain("+31");
		expect(patch).not.toContain("+21");
	});

	// A name git could read as a glob, like a route file [id].tsx.
	it.each([
		"hooks.txt",
		"[id].txt",
	])("hides a landed file when base moved code around its lines and the merge applies them twice (%s)", async (file) => {
		// The branch inserts a block after "two". The squash lands it, then base
		// moves that block to the end of the file. Against the old fork point the
		// merge sees two separate inserts, merges cleanly, and adds the block a
		// second time: the file differs from base without conflicting.
		const before = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
		await advanceOrigin(repo, { file, content: before });
		await simpleGit(repo.work).pull("origin", "main");
		const task = await createTask({ repoPath: repo.work, name: "moved" });
		await commitFile(task.worktreePath, file, "one\ntwo\nX\nthree\nfour\nfive\nsix\nseven\n", "x");
		await push({ worktreePath: task.worktreePath, branch: task.branch });
		await squashMergeOnOrigin(repo, task.branch);
		await advanceOrigin(repo, { file, content: `${before}X\n` });
		await simpleGit(task.worktreePath).fetch("origin", "main");

		const later = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(later.files).toEqual([]);

		// Work done after the merge still counts.
		await Bun.write(
			join(task.worktreePath, file),
			"one\ntwo\nX\nthree\nfour\nfive\nsix\nseven\nY\n",
		);
		const after = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(after.files).toMatchObject([{ path: file, additions: 1, deletions: 0 }]);
	});

	it("keeps counting a file base once held and then reverted to the fork's content", async () => {
		// base lands the branch's change, then reverts it. The branch's work is
		// not on base, so the file stays: base held its blob once, but not now.
		const file = "reverted.txt";
		await advanceOrigin(repo, { file, content: "A\n" });
		await simpleGit(repo.work).pull("origin", "main");
		const task = await createTask({ repoPath: repo.work, name: "reverted" });
		await commitFile(task.worktreePath, file, "B\n", "b");
		await advanceOrigin(repo, { file, content: "B\n" });
		await advanceOrigin(repo, { file, content: "A\n" });
		await simpleGit(task.worktreePath).fetch("origin", "main");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files).toMatchObject([{ path: file, additions: 1, deletions: 1 }]);
	});

	it("leaves an unmerged branch's counts alone, conflicts included", async () => {
		await advanceOrigin(repo, { file: "big.txt", content: lines(1, 20) });
		await simpleGit(repo.work).pull("origin", "main");
		const task = await createTask({ repoPath: repo.work, name: "in flight" });
		await commitFile(task.worktreePath, "big.txt", `${lines(1, 19)}MINE\n`, "mine");
		await commitFile(task.worktreePath, "new.txt", "n\n", "new");
		// base rewrites the same line: a genuine conflict, still the branch's work.
		await advanceOrigin(repo, { file: "big.txt", content: `${lines(1, 19)}THEIRS\n` });
		await simpleGit(task.worktreePath).fetch("origin", "main");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files).toMatchObject([
			{ path: "big.txt", additions: 1, deletions: 1 },
			{ path: "new.txt", additions: 1, deletions: 0 },
		]);
	});

	it("counts committed and uncommitted edits to the same file together", async () => {
		const task = await createTask({ repoPath: repo.work, name: "both" });
		await commitFile(task.worktreePath, "n.txt", lines(1, 5), "five");
		await Bun.write(join(task.worktreePath, "n.txt"), lines(1, 6));

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files).toMatchObject([{ path: "n.txt", additions: 6, deletions: 0 }]);
	});
});

describe("diff with uncommitted work that already landed", () => {
	it("drops what base already has, keeps what it doesn't", async () => {
		// The shape that left +1706 on a clawnify card: an agent sets WIP aside
		// as a commit, the same work merges from other branches, and
		// `reset HEAD~1` leaves all of it uncommitted on the old base.
		await advanceOrigin(repo, { file: "doc.md", content: lines(1, 20) });
		await simpleGit(repo.work).pull("origin", "main");
		const task = await createTask({ repoPath: repo.work, name: "wip" });
		const w = (file: string, content: string) => Bun.write(join(task.worktreePath, file), content);
		await w("doc.md", `MINE\n${lines(2, 20)}`);
		await w("added.txt", "same\n");
		await w("view.txt", "v1\n");
		await w("20261024_defaults.sql", "select 1;\n");
		await w("mine.txt", "only here\n");

		// base: the same line edit, then an unrelated one in the same file; the
		// same new file; an older version of a file base has since changed; and
		// the migration under a new name.
		await advanceOrigin(repo, { file: "doc.md", content: `MINE\n${lines(2, 20)}` });
		await advanceOrigin(repo, { file: "doc.md", content: `MINE\n${lines(2, 19)}END\n` });
		await advanceOrigin(repo, { file: "added.txt", content: "same\n" });
		await advanceOrigin(repo, { file: "view.txt", content: "v1\n" });
		await advanceOrigin(repo, { file: "view.txt", content: "v2\n" });
		await advanceOrigin(repo, { file: "20261025_defaults.sql", content: "select 1;\n" });
		await simpleGit(task.worktreePath).fetch("origin", "main");

		const status = await porcelainStatus(task.worktreePath);
		const objects = await simpleGit(task.worktreePath).raw(["count-objects"]);
		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files.map((f) => f.path)).toEqual(["20261024_defaults.sql", "mine.txt"]);
		expect(
			await fileDiff({ worktreePath: task.worktreePath, file: "doc.md", baseBranch: "main" }),
		).toBe("");

		// The snapshot left no trace: same status, no objects in the repo.
		expect(await porcelainStatus(task.worktreePath)).toBe(status);
		expect(await simpleGit(task.worktreePath).raw(["count-objects"])).toBe(objects);
	});

	it("leaves an untracked file over the snapshot cap counted", async () => {
		const big = "x".repeat(1024 * 1024 + 1);
		const task = await createTask({ repoPath: repo.work, name: "big" });
		await Bun.write(join(task.worktreePath, "big.bin"), big);
		await advanceOrigin(repo, { file: "big.bin", content: big });
		await simpleGit(task.worktreePath).fetch("origin", "main");

		const d = await diff({ worktreePath: task.worktreePath, baseBranch: "main" });
		expect(d.files.map((f) => f.path)).toEqual(["big.bin"]);
	});
});

describe("path safety", () => {
	it("safeResolveWorktreePath rejects traversal", () => {
		expect(() => safeResolveWorktreePath("/repo", "../../evil")).toThrow(GitCoreError);
	});

	it("slugify neutralizes traversal characters", () => {
		expect(slugify("../../evil")).toBe("evil");
		expect(slugify("Add Auth!!")).toBe("add-auth");
	});

	// A task named from its prompt is renamed once; peers holding the first name
	// find it through the branch, and a repeated name must stay ambiguous.
	it("isBranchForName matches the name's slug and its repeat suffixes only", () => {
		expect(isBranchForName("on-sidebar-collapsed-i-am-not", "on sidebar collapsed I am not")).toBe(
			true,
		);
		expect(
			isBranchForName("on-sidebar-collapsed-i-am-not-2", "on sidebar collapsed I am not"),
		).toBe(true);
		expect(
			isBranchForName("on-sidebar-collapsed-i-am-not-v2", "on sidebar collapsed I am not"),
		).toBe(false);
		expect(isBranchForName("on-sidebar-collapsed", "on sidebar collapsed I am not")).toBe(false);
		expect(isBranchForName("anything", "!!!")).toBe(false);
	});
});

describe("cloneRepo — gh fallback (no GitHub needed)", () => {
	const GH_URL = "https://github.com/acme/demo.git";
	let savedEnv: Record<string, string | undefined>;

	// A fake `gh` that always fails (an unauthenticated gh, e.g. an engine
	// process on a boxd box, where GH_TOKEN only exists in login shells), plus a
	// git URL rewrite so the fallback `git clone` resolves to the local bare
	// origin instead of the network.
	beforeEach(async () => {
		const bin = join(repo.dir, "fake-bin");
		await mkdir(bin);
		await writeFile(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
		await chmod(join(bin, "gh"), 0o755);
		savedEnv = {
			PATH: process.env.PATH,
			GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
			GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
			GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
		};
		process.env.PATH = `${bin}:${process.env.PATH}`;
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = `url.${repo.origin}.insteadOf`;
		process.env.GIT_CONFIG_VALUE_0 = GH_URL;
	});
	afterEach(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it("falls back to plain git clone when gh fails", async () => {
		const dest = join(repo.dir, "cloned");
		await cloneRepo(GH_URL, dest);
		expect(existsSync(join(dest, "README.md"))).toBe(true);
	});

	it("throws GH_FAILED when git fails too", async () => {
		process.env.GIT_CONFIG_KEY_0 = `url.${join(repo.dir, "nowhere.git")}.insteadOf`;
		await expect(cloneRepo(GH_URL, join(repo.dir, "cloned"))).rejects.toMatchObject({
			code: "GH_FAILED",
		});
	});
});
