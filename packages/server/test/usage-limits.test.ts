import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { AgentSession, AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { HANDOFF_MARK } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { isCodexLimitError, parseLimitHook, UsageLimits } from "../src/usage-limits";

const MESSAGE =
	"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 12th, 2026 10:12 PM.";

describe("isCodexLimitError & parseLimitHook", () => {
	it("recognises Codex usage, quota, credit and spend-limit errors", () => {
		for (const msg of [
			MESSAGE,
			"You’ve hit your usage limit for gpt-5.4. Switch to another model now, or try again later.",
			"Quota exceeded. Check your plan and billing details.",
			"Your API key has reached its spend limit.",
			"Your workspace is out of credits. Add credits to continue.",
			"You hit your spend cap set in your workspace. Increase your spend cap to continue.",
		]) {
			expect(isCodexLimitError(msg)).toBe(true);
		}
		for (const msg of [
			"We’re currently experiencing high demand, which may cause temporary errors.",
			"exceeded retry limit, last status: 429 Too Many Requests",
			"Connection failed: ECONNRESET",
		]) {
			expect(isCodexLimitError(msg)).toBe(false);
		}
	});

	it("parses Codex PostModelRequest payloads and drops non-limit or background ones", () => {
		expect(
			parseLimitHook(
				JSON.stringify({
					hook_event_name: "PostModelRequest",
					kind: "sampling",
					status: "failed",
					error: MESSAGE,
				}),
			),
		).toEqual({ matched: true, message: MESSAGE });

		expect(
			parseLimitHook(
				JSON.stringify({
					hook_event_name: "PostModelRequest",
					kind: "foreground_compaction",
					status: "failed",
					error: "You’ve hit your usage limit. Try again later.",
				}),
			),
		).toEqual({ matched: true, message: "You’ve hit your usage limit. Try again later." });

		// Completed, cancelled, background compaction, or non-limit errors (even if cwd mentions the text).
		for (const payload of [
			{ hook_event_name: "PostModelRequest", kind: "sampling", status: "completed", error: null },
			{ hook_event_name: "PostModelRequest", kind: "sampling", status: "cancelled", error: null },
			{
				hook_event_name: "PostModelRequest",
				kind: "background_compaction",
				status: "failed",
				error: MESSAGE,
			},
			{
				hook_event_name: "PostModelRequest",
				kind: "sampling",
				status: "failed",
				cwd: "/tmp/hit your usage limit",
				error: "We’re currently experiencing high demand, which may cause temporary errors.",
			},
		]) {
			expect(parseLimitHook(JSON.stringify(payload))).toEqual({ matched: false });
		}
	});

	it("extracts Claude StopFailure messages and falls back to error_details", () => {
		expect(
			parseLimitHook(
				JSON.stringify({
					hook_event_name: "StopFailure",
					error: "rate_limit",
					error_details: "429 Too Many Requests",
					last_assistant_message: "You've hit your weekly limit · resets 7pm",
				}),
			),
		).toEqual({ matched: true, message: "You've hit your weekly limit · resets 7pm" });

		expect(
			parseLimitHook(
				JSON.stringify({
					hook_event_name: "StopFailure",
					error: "billing_error",
					error_details: "Credit balance is too low",
				}),
			),
		).toEqual({ matched: true, message: "Credit balance is too low" });

		expect(parseLimitHook("")).toEqual({ matched: true });
	});
});

describe("UsageLimits", () => {
	let db: AteamDb;
	let task: Task;
	let codex: AgentSession;
	let spawned: { taskId: string; agentId: string; prompt: string }[];
	let limits: UsageLimits;

	beforeEach(() => {
		const sqlite = new Database(":memory:");
		sqlite.exec("PRAGMA foreign_keys = ON;");
		bootstrap(sqlite);
		db = drizzle(sqlite, { schema }) as unknown as AteamDb;
		const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
		if (!project) throw new Error("seed");
		task = repo.createTask(db, {
			projectId: project.id,
			name: "guides",
			slug: "guides",
			branch: "guides",
			baseBranch: "main",
			worktreePath: "/tmp/guides",
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "codex",
			terminalId: "t1",
			cwd: task.worktreePath,
		});
		repo.updateTask(db, task.id, { column: "running", agentStatus: "running" });
		codex = repo.getSessionByTerminal(db, "t1") as AgentSession;
		spawned = [];
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: async () => [
				{ id: "claude", label: "Claude Code" },
				{ id: "codex", label: "Codex" },
				{ id: "opencode", label: "OpenCode" },
			],
			spawn: async (taskId, agentId, prompt) => {
				spawned.push({ taskId, agentId, prompt });
			},
		});
	});

	const question = () => repo.getTask(db, task.id)?.question;

	it("asks once per tab whether another agent should carry on", async () => {
		await limits.hit(codex, MESSAGE);
		const q = question();
		expect(q?.kind).toBe("handoff");
		expect(q?.options).toEqual([
			"Continue with Claude Code",
			"Continue with OpenCode",
			"Wait for the limit to reset",
		]);
		expect(q?.allowText).toBe(false);
		expect(q?.text).toContain("**Codex hit its usage limit**");
		expect(q?.text).toContain(MESSAGE);
		const t = repo.getTask(db, task.id);
		expect(t?.column).toBe("needs_attention");
		expect(t?.agentStatus).toBe("idle");
		expect(repo.getSessionByTerminal(db, "t1")?.status).toBe("idle");

		await limits.hit(codex, MESSAGE);
		// Work in the tab is not an answer: the question stays (a subagent's tool
		// use must not mask it), and the next limit there is still the same one.
		limits.resumed(codex, false);
		expect(question()?.id).toBe(q?.id);
		await limits.hit(codex, MESSAGE);
		expect(repo.getTask(db, task.id)?.queuedQuestions ?? []).toEqual([]);
	});

	it("settles the question when the user types in the limited tab", async () => {
		await limits.hit(codex, MESSAGE);
		limits.resumed(codex, true);
		expect(question()).toBeNull();
		// Not pinned in Needs You any more: the agent's activity moves the card.
		repo.updateTask(db, task.id, { column: "running", agentStatus: "running" });
		expect(repo.getTask(db, task.id)?.column).toBe("running");
		// And a later limit in that tab is news again.
		await limits.hit(codex, MESSAGE);
		expect(question()?.kind).toBe("handoff");
	});

	it("opens the chosen agent with the handoff prompt and clears the question", async () => {
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		expect(limits.handles(task.id, q.id)).toBe(true);
		await limits.answer({ taskId: task.id, questionId: q.id, answer: "Continue with Claude Code" });
		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.agentId).toBe("claude");
		expect(spawned[0]?.prompt).toStartWith(
			`${HANDOFF_MARK} You are taking over this task from Codex, which stopped with: ${MESSAGE}`,
		);
		expect(question()).toBeNull();
		expect(repo.getTask(db, task.id)?.column).toBe("running");
	});

	it("waiting for the reset just clears the question", async () => {
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		await limits.answer({
			taskId: task.id,
			questionId: q.id,
			answer: "Wait for the limit to reset",
		});
		expect(spawned).toEqual([]);
		expect(question()).toBeNull();
		expect(repo.getTask(db, task.id)?.column).toBe("review");
	});

	it("refuses an answer that is not an option, and leaves the question", async () => {
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		await expect(
			limits.answer({ taskId: task.id, questionId: q.id, answer: "Continue with Gemini" }),
		).rejects.toThrow("Pick one of");
		expect(question()?.id).toBe(q.id);
		expect(spawned).toEqual([]);
	});

	it("keeps the question when the new agent fails to start", async () => {
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: async () => [{ id: "claude", label: "Claude Code" }],
			spawn: async () => {
				throw new Error("claude is not installed");
			},
		});
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		await expect(
			limits.answer({ taskId: task.id, questionId: q.id, answer: "Continue with Claude Code" }),
		).rejects.toThrow("not installed");
		expect(question()?.id).toBe(q.id);
	});

	it("ignores a second concurrent answer while the first spawn is still in flight", async () => {
		let releaseSpawn!: () => void;
		const spawnStarted = new Promise<void>((r) => {
			limits = new UsageLimits({
				db,
				notify: () => {},
				agents: async () => [
					{ id: "claude", label: "Claude Code" },
					{ id: "codex", label: "Codex" },
				],
				spawn: async (taskId, agentId, prompt) => {
					spawned.push({ taskId, agentId, prompt });
					r();
					await new Promise<void>((done) => {
						releaseSpawn = done;
					});
				},
			});
		});
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		const first = limits.answer({
			taskId: task.id,
			questionId: q.id,
			answer: "Continue with Claude Code",
		});
		await spawnStarted;
		await expect(
			limits.answer({
				taskId: task.id,
				questionId: q.id,
				answer: "Continue with Claude Code",
			}),
		).rejects.toThrow("already answered");
		releaseSpawn();
		await first;
		expect(spawned).toHaveLength(1);
		expect(question()).toBeNull();
	});

	it("refuses picking the limited agent itself even when it is installed", async () => {
		await limits.hit(codex, MESSAGE);
		const q = question();
		if (!q) throw new Error("no question");
		await expect(
			limits.answer({ taskId: task.id, questionId: q.id, answer: "Continue with Codex" }),
		).rejects.toThrow("Pick one of");
		expect(spawned).toEqual([]);
	});

	it("does not file the question if the user resumed while agents() was running", async () => {
		let releaseAgents!: (list: { id: string; label: string }[]) => void;
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: () =>
				new Promise((resolve) => {
					releaseAgents = resolve;
				}),
			spawn: async () => {},
		});
		const hitting = limits.hit(codex, MESSAGE);
		limits.resumed(codex, true);
		releaseAgents([{ id: "claude", label: "Claude Code" }]);
		await hitting;
		expect(question()).toBeNull();
	});

	it("releases the tab guard when agents() throws so a later limit still files", async () => {
		let fail = true;
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: async () => {
				if (fail) {
					fail = false;
					throw new Error("probe failed");
				}
				return [{ id: "claude", label: "Claude Code" }];
			},
			spawn: async () => {},
		});
		await expect(limits.hit(codex, MESSAGE)).rejects.toThrow("probe failed");
		expect(question()).toBeNull();
		await limits.hit(codex, MESSAGE);
		expect(question()?.kind).toBe("handoff");
	});

	it("ranks logged-in same-vendor accounts ahead of other agents and forwards accountId on answer", async () => {
		const spawnedWithAccount: Array<{
			taskId: string;
			agentId: string;
			prompt: string;
			accountId?: string | null;
		}> = [];
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			accountId: "claude:work",
			terminalId: "claude-work-t1",
			cwd: task.worktreePath,
		});
		const claudeWork = repo.getSessionByTerminal(db, "claude-work-t1") as AgentSession;
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: async () => [
				{ id: "claude", label: "Claude Code" },
				{ id: "codex", label: "Codex" },
				{ id: "opencode", label: "OpenCode" },
			],
			accounts: async (agentId) =>
				agentId === "claude"
					? [
							{ id: "default", label: "System default", loggedIn: true, usedPercent: 48 },
							{ id: "claude:work", label: "Work", loggedIn: true, usedPercent: 100 },
							{ id: "claude:backup", label: "Backup", loggedIn: true, usedPercent: 12 },
							{ id: "claude:expired", label: "Expired", loggedIn: false, usedPercent: 0 },
						]
					: [],
			spawn: async (taskId, agentId, prompt, accountId) => {
				spawnedWithAccount.push({ taskId, agentId, prompt, accountId });
			},
		});

		await limits.hit(claudeWork, "You've hit your 5-hour limit");
		const q = question();
		expect(q?.kind).toBe("handoff");
		expect(q?.options).toEqual([
			"Continue with Claude Code (Backup · 12% used)",
			"Continue with Claude Code (System default · 48% used)",
			"Continue with Codex",
			"Wait for the limit to reset",
		]);

		await limits.answer({
			taskId: task.id,
			questionId: q!.id,
			answer: "Continue with Claude Code (Backup · 12% used)",
		});
		expect(spawnedWithAccount).toHaveLength(1);
		expect(spawnedWithAccount[0]).toMatchObject({
			taskId: task.id,
			agentId: "claude",
			accountId: "claude:backup",
		});
		expect(spawnedWithAccount[0]?.prompt).toContain(HANDOFF_MARK);
	});

	it("disambiguates colliding backup labels, pins default, and releases guard if accounts() throws", async () => {
		const spawnedWithAccount: Array<{ accountId?: string | null }> = [];
		let failAccounts = true;
		limits = new UsageLimits({
			db,
			notify: () => {},
			agents: async () => [
				{ id: "claude", label: "Claude Code" },
				{ id: "codex", label: "Codex" },
			],
			accounts: async () => {
				if (failAccounts) {
					failAccounts = false;
					throw new Error("accounts probe failed");
				}
				return [
					{ id: "default", label: "Work", loggedIn: true, usedPercent: 10 },
					{ id: "codex:work-2", label: "Work", loggedIn: true, usedPercent: 10 },
					{ id: "codex:active", label: "Active", loggedIn: true, usedPercent: 100 },
				];
			},
			spawn: async (_taskId, _agentId, _prompt, accountId) => {
				spawnedWithAccount.push({ accountId });
			},
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "codex",
			accountId: "codex:active",
			terminalId: "codex-active-t2",
			cwd: task.worktreePath,
		});
		const active = repo.getSessionByTerminal(db, "codex-active-t2") as AgentSession;
		await expect(limits.hit(active, MESSAGE)).rejects.toThrow("accounts probe failed");
		expect(question()).toBeNull();

		await limits.hit(active, MESSAGE);
		const q = question();
		expect(q?.options).toEqual([
			"Continue with Codex (Work · 10% used)",
			"Continue with Codex (Work [work-2] · 10% used)",
			"Continue with Claude Code",
			"Wait for the limit to reset",
		]);
		await limits.answer({
			taskId: task.id,
			questionId: q!.id,
			answer: "Continue with Codex (Work · 10% used)",
		});
		expect(spawnedWithAccount).toEqual([{ accountId: "default" }]);
	});
});
