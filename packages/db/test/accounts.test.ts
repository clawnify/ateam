import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { bootstrap } from "../src/bootstrap";
import type { AteamDb } from "../src/types";
import { repo } from "../src/repo";
import * as schema from "../src/schema";

function makeDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

describe("agent_accounts and account_quotas repo", () => {
	it("creates, lists, updates, sets default atomically, and deletes accounts", () => {
		const db = makeDb();
		const work = repo.createAgentAccount(db, {
			id: "claude:work",
			agentId: "claude",
			label: "Work",
			dir: "/tmp/accounts/claude/work",
			loggedIn: true,
			plan: "Max 20x",
			createdAt: 1000,
		});
		const backup = repo.createAgentAccount(db, {
			id: "claude:backup",
			agentId: "claude",
			label: "Backup",
			dir: "/tmp/accounts/claude/backup",
			loggedIn: false,
			createdAt: 2000,
		});
		repo.createAgentAccount(db, {
			id: "codex:team",
			agentId: "codex",
			label: "Team",
			dir: "/tmp/accounts/codex/team",
			loggedIn: true,
			createdAt: 3000,
		});

		expect(work.id).toBe("claude:work");
		expect(repo.listAgentAccounts(db, "claude").map((a) => a.id)).toEqual([
			"claude:work",
			"claude:backup",
		]);
		expect(repo.listAgentAccounts(db)).toHaveLength(3);

		repo.setDefaultAgentAccount(db, "claude", work.id);
		expect(repo.getDefaultAgentAccount(db, "claude")?.id).toBe("claude:work");

		repo.setDefaultAgentAccount(db, "claude", backup.id);
		expect(repo.getDefaultAgentAccount(db, "claude")?.id).toBe("claude:backup");
		expect(repo.getAgentAccount(db, work.id)?.isDefault).toBe(false);

		// Setting "default" clears all managed defaults for that agent.
		repo.setDefaultAgentAccount(db, "claude", "default");
		expect(repo.getDefaultAgentAccount(db, "claude")).toBeUndefined();

		const renamed = repo.updateAgentAccount(db, work.id, { label: "Work Max" });
		expect(renamed?.label).toBe("Work Max");

		repo.deleteAgentAccount(db, work.id);
		expect(repo.getAgentAccount(db, work.id)).toBeUndefined();
	});

	it("upserts, reads, lists, and deletes account quotas", () => {
		const db = makeDb();
		repo.upsertAccountQuota(db, {
			accountKey: "claude:default",
			agentId: "claude",
			accountId: "default",
			source: "statusline",
			windowsJson: JSON.stringify([{ id: "5h", usedPercent: 30 }]),
			creditsJson: null,
			updatedAt: 1000,
			error: null,
		});
		expect(repo.getAccountQuota(db, "claude:default")?.updatedAt).toBe(1000);

		repo.upsertAccountQuota(db, {
			accountKey: "claude:default",
			agentId: "claude",
			accountId: "default",
			source: "statusline",
			windowsJson: JSON.stringify([{ id: "5h", usedPercent: 75 }]),
			creditsJson: null,
			updatedAt: 2000,
			error: null,
		});
		const row = repo.getAccountQuota(db, "claude:default");
		expect(row?.updatedAt).toBe(2000);
		expect(JSON.parse(row!.windowsJson)).toEqual([{ id: "5h", usedPercent: 75 }]);
		expect(repo.listAccountQuotas(db, "claude")).toHaveLength(1);

		repo.deleteAccountQuota(db, "claude:default");
		expect(repo.getAccountQuota(db, "claude:default")).toBeUndefined();
	});

	it("persists accountId on agent_sessions and migrates older databases cleanly", () => {
		const sqlite = new Database(":memory:");
		sqlite.exec("PRAGMA foreign_keys = ON;");
		bootstrap(sqlite);
		// Simulate an older database before v51: drop new tables and rebuild agent_sessions without account_id.
		sqlite.exec(`
			DROP TABLE account_quotas;
			DROP TABLE agent_accounts;
			DROP TABLE agent_events;
			DROP TABLE agent_sessions;
			CREATE TABLE agent_sessions (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
				agent_id TEXT NOT NULL,
				terminal_id TEXT NOT NULL UNIQUE,
				status TEXT NOT NULL DEFAULT 'idle',
				pid INTEGER,
				cwd TEXT NOT NULL,
				started_at INTEGER,
				last_event_at INTEGER,
				exited_at INTEGER
			);
		`);
		bootstrap(sqlite);
		const db = drizzle(sqlite, { schema }) as unknown as AteamDb;
		const project = repo.upsertProject(db, { repoPath: "/tmp/p", name: "P" })!;
		const task = repo.createTask(db, {
			projectId: project.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/tmp/p/w",
		});
		const session = repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			accountId: "claude:work",
			terminalId: "term-1",
			cwd: task.worktreePath,
		});
		expect(session.accountId).toBe("claude:work");
		expect(repo.getSessionByTerminal(db, "term-1")?.accountId).toBe("claude:work");
	});
});
