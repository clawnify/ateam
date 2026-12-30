import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AteamDb } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { createTask } from "@ateam/git-core";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { makeTempRepoPair, type TempRepo } from "../../git-core/test/helpers/temp-repo";
import { FollowUps } from "../src/follow-ups";
import { LoopRunner } from "../src/loops/runner";
import type { Services } from "../src/services";
import { spawnAgentInTask } from "../src/sessions";
import { WorktreeGuard } from "../src/worktree-guard";

// A task's worktree can be removed by something other than Ateam: a disk
// cleanup deletes merged, clean worktrees, which is what a loop's looks like
// between two runs. A terminal opened in a folder that isn't there dies at
// once, so Run now read "run N started" and no agent ran. Real git throughout:
// the launch has to find a checkout on the task's branch.

setDefaultTimeout(20_000);

let git: TempRepo;
let db: AteamDb;
let services: Services;
let projectId: string;
let task: { id: string; branch: string; worktreePath: string };
/** Per launch: its folder, and whether that was a worktree when the PTY opened. */
let launches: { cwd: string; worktree: boolean }[];

beforeEach(async () => {
	git = await makeTempRepoPair();
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	db = drizzle(sqlite, { schema }) as unknown as AteamDb;
	launches = [];
	services = {
		db,
		pty: {
			spawn: (o: { cwd: string }) => {
				launches.push({ cwd: o.cwd, worktree: existsSync(join(o.cwd, ".git")) });
				return "pty";
			},
			has: () => false,
			kill: () => {},
		},
		hooksDir: git.dir,
		notifyScriptPath: join(git.dir, "notify.sh"),
		peerSecret: "test-secret",
		hookPort: 0,
		followUps: new FollowUps(),
		pendingSeeds: new Map(),
		worktreeGuard: new WorktreeGuard(),
		probeAgent: async () => "present" as const,
		refreshPath: async () => false,
		latestSession: async () => ({ ok: true, id: null }),
	} as unknown as Services;
	const project = repo.upsertProject(db, {
		repoPath: git.work,
		name: "Repo",
		defaultBranch: "main",
	});
	if (!project) throw new Error("failed to seed project");
	projectId = project.id;
	const made = await createTask({ repoPath: git.work, name: "Nightly deps" });
	task = repo.createTask(db, { projectId, name: "Nightly deps", ...made });
});
afterEach(async () => {
	await Promise.all(services.pendingSeeds.values());
	await git.cleanup();
});

const removeWorktree = () => git.git.raw(["worktree", "remove", task.worktreePath]);

describe("launching in a task whose worktree was removed", () => {
	it("runs a loop's Run now in the loop's own task, restored and seeded", async () => {
		await writeFile(join(git.work, ".env"), "KEY=1\n");
		const runner = new LoopRunner({
			db,
			sessions: {
				createTask: async () => {
					throw new Error("the loop already has its task");
				},
				spawnAgent: (input) => spawnAgentInTask(services, () => {}, input),
				stopTaskSessions: () => {},
				isTaskAgentLive: () => false,
			},
		});
		runner.start();
		const loopId = runner.createUserLoop({
			templateId: "agent-session",
			name: "Nightly deps",
			projectId,
			config: { prompt: "keep going", agentId: "codex", taskId: task.id },
		})[0]?.id as string;
		await removeWorktree();

		await runner.runNow(loopId);
		runner.stop();

		expect(repo.getLoop(db, loopId)).toMatchObject({ lastStatus: "ok", lastError: null });
		expect(launches).toEqual([{ cwd: task.worktreePath, worktree: true }]);
		await services.pendingSeeds.get(task.id);
		expect(await readFile(join(task.worktreePath, ".env"), "utf8")).toBe("KEY=1\n");
	});

	it("never starts Claude in the stub its own hooks would leave", async () => {
		await removeWorktree();
		await spawnAgentInTask(services, () => {}, {
			taskId: task.id,
			agentId: "claude",
			prompt: "go",
		});
		expect(launches).toEqual([{ cwd: task.worktreePath, worktree: true }]);
	});

	it("restores once for two launches at the same time", async () => {
		await removeWorktree();
		const launch = (agentId: string) =>
			spawnAgentInTask(services, () => {}, { taskId: task.id, agentId, prompt: "go" });
		await Promise.all([launch("codex"), launch("claude")]);
		expect(launches.map((l) => l.worktree)).toEqual([true, true]);
	});

	it("doesn't rebuild for a look: a resume with nothing to do says so instead", async () => {
		await removeWorktree();
		const open = { taskId: task.id, agentId: "claude", resume: true };
		await expect(spawnAgentInTask(services, () => {}, open)).rejects.toThrow(
			/worktree was removed/,
		);
		expect(existsSync(task.worktreePath)).toBe(false);
		expect(launches).toEqual([]);
		// The same resume carrying a message is work: another agent, or the Lead.
		await spawnAgentInTask(services, () => {}, { ...open, prompt: "[Ateam] hello" });
		expect(launches).toEqual([{ cwd: task.worktreePath, worktree: true }]);
	});

	it("puts nothing back in a task whose delete began while the launch was starting", async () => {
		await removeWorktree();
		const launch = spawnAgentInTask(services, () => {}, { taskId: task.id, agentId: "claude" });
		const removal = services.worktreeGuard.remove(task.id, undefined, async () => {
			return existsSync(task.worktreePath);
		});
		await expect(launch).rejects.toThrow();
		expect(await removal).toBe(false);
		expect(launches).toEqual([]);
	});

	it("ends a seed still copying for the worktree that went missing before its own", async () => {
		await writeFile(join(git.work, ".env"), "KEY=1\n");
		const signal = services.worktreeGuard.seedSignal(task.id);
		let ended = false;
		const earlier = new Promise<void>((done) => {
			signal.addEventListener("abort", () =>
				setTimeout(() => {
					ended = !existsSync(task.worktreePath);
					done();
				}, 20),
			);
		});
		services.pendingSeeds.set(task.id, earlier);
		await removeWorktree();
		await spawnAgentInTask(services, () => {}, { taskId: task.id, agentId: "claude" });
		// Over before the worktree was put back, and no longer the task's seed.
		expect(ended).toBe(true);
		const own = services.pendingSeeds.get(task.id);
		expect(own).not.toBe(earlier);
		await own;
		expect(existsSync(join(task.worktreePath, ".env"))).toBe(true);
	});

	it("fails out loud when it can't, with no session left behind", async () => {
		await rm(task.worktreePath, { recursive: true });
		await git.git.raw(["worktree", "prune"]);
		await git.git.raw(["branch", "-D", task.branch]);
		await expect(
			spawnAgentInTask(services, () => {}, { taskId: task.id, agentId: "codex", prompt: "go" }),
		).rejects.toThrow(/folder is gone/);
		expect(launches).toEqual([]);
		expect(repo.listSessionsByTask(db, task.id)).toEqual([]);
	});
});
