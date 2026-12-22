import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AteamDb } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import type { Effort } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { LoopRunner, nextCronRun } from "../src/loops/runner";
import { readLoopNotes } from "../src/loops/templates";
import type { LoopDefinition } from "../src/loops/types";

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

/** A self-paced def with cadence long enough that no background timer fires
 *  during the test — every run is driven explicitly through `runNow`. */
function makeDef(id: string, run: LoopDefinition["run"]): LoopDefinition {
	return {
		id,
		title: `Loop ${id}`,
		description: "test loop",
		scope: "global",
		cadence: { mode: "self_paced", minMs: 60_000, maxMs: 120_000 },
		run,
	};
}

let db: AteamDb;

/** Everything the fake session layer records, for assertions. */
interface SessionLog {
	created: { projectId: string; name: string }[];
	spawned: {
		taskId: string;
		agentId: string;
		prompt: string;
		yolo?: boolean;
		model?: string;
		effort?: Effort;
	}[];
	stopped: string[];
	/** Task names that make the fake createTask throw (branch-collision sim). */
	failNames: Set<string>;
	/** Makes the fake spawnAgent throw, as the real one does when the agent's
	 *  CLI is missing from the machine (see spawnAgentInTask). */
	failSpawn: boolean;
	liveTasks: Set<string>;
	/** Where created tasks get a real worktree folder; unset, the path is only a name. */
	worktreeRoot?: string;
}

function makeLog(): SessionLog {
	return {
		created: [],
		spawned: [],
		stopped: [],
		failNames: new Set(),
		failSpawn: false,
		liveTasks: new Set(),
	};
}

/** Fake session ops: record calls and create real task rows, so the
 *  agent-session template's liveness/link checks see real state. */
function makeRunner(
	log: SessionLog = makeLog(),
	onChanged?: () => void,
	paused?: () => boolean,
): LoopRunner {
	return new LoopRunner({
		db,
		onChanged,
		paused,
		sessions: {
			createTask: async (input) => {
				if (log.failNames.has(input.name)) throw new Error(`branch exists: ${input.name}`);
				log.created.push(input);
				const worktreePath = log.worktreeRoot
					? join(log.worktreeRoot, `loop-t-${log.created.length}`)
					: `/tmp/loop-t-${log.created.length}`;
				if (log.worktreeRoot) mkdirSync(worktreePath, { recursive: true });
				const task = repo.createTask(db, {
					projectId: input.projectId,
					name: input.name,
					slug: `t-${log.created.length}`,
					branch: `loop/t-${log.created.length}`,
					baseBranch: "main",
					worktreePath,
				});
				return { taskId: task.id };
			},
			spawnAgent: async (input) => {
				if (log.failSpawn) throw new Error("Claude Code isn't installed here");
				log.spawned.push(input);
				const terminalId = `term-${log.spawned.length}`;
				// Mirror spawnAgentInTask: a launch records a session row, which is
				// what the template's liveness check reads.
				repo.createSession(db, {
					taskId: input.taskId,
					agentId: input.agentId,
					terminalId,
					cwd: `/tmp/${input.taskId}`,
				});
				return { terminalId };
			},
			stopTaskSessions: (taskId) => {
				log.stopped.push(taskId);
			},
			isTaskAgentLive: (taskId) => log.liveTasks.has(taskId),
		},
	});
}

function seedProject(): string {
	const p = repo.upsertProject(db, {
		repoPath: "/tmp/repo",
		name: "Repo",
		defaultBranch: "main",
	});
	if (!p) throw new Error("failed to seed project");
	return p.id;
}

beforeEach(() => {
	db = createTestDb();
});

describe("LoopRunner", () => {
	it("instantiates a registered loop and lists it as enabled", () => {
		const runner = makeRunner();
		runner.register(makeDef("a", async () => ({ summary: "ok" })));
		runner.start();

		const loops = runner.describe();
		expect(loops).toHaveLength(1);
		expect(loops[0]).toMatchObject({ id: "a", enabled: true, runs: 0 });
		runner.stop();
	});

	it("runNow executes the run and records telemetry", async () => {
		let calls = 0;
		const runner = makeRunner();
		runner.register(
			makeDef("a", async () => {
				calls++;
				return { summary: `run ${calls}` };
			}),
		);
		runner.start();

		await runner.runNow("a");
		expect(calls).toBe(1);
		const [loop] = runner.describe();
		expect(loop.lastStatus).toBe("ok");
		expect(loop.lastSummary).toBe("run 1");
		expect(loop.runs).toBe(1);
		expect(loop.lastRunAt).toBeGreaterThan(0);
		runner.stop();
	});

	it("records an error when a run throws, and keeps the loop", async () => {
		const runner = makeRunner();
		runner.register(
			makeDef("a", async () => {
				throw new Error("boom");
			}),
		);
		runner.start();

		await runner.runNow("a");
		const [loop] = runner.describe();
		expect(loop.lastStatus).toBe("error");
		expect(loop.lastError).toBe("boom");
		expect(runner.describe()).toHaveLength(1); // still scheduled
		runner.stop();
	});

	it("while paused, skips a scheduled tick and keeps the loop's schedule", async () => {
		let calls = 0;
		let paused = true;
		const runner = makeRunner(makeLog(), undefined, () => paused);
		runner.register(
			makeDef("a", async () => {
				calls++;
				return { summary: "ran" };
			}),
		);
		runner.start();

		await runner.runNow("a", { manual: false });
		expect(calls).toBe(0);
		const [loop] = runner.describe();
		expect(loop).toMatchObject({ runs: 0, lastRunAt: null, enabled: true });
		expect(loop.lastSummary).toBe("Skipped: all loops are paused");
		expect(loop.nextRunAt).toBeGreaterThan(Date.now()); // still scheduled

		paused = false;
		await runner.runNow("a", { manual: false });
		expect(calls).toBe(1);
		expect(runner.describe()[0].runs).toBe(1);
		runner.stop();
	});

	it("while paused, Run now still runs the loop, and the next scheduled tick still skips", async () => {
		let calls = 0;
		const runner = makeRunner(makeLog(), undefined, () => true);
		runner.register(
			makeDef("a", async () => {
				calls++;
				return { summary: "ran" };
			}),
		);
		runner.start();

		await runner.runNow("a");
		expect(calls).toBe(1);
		const [loop] = runner.describe();
		expect(loop).toMatchObject({ runs: 1, lastSummary: "ran" });
		expect(loop.lastRunAt).not.toBeNull();

		await runner.runNow("a", { manual: false });
		expect(calls).toBe(1);
		expect(runner.describe()[0]).toMatchObject({
			runs: 1,
			lastSummary: "Skipped: all loops are paused",
		});
		runner.stop();
	});

	it("setEnabled toggles the persisted flag", () => {
		const runner = makeRunner();
		runner.register(makeDef("a", async () => ({})));
		runner.start();

		runner.setEnabled("a", false);
		expect(runner.describe()[0].enabled).toBe(false);
		expect(repo.getLoop(db, "a")?.enabled).toBe(false);

		runner.setEnabled("a", true);
		expect(runner.describe()[0].enabled).toBe(true);
		runner.stop();
	});

	it("removes a loop that reports done", async () => {
		const runner = makeRunner();
		runner.register(makeDef("a", async () => ({ summary: "fin", done: true })));
		runner.start();

		await runner.runNow("a");
		expect(runner.describe()).toHaveLength(0);
		expect(repo.getLoop(db, "a")).toBeUndefined();
		runner.stop();
	});

	it("persists enabled state across runner restarts", () => {
		const first = makeRunner();
		first.register(makeDef("a", async () => ({})));
		first.start();
		first.setEnabled("a", false);
		first.stop();

		const second = makeRunner();
		second.register(makeDef("a", async () => ({})));
		second.start();
		// The disabled flag from the prior run survives (row was persisted).
		expect(second.describe()[0].enabled).toBe(false);
		second.stop();
	});

	it("prunes builtin rows from earlier versions when nothing registers them", () => {
		repo.ensureLoop(db, {
			id: "board-reconciler",
			definitionId: "board-reconciler",
			scopeKey: null,
			enabled: true,
		});
		const runner = makeRunner();
		runner.start();
		expect(runner.describe()).toHaveLength(0);
		expect(repo.getLoop(db, "board-reconciler")).toBeUndefined();
		runner.stop();
	});

	it("creates a user loop from a template and persists it across restarts", () => {
		const projectId = seedProject();
		const runner = makeRunner();
		runner.start();

		const loops = runner.createUserLoop({
			templateId: "agent-session",
			name: "Nightly deps",
			projectId,
			config: { prompt: "update deps", agentId: "claude" },
			intervalMs: 3_600_000,
			cadenceMode: "fixed",
		});
		const created = loops.find((l) => l.kind === "user");
		expect(created).toBeDefined();
		expect(created?.title).toBe("Nightly deps");
		expect(created?.templateId).toBe("agent-session");
		expect(created?.prompt).toBe("update deps");
		expect(created?.agentId).toBe("claude");
		expect(created?.intervalMs).toBe(3_600_000);
		expect(created?.enabled).toBe(true);
		runner.stop();

		// A fresh runner rebuilds the user loop from its persisted row.
		const restarted = makeRunner();
		restarted.start();
		const again = restarted.describe().find((l) => l.kind === "user");
		expect(again?.title).toBe("Nightly deps");
		expect(again?.templateId).toBe("agent-session");
		restarted.stop();
	});

	it("rejects an unknown template", () => {
		const runner = makeRunner();
		runner.start();
		expect(() => runner.createUserLoop({ templateId: "nope", name: "x" })).toThrow(
			/Unknown loop template/,
		);
		runner.stop();
	});

	it("updates a user loop in place, preserving the task link", async () => {
		const projectId = seedProject();
		const log = makeLog();
		const runner = makeRunner(log);
		runner.start();
		const id = runner
			.createUserLoop({
				templateId: "agent-session",
				name: "Nightly deps",
				projectId,
				config: { prompt: "update deps", agentId: "claude" },
				intervalMs: 3_600_000,
				cadenceMode: "fixed",
			})
			.find((l) => l.kind === "user")?.id as string;

		// A run records the persistent task into the config…
		await runner.runNow(id);
		const taskId = repo.getLoop(db, id)?.config?.taskId as string;
		expect(taskId).toBeTruthy();

		// …which an edit must not wipe.
		const loops = runner.updateUserLoop({
			id,
			name: "Weekly deps",
			intervalMs: 7_200_000,
			config: { prompt: "update deps weekly", agentId: "codex" },
		});
		const updated = loops.find((l) => l.id === id);
		expect(updated).toMatchObject({
			title: "Weekly deps",
			prompt: "update deps weekly",
			agentId: "codex",
			intervalMs: 7_200_000,
			taskId,
		});

		// The next run uses the new prompt/agent, in the same task.
		await runner.runNow(id);
		expect(log.spawned[1]).toMatchObject({
			prompt: expect.stringContaining("update deps weekly"),
			agentId: "codex",
			taskId,
		});
		runner.stop();
	});

	it("keeps the requested effort across runs and clears it when reset to Default", async () => {
		const projectId = seedProject();
		const log = makeLog();
		const runner = makeRunner(log);
		runner.start();
		try {
			const loop = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Review",
					projectId,
					config: { prompt: "review changes", agentId: "codex", effort: "xhigh" },
					intervalMs: 3_600_000,
				})
				.find((item) => item.kind === "user");
			if (!loop) throw new Error("Loop was not created");
			expect(loop.effort).toBe("xhigh");
			const { id } = loop;
			await runner.runNow(id);
			await runner.runNow(id);
			expect(log.spawned.map((entry) => entry.effort)).toEqual(["xhigh", "xhigh"]);
			expect(runner.describe().find((item) => item.id === id)?.lastSummary).toContain(
				"Effort: Default",
			);
			runner.updateUserLoop({ id, config: { effort: null } });
			await runner.runNow(id);
			expect(log.spawned[2]?.effort).toBeUndefined();
			expect(runner.describe().find((item) => item.id === id)?.effort).toBeNull();
		} finally {
			runner.stop();
		}
	});

	it("keeps the requested model across runs, reports fallback, and clears when reset to Default", async () => {
		const projectId = seedProject();
		const log = makeLog();
		const runner = makeRunner(log);
		runner.start();
		try {
			const loop = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Model Loop",
					projectId,
					config: { prompt: "check tests", agentId: "claude", model: "haiku" },
					intervalMs: 3_600_000,
				})
				.find((item) => item.kind === "user");
			if (!loop) throw new Error("Loop was not created");
			expect(loop.model).toBe("haiku");
			const { id } = loop;
			await runner.runNow(id);
			await runner.runNow(id);
			expect(log.spawned.map((entry) => entry.model)).toEqual(["haiku", "haiku"]);
			expect(runner.describe().find((item) => item.id === id)?.lastSummary).toContain(
				"Model: Default",
			);
			runner.updateUserLoop({ id, config: { model: null } });
			await runner.runNow(id);
			expect(log.spawned[2]?.model).toBeUndefined();
			expect(runner.describe().find((item) => item.id === id)?.model).toBeNull();
		} finally {
			runner.stop();
		}
	});

	it("keeps its task when a run fails to launch, instead of building a new one each tick", async () => {
		// The loop owns ONE task for its whole life, and config.taskId is the only
		// record of which. A launch that throws (the agent's CLI is gone from this
		// machine) must not cost the link: a loop that re-created its task every
		// tick would quietly leave a branch and a worktree behind every hour.
		const projectId = seedProject();
		const log = makeLog();
		log.failSpawn = true;
		const runner = makeRunner(log);
		runner.start();
		const id = runner
			.createUserLoop({
				templateId: "agent-session",
				name: "Nightly deps",
				projectId,
				config: { prompt: "update deps", agentId: "claude" },
				intervalMs: 3_600_000,
				cadenceMode: "fixed",
			})
			.find((l) => l.kind === "user")?.id as string;

		await runner.runNow(id);
		const taskId = repo.getLoop(db, id)?.config?.taskId as string;
		expect(taskId).toBeTruthy();
		expect(repo.getLoop(db, id)?.lastStatus).toBe("error");

		// Second tick: same task, no second worktree.
		await runner.runNow(id);
		expect(log.created).toHaveLength(1);
		expect(repo.getLoop(db, id)?.config?.taskId).toBe(taskId);

		// And once the agent is back, the run lands in that same task.
		log.failSpawn = false;
		await runner.runNow(id);
		expect(log.created).toHaveLength(1);
		expect(log.spawned[0]).toMatchObject({ taskId });
		expect(repo.getLoop(db, id)?.lastStatus).toBe("ok");
		runner.stop();
	});

	it("rejects updating an unknown loop", () => {
		const runner = makeRunner();
		runner.start();
		expect(() => runner.updateUserLoop({ id: "nope", name: "x" })).toThrow(/Loop not found/);
		runner.stop();
	});

	it("deletes a user loop and its row", () => {
		const projectId = seedProject();
		const runner = makeRunner();
		runner.start();
		const loops = runner.createUserLoop({
			templateId: "agent-session",
			name: "Nightly deps",
			projectId,
			config: { prompt: "update deps" },
		});
		const id = loops.find((l) => l.kind === "user")?.id as string;
		expect(id).toBeTruthy();

		const after = runner.deleteUserLoop(id);
		expect(after.find((l) => l.id === id)).toBeUndefined();
		expect(repo.getLoop(db, id)).toBeUndefined();
		runner.stop();
	});

	describe("agent-session template", () => {
		function seedLoop(runner: LoopRunner, projectId: string, name = "Nightly deps"): string {
			return runner
				.createUserLoop({
					templateId: "agent-session",
					name,
					projectId,
					config: { prompt: "update deps", agentId: "codex" },
				})
				.find((l) => l.kind === "user")?.id as string;
		}

		it("owns one persistent task: first run creates it, later runs reuse it", async () => {
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			expect(log.created).toHaveLength(1);
			expect(log.created[0]).toMatchObject({ projectId, name: "Nightly deps" });
			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			expect(log.spawned[0]).toMatchObject({
				taskId,
				agentId: "codex",
				prompt: expect.stringContaining("update deps"),
			});

			// Previous run finished → the next tick reuses the SAME task: no new
			// task, previous pane closed, fresh session spawned in place.
			repo.updateTask(db, taskId, { agentStatus: "stopped" });
			await runner.runNow(id);
			expect(log.created).toHaveLength(1);
			expect(log.stopped).toEqual([taskId]);
			expect(log.spawned).toHaveLength(2);
			expect(log.spawned[1]?.taskId).toBe(taskId);
			runner.stop();
		});

		it("notifies after a scheduled tick, with the task link already in the DTO", async () => {
			const projectId = seedProject();
			const log = makeLog();
			// What the engine pushes on each notification — the UI filters the
			// loop's task out of its TASKS list by this taskId, so a notification
			// that arrives without it would leave the loop's card sitting there.
			const pushed: (string | null)[] = [];
			let runner!: LoopRunner;
			runner = makeRunner(log, () => {
				pushed.push(runner.describe().find((l) => l.kind === "user")?.taskId ?? null);
			});
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id, { manual: false });
			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			expect(taskId).toBeTruthy();
			expect(pushed).toEqual([taskId]);
			runner.stop();
		});

		it("adopts a pre-persistent-era lastTaskId as the loop's task", async () => {
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);
			// Simulate a loop that ran under the old fresh-task-per-run model.
			const old = repo.createTask(db, {
				projectId,
				name: "Nightly deps #7",
				slug: "old-run",
				branch: "old-run",
				baseBranch: "main",
				worktreePath: "/tmp/old-run",
			});
			const row = repo.getLoop(db, id);
			repo.updateLoop(db, id, { config: { ...row?.config, lastTaskId: old.id } });

			await runner.runNow(id);
			expect(log.created).toHaveLength(0); // reused, not recreated
			expect(log.spawned[0]?.taskId).toBe(old.id);
			expect(repo.getLoop(db, id)?.config?.taskId).toBe(old.id);
			expect(repo.getLoop(db, id)?.config?.lastTaskId).toBeUndefined();
			runner.stop();
		});

		it("recreates the task when it was cleaned up, with a collision fallback", async () => {
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			const firstTaskId = repo.getLoop(db, id)?.config?.taskId as string;
			// The task is removed (cleanup), and its branch lingers so the plain
			// name collides — the loop must fall back to a suffixed name.
			repo.deleteTask(db, firstTaskId);
			log.failNames.add("Nightly deps");
			await runner.runNow(id);
			expect(log.created[1]?.name).toBe("Nightly deps 2");
			expect(repo.getLoop(db, id)?.config?.taskId).not.toBe(firstTaskId);
			runner.stop();
		});

		it("skips a tick while the previous run's agent is still working", async () => {
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			expect(log.spawned).toHaveLength(1);
			// The agent is still running (live PTY) → the next tick must not stack.
			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			repo.updateTask(db, taskId, { agentStatus: "running" });
			log.liveTasks.add(taskId);
			// A SCHEDULED tick, not a manual one: the guard only binds the schedule.
			await runner.runNow(id, { manual: false });
			expect(log.spawned).toHaveLength(1);
			expect(log.stopped).toHaveLength(0); // a live pane is never killed
			expect(repo.getLoop(db, id)?.lastSummary).toContain("skipped");
			runner.stop();
		});

		it("does not wedge on a stale 'running' status when the PTY is gone", async () => {
			// The exit-while-app-closed case: agentStatus strands at "running" (no
			// reconciler backstop anymore), but the daemon reports no live PTY —
			// the loop must proceed, not skip forever.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log); // nothing is live
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			repo.updateTask(db, repo.getLoop(db, id)?.config?.taskId as string, {
				agentStatus: "running",
			});
			await runner.runNow(id);
			expect(log.spawned).toHaveLength(2);
			runner.stop();
		});

		it("passes Auto mode through to the spawn, and off by default", async () => {
			// The composer's YOLO, on a schedule. The flag must reach
			// spawnAgentInTask — the exact same path a composer launch takes — and
			// default OFF: a loop runs unattended, so anything but an explicit
			// opt-in must launch permission-prompted.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const on = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Auto loop",
					projectId,
					config: { prompt: "update deps", yolo: true },
				})
				.find((l) => l.kind === "user")?.id as string;

			await runner.runNow(on);
			expect(log.spawned[0]).toMatchObject({ yolo: true });
			const dto = runner.describe().find((l) => l.kind === "user");
			expect(dto?.yolo).toBe(true); // what the panel's card renders

			// A loop without the flag launches prompted — the historical behavior.
			const off = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Prompted loop",
					projectId,
					config: { prompt: "update deps" },
				})
				.find((l) => l.title === "Prompted loop")?.id as string;
			await runner.runNow(off);
			expect(log.spawned[1]).toMatchObject({ yolo: false });

			// Editing it back off, in place, sticks.
			await runner.updateUserLoop({ id: on, config: { yolo: false } });
			await runner.runNow(on);
			expect(log.spawned[2]).toMatchObject({ yolo: false });
			runner.stop();
		});

		it("hands every tick the state file, and keeps it out of the task's description", async () => {
			// The loop's own notes: each tick is a fresh process, so the only thing that
			// survives is the worktree. The instructions must NOT reach `description`,
			// which is the task's record of intent and feeds tagging and search.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			const sent = log.spawned[0]?.prompt as string;
			// ABSOLUTE path: "relative to the repository root" is ambiguous inside a
			// worktree, and one loop resolved it to the main checkout, where every
			// loop on that repo then shared a single file.
			const worktree = repo.getTask(db, repo.getLoop(db, id)?.config?.taskId as string)
				?.worktreePath as string;
			expect(sent).toContain(`${worktree}/.ateam/loop-state.md`);
			expect(sent).toContain("never one outside this worktree");
			expect(sent).toContain("update deps"); // the user's prompt still leads the task
			// The agent is told which loop it is running, by the loop's own name.
			expect(sent).toContain('one run of the recurring loop "Nightly deps"');
			// Writes are not tied to completion; the text says so in as many words.
			expect(sent).toContain("not only when you finish");

			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			expect(repo.getTask(db, taskId)?.description).toBe("update deps");
			runner.stop();
		});

		it("a moved loop says when it was last updated before, and its schedule ignores that", async () => {
			const projectId = seedProject();
			const runner = makeRunner(makeLog());
			runner.start();
			const HOUR = 3_600_000;
			const before = Date.now() - 5 * HOUR;
			const made = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Docs digest",
					projectId,
					config: { prompt: "write the digest", agentId: "claude", movedUpdatedAt: before },
					cadenceMode: "fixed",
					intervalMs: HOUR,
				})
				.find((l) => l.kind === "user");
			const id = made?.id as string;
			expect(made).toMatchObject({ movedUpdatedAt: before, lastRunAt: null, runs: 0 });
			// Not overdue from the old environment's last run: a full interval from now.
			expect(made?.nextRunAt).toBeGreaterThan(Date.now() + HOUR / 2);

			// An edit and a run both keep it.
			runner.updateUserLoop({ id, config: { prompt: "write it" } });
			await runner.runNow(id);
			expect(runner.describe().find((l) => l.id === id)?.movedUpdatedAt).toBe(before);
			runner.stop();
		});

		describe("notes moved from another environment", () => {
			const NOTES = "Run 4 published the draft. Next: the index page.";
			const roots: string[] = [];
			const withWorktrees = () => {
				const worktreeRoot = mkdtempSync(join(tmpdir(), "loop-notes-"));
				roots.push(worktreeRoot);
				return { ...makeLog(), worktreeRoot };
			};
			afterEach(() => {
				for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
			});
			function movedLoop(runner: LoopRunner, projectId: string): string {
				return runner
					.createUserLoop({
						templateId: "agent-session",
						name: "Docs digest",
						projectId,
						config: { prompt: "write the digest", agentId: "claude", movedNotes: NOTES },
					})
					.find((l) => l.kind === "user")?.id as string;
			}

			it("are written into the new task before its first agent starts, then dropped", async () => {
				const projectId = seedProject();
				const log = withWorktrees();
				const runner = makeRunner(log);
				runner.start();
				const id = movedLoop(runner, projectId);
				// Not run yet: the notes it brought are the notes it has.
				expect(readLoopNotes(db, id)).toBe(NOTES);

				await runner.runNow(id);
				const file = join(log.worktreeRoot, "loop-t-1", ".ateam", "loop-state.md");
				expect(readFileSync(file, "utf8")).toBe(NOTES);
				expect(log.spawned[0]?.prompt).toContain(file);
				// They live in the worktree now, so the config no longer carries them.
				expect(repo.getLoop(db, id)?.config?.movedNotes).toBeUndefined();
				expect(repo.getLoop(db, id)?.config?.taskId).toBeString();

				// A run rewrites the file; a read for the next move sees what it wrote.
				writeFileSync(file, "Run 5: index page done.");
				expect(readLoopNotes(db, id)).toBe("Run 5: index page done.");
				runner.stop();
			});

			it("never overwrite notes already in the worktree", async () => {
				const projectId = seedProject();
				const log = withWorktrees();
				const file = join(log.worktreeRoot, "loop-t-1", ".ateam", "loop-state.md");
				mkdirSync(join(log.worktreeRoot, "loop-t-1", ".ateam"), { recursive: true });
				writeFileSync(file, "written here");
				const runner = makeRunner(log);
				runner.start();
				await runner.runNow(movedLoop(runner, projectId));
				expect(readFileSync(file, "utf8")).toBe("written here");
				runner.stop();
			});

			it("a failed write costs that run, not another task, and the next run writes them", async () => {
				const projectId = seedProject();
				const log = withWorktrees();
				// A FILE where the notes folder goes: the write fails as a full disk would.
				mkdirSync(join(log.worktreeRoot, "loop-t-1"), { recursive: true });
				writeFileSync(join(log.worktreeRoot, "loop-t-1", ".ateam"), "");
				const runner = makeRunner(log);
				runner.start();
				const id = movedLoop(runner, projectId);
				await runner.runNow(id);
				expect(runner.describe().find((l) => l.id === id)?.lastStatus).toBe("error");
				expect(repo.getLoop(db, id)?.config?.movedNotes).toBe(NOTES);
				expect(repo.getLoop(db, id)?.config?.taskId).toBeString();

				rmSync(join(log.worktreeRoot, "loop-t-1", ".ateam"));
				await runner.runNow(id);
				expect(log.created).toHaveLength(1);
				const file = join(log.worktreeRoot, "loop-t-1", ".ateam", "loop-state.md");
				expect(readFileSync(file, "utf8")).toBe(NOTES);
				expect(repo.getLoop(db, id)?.config?.movedNotes).toBeUndefined();
				runner.stop();
			});

			it("a loop with no notes reads as none, and its first run writes no file", async () => {
				const projectId = seedProject();
				const log = withWorktrees();
				const runner = makeRunner(log);
				runner.start();
				const id = seedLoop(runner, projectId);
				expect(readLoopNotes(db, id)).toBeNull();
				await runner.runNow(id);
				expect(existsSync(join(log.worktreeRoot, "loop-t-1", ".ateam", "loop-state.md"))).toBe(
					false,
				);
				expect(readLoopNotes(db, id)).toBeNull();
				runner.stop();
			});
		});

		it("protects a FRESH prompt: a recent awaiting_input still blocks a tick", async () => {
			// A question you are seconds from answering deserves the same protection as
			// a running turn — the tick would otherwise kill the pane under you.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			repo.updateTask(db, taskId, { agentStatus: "awaiting_input" });
			log.liveTasks.add(taskId);

			await runner.runNow(id, { manual: false });
			expect(log.spawned).toHaveLength(1);
			runner.stop();
		});

		it("breaks the latch: a long-silent session never blocks a tick", async () => {
			// The wedge that stopped every long-lived loop. Both statuses latched the
			// same way — the skip spawned nothing, so no hook fired, so the status that
			// caused the skip could never change. Recency is what bounds it.
			const stale = Date.now() - 3 * 60 * 60 * 1000;
			for (const status of ["running", "awaiting_input"] as const) {
				db = createTestDb();
				const projectId = seedProject();
				const log = makeLog();
				const runner = makeRunner(log);
				runner.start();
				const id = seedLoop(runner, projectId);

				await runner.runNow(id);
				const taskId = repo.getLoop(db, id)?.config?.taskId as string;
				repo.updateTask(db, taskId, { agentStatus: status });
				log.liveTasks.add(taskId);
				for (const sess of repo.listSessionsByTask(db, taskId)) {
					repo.updateSession(db, sess.id, { lastEventAt: stale });
				}

				await runner.runNow(id, { manual: false });
				expect(log.spawned).toHaveLength(2);
				runner.stop();
			}
		});

		it("Run now overrides the guard even while the agent is working", async () => {
			// The scheduled tick protects real work; a human pressing the button is
			// asking for a run and can see what it replaces.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			const taskId = repo.getLoop(db, id)?.config?.taskId as string;
			repo.updateTask(db, taskId, { agentStatus: "running" });
			log.liveTasks.add(taskId);

			await runner.runNow(id, { manual: false });
			expect(log.spawned).toHaveLength(1); // schedule defers to live work

			await runner.runNow(id); // manual by default
			expect(log.spawned).toHaveLength(2);
			expect(log.stopped).toContain(taskId); // the old pane is replaced
			runner.stop();
		});

		it("does not count a skipped tick as a run", async () => {
			// `lastRunAt` is what a restart computes the next due time from, so a
			// skip that stamped it would silently push the schedule forward.
			const projectId = seedProject();
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			const id = seedLoop(runner, projectId);

			await runner.runNow(id);
			const afterRun = repo.getLoop(db, id);
			expect(afterRun?.runs).toBe(1);

			const taskId = afterRun?.config?.taskId as string;
			repo.updateTask(db, taskId, { agentStatus: "running" });
			log.liveTasks.add(taskId);
			await runner.runNow(id, { manual: false });

			const afterSkip = repo.getLoop(db, id);
			expect(log.spawned).toHaveLength(1);
			expect(afterSkip?.runs).toBe(1); // the skip did not count
			expect(afterSkip?.lastRunAt).toBe(afterRun?.lastRunAt as number);
			expect(afterSkip?.lastSummary).toContain("skipped"); // but it is reported
			runner.stop();
		});

		it("records an error when the loop has no prompt", async () => {
			const projectId = seedProject();
			const runner = makeRunner();
			runner.start();
			const id = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Broken",
					projectId,
					config: {},
				})
				.find((l) => l.kind === "user")?.id as string;

			await runner.runNow(id);
			expect(repo.getLoop(db, id)?.lastStatus).toBe("error");
			expect(repo.getLoop(db, id)?.lastError).toContain("prompt");
			runner.stop();
		});
	});

	// Timers die with the process (locally the runner is started by the desktop
	// app), but the schedule lives in the row. A restart that always waited a
	// fresh interval pushed the loop further out every launch, so a loop with an
	// interval longer than the app's uptime never ran at all.
	describe("schedule across restarts", () => {
		const HOUR = 3_600_000;

		/** Create a fixed-cadence user loop, then drop the runner that made it. */
		function seedThenStop(projectId: string): string {
			const runner = makeRunner();
			runner.start();
			const id = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Nightly deps",
					projectId,
					config: { prompt: "update deps", agentId: "claude" },
					cadenceMode: "fixed",
					intervalMs: HOUR,
				})
				.find((l) => l.kind === "user")?.id as string;
			runner.stop();
			return id;
		}

		/** Milliseconds from now until the loop's scheduled next run. */
		function dueInMs(runner: LoopRunner, id: string): number {
			const next = runner.describe().find((l) => l.id === id)?.nextRunAt;
			if (next == null) throw new Error("loop is not scheduled");
			return next - Date.now();
		}

		it("resumes the remaining interval instead of restarting the clock", () => {
			const projectId = seedProject();
			const id = seedThenStop(projectId);
			// It last ran 30 minutes ago, so 30 minutes of the hour are left.
			repo.updateLoop(db, id, { lastRunAt: Date.now() - HOUR / 2 });

			const restarted = makeRunner();
			restarted.start();
			expect(dueInMs(restarted, id)).toBeLessThan(HOUR / 2 + 2_000);
			expect(dueInMs(restarted, id)).toBeGreaterThan(HOUR / 2 - 2_000);
			restarted.stop();
		});

		it("catches an overdue loop up once, shortly after start", () => {
			const projectId = seedProject();
			const id = seedThenStop(projectId);
			// The app was closed for five hours: five ticks were missed.
			repo.updateLoop(db, id, { lastRunAt: Date.now() - 5 * HOUR });

			const restarted = makeRunner();
			restarted.start();
			const due = dueInMs(restarted, id);
			// One catch-up run, after a settle delay — never a five-run backlog,
			// and never immediately, into a half-booted app.
			expect(due).toBeGreaterThan(0);
			expect(due).toBeLessThan(90_000);
			expect(repo.getLoop(db, id)?.runs).toBe(0);
			restarted.stop();
		});

		it("keeps the scheduled time of a loop that has never run", () => {
			const projectId = seedProject();
			const id = seedThenStop(projectId);
			// Created 45 minutes ago and never run, so it is due in 15 — with no
			// lastRunAt to work from, the persisted nextRunAt is what carries it.
			repo.updateLoop(db, id, { lastRunAt: null, nextRunAt: Date.now() + HOUR / 4 });

			const restarted = makeRunner();
			restarted.start();
			expect(dueInMs(restarted, id)).toBeLessThan(HOUR / 4 + 2_000);
			expect(dueInMs(restarted, id)).toBeGreaterThan(HOUR / 4 - 2_000);
			restarted.stop();
		});

		it("starts a brand-new loop a full interval out", () => {
			const projectId = seedProject();
			const id = seedThenStop(projectId);

			const restarted = makeRunner();
			restarted.start();
			expect(dueInMs(restarted, id)).toBeGreaterThan(HOUR - 2_000);
			restarted.stop();
		});
	});

	// "Every day at 09:00": a calendar slot read in the zone of whoever set it,
	// with the same restart rules as an interval (resume, or catch up ONCE).
	describe("calendar schedules", () => {
		const HOUR = 3_600_000;
		const DAILY = { pattern: "0 9 * * *", timeZone: "Europe/Amsterdam" };

		/** The wall-clock "HH:MM" of `ms` in Amsterdam. */
		const amsterdam = (ms: number) =>
			new Intl.DateTimeFormat("en-GB", {
				timeZone: DAILY.timeZone,
				hour: "2-digit",
				minute: "2-digit",
			}).format(ms);

		function createDaily(runner: LoopRunner, projectId: string): string {
			return runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Morning triage",
					projectId,
					config: { prompt: "triage", agentId: "claude" },
					cadenceMode: "cron",
					cron: DAILY.pattern,
					timeZone: DAILY.timeZone,
				})
				.find((l) => l.kind === "user")?.id as string;
		}
		const dto = (runner: LoopRunner, id: string) => runner.describe().find((l) => l.id === id);

		it("is strictly after its input, so a slot never schedules itself", () => {
			const slot = Date.UTC(2027, 0, 1, 9, 0, 0);
			expect(nextCronRun({ pattern: "0 9 * * *", timeZone: "UTC" }, slot)).toBe(slot + 24 * HOUR);
		});

		it("keeps the wall-clock time across a DST change", () => {
			// Amsterdam springs forward on 2027-03-28: 09:00 is 08:00Z before, 07:00Z after.
			expect(nextCronRun(DAILY, Date.UTC(2027, 2, 26, 10))).toBe(Date.UTC(2027, 2, 27, 8));
			expect(nextCronRun(DAILY, Date.UTC(2027, 2, 27, 10))).toBe(Date.UTC(2027, 2, 28, 7));
		});

		it("rejects a seconds field: a loop must not run every second", () => {
			expect(() => nextCronRun({ pattern: "* * * * * *", timeZone: "UTC" }, Date.now())).toThrow();
		});

		it("schedules a new daily loop at the next 09:00 in its zone", () => {
			const runner = makeRunner();
			runner.start();
			const id = createDaily(runner, seedProject());
			const loop = dto(runner, id);
			expect(loop?.cadence).toBe("cron");
			expect(loop?.cron).toBe(DAILY.pattern);
			expect(loop?.timeZone).toBe(DAILY.timeZone);
			expect(loop?.intervalMs).toBeNull();
			expect(amsterdam(loop?.nextRunAt as number)).toBe("09:00");
			expect((loop?.nextRunAt as number) - Date.now()).toBeLessThanOrEqual(24 * HOUR);
			runner.stop();

			// …and rebuilds it from the row after a restart.
			const restarted = makeRunner();
			restarted.start();
			expect(dto(restarted, id)?.cron).toBe(DAILY.pattern);
			restarted.stop();
		});

		it("catches a missed day up once, shortly after start", () => {
			const projectId = seedProject();
			const runner = makeRunner();
			runner.start();
			const id = createDaily(runner, projectId);
			runner.stop();
			// The Mac was shut for two days: both 09:00s were missed.
			repo.updateLoop(db, id, { lastRunAt: Date.now() - 48 * HOUR });

			const restarted = makeRunner();
			restarted.start();
			const due = (dto(restarted, id)?.nextRunAt as number) - Date.now();
			expect(due).toBeGreaterThan(0);
			expect(due).toBeLessThan(90_000);
			restarted.stop();
		});

		it("a scheduled tick moves on to the NEXT slot, even if its timer woke early", async () => {
			const runner = makeRunner();
			runner.start();
			const id = createDaily(runner, seedProject());
			// The timer fired before its 09:00 slot (timers can wake early), and the
			// run was instant. Computing from "now" would land on that same slot again.
			const slot = nextCronRun(DAILY, Date.now()) as number;
			repo.updateLoop(db, id, { nextRunAt: slot });
			const internals = runner as unknown as {
				instances: Map<string, unknown>;
				fire: (inst: unknown, force: boolean) => Promise<void>;
			};
			await internals.fire(internals.instances.get(id), false);
			expect(repo.getLoop(db, id)?.nextRunAt as number).toBeGreaterThan(slot + HOUR);
			runner.stop();
		});

		it("switches between interval and calendar, re-timing a never-run loop", () => {
			const runner = makeRunner();
			runner.start();
			const id = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Flip",
					projectId: seedProject(),
					config: { prompt: "p", agentId: "claude" },
					cadenceMode: "fixed",
					intervalMs: 15 * 60_000,
				})
				.find((l) => l.kind === "user")?.id as string;

			runner.updateUserLoop({ id, cron: DAILY.pattern, timeZone: DAILY.timeZone });
			// Not the stale "in 15 minutes" slot from the interval it had.
			expect(amsterdam(dto(runner, id)?.nextRunAt as number)).toBe("09:00");
			expect(dto(runner, id)?.intervalMs).toBeNull();

			runner.updateUserLoop({ id, intervalMs: 2 * HOUR });
			expect(dto(runner, id)?.cadence).toBe("fixed");
			expect(dto(runner, id)?.cron).toBeNull();
			expect(dto(runner, id)?.intervalMs).toBe(2 * HOUR);
			runner.stop();
		});

		it("an edit that names no schedule keeps the calendar", () => {
			const runner = makeRunner();
			runner.start();
			const id = createDaily(runner, seedProject());
			runner.updateUserLoop({ id, name: "Renamed", config: { prompt: "new" } });
			expect(dto(runner, id)?.cron).toBe(DAILY.pattern);
			expect(dto(runner, id)?.title).toBe("Renamed");
			runner.stop();
		});

		it("does not fire at once when the wait is longer than setTimeout allows", async () => {
			const log = makeLog();
			const runner = makeRunner(log);
			runner.start();
			// 40 days is past 2^31-1 ms; a raw setTimeout would clamp it to ~0.
			const id = runner
				.createUserLoop({
					templateId: "agent-session",
					name: "Monthly",
					projectId: seedProject(),
					config: { prompt: "p", agentId: "claude" },
					cadenceMode: "fixed",
					intervalMs: 40 * 24 * HOUR,
				})
				.find((l) => l.kind === "user")?.id as string;
			await new Promise((r) => setTimeout(r, 200));
			// Any fire at all, launched or failed, leaves a status behind.
			expect(repo.getLoop(db, id)?.lastStatus).toBeNull();
			expect(log.spawned).toHaveLength(0);
			runner.stop();
		});
	});
});
