import { Database } from "bun:sqlite";
import { describe, expect, it, setSystemTime } from "bun:test";
import { type AteamDb, bootstrap, repo } from "@ateam/db";
import type { GitStatusSnapshot } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { createWorktreeSweep, PROBE_THROTTLE_MS } from "../src/worktree-sweep";

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

function makeTask(db: AteamDb, name: string, patch: Partial<schema.NewTask> = {}): schema.Task {
	const project =
		repo.listProjects(db)[0] ?? repo.upsertProject(db, { repoPath: "/tmp/repo", name: "repo" });
	if (!project) throw new Error("expected project");
	const task = repo.createTask(db, {
		projectId: project.id,
		name,
		slug: name,
		branch: `feat/${name}`,
		baseBranch: "main",
		worktreePath: `/tmp/repo/.ateam/worktrees/${name}`,
		column: "review",
	});
	const updated = repo.updateTask(db, task.id, patch);
	if (!updated) throw new Error("expected task");
	return updated;
}

function fakeSnapshot(dirty: number): GitStatusSnapshot {
	return {
		hasBranchCommits: dirty > 0,
		ahead: 0,
		behind: 0,
		dirty,
		uncommitted: dirty,
		additions: dirty * 10,
		deletions: 0,
		updatedAt: Date.now(),
	};
}

describe("createWorktreeSweep", () => {
	it("throttles back-to-back refresh() calls but honors { force: true }", async () => {
		const db = createTestDb();
		const task = makeTask(db, "force-test");
		let probes = 0;
		const updated: string[] = [];

		const sweep = createWorktreeSweep({
			db,
			onTaskUpdated: (id) => updated.push(id),
			isLive: () => true,
			fetchBase: async () => {},
			computeGitStatus: async () => fakeSnapshot(++probes),
			detectMerged: async () => ({ merged: false, state: null, prNumber: null, prUrl: null }),
		});

		const first = await sweep.refresh(task.id);
		expect(first?.dirty).toBe(1);
		expect(probes).toBe(1);

		// Immediate second call without force hits the interactive throttle.
		const throttled = await sweep.refresh(task.id);
		expect(throttled?.dirty).toBe(1);
		expect(probes).toBe(1);

		// Explicit state-changing event bypasses the cooldown.
		const forced = await sweep.refresh(task.id, { force: true });
		expect(forced?.dirty).toBe(2);
		expect(probes).toBe(2);
		expect(updated).toEqual([task.id, task.id]);
	});

	it("recomputes git status on every forced refresh but asks about the PR once a minute", async () => {
		const db = createTestDb();
		const task = makeTask(db, "pr-floor-test");
		let gitProbes = 0;
		let prLookups = 0;
		const sweep = createWorktreeSweep({
			db,
			onTaskUpdated: () => {},
			isLive: () => true,
			fetchBase: async () => {},
			computeGitStatus: async () => fakeSnapshot(++gitProbes),
			detectMerged: async () => {
				prLookups++;
				return { merged: false, state: null, prNumber: null, prUrl: null };
			},
		});

		// Three turns ending in quick succession: git is read each time, GitHub once.
		await sweep.refresh(task.id, { force: true });
		await sweep.refresh(task.id, { force: true });
		await sweep.refresh(task.id, { force: true });
		expect(gitProbes).toBe(3);
		expect(prLookups).toBe(1);

		// Past the floor the next forced refresh asks again.
		setSystemTime(new Date(Date.now() + PROBE_THROTTLE_MS + 1));
		try {
			await sweep.refresh(task.id, { force: true });
		} finally {
			setSystemTime();
		}
		expect(gitProbes).toBe(4);
		expect(prLookups).toBe(2);
	});

	const tick = () => new Promise((r) => setTimeout(r, 10));

	function gatedSweep(db: AteamDb, counter: { probes: number }) {
		let release = () => {};
		let gate = new Promise<void>((r) => {
			release = r;
		});
		const sweep = createWorktreeSweep({
			db,
			onTaskUpdated: () => {},
			isLive: () => true,
			fetchBase: async () => {},
			computeGitStatus: async () => {
				const n = ++counter.probes;
				await gate;
				return fakeSnapshot(n);
			},
			detectMerged: async () => ({ merged: false, state: null, prNumber: null, prUrl: null }),
		});
		return {
			sweep,
			// Let the probe that is waiting finish; later probes wait on a new gate.
			open: () => {
				release();
				gate = new Promise<void>((r) => {
					release = r;
				});
			},
		};
	}

	it("shares one in-flight probe between concurrent plain refresh() calls", async () => {
		const db = createTestDb();
		const task = makeTask(db, "dedupe-test");
		const counter = { probes: 0 };
		const { sweep, open } = gatedSweep(db, counter);

		const p1 = sweep.refresh(task.id, { force: true });
		const p2 = sweep.refresh(task.id);
		await tick(); // the probe is now waiting at its gate
		open();
		const [r1, r2] = await Promise.all([p1, p2]);

		expect(counter.probes).toBe(1);
		expect(r1?.dirty).toBe(1);
		expect(r2?.dirty).toBe(1);
	});

	it("probes once more when a forced refresh lands during a probe that may predate it", async () => {
		const db = createTestDb();
		const task = makeTask(db, "trailing-test");
		const counter = { probes: 0 };
		const { sweep, open } = gatedSweep(db, counter);

		const first = sweep.refresh(task.id, { force: true });
		// Two state changes (say a Stop and a commit) while the first probe reads git.
		const second = sweep.refresh(task.id, { force: true });
		const third = sweep.refresh(task.id, { force: true });
		await tick(); // the first probe is now waiting at its gate
		open(); // first probe ends
		await tick(); // the trailing probe starts and waits at the new gate
		open(); // the trailing probe ends
		const [r1, r2, r3] = await Promise.all([first, second, third]);

		expect(counter.probes).toBe(2); // not 3: the two forced calls share the trailing probe
		expect(r1?.dirty).toBe(1);
		expect(r2?.dirty).toBe(2);
		expect(r3?.dirty).toBe(2);
	});

	it("sweeps idle live tasks while skipping actively running live tasks", async () => {
		const db = createTestDb();
		const idleLive = makeTask(db, "idle-live", { agentStatus: "idle" });
		const runningLive = makeTask(db, "running-live", { agentStatus: "running" });
		const shellLive = makeTask(db, "shell-live", { agentStatus: null });
		const probedPaths: string[] = [];

		const sweep = createWorktreeSweep({
			db,
			onTaskUpdated: () => {},
			isLive: () => true,
			sweepMs: 15,
			fetchBase: async () => {},
			computeGitStatus: async (worktreePath) => {
				probedPaths.push(worktreePath);
				return fakeSnapshot(1);
			},
			detectMerged: async () => ({ merged: false, state: null, prNumber: null, prUrl: null }),
		});

		sweep.start();
		await new Promise((r) => setTimeout(r, 50));
		sweep.stop();

		expect(probedPaths).toContain(idleLive.worktreePath);
		expect(probedPaths).toContain(shellLive.worktreePath);
		expect(probedPaths).not.toContain(runningLive.worktreePath);
	});
});
