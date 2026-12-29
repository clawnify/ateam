import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { peerToken, verifyPeerToken } from "../src/agent-setup";
import { writeAntigravityHelpers } from "../src/agent-setup/antigravity";
import {
	AntigravityQuestions,
	claudeShape,
	dialogAnswer,
	dialogKeys,
	dialogOnScreen,
	resultText,
} from "../src/antigravity-questions";
import { HookServer } from "../src/hooks/hook-server";
import { ASK_TOOL, type AskedQuestion, PermissionBridge, parseQuestions } from "../src/permissions";

// ask_question's input and screens, captured from agy 1.6.5.
const COLOUR = {
	question: "Which colour?",
	options: ["(Recommended) Red", "Green", "Blue"],
	is_multi_select: false,
};
const TOPPINGS = {
	question: "Which toppings?",
	options: ["(Recommended) Cheese", "Ham", "Olives"],
	is_multi_select: true,
};
const DIALOG = `
> ask:one

? Which colour?

Question
────────────────────────────────────────
Question 1/1: Which colour?

> 1. (Recommended) Red
  2. Green
  3. Blue
  4. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip

esc to cancel        Gemini 4 Neon · high · ⚑ 1 needs you`;
const TYPING = `
Question 1/2: Which toppings?
  1. [ ] (Recommended) Cheese
> 4. Write-in...
  Your answer:
  half
  enter Submit · esc Back
esc to cancel        Gemini 4 Neon · high · ⚑ 1 needs you`;
const CLOSED = `
> ask:one
? Which colour?
> Green
  Noted.
────────────────────────────────────────
>
? for shortcuts        Gemini 4 Neon · high`;

const shaped = (...questions: unknown[]) =>
	parseQuestions(claudeShape({ questions })) as AskedQuestion[];
const keys = (questions: AskedQuestion[], given: (string | string[])[]) =>
	dialogKeys(
		questions,
		questions.map((q, i) => dialogAnswer(q, given[i] as string)),
	);

describe("the keys that answer the dialog", () => {
	it("picks a single choice with its digit", () => {
		expect(keys(shaped(COLOUR), ["Red"])).toEqual(["1"]);
		expect(keys(shaped(COLOUR), ["Blue"])).toEqual(["3"]);
	});

	it("ticks a checklist and submits it, also when nothing is ticked", () => {
		expect(keys(shaped(TOPPINGS), [["Cheese", "Olives"]])).toEqual(["13\r"]);
		expect(keys(shaped(TOPPINGS), [[]])).toEqual(["\r"]);
	});

	it("types anything else into the write-in, on one line and without control keys", () => {
		expect(keys(shaped(COLOUR), ["Teal,\nplease\x1b[A\x03"])).toEqual(["4Teal, please [A \r"]);
	});

	it("goes back to the first question before answering several", () => {
		expect(keys(shaped(TOPPINGS, COLOUR), [["Ham"], "Green"])).toEqual(["\x1b[D2\r2"]);
	});

	it("skips what no digit reaches, each Esc in its own write", () => {
		const many = { question: "N?", options: Array.from({ length: 12 }, (_, i) => `n${i + 1}`) };
		expect(keys(shaped(many), ["n9"])).toEqual(["9"]);
		expect(keys(shaped(many), ["n10"])).toEqual(["\x1b"]);
		expect(keys(shaped(many, many, COLOUR), ["n12", "typed", "Green"])).toEqual([
			"\x1b[D\x1b[D",
			"\x1b",
			"\x1b",
			"2",
		]);
	});
});

it("words the result as Antigravity does, with its own labels", () => {
	const qs = shaped(TOPPINGS, COLOUR, TOPPINGS);
	const answers = [["Cheese", "Olives"], "Teal", []].map((g, i) =>
		dialogAnswer(qs[i] as AskedQuestion, g),
	);
	expect(resultText(qs, answers)).toBe("A1: (Recommended) Cheese, Olives\nA2: Teal\nA3: None");
});

it("knows the dialog from its text field and from a screen without one", () => {
	expect(dialogOnScreen(DIALOG.split("\n"))).toEqual({ typing: false });
	expect(dialogOnScreen(TYPING.split("\n"))).toEqual({ typing: true });
	expect(dialogOnScreen(CLOSED.split("\n"))).toBeNull();
	expect(dialogOnScreen([])).toBeNull();
	// Agent View open above it: the keys go to its list, not to the dialog.
	const list = [" ◆ Agent View          ⚑ 1 needs you", " ? all keys · alt+] chat"];
	expect(dialogOnScreen([...list, ...DIALOG.split("\n")])).toBeNull();
	// A question that quotes the other state's hint does not change the state.
	const quoting = DIALOG.replace("Question 1/1: ", "Question 1/1: Should esc Back close it? ");
	expect(quoting).not.toBe(DIALOG);
	expect(dialogOnScreen(quoting.split("\n"))).toEqual({ typing: false });
});

describe("a question answered from its cards", () => {
	let db: AteamDb;
	let task: Task;
	let bridge: PermissionBridge;
	let screen: string;
	let typed: string[];
	let onType: () => void;
	let agy: AntigravityQuestions;

	beforeEach(() => {
		const sqlite = new Database(":memory:");
		sqlite.exec("PRAGMA foreign_keys = ON;");
		bootstrap(sqlite);
		db = drizzle(sqlite, { schema }) as unknown as AteamDb;
		const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
		if (!project) throw new Error("seed");
		task = repo.createTask(db, {
			projectId: project.id,
			name: "a",
			slug: "a",
			branch: "a",
			baseBranch: "main",
			worktreePath: "/tmp/a",
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "antigravity",
			terminalId: "term",
			cwd: "/tmp/a",
		});
		// A hold this short would drop a held question at once: these are not held.
		bridge = new PermissionBridge({ db, notify: () => {}, holdMs: 1 });
		screen = DIALOG;
		typed = [];
		onType = () => {};
		agy = new AntigravityQuestions({
			snapshot: async () => ({ data: screen.replaceAll("\n", "\r\n") }),
			write: (_, data) => {
				typed.push(data);
				onType();
			},
			gapMs: 1,
			closeMs: 20,
		});
	});

	const open = (...questions: unknown[]) =>
		bridge.ask({
			terminalId: "term",
			toolName: ASK_TOOL,
			toolInput: claudeShape({ questions }),
			suggestions: [],
			submit: (qs, given) => agy.submit("term", qs, given),
		});
	const card = () => repo.getTask(db, task.id)?.question;

	it("shows the options with the recommended one marked, and stays up as long as the dialog", async () => {
		open(COLOUR);
		await new Promise((r) => setTimeout(r, 10));
		expect(card()).toMatchObject({
			kind: "askUserQuestion",
			text: "Which colour?",
			options: ["Red", "Green", "Blue"],
			allowText: true,
			choices: [{ label: "Red", recommended: true }, { label: "Green" }, { label: "Blue" }],
		});
		expect(repo.getTask(db, task.id)?.column).toBe("needs_attention");
	});

	it("types the answers after the last card and hands the model exactly those", async () => {
		open(TOPPINGS, COLOUR);
		let result: string | null = null;
		onType = () => {
			result = agy.closed("term");
		};
		await bridge.answer(card()?.id as string, ["Ham"]);
		expect(typed).toEqual([]);
		expect(card()?.text).toContain("Which colour?");
		await bridge.answer(card()?.id as string, "Teal");
		expect(typed).toEqual(["\x1b[D2\r4Teal\r"]);
		expect(result as string | null).toBe("A1: Ham\nA2: Teal");
		expect(card()).toBeNull();
		expect(repo.getTask(db, task.id)?.column).toBe("running");
		expect(agy.closed("term")).toBeNull();
	});

	it("leaves a half-typed write-in first", async () => {
		screen = TYPING;
		open(COLOUR);
		onType = () => typed.length === 2 && agy.closed("term");
		await bridge.answer(card()?.id as string, "Green");
		expect(typed).toEqual(["\x1b", "2"]);
	});

	it("types nothing when the dialog isn't on screen, and keeps the card", async () => {
		screen = CLOSED;
		open(COLOUR);
		await expect(bridge.answer(card()?.id as string, "Green") as Promise<void>).rejects.toThrow(
			"not in front",
		);
		expect(typed).toEqual([]);
		expect(card()?.text).toBe("Which colour?");
	});

	it("keeps the card when the dialog doesn't close, and a second try works", async () => {
		open(COLOUR);
		const id = card()?.id as string;
		const first = bridge.answer(id, "Green") as Promise<void>;
		await expect(bridge.answer(id, "Blue") as Promise<void>).rejects.toThrow("already being");
		await expect(first).rejects.toThrow("did not take the answer");
		// A later answer in the terminal is the user's own, not the one that failed.
		expect(agy.closed("term")).toBeNull();
		expect(card()?.id).toBe(id);
		onType = () => agy.closed("term");
		await bridge.answer(id, "Blue");
		expect(card()).toBeNull();
	});

	it("takes the card down when the user answered in the terminal", () => {
		open(COLOUR);
		const id = card()?.id as string;
		expect(agy.closed("term")).toBeNull();
		bridge.settle("term", "UserReply");
		expect(card()).toBeNull();
		expect(() => bridge.answer(id, "Green")).toThrow("no longer waiting");
	});
});

describe("Antigravity's hook around ask_question", () => {
	const SECRET = "s";
	let dir: string;
	let server: HookServer;
	let port: number;
	let seen: unknown[];
	let result: string | null;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "ateam-agy-q-"));
		await writeAntigravityHelpers(dir);
		seen = [];
		result = null;
		server = new HookServer();
		server.setPeerInbox({ verify: (t, k) => verifyPeerToken(SECRET, t, k) } as Parameters<
			HookServer["setPeerInbox"]
		>[0]);
		server.setQuestionHandlers({
			opened: (r) => void seen.push(["opened", r]),
			closed: (r) => {
				seen.push(["closed", r]);
				return result;
			},
		});
		port = await server.start();
	});
	afterEach(() => {
		server.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	const run = (hookEventName: string, over: Record<string, string> = {}) =>
		new Promise<unknown>((resolve, reject) => {
			const p = spawn(process.execPath, [join(dir, "antigravity-hook.cjs")], {
				env: {
					ATEAM_WORKTREE: dir,
					ATEAM_HOOK_PORT: String(port),
					ATEAM_TERMINAL_ID: "term",
					ATEAM_TERMINAL_TOKEN: peerToken(SECRET, "term"),
					...over,
				},
			});
			let out = "";
			p.stdout.on("data", (d) => {
				out += d;
			});
			p.on("close", () => resolve(JSON.parse(out)));
			p.on("error", reject);
			p.stdin.end(
				JSON.stringify({
					hookEventName,
					conversationId: "c1",
					workspacePaths: [dir],
					toolCall: { name: "ask_question", args: { questions: [COLOUR] } },
				}),
			);
		});

	it("reports the question and lets the dialog open", async () => {
		expect(await run("PreToolUse")).toEqual({ decision: "allow" });
		expect(seen).toEqual([
			["opened", { terminalId: "term", sessionId: "c1", toolInput: { questions: [COLOUR] } }],
		]);
	});

	it("replaces the result only when Ateam answered", async () => {
		expect(await run("PostToolUse")).toEqual({});
		result = "A1: Teal";
		expect(await run("PostToolUse")).toEqual({ overwriteResult: "A1: Teal" });
	});

	it("never refuses the question, whatever happens to the report", async () => {
		expect(await run("PreToolUse", { ATEAM_TERMINAL_TOKEN: "wrong" })).toEqual({
			decision: "allow",
		});
		expect(await run("PreToolUse", { ATEAM_HOOK_PORT: "1" })).toEqual({ decision: "allow" });
		expect(await run("PreToolUse", { ATEAM_WORKTREE: "/elsewhere" })).toEqual({
			decision: "allow",
		});
		expect(seen).toEqual([]);
	});
});
