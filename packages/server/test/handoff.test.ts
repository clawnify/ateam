import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { AgentSession, AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import type { BranchState } from "@ateam/git-core";
import { HANDOFF_MARK, handoffPrompt } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { buildHandoff } from "../src/handoff";
import type { TaskTurn } from "../src/session-search";

let db: AteamDb;
let task: Task;

const git: BranchState = {
	commits: ["abc1234 Move the guides"],
	moreCommits: false,
	uncommitted: [" M src/timeline.ts"],
	moreUncommitted: false,
};

const session = (agentId: string, terminalId: string, agentSessionId: string | null) => {
	repo.createSession(db, { taskId: task.id, agentId, terminalId, cwd: task.worktreePath });
	if (agentSessionId) {
		const row = repo.getSessionByTerminal(db, terminalId);
		if (row) repo.updateSession(db, row.id, { agentSessionId });
	}
	return repo.getSessionByTerminal(db, terminalId) as AgentSession;
};

const turn = (
	at: number,
	role: "user" | "agent",
	text: string,
	agentId = "codex",
	sessionId = "codex-1",
	unfinished = false,
): TaskTurn => ({
	at,
	role,
	text,
	agentId,
	sessionId,
	...(unfinished ? { unfinished: true as const } : {}),
});

beforeEach(() => {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	db = drizzle(sqlite, { schema }) as unknown as AteamDb;
	const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
	if (!project) throw new Error("seed");
	task = repo.createTask(db, {
		projectId: project.id,
		name: "timeline guides",
		slug: "timeline-guides",
		branch: "timeline-guides",
		baseBranch: "main",
		worktreePath: "/tmp/timeline-guides",
		description: "Show the music guides behind the clips",
	});
	repo.updateTask(db, task.id, {
		prNumber: 12,
		prUrl: "https://github.com/o/r/pull/12",
		prState: "open",
	});
	task = repo.getTask(db, task.id) as Task;
});

describe("buildHandoff", () => {
	it("says where the other agent stopped and leaves the caller's own conversation out", () => {
		const codex = session("codex", "t-codex", "codex-1");
		const caller = session("claude", "t-claude", "claude-1");
		const handoff = buildHandoff({
			task,
			caller,
			sessions: [caller, codex],
			isLive: (id) => id === "t-codex",
			git,
			turns: [
				turn(1, "user", "move the lines into the timeline body"),
				turn(2, "agent", "Moving the guides behind the clips.", "codex", "codex-1", true),
				turn(3, "user", handoffPrompt({ from: "Codex" }), "claude", "claude-1"),
				turn(4, "agent", "Reading the handoff.", "claude", "claude-1"),
			],
		});
		expect(handoff.task).toMatchObject({
			name: "timeline guides",
			ask: "Show the music guides behind the clips",
			branch: "timeline-guides",
			base: "main",
			pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", state: "open" },
		});
		expect(handoff.git).toEqual(git);
		expect(handoff.agents).toEqual([expect.objectContaining({ agent: "Codex", live: true })]);
		expect(handoff.turns.map((t) => [t.agent, t.from, t.text, t.unfinished ?? false])).toEqual([
			["Codex", "user", "move the lines into the timeline body", false],
			["Codex", "agent", "Moving the guides behind the clips.", true],
		]);
		expect(handoff.leftOff).toEqual({
			agent: "Codex",
			lastUserMessage: "move the lines into the timeline body",
			lastAgentMessage: "Moving the guides behind the clips.",
			finished: false,
		});
		expect(handoff.earlier).toBeNull();
		expect(handoff.notes).toEqual([]);
	});

	it("drops handoff prompts even when the caller's conversation id is unknown", () => {
		const caller = session("codex", "t-new", null);
		const handoff = buildHandoff({
			task,
			caller,
			sessions: [caller],
			isLive: () => true,
			git,
			turns: [
				turn(1, "user", "fix it", "claude", "c1"),
				turn(2, "agent", "Fixed.", "claude", "c1"),
				turn(3, "user", `${HANDOFF_MARK} You are taking over`, "codex", "x9"),
			],
		});
		expect(handoff.turns.map((t) => t.text)).toEqual(["fix it", "Fixed."]);
		expect(handoff.leftOff?.finished).toBe(true);
	});

	it("does not call a turn finished while its tab is still working", () => {
		const claude = session("claude", "t-claude", "claude-1");
		repo.updateSession(db, claude.id, { status: "running" });
		const working = repo.getSessionByTerminal(db, "t-claude") as AgentSession;
		const caller = session("codex", "t-codex", "codex-9");
		const turns = [
			turn(1, "user", "ship it", "claude", "claude-1"),
			turn(2, "agent", "Running the tests.", "claude", "claude-1"),
		];
		const live = buildHandoff({
			task,
			caller,
			sessions: [caller, working],
			isLive: () => true,
			git,
			turns,
		});
		expect(live.leftOff?.finished).toBe(false);
		const gone = buildHandoff({
			task,
			caller,
			sessions: [caller, working],
			isLive: (id) => id !== "t-claude",
			git,
			turns,
		});
		expect(gone.leftOff?.finished).toBe(true);
	});

	it("pages back with earlier, newest turns first in the page", () => {
		const caller = session("claude", "t-claude", "claude-1");
		const turns = Array.from({ length: 5 }, (_, i) =>
			turn(1000 * (i + 1), i % 2 ? "agent" : "user", `turn ${i + 1}`),
		);
		const first = buildHandoff({
			task,
			caller,
			sessions: [caller],
			isLive: () => false,
			git,
			turns,
			limit: 2,
		});
		expect(first.turns.map((t) => t.text)).toEqual(["turn 4", "turn 5"]);
		expect(first.earlier).toBe(new Date(4000).toISOString());
		const before = Date.parse(first.earlier as string);
		const second = buildHandoff({
			task,
			caller,
			sessions: [caller],
			isLive: () => false,
			git,
			turns,
			limit: 2,
			before,
		});
		expect(second.turns.map((t) => t.text)).toEqual(["turn 2", "turn 3"]);
		// The page moves; where the work stopped does not.
		expect(second.leftOff?.lastAgentMessage).toBe(first.leftOff?.lastAgentMessage);
	});

	it("names agents whose conversations it cannot read, and an unknown base", () => {
		const opencode = session("opencode", "t-oc", null);
		const caller = session("claude", "t-claude", "claude-1");
		const handoff = buildHandoff({
			task,
			caller,
			sessions: [caller, opencode],
			isLive: () => false,
			git: { ...git, commits: null },
			turns: [],
		});
		expect(handoff.leftOff).toBeNull();
		expect(handoff.notes).toEqual([
			expect.stringContaining("OpenCode conversations can't be read"),
			expect.stringContaining("base branch main was not found"),
		]);
	});

	it("cuts a long turn", () => {
		const caller = session("claude", "t-claude", "claude-1");
		const long = "x".repeat(5_000);
		const handoff = buildHandoff({
			task,
			caller,
			sessions: [caller],
			isLive: () => false,
			git,
			turns: [turn(1, "agent", long)],
		});
		expect(handoff.turns[0]?.text.length).toBe(2_001);
		expect(handoff.turns[0]?.text.endsWith("…")).toBe(true);
	});
});

describe("handoffPrompt", () => {
	it("names the agent and why it stopped, and points at get_handoff", () => {
		const prompt = handoffPrompt({
			from: "Codex",
			why: "You've hit your usage limit. Try again at Dec 12th, 2026 10:12 PM.",
		});
		expect(
			prompt.startsWith(
				`${HANDOFF_MARK} You are taking over this task from Codex, which stopped with: You've hit your usage limit.`,
			),
		).toBe(true);
		expect(prompt).toContain(
			"10:12 PM.\n\nBefore anything else, call the ateam_board get_handoff tool.",
		);
		expect(handoffPrompt({})).toStartWith(
			`${HANDOFF_MARK} You are taking over this task from another agent.\n`,
		);
	});
});
