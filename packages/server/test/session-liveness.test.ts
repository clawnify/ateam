import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { AteamDb } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { agentAlive, sessionAlive } from "../src/loops/session-liveness";

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

function seed() {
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
	const add = (
		agentId: string,
		terminalId: string,
		patch: Parameters<typeof repo.updateSession>[2] = {},
	) => {
		repo.createSession(db, { taskId: task.id, agentId, terminalId, cwd: "/tmp/w" });
		const row = repo.getSessionByTerminal(db, terminalId);
		if (!row) throw new Error("failed to seed session");
		if (Object.keys(patch).length) repo.updateSession(db, row.id, patch);
		return repo.getSessionByTerminal(db, terminalId) ?? row;
	};
	return { db, task, add };
}

test("a session with no pid is alive while its agent runs", () => {
	const { add } = seed();
	expect(sessionAlive(add("claude", "run", { status: "running" }))).toBe(true);
	expect(sessionAlive(add("claude", "ended", { exitedAt: Date.now() }))).toBe(false);
});

test("a pane whose agent quit, and a plain shell, are not an agent", () => {
	const { db, task, add } = seed();
	add("claude", "quit", { status: "stopped" });
	add("shell", "sh");
	expect(agentAlive(db, task.id)).toBe(false);
	add("claude", "run", { status: "running" });
	expect(agentAlive(db, task.id)).toBe(true);
});

test("a session with a pid is as alive as that process", () => {
	const { add } = seed();
	expect(sessionAlive(add("claude", "mine", { pid: process.pid, status: "stopped" }))).toBe(true);
});
