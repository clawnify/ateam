import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { AteamDb } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { taskSessionAgents } from "../src/services";

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

test("lists the agent of every live session, oldest first, and skips dead ones", () => {
	const db = createTestDb();
	const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
	if (!project) throw new Error("failed to seed project");
	const task = repo.createTask(db, {
		projectId: project.id,
		name: "t",
		slug: "t",
		branch: "feat/t",
		baseBranch: "main",
		worktreePath: "/tmp/w",
	});
	const T0 = 1_700_000_000_000;
	for (const [i, [agentId, terminalId]] of [
		["claude", "a"],
		["shell", "b"],
		["claude", "c"],
		["codex", "dead"],
	].entries()) {
		repo.createSession(db, { taskId: task.id, agentId, terminalId, cwd: "/tmp/w" });
		// Spread the start times so "oldest first" is a real ordering to test.
		repo.updateSession(db, repo.getSessionByTerminal(db, terminalId)!.id, {
			startedAt: T0 + i * 1000,
		});
	}
	const pty = { has: (id: string) => id !== "dead" };
	expect(taskSessionAgents(db, pty, task.id)).toEqual({ agentIds: ["claude", "shell", "claude"] });
	const shellOnly = { has: (id: string) => id === "b" };
	const agent = repo.getSessionByTerminal(db, "a")!;
	repo.updateSession(db, agent.id, { exitReason: "stranded" });
	expect(taskSessionAgents(db, shellOnly, task.id)).toEqual({
		agentIds: ["shell"],
		tabAgentIds: ["claude", "shell"],
	});
	repo.updateSession(db, agent.id, { exitReason: "closed" });
	expect(taskSessionAgents(db, shellOnly, task.id)).toEqual({ agentIds: ["shell"] });
	expect(taskSessionAgents(db, { has: () => false }, task.id)).toEqual({ agentIds: [] });
});
