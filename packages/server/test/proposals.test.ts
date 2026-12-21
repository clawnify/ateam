import { EventEmitter } from "node:events";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import {
	applyPropose,
	applyProposeTerminal,
	clearProposal,
	dismissTerminalProposal,
	MAX_PENDING,
	type ProposeRequest,
	proposalsOfTask,
	runTerminalProposal,
	takeProposalNote,
	validateProposal,
	validateTerminalProposal,
} from "../src/proposals";
import { writeWhenShellReady } from "../src/sessions";

let db: AteamDb;
let task: Task;
let notified: string[];
const notify = (id: string) => notified.push(id);

beforeEach(() => {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	db = drizzle(sqlite, { schema }) as unknown as AteamDb;
	const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
	if (!project) throw new Error("seed");
	task = repo.createTask(db, {
		projectId: project.id,
		name: "auth",
		slug: "auth",
		branch: "auth",
		baseBranch: "main",
		worktreePath: "/tmp/auth",
	});
	repo.updateTask(db, task.id, { column: "running", agentStatus: "running" });
	notified = [];
});

const row = () => repo.getTask(db, task.id);
const propose = (req: Omit<ProposeRequest, "taskId">) =>
	applyPropose(db, { taskId: task.id, ...req }, notify, 1000);

describe("validateProposal", () => {
	it("keeps what a task needs and leaves out what it was not given", () => {
		expect(
			validateProposal({ kind: "task", name: " Fix flake ", prompt: " Find it ", yolo: "yes" }),
		).toEqual({ ok: true, proposal: { kind: "task", name: "Fix flake", prompt: "Find it" } });
	});

	it("refuses a missing name or prompt, an unknown agent, and an overlong name", () => {
		expect(validateProposal({ kind: "task", prompt: "x" }).ok).toBe(false);
		expect(validateProposal({ kind: "task", name: "x" }).ok).toBe(false);
		expect(validateProposal({ kind: "task", name: "x", prompt: "y", agent: "gpt" }).ok).toBe(false);
		expect(validateProposal({ kind: "task", name: "x".repeat(61), prompt: "y" }).ok).toBe(false);
	});

	it("needs exactly one schedule on a loop", () => {
		const base = { kind: "loop" as const, name: "Deps", prompt: "Check deps" };
		expect(validateProposal(base).ok).toBe(false);
		expect(validateProposal({ ...base, everyMinutes: 60, dailyAt: "09:00" }).ok).toBe(false);
		expect(validateProposal({ ...base, everyMinutes: 0 }).ok).toBe(false);
		expect(validateProposal({ ...base, everyMinutes: 1.5 }).ok).toBe(false);
		expect(validateProposal({ ...base, dailyAt: "25:00" }).ok).toBe(false);
		expect(validateProposal({ ...base, dailyAt: "9:05" })).toEqual({
			ok: true,
			proposal: { ...base, dailyAt: "09:05" },
		});
		expect(validateProposal({ ...base, everyMinutes: 30, followUp: "/check" })).toEqual({
			ok: true,
			proposal: { ...base, everyMinutes: 30, followUp: "/check" },
		});
	});
});

describe("applyPropose", () => {
	it("files it on the task, holds the card in Needs You and marks it unread", () => {
		const res = propose({
			kind: "task",
			name: "Fix flake",
			prompt: "Find it",
			reason: "Out of scope here",
		});
		expect(res.ok).toBe(true);
		expect(row()?.proposals).toEqual([
			{
				id: expect.any(String),
				proposedAt: 1000,
				kind: "task",
				name: "Fix flake",
				prompt: "Find it",
				reason: "Out of scope here",
			},
		]);
		expect(row()?.column).toBe("needs_attention");
		expect(row()?.isUnread).toBe(true);
		expect(notified).toEqual([task.id]);
		// The agent's next Working event doesn't take the card out of Needs You.
		repo.updateTask(db, task.id, { column: "running" });
		expect(row()?.column).toBe("needs_attention");
	});

	it("queues several, and the same name again replaces that one at the back", () => {
		propose({ kind: "task", name: "A", prompt: "a" });
		propose({ kind: "loop", name: "A", prompt: "loop a", everyMinutes: 60 });
		propose({ kind: "task", name: "B", prompt: "b" });
		propose({ kind: "task", name: "A", prompt: "a, revised" });
		expect(row()?.proposals?.map((p) => `${p.kind}:${p.name}:${p.prompt}`)).toEqual([
			"loop:A:loop a",
			"task:B:b",
			"task:A:a, revised",
		]);
	});

	it(`refuses more than ${MAX_PENDING} waiting at once, and a bad one without filing it`, () => {
		for (let i = 0; i < MAX_PENDING; i++) propose({ kind: "task", name: `T${i}`, prompt: "x" });
		expect(propose({ kind: "task", name: "one more", prompt: "x" }).ok).toBe(false);
		expect(row()?.proposals).toHaveLength(MAX_PENDING);
		expect(propose({ kind: "loop", name: "T0", prompt: "x" }).ok).toBe(false);
		expect(row()?.proposals).toHaveLength(MAX_PENDING);
	});
});

describe("clearProposal", () => {
	it("lets the card leave Needs You only with the last one, to where its agent is", () => {
		propose({ kind: "task", name: "A", prompt: "a" });
		propose({ kind: "task", name: "B", prompt: "b" });
		const [a, b] = row()?.proposals ?? [];
		clearProposal(db, { taskId: task.id, proposalId: a!.id }, notify);
		expect(row()?.proposals?.map((p) => p.name)).toEqual(["B"]);
		expect(row()?.column).toBe("needs_attention");
		clearProposal(db, { taskId: task.id, proposalId: b!.id }, notify);
		expect(row()?.proposals).toEqual([]);
		expect(row()?.column).toBe("running");
		expect(row()?.isUnread).toBe(false);
	});

	it("goes to Review when the agent has stopped, and stays put with a question still open", () => {
		propose({ kind: "task", name: "A", prompt: "a" });
		repo.updateTask(db, task.id, { agentStatus: "idle" });
		clearProposal(db, { taskId: task.id, proposalId: row()!.proposals![0]!.id }, notify);
		expect(row()?.column).toBe("review");

		propose({ kind: "task", name: "B", prompt: "b" });
		repo.updateTask(db, task.id, {
			question: { id: "q", askedAt: 1, text: "Deploy?", options: [], allowText: true },
		});
		clearProposal(db, { taskId: task.id, proposalId: row()!.proposals![0]!.id }, notify);
		expect(row()?.column).toBe("needs_attention");
	});

	it("ignores one already cleared, and never moves a card out of Done", () => {
		propose({ kind: "task", name: "A", prompt: "a" });
		const id = row()!.proposals![0]!.id;
		repo.updateTask(db, task.id, { column: "merged" });
		clearProposal(db, { taskId: task.id, proposalId: id }, notify);
		expect(row()?.column).toBe("merged");
		notified = [];
		clearProposal(db, { taskId: task.id, proposalId: id }, notify);
		expect(notified).toEqual([]);
	});
});

describe("what the agent learns of its proposals", () => {
	/** The task the user creates from a proposal, as the client reports it. */
	const startTask = (name: string) =>
		repo.createTask(db, {
			projectId: task.projectId,
			name,
			slug: name,
			branch: name,
			baseBranch: "main",
			worktreePath: `/tmp/${name}`,
		});
	const pending = (name: string) => row()!.proposals!.find((p) => p.name === name)!;

	it("records nothing for a client that does not say what the user did", () => {
		propose({ kind: "task", name: "Retry budget", prompt: "x" });
		clearProposal(db, { taskId: task.id, proposalId: pending("Retry budget").id }, notify);
		expect(row()?.proposalOutcomes ?? []).toEqual([]);
		expect(takeProposalNote(db, task.id)).toBeUndefined();
		expect(propose({ kind: "task", name: "Retry budget", prompt: "x" }).ok).toBe(true);
	});

	it("tells the next turn once that a proposal became a task, under its current name", () => {
		propose({ kind: "task", name: "Retry budget", prompt: "x" });
		const made = startTask("retry-budget");
		repo.updateTask(db, made.id, { name: "Retry budget for webhook sends", column: "running" });
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: pending("Retry budget").id,
				outcome: "created",
				created: { id: made.id, name: "Retry budget, webhooks" },
			},
			notify,
			2000,
		);
		expect(row()?.proposalOutcomes).toEqual([
			{
				id: expect.any(String),
				kind: "task",
				name: "Retry budget",
				outcome: "created",
				created: { id: made.id, name: "Retry budget, webhooks" },
				at: 2000,
			},
		]);
		const note = takeProposalNote(db, task.id);
		expect(note).toContain('"Retry budget for webhook sends"');
		expect(note).toContain(`task ${made.id}, running`);
		expect(note).toContain("send_message");
		expect(takeProposalNote(db, task.id)).toBeUndefined();
	});

	it("refuses proposing a created task again while it is in play, and allows it once merged", () => {
		propose({ kind: "task", name: "Retry budget", prompt: "x" });
		const made = startTask("retry-budget");
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: pending("Retry budget").id,
				outcome: "created",
				created: { id: made.id, name: made.name },
			},
			notify,
		);
		const again = propose({ kind: "task", name: " retry budget ", prompt: "x, corrected" });
		expect(again.ok).toBe(false);
		expect(again.reason).toContain(`send_message (to: ${made.id})`);
		expect(row()?.proposals).toEqual([]);
		// The refusal told it, so the next turn has nothing to add.
		expect(takeProposalNote(db, task.id)).toBeUndefined();
		// A loop of the same name is other work.
		expect(propose({ kind: "loop", name: "Retry budget", prompt: "x", everyMinutes: 60 }).ok).toBe(true);

		repo.updateTask(db, made.id, { column: "merged" });
		expect(propose({ kind: "task", name: "Retry budget", prompt: "redo" }).ok).toBe(true);
	});

	it("refuses one created on another engine, saying where to look", () => {
		propose({ kind: "task", name: "Retry budget", prompt: "x" });
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: pending("Retry budget").id,
				outcome: "created",
				created: { id: "on-another-box", name: "Retry budget" },
			},
			notify,
		);
		const again = propose({ kind: "task", name: "Retry budget", prompt: "x" });
		expect(again.ok).toBe(false);
		expect(again.reason).toContain("list_peers");
	});

	it("tells a dismissal, and accepts the name again with a word that it was dismissed", () => {
		propose({ kind: "task", name: "Flake", prompt: "x" });
		clearProposal(
			db,
			{ taskId: task.id, proposalId: pending("Flake").id, outcome: "dismissed" },
			notify,
		);
		expect(takeProposalNote(db, task.id)).toContain('Dismissed the task proposed as "Flake"');
		const again = propose({ kind: "task", name: "Flake", prompt: "x" });
		expect(again.ok).toBe(true);
		expect(again.reason).toContain("dismissed");
	});

	it("lists pending and decided proposals for get_board, which counts as telling", () => {
		propose({ kind: "task", name: "A", prompt: "a" });
		propose({ kind: "loop", name: "Nightly", prompt: "n", dailyAt: "09:00" });
		propose({ kind: "task", name: "B", prompt: "b" });
		const made = startTask("a");
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: pending("A").id,
				outcome: "created",
				created: { id: made.id, name: "A" },
			},
			notify,
		);
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: pending("Nightly").id,
				outcome: "created",
				created: { name: "Nightly deps" },
			},
			notify,
		);
		expect(proposalsOfTask(db, task.id)).toEqual([
			{
				kind: "task",
				name: "A",
				status: "created",
				created: { name: "a", taskId: made.id, column: made.column },
			},
			{ kind: "loop", name: "Nightly", status: "created", created: { name: "Nightly deps" } },
			{ kind: "task", name: "B", status: "waiting for the user" },
		]);
		expect(takeProposalNote(db, task.id)).toBeUndefined();
	});
});

describe("terminal proposals", () => {
	it("validates single-line commands and rejects newlines, control bytes, C1 and BiDi/zero-width spoofing", () => {
		expect(validateTerminalProposal({ command: "   " }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "x".repeat(4001) }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "gh auth login\ngh pr status" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "ls\rrm -rf /" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo \x1b[31mhi" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo \u009b31mhi" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo\x00hi" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo \u202esafe" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo \u200bhi" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "rm -rf ./bu\tfoo" }).ok).toBe(false);
		expect(validateTerminalProposal({ command: "echo hi", name: "Dev \u202eserver" }).ok).toBe(
			false,
		);
		expect(validateTerminalProposal({ command: "echo hi", reason: "Check \u202eauth" }).ok).toBe(
			false,
		);
		expect(
			validateTerminalProposal({
				command: 'export FOO=1 && echo "⚠️ $FOO"',
				name: " ⚠️ Setup ",
				reason: " Interactive setup\r\nRequires browser login ",
			}),
		).toEqual({
			ok: true,
			proposal: {
				command: 'export FOO=1 && echo "⚠️ $FOO"',
				name: "⚠️ Setup",
				reason: "Interactive setup\r\nRequires browser login",
			},
		});
	});

	it("files on terminalProposals (separate from task proposals) and holds Needs You", () => {
		const live = new Set<string>();
		const res = applyProposeTerminal(
			db,
			{ taskId: task.id, name: "Dev server", command: "bun run dev", reason: "Start server" },
			(id) => live.has(id),
			notify,
			1000,
		);
		expect(res.ok).toBe(true);
		expect(row()?.proposals ?? []).toEqual([]);
		expect(row()?.terminalProposals).toEqual([
			{
				id: expect.any(String),
				command: "bun run dev",
				name: "Dev server",
				reason: "Start server",
				proposedAt: 1000,
			},
		]);
		expect(row()?.column).toBe("needs_attention");
		expect(row()?.isUnread).toBe(true);
		// Still held in Needs You on a Working update.
		repo.updateTask(db, task.id, { column: "running" });
		expect(row()?.column).toBe("needs_attention");

		// Duplicate name is allowed (not overwritten like propose_task) up to MAX_PENDING.
		for (let i = 1; i < MAX_PENDING; i++) {
			expect(
				applyProposeTerminal(
					db,
					{ taskId: task.id, name: "Dev server", command: `cmd ${i}` },
					(id) => live.has(id),
					notify,
					1000 + i,
				).ok,
			).toBe(true);
		}
		expect(row()?.terminalProposals).toHaveLength(MAX_PENDING);
		expect(
			applyProposeTerminal(
				db,
				{ taskId: task.id, command: "one more" },
				(id) => live.has(id),
				notify,
			).ok,
		).toBe(false);
	});

	it("validates terminalId targets only a live shell tab in the same task", () => {
		const otherTask = repo.createTask(db, {
			projectId: task.projectId,
			name: "other",
			slug: "other",
			branch: "other",
			baseBranch: "main",
			worktreePath: "/tmp/other",
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "agent-tab",
			cwd: task.worktreePath,
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "shell",
			terminalId: "shell-tab",
			label: "Dev server",
			cwd: task.worktreePath,
		});
		repo.createSession(db, {
			taskId: otherTask.id,
			agentId: "shell",
			terminalId: "foreign-shell",
			cwd: otherTask.worktreePath,
		});
		const live = new Set(["agent-tab", "shell-tab", "foreign-shell"]);

		expect(
			applyProposeTerminal(
				db,
				{ taskId: task.id, command: "ls", terminalId: "agent-tab" },
				(id) => live.has(id),
				notify,
			).ok,
		).toBe(false);
		expect(
			applyProposeTerminal(
				db,
				{ taskId: task.id, command: "ls", terminalId: "foreign-shell" },
				(id) => live.has(id),
				notify,
			).ok,
		).toBe(false);
		expect(
			applyProposeTerminal(
				db,
				{ taskId: task.id, command: "ls", terminalId: "shell-tab" },
				() => false,
				notify,
			).ok,
		).toBe(false);
		expect(
			applyProposeTerminal(
				db,
				{ taskId: task.id, command: "bun run seed", terminalId: "shell-tab" },
				(id) => live.has(id),
				notify,
			).ok,
		).toBe(true);
	});

	it("runs new-tab and follow-up proposals atomically, supports edits, fallback, and outcomes", () => {
		const live = new Set<string>();
		const spawned: { label?: string | null; terminalId: string }[] = [];
		const wroteNew: { terminalId: string; command: string }[] = [];
		const wroteExisting: { terminalId: string; command: string }[] = [];
		let seq = 0;
		const deps = {
			db,
			isLive: (id: string) => live.has(id),
			spawnShell: (t: Task, label?: string | null) => {
				const terminalId = `sh-${++seq}`;
				repo.createSession(db, {
					taskId: t.id,
					agentId: "shell",
					terminalId,
					...(label ? { label } : {}),
					cwd: t.worktreePath,
				});
				live.add(terminalId);
				spawned.push({ label, terminalId });
				return { terminalId };
			},
			writeExisting: (terminalId: string, command: string) =>
				wroteExisting.push({ terminalId, command }),
			writeNew: (terminalId: string, command: string) => wroteNew.push({ terminalId, command }),
			notify,
			now: 2000,
		};

		// 1. Propose and run in a new named shell tab (with user edit).
		applyProposeTerminal(
			db,
			{ taskId: task.id, name: "Setup", command: "gh auth login" },
			deps.isLive,
			notify,
			1000,
		);
		const firstId = row()!.terminalProposals![0]!.id;
		const firstRes = runTerminalProposal(deps, {
			taskId: task.id,
			proposalId: firstId,
			command: "gh auth login --web",
		});
		expect(firstRes).toEqual({ terminalId: "sh-1" });
		expect(spawned).toEqual([{ label: "Setup", terminalId: "sh-1" }]);
		expect(wroteNew).toEqual([{ terminalId: "sh-1", command: "gh auth login --web" }]);
		expect(row()?.terminalProposals).toEqual([]);
		expect(row()?.column).toBe("running");

		// Second click on the same proposal throws without running again.
		expect(() => runTerminalProposal(deps, { taskId: task.id, proposalId: firstId })).toThrow(
			/already run or dismissed/,
		);
		expect(spawned).toHaveLength(1);

		// Next-turn note tells the agent the terminalId to target follow-ups.
		const note = takeProposalNote(db, task.id);
		expect(note).toContain('Sent to tab "Setup" (terminalId: sh-1');
		expect(note).toContain("gh auth login --web");
		expect(note).toContain('pass terminalId: "sh-1" to propose_terminal');
		expect(note).toContain('read_terminal (terminalId: "sh-1")');

		// 2. Follow-up proposal on the same live tab runs via writeExisting.
		applyProposeTerminal(
			db,
			{ taskId: task.id, command: "gh auth status", terminalId: "sh-1" },
			deps.isLive,
			notify,
			3000,
		);
		const secondId = row()!.terminalProposals![0]!.id;
		const secondRes = runTerminalProposal(deps, { taskId: task.id, proposalId: secondId });
		expect(secondRes).toEqual({ terminalId: "sh-1" });
		expect(wroteExisting).toEqual([{ terminalId: "sh-1", command: "gh auth status" }]);
		expect(spawned).toHaveLength(1);

		// 3. Follow-up whose tab was closed before Run falls back to a new tab keeping its label.
		applyProposeTerminal(
			db,
			{ taskId: task.id, command: "bun run check", terminalId: "sh-1" },
			deps.isLive,
			notify,
			4000,
		);
		const thirdId = row()!.terminalProposals![0]!.id;
		live.delete("sh-1");
		const thirdRes = runTerminalProposal(deps, { taskId: task.id, proposalId: thirdId });
		expect(thirdRes).toEqual({ terminalId: "sh-2" });
		expect(spawned[1]).toEqual({ label: "Setup", terminalId: "sh-2" });
		expect(wroteNew[1]).toEqual({ terminalId: "sh-2", command: "bun run check" });

		// 4. Dismiss records outcome and leaves Needs You.
		applyProposeTerminal(
			db,
			{ taskId: task.id, name: "Deploy", command: "fly deploy" },
			deps.isLive,
			notify,
			5000,
		);
		const fourthId = row()!.terminalProposals![0]!.id;
		dismissTerminalProposal(db, { taskId: task.id, proposalId: fourthId }, notify, 6000);
		expect(row()?.terminalProposals).toEqual([]);
		expect(row()?.column).toBe("running");

		// get_board view includes terminal outcomes.
		const views = proposalsOfTask(db, task.id);
		expect(views.at(-1)).toEqual({
			kind: "terminal",
			name: "Deploy",
			command: "fly deploy",
			status: "dismissed",
		});
		expect(views[0]).toEqual({
			kind: "terminal",
			name: "Setup",
			command: "gh auth login --web",
			status: "ran",
			created: { name: "Setup", terminalId: "sh-1" },
		});
	});

	it("keeps task outcomes capped separately so many terminal proposals never break task dedup", () => {
		propose({ kind: "task", name: "Retry budget", prompt: "x" });
		const made = repo.createTask(db, {
			projectId: task.projectId,
			name: "Retry budget",
			slug: "retry-budget",
			branch: "retry-budget",
			baseBranch: "main",
			worktreePath: "/tmp/retry-budget",
		});
		clearProposal(
			db,
			{
				taskId: task.id,
				proposalId: row()!.proposals![0]!.id,
				outcome: "created",
				created: { id: made.id, name: made.name },
			},
			notify,
		);
		for (let i = 0; i < 25; i++) {
			applyProposeTerminal(db, { taskId: task.id, command: `echo ${i}` }, () => false, notify, 1000 + i);
			dismissTerminalProposal(
				db,
				{ taskId: task.id, proposalId: row()!.terminalProposals![0]!.id },
				notify,
				2000 + i,
			);
		}
		expect(propose({ kind: "task", name: "Retry budget", prompt: "x" }).ok).toBe(false);
	});

	it("writeWhenShellReady waits for prompt settle and falls back or cancels cleanly", async () => {
		const emitter = new EventEmitter();
		const writes: string[] = [];
		let alive = true;
		const pty = {
			has: (id: string) => alive && id === "t1",
			write: (_id: string, data: string) => writes.push(data),
			on: (ev: "data" | "exit", fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
			off: (ev: "data" | "exit", fn: (...a: unknown[]) => void) => emitter.off(ev, fn),
		};

		let done = false;
		writeWhenShellReady(pty, "t1", "echo hi", {
			settleMs: 25,
			maxWaitMs: 300,
			onDone: () => {
				done = true;
			},
		});
		emitter.emit("data", { terminalId: "t1", data: "zsh% " });
		expect(writes).toEqual([]);
		await new Promise((r) => setTimeout(r, 50));
		expect(writes).toEqual(["echo hi\r"]);
		expect(done).toBe(true);

		// Exited before ready writes nothing.
		writes.length = 0;
		writeWhenShellReady(pty, "t1", "echo never", { settleMs: 25, maxWaitMs: 100 });
		alive = false;
		emitter.emit("exit", { terminalId: "t1" });
		await new Promise((r) => setTimeout(r, 120));
		expect(writes).toEqual([]);
	});
});
